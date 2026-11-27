using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

// Capture Chrome on Windows 11 or the default playback endpoint on Windows 10.
public static class BackingCapture
{
    private const int SampleRate = 44100;
    private const int BytesPerFrame = 4;
    private const uint Loopback = 0x00020000;
    private const uint EventCallback = 0x00040000;
    private const uint Silent = 0x2;
    private static readonly Guid PcmSubtype = new Guid("00000001-0000-0010-8000-00aa00389b71");
    private static readonly Guid FloatSubtype = new Guid("00000003-0000-0010-8000-00aa00389b71");

    [MTAThread]
    private static int Main(string[] args)
    {
        uint pid = 0;
        if (args.Length != 1 || (args[0] != "output" && (!uint.TryParse(args[0], out pid) || pid == 0)))
            return 2;

        try
        {
            if (pid == 0) CaptureOutput();
            else CaptureProcess(pid);
            return 0;
        }
        catch (IOException)
        {
            return 0; // The app closed the audio pipe.
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine(ex.Message);
            return 1;
        }
    }

    private static void CaptureProcess(uint pid)
    {
        using (var activation = new ActivationHandler())
        {
            var parameters = new ActivationParams { Type = 1, TargetProcessId = pid };
            var blob = new PropertyVariant
            {
                Type = 65, // VT_BLOB
                Size = Marshal.SizeOf(typeof(ActivationParams)),
                Data = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(ActivationParams)))
            };
            IActivationOperation operation;
            try
            {
                Marshal.StructureToPtr(parameters, blob.Data, false);
                Guid audioClientId = typeof(IAudioClient).GUID;
                Check(ActivateAudioInterfaceAsync("VAD\\Process_Loopback", ref audioClientId, ref blob, activation, out operation));
                if (!activation.Ready.WaitOne(5000))
                    throw new InvalidOperationException("Windows did not initialize Chrome audio capture.");
                Check(activation.Result);
            }
            finally
            {
                Marshal.FreeHGlobal(blob.Data);
            }
            GC.KeepAlive(operation);

