(() => {
  const $ = id => document.getElementById(id);
  let context, stream, source, inputGain, vocalBus, monitorGain, echoWet, reverbWet, modulePromise;

  function buildGraph() {
    if (context) return;
    context = new AudioContext({ latencyHint: 'interactive' });
    inputGain = context.createGain();
    vocalBus = context.createGain();
    monitorGain = context.createGain();
    const delay = context.createDelay(1);
    const feedback = context.createGain();
    echoWet = context.createGain();
    const convolver = context.createConvolver();
    reverbWet = context.createGain();

    delay.delayTime.value = 0.27;
    feedback.gain.value = 0.27;
    delay.connect(feedback).connect(delay);
    const length = Math.floor(context.sampleRate * 1.55);
    const impulse = context.createBuffer(2, length, context.sampleRate);
    for (let channel = 0; channel < impulse.numberOfChannels; channel++) {
      const samples = impulse.getChannelData(channel);
      for (let i = 0; i < length; i++) {
        samples[i] = (Math.random() * 2 - 1) * (1 - i / length) ** 2.9;
      }
    }
    convolver.buffer = impulse;
    inputGain.connect(vocalBus);
    inputGain.connect(delay).connect(echoWet).connect(vocalBus);
    inputGain.connect(convolver).connect(reverbWet).connect(vocalBus);
    vocalBus.connect(monitorGain).connect(context.destination);

    inputGain.gain.value = Number($('gain').value);
    echoWet.gain.value = Number($('echo').value);
    reverbWet.gain.value = Number($('reverb').value);
    monitorGain.gain.value = $('monitor').checked ? 1 : 0;
  }

  async function refreshDevices() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    function fill(id, type, defaultLabel, label) {
      const list = $(id);
      const selected = list.value;
      list.replaceChildren(new Option(defaultLabel, ''));
      for (const device of devices.filter(({ kind }) => kind === type)) {
        list.add(new Option(device.label || `${label} ${list.length}`, device.deviceId));
      }
      if ([...list.options].some(option => option.value === selected)) list.value = selected;
    }
    fill('micSelect', 'audioinput', '마이크 선택', '마이크');
    fill('outputSelect', 'audiooutput', 'Windows 기본 출력', '출력');
  }

  async function connect() {
    $('connect').disabled = true;
    try {
      buildGraph();
      await context.resume();
      const id = $('micSelect').value;
      const selected = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: id ? { exact: id } : undefined,
          echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        },
      });
      source?.disconnect();
      stream?.getTracks().forEach(track => track.stop());
      stream = selected;
      const track = stream.getAudioTracks()[0];
      track.addEventListener('ended', () => {
        if (stream !== selected) return;
        $('permission').textContent = '마이크 연결이 끊겼습니다.';
        $('stateText').textContent = '마이크 연결 대기';
        $('dot').classList.remove('on');
        document.dispatchEvent(new Event('mic-lost'));
      }, { once: true });
      source = context.createMediaStreamSource(stream);
      source.connect(inputGain);
      await refreshDevices().catch(() => {});
      $('connect').textContent = '다시 연결';
      $('permission').textContent = '마이크 연결됨';
      $('stateText').textContent = '마이크 효과 준비됨';
      $('dot').classList.add('on');
      document.dispatchEvent(new Event('mic-ready'));
      return true;
    } catch (error) {
      $('permission').textContent = error.name === 'NotAllowedError'
        ? 'Windows에서 마이크 접근을 허용해 주세요.' : '마이크 연결에 실패했습니다.';
      return false;
    } finally {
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
    const backingGain = context.createGain();
    backingGain.gain.value = 0.68;
    const vocalDelay = context.createDelay(0.3);
    vocalDelay.delayTime.value = 0.06;
    const vocalGain = context.createGain();
    vocalGain.gain.value = 0.82;
    const limiter = context.createDynamicsCompressor();
    limiter.threshold.value = -6;
    limiter.knee.value = 6;
    limiter.ratio.value = 12;
    const output = context.createMediaStreamDestination();
    backing.connect(backingGain).connect(limiter);
    vocalBus.connect(vocalDelay).connect(vocalGain).connect(limiter);
    limiter.connect(output);

    return {
      stream: output.stream,
      write: bytes => backing.port.postMessage(bytes, [bytes.buffer]),
      close() {
        vocalBus.disconnect(vocalDelay);
        backing.port.close();
        for (const node of [backing, backingGain, vocalDelay, vocalGain, limiter]) node.disconnect();
        for (const track of output.stream.getTracks()) track.stop();
      },
    };
  }

  $('connect').addEventListener('click', connect);
  $('micSelect').addEventListener('change', () => { if (hasMic()) connect(); });
  $('monitor').addEventListener('change', () => {
    if (context) monitorGain.gain.setTargetAtTime($('monitor').checked ? 1 : 0, context.currentTime, 0.02);
  });
  $('outputSelect').addEventListener('change', async () => {
    buildGraph();
    try {
      await context.setSinkId($('outputSelect').value || '');
    } catch {
      $('permission').textContent = '마이크 출력 변경에 실패했습니다.';
    }
  });

  for (const [name, maximum, getNode] of [
    ['gain', 1, () => inputGain], ['echo', 0.7, () => echoWet], ['reverb', 0.6, () => reverbWet],
  ]) {
    $(name).addEventListener('input', event => {
      const value = Number(event.target.value);
      if (context) getNode().gain.setTargetAtTime(value, context.currentTime, 0.02);
      $(`${name}Value`).value = `${Math.round(value * 100 / maximum)}%`;
    });
  }
  navigator.mediaDevices.addEventListener('devicechange', () => refreshDevices().catch(() => {}));
  refreshDevices().catch(() => {});
  window.karaokeAudio = { hasMic, connect, createRecordingMix };
})();
