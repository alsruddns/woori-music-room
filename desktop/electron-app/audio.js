(() => {
  const $ = id => document.getElementById(id);
  const { createGraph, connectMonitoring, connectRecordingMix, recordingVoice, isLoopback } = window.karaokeVocal;
  const controls = ['gain', 'echo', 'reverb'];
  let context, stream, source, vocal, monitor, modulePromise, meterTimer;

  function monitorMode() {
    if ($('monitorEffects').checked) return 'effects';
    return $('monitor').checked ? 'full' : 'off';
  }

  function buildGraph() {
    if (context) return;
    context = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
    vocal = createGraph(context);
    monitor = connectMonitoring(context, vocal, context.destination);
    for (const name of controls) vocal.set(name, $(name).value, false);
    monitor.set(monitorMode(), false);
    context.addEventListener('statechange', updateMonitoringStatus);
  }

  function stopMeter() {
    clearInterval(meterTimer);
    $('micLevel').value = 0;
    $('effectLevel').value = 0;
  }

  function readLevel(analyser, samples) {
    analyser.getFloatTimeDomainData(samples);
    const rms = Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
    return Math.min(1, Math.max(0, 1 + Math.log10(rms || 1e-6) / 3));
  }

  function startMeter() {
    stopMeter();
    const samples = new Float32Array(vocal.meter.fftSize);
    const effectSamples = new Float32Array(monitor.meter.fftSize);
    meterTimer = setInterval(() => {
      $('micLevel').value = readLevel(vocal.meter, samples);
      $('effectLevel').value = readLevel(monitor.meter, effectSamples);
    }, 80);
  }

  function updateMonitoringStatus() {
    const mode = monitorMode();
    let message = '앱의 헤드폰 모니터링이 꺼져 있습니다.';
    if (mode !== 'off') {
      if (!hasMic()) message = '마이크를 연결해 주세요.';
      else if (context?.state !== 'running') message = '모니터링이 중지됐습니다. 옵션을 다시 켜 주세요.';
      else message = mode === 'effects' ? '헤드폰에 에코·리버브를 보내고 있습니다.' : '헤드폰에 목소리와 효과를 보내고 있습니다.';
    }
    $('monitorStatus').textContent = message;
  }

  async function applyOutput() {
    const device = $('outputSelect').value;
    if ((context.sinkId || '') === device) return;
    if (!context.setSinkId) throw new Error('Windows 기본 출력을 사용해 주세요.');
    await context.setSinkId(device);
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
        updateMonitoringStatus();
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
      try {
        await applyOutput();
        updateMonitoringStatus();
      } catch {
        $('monitorStatus').textContent = '헤드폰 출력을 열지 못했습니다. Scarlett Solo 또는 Windows 기본 출력을 선택해 주세요.';
      }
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

  async function monitorUsesDefaultOutput() {
    const sink = context.sinkId;
    if (!sink || sink === 'default') return true;
    const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    const active = devices.find(device => device.kind === 'audiooutput' && device.deviceId === sink);
    const system = devices.find(device => device.kind === 'audiooutput' && device.deviceId === 'default');
    return Boolean(active?.label && system?.label.replace(/^.*?\s[-–—]\s/, '') === active.label);
  }

  async function createRecordingMix(config, timingMs) {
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
      processorOptions: { sampleRate: config.sampleRate },
    });
    const writer = new AudioWorkletNode(context, 'wav-recorder', {
      numberOfOutputs: 0, channelCount: 2, channelCountMode: 'explicit',
    });
    const compatibility = config.mode === 'output';
    const sameOutput = compatibility && await monitorUsesDefaultOutput();
    const voice = recordingVoice(vocal, config.mode, monitorMode(), sameOutput);
    const disconnect = connectRecordingMix(context, backing, voice, writer, timingMs);
    // A recording-only sink stays off the speakers. Chromium pulls it
    // separately so silence at the headphones doesn't throttle recording.
    // The Windows 10 recording may already include the monitored signal.
    // Keep its routing stable until the user stops recording.
    const locked = compatibility ? ['monitor', 'monitorEffects', 'outputSelect'] : [];
    for (const name of locked) $(name).disabled = true;

    const capture = window.woori.recordings;
    let closed = false;
    let stopTimer;
    let endTimer;
    backing.port.onmessage = async ({ data }) => {
      if (data === 'stopped') {
        clearTimeout(stopTimer);
        backing.port.close();
        return;
      }
      if (data !== 'pull' || closed) return;
      let bytes = null;
      try {
        const response = await capture.read(config.session);
        if (response.ok && response.value instanceof Uint8Array) bytes = response.value;
      } catch {}
      if (closed) return;
      if (bytes) backing.port.postMessage(bytes, [bytes.buffer]);
      else backing.port.postMessage(null);
    };

    return {
      timingAvailable: Boolean(voice),
      start(onChunk, onStopped) {
        let ended = false;
        const finish = note => {
          if (closed || ended) return;
          ended = true;
          clearTimeout(endTimer);
          onStopped(note);
        };
        writer.port.onmessage = ({ data }) => {
          if (data === 'stopped') finish('');
          else if (data === 'overrun') finish('저장 장치 응답이 느려 녹음한 구간만 저장했습니다.');
          else if (!closed && !ended && data instanceof Uint8Array) onChunk(data);
        };
        writer.addEventListener('processorerror', () => finish('오디오 처리 오류 전에 녹음한 구간만 저장했습니다.'), { once: true });
        writer.port.postMessage('start');
        return () => {
          if (closed || ended || endTimer) return;
          writer.port.postMessage('stop');
          endTimer = setTimeout(() => finish('오디오 응답이 끊겨 녹음한 구간만 저장했습니다.'), 2500);
        };
      },
      acknowledge() {
        if (!closed) writer.port.postMessage('ack');
      },
      close() {
        if (closed) return;
        closed = true;
        clearTimeout(endTimer);
        void capture.stopCapture(config.session).catch(() => {});
        backing.port.postMessage('stop');
        stopTimer = setTimeout(() => backing.port.close(), 1000);
        disconnect();
        backing.disconnect();
        writer.port.postMessage('stop');
        writer.port.close();
        writer.disconnect();
        for (const name of locked) $(name).disabled = false;
      },
    };
  }

  $('connect').addEventListener('click', connect);
  $('micSelect').addEventListener('change', () => { if (hasMic()) connect(); });
  for (const [active, other] of [['monitor', 'monitorEffects'], ['monitorEffects', 'monitor']]) {
    $(active).addEventListener('change', async () => {
      if ($(active).checked) $(other).checked = false;
      monitor?.set(monitorMode());
      if ($(active).checked && !hasMic() && !$('connect').disabled) {
        $('monitorStatus').textContent = '마이크를 연결하고 있습니다.';
        if (!await connect()) updateMonitoringStatus();
        return;
      }
      if ($(active).checked && context) {
        try { await context.resume(); await applyOutput(); }
        catch {
          $('monitorStatus').textContent = '헤드폰 출력을 열지 못했습니다. 출력 장치를 다시 선택해 주세요.';
          return;
        }
      }
      updateMonitoringStatus();
    });
  }
  $('outputSelect').addEventListener('change', async () => {
    buildGraph();
    try {
      await applyOutput();
      updateMonitoringStatus();
    } catch {
      $('monitorStatus').textContent = '헤드폰 출력을 열지 못했습니다. Scarlett Solo 또는 Windows 기본 출력을 선택해 주세요.';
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
  window.karaokeAudio = { hasMic, connect, createRecordingMix, recordingRate: () => context?.sampleRate };
})();
