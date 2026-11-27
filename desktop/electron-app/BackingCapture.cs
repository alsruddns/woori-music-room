using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

// Windows application loopback: capture this karaoke session's Chrome process tree.
public static class BackingCapture
{
    private const int SampleRate = 44100;
    private const int BytesPerFrame = 4;
    private const uint Loopback = 0x00020000;
    private const uint EventCallback = 0x00040000;
    private const uint Silent = 0x2;

    [MTAThread]
    private static int Main(string[] args)
    {
        uint pid;
        if (args.Length != 1 || !uint.TryParse(args[0], out pid) || pid == 0)
            return 2;

        try
        {
            Capture(pid);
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

    private static void Capture(uint pid)
    {
        using (var activation = new ActivationHandler())
        using (var sampleReady = new AutoResetEvent(false))
        using (var stop = new ManualResetEvent(false))
        using (Stream output = Console.OpenStandardOutput())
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
            Check(client.Initialize(0, Loopback | EventCallback, 200000, 0, ref format, IntPtr.Zero));
            Check(client.SetEventHandle(sampleReady.SafeWaitHandle.DangerousGetHandle()));
            Guid captureId = typeof(IAudioCaptureClient).GUID;
            object captureObject;
            Check(client.GetService(ref captureId, out captureObject));
            var capture = (IAudioCaptureClient)captureObject;
            new Thread(() => { try { Console.Read(); } finally { stop.Set(); } }) { IsBackground = true }.Start();

            Check(client.Start());
            Console.Error.WriteLine("READY");
            try
            {
                var events = new WaitHandle[] { stop, sampleReady };
                var bytes = new byte[8192];
                while (WaitHandle.WaitAny(events, 100) != 0)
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
                            else
                                Marshal.Copy(data, bytes, 0, length);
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
        [PreserveSig] int Initialize(int shareMode, uint flags, long duration, long periodicity, ref WaveFormat format, IntPtr session);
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