            var client = (IAudioClient)activation.Audio;
            var format = new WaveFormat
            {
                FormatTag = 1, Channels = 2, SamplesPerSecond = SampleRate,
                AverageBytesPerSecond = SampleRate * BytesPerFrame,
                BlockAlign = BytesPerFrame, BitsPerSample = 16
            };
            IntPtr address = Marshal.AllocCoTaskMem(Marshal.SizeOf(typeof(WaveFormat)));
            try
            {
                Marshal.StructureToPtr(format, address, false);
                Capture(client, address, true);
            }
            finally { Marshal.FreeCoTaskMem(address); }
        }
    }

    private static void CaptureOutput()
    {
        var enumerator = (IDeviceEnumerator)new DeviceEnumerator();
        IDevice endpoint;
        Check(enumerator.GetDefaultAudioEndpoint(0, 0, out endpoint)); // eRender, eConsole
        Guid audioId = typeof(IAudioClient).GUID;
        object instance;
        Check(endpoint.Activate(ref audioId, 23, IntPtr.Zero, out instance)); // CLSCTX_ALL
        var client = (IAudioClient)instance;
        IntPtr format;
        Check(client.GetMixFormat(out format));
        try { Capture(client, format, false); }
        finally { Marshal.FreeCoTaskMem(format); }
    }

    private static void Capture(IAudioClient client, IntPtr address, bool process)
    {
        var format = (WaveFormat)Marshal.PtrToStructure(address, typeof(WaveFormat));
        Guid subtype = format.FormatTag == 0xfffe && format.ExtraSize >= 22
            ? (Guid)Marshal.PtrToStructure(IntPtr.Add(address, 24), typeof(Guid))
            : format.FormatTag == 3 ? FloatSubtype : format.FormatTag == 1 ? PcmSubtype : Guid.Empty;
        int sampleBytes = format.BitsPerSample / 8;
        bool floating = subtype == FloatSubtype && sampleBytes == 4;
        bool integer = subtype == PcmSubtype && sampleBytes >= 2 && sampleBytes <= 4;
        if ((!floating && !integer) || format.Channels == 0 || format.BlockAlign < format.Channels * sampleBytes
            || format.SamplesPerSecond < 8000 || format.SamplesPerSecond > 384000)
            throw new NotSupportedException("Unsupported Windows playback format.");
        bool stereoPcm = integer && sampleBytes == 2 && format.Channels == 2 && format.BlockAlign == 4;
        using (var sampleReady = new AutoResetEvent(false))
        using (var stop = new ManualResetEvent(false))
        using (Stream output = Console.OpenStandardOutput())
        {
            Check(client.Initialize(0, Loopback | (process ? EventCallback : 0), 200000, 0, address, IntPtr.Zero));
            if (process) Check(client.SetEventHandle(sampleReady.SafeWaitHandle.DangerousGetHandle()));
            Guid captureId = typeof(IAudioCaptureClient).GUID;
            object captureObject;
            Check(client.GetService(ref captureId, out captureObject));
            var capture = (IAudioCaptureClient)captureObject;
            new Thread(() => { try { Console.Read(); } finally { stop.Set(); } }) { IsBackground = true }.Start();

            Check(client.Start());
            Console.Error.WriteLine("READY " + format.SamplesPerSecond);
            try
            {
                var events = new WaitHandle[] { stop, sampleReady };
                var bytes = new byte[8192];
                var source = new byte[8192];
                while (WaitHandle.WaitAny(events, process ? 100 : 10) != 0)
                {
                    uint packet;
                    Check(capture.GetNextPacketSize(out packet));
                    while (packet != 0)
                    {
                        IntPtr data;
                        uint frames, flags;
                        ulong devicePosition, clock;
                        Check(capture.GetBuffer(out data, out frames, out flags, out devicePosition, out clock));
                        int length = checked((int)frames * BytesPerFrame);
                        try
                        {
                            if (bytes.Length < length)
                                bytes = new byte[length];
                            if ((flags & Silent) != 0)
                                Array.Clear(bytes, 0, length);
                            else if (stereoPcm)
                                Marshal.Copy(data, bytes, 0, length);
                            else
                            {
                                int sourceLength = checked((int)frames * format.BlockAlign);
                                if (source.Length < sourceLength) source = new byte[sourceLength];
                                Marshal.Copy(data, source, 0, sourceLength);
                                for (int i = 0; i < (int)frames; i++)
                                {
                                    int from = i * format.BlockAlign;
                                    short left = ReadSample(source, from, sampleBytes, floating);
                                    short right = format.Channels > 1 ? ReadSample(source, from + sampleBytes, sampleBytes, floating) : left;
                                    int to = i * BytesPerFrame;
                                    bytes[to] = (byte)left;
                                    bytes[to + 1] = (byte)(left >> 8);
                                    bytes[to + 2] = (byte)right;
                                    bytes[to + 3] = (byte)(right >> 8);
                                }
                            }
                        }
                        finally
                        {
                            Check(capture.ReleaseBuffer(frames));
                        }
                        output.Write(bytes, 0, length);
                        Check(capture.GetNextPacketSize(out packet));
                    }
                }
            }
            finally
            {
                client.Stop();
            }
        }
    }

    private static short ReadSample(byte[] data, int i, int bytes, bool floating)
    {
        if (floating)
        {
            float sample = BitConverter.ToSingle(data, i);
            if (float.IsNaN(sample)) return 0;
            return (short)(Math.Max(-1f, Math.Min(1f, sample)) * 32767f);
        }
        if (bytes == 2) return BitConverter.ToInt16(data, i);
        if (bytes == 3) return (short)(data[i + 1] | data[i + 2] << 8);
        return (short)(BitConverter.ToInt32(data, i) >> 16);
    }

    private static void Check(int result)
    {
        if (result < 0)
            Marshal.ThrowExceptionForHR(result);
    }

    [DllImport("Mmdevapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int ActivateAudioInterfaceAsync(
        string device, ref Guid iid, ref PropertyVariant activation, IActivationHandler handler,
        out IActivationOperation operation);

    [StructLayout(LayoutKind.Sequential)]
    private struct ActivationParams { public uint Type, TargetProcessId, Mode; }

    [StructLayout(LayoutKind.Sequential)]
    private struct PropertyVariant
    {
        public ushort Type, Reserved1, Reserved2, Reserved3;
        public int Size;
        public IntPtr Data;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 2)]
    private struct WaveFormat
    {
        public ushort FormatTag, Channels;
        public uint SamplesPerSecond, AverageBytesPerSecond;
        public ushort BlockAlign, BitsPerSample, ExtraSize;
    }

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    private class DeviceEnumerator { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDeviceEnumerator
    {
        [PreserveSig] int EnumAudioEndpoints(int flow, uint mask, out IntPtr devices);
        [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IDevice endpoint);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDevice
    {
        [PreserveSig] int Activate(ref Guid iid, uint context, IntPtr parameters, [MarshalAs(UnmanagedType.IUnknown)] out object client);
    }

    [ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IActivationOperation
    {
        [PreserveSig] int GetActivateResult(out int result, [MarshalAs(UnmanagedType.IUnknown)] out object activated);
    }

    [ComVisible(true), Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IActivationHandler
    {
        [PreserveSig] int ActivateCompleted(IActivationOperation operation);
    }

    [ComVisible(true), Guid("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAgileObject { }

    [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
    public sealed class ActivationHandler : IActivationHandler, IAgileObject, IDisposable
    {
        public readonly ManualResetEvent Ready = new ManualResetEvent(false);
        public int Result;
        public object Audio;

        public int ActivateCompleted(IActivationOperation operation)
        {
            try
            {
                int activationResult;
                int call = operation.GetActivateResult(out activationResult, out Audio);
                Result = call < 0 ? call : activationResult;
                return 0;
            }
            finally
            {
                Ready.Set();
            }
        }

        public void Dispose() { Ready.Dispose(); }
    }

    [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioClient
    {
        [PreserveSig] int Initialize(int shareMode, uint flags, long duration, long periodicity, IntPtr format, IntPtr session);
        [PreserveSig] int GetBufferSize(out uint frames);
        [PreserveSig] int GetStreamLatency(out long time);
        [PreserveSig] int GetCurrentPadding(out uint frames);
        [PreserveSig] int IsFormatSupported(int shareMode, IntPtr format, out IntPtr closest);
        [PreserveSig] int GetMixFormat(out IntPtr format);
        [PreserveSig] int GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
        [PreserveSig] int Start();
        [PreserveSig] int Stop();
        [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(IntPtr handle);
        [PreserveSig] int GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
    }

    [ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioCaptureClient
    {
        [PreserveSig] int GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong position, out ulong clock);
        [PreserveSig] int ReleaseBuffer(uint frames);
        [PreserveSig] int GetNextPacketSize(out uint frames);
    }
}
