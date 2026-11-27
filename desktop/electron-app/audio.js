(() => {
  const $ = id => document.getElementById(id);
  const { createGraph, connectMonitoring, connectRecordingMix, isLoopback } = window.karaokeVocal;
  const controls = ['gain', 'echo', 'reverb'];
  let context, stream, source, vocal, setMonitor, modulePromise, meterTimer;

  function monitorMode() {
    if ($('monitorEffects').checked) return 'effects';
    return $('monitor').checked ? 'full' : 'off';
  }

  function buildGraph() {
    if (context) return;
    context = new AudioContext({ latencyHint: 'interactive' });
    vocal = createGraph(context);
    setMonitor = connectMonitoring(context, vocal, context.destination);
    for (const name of controls) vocal.set(name, $(name).value, false);
    setMonitor(monitorMode(), false);
  }

  function stopMeter() {
    clearInterval(meterTimer);
    $('micLevel').value = 0;
  }

  function startMeter() {
    stopMeter();
    const samples = new Float32Array(vocal.meter.fftSize);
    meterTimer = setInterval(() => {
      vocal.meter.getFloatTimeDomainData(samples);
      const rms = Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
      $('micLevel').value = Math.min(1, Math.max(0, 1 + Math.log10(rms || 1e-6) / 3));
    }, 80);
  }

  function preferredMic(devices) {
    return devices.find(device => device.kind === 'audioinput'
      && !['default', 'communications', ''].includes(device.deviceId)
      && /scarlett|focusrite/i.test(device.label) && !isLoopback(device.label));
  }

  async function refreshDevices() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    function fill(id, type, defaultLabel, label) {
      const list = $(id);
      const selected = list.value;
      list.replaceChildren(new Option(defaultLabel, ''));
      for (const device of devices.filter(({ kind, label }) => kind === type && (type !== 'audioinput' || !isLoopback(label)))) {
        list.add(new Option(device.label || `${label} ${list.length}`, device.deviceId));
      }
      if ([...list.options].some(option => option.value === selected)) list.value = selected;
    }
    fill('micSelect', 'audioinput', '자동 선택 · Scarlett 우선', '마이크');
    fill('outputSelect', 'audiooutput', 'Windows 기본 출력', '출력');
  }

  async function connect() {
    if ($('connect').disabled) return false;
    $('connect').disabled = true;
    let selected;
    try {
      buildGraph();
      await context.resume();
      const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
      const id = $('micSelect').value || preferredMic(devices)?.deviceId;
      const getInput = deviceId => navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: deviceId ? { exact: deviceId } : undefined,
          echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        },
      });
      selected = await getInput(id);
      if (!id) {
        const inputs = await navigator.mediaDevices.enumerateDevices().catch(() => []);
        const focusrite = preferredMic(inputs);
        if (focusrite && selected.getAudioTracks()[0]?.getSettings().deviceId !== focusrite.deviceId) {
          selected.getTracks().forEach(track => track.stop());
          selected = await getInput(focusrite.deviceId);
        }
      }
      const track = selected.getAudioTracks()[0];
      if (!track || isLoopback(track.label)) {
        $('permission').textContent = '반주가 다시 들어오는 입력입니다. 실제 마이크(Analogue 1 + 2)를 선택해 주세요.';
        return false;
      }
      const connected = selected;
      source?.disconnect();
      stream?.getTracks().forEach(track => track.stop());
      stream = connected;
      selected = null;
      track.addEventListener('ended', () => {
        if (stream !== connected) return;
        stopMeter();
        $('permission').textContent = '마이크 연결이 끊겼습니다.';
        $('stateText').textContent = '마이크 연결 대기';
        $('dot').classList.remove('on');
        document.dispatchEvent(new Event('mic-lost'));
      }, { once: true });
      source = context.createMediaStreamSource(stream);
      source.connect(vocal.input);
      startMeter();
      await refreshDevices().catch(() => {});
      $('connect').textContent = '다시 연결';
      $('permission').textContent = track.label ? `입력 · ${track.label}` : '마이크 연결됨';
      $('stateText').textContent = '마이크 효과 준비됨';
      $('dot').classList.add('on');
      document.dispatchEvent(new Event('mic-ready'));
      return true;
    } catch (error) {
      $('permission').textContent = error.name === 'NotAllowedError'
        ? 'Windows에서 마이크 접근을 허용해 주세요.' : '마이크 연결에 실패했습니다.';
      return false;
    } finally {
      selected?.getTracks().forEach(track => track.stop());
      $('connect').disabled = false;
    }
  }

  const hasMic = () => Boolean(stream?.getAudioTracks().some(track => track.readyState === 'live'));

  async function createRecordingMix() {
    if (!hasMic()) throw new Error('마이크를 먼저 연결해 주세요.');
    await context.resume();
    try {
      modulePromise ||= context.audioWorklet.addModule('/backing-worklet.js');
      await modulePromise;
    } catch (error) {
      modulePromise = null;
      throw error;
    }
    const backing = new AudioWorkletNode(context, 'chrome-backing', {
      numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
    });
    const output = context.createMediaStreamDestination();
    const disconnect = connectRecordingMix(context, backing, vocal.output, output);

    return {
      stream: output.stream,
      write: bytes => backing.port.postMessage(bytes, [bytes.buffer]),
      close() {
        disconnect();
        backing.port.close();
        backing.disconnect();
        for (const track of output.stream.getTracks()) track.stop();
      },
    };
  }

  $('connect').addEventListener('click', connect);
  $('micSelect').addEventListener('change', () => { if (hasMic()) connect(); });
  for (const [active, other] of [['monitor', 'monitorEffects'], ['monitorEffects', 'monitor']]) {
    $(active).addEventListener('change', () => {
      if ($(active).checked) $(other).checked = false;
      setMonitor?.(monitorMode());
    });
  }
  $('outputSelect').addEventListener('change', async () => {
    buildGraph();
    try {
      await context.setSinkId($('outputSelect').value || '');
    } catch {
      $('permission').textContent = '마이크 출력 변경에 실패했습니다.';
    }
  });

  for (const name of controls) {
    $(name).addEventListener('input', event => {
      const value = Number(event.target.value);
      vocal?.set(name, value);
      $(`${name}Value`).value = `${value}%`;
    });
  }
  navigator.mediaDevices.addEventListener('devicechange', () => refreshDevices().catch(() => {}));
  refreshDevices().catch(() => {});
  window.karaokeAudio = { hasMic, connect, createRecordingMix };
})();
