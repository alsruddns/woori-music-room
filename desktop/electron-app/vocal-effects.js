(() => {
  const loopbackName = /loop[\s-]*back|루프[\s-]*백|stereo[\s-]*mix|스테레오\s*믹스|what\s+(?:u|you)\s+hear|wave\s*out\s*mix/i;

  function makeHall(context) {
    const sampleRate = context.sampleRate;
    const length = Math.round(1.65 * sampleRate);
    const impulse = context.createBuffer(2, length, sampleRate);
    const lateStart = Math.round(0.027 * sampleRate);
    const attackTime = 0.018;
    const reflections = [
      [[0.016, 0.30], [0.033, 0.21], [0.047, 0.12], [0.070, 0.10]],
      [[0.021, 0.28], [0.037, 0.18], [0.056, 0.15], [0.081, 0.08]],
    ];

    for (let channel = 0; channel < impulse.numberOfChannels; channel++) {
      const response = impulse.getChannelData(channel);
      let seed = channel ? 0x6b842f93 : 0x2a5bd41f;
      let colored = 0;
      let dc = 0;
      const dcStep = 1 - Math.exp(-2 * Math.PI * 125 / sampleRate);
      for (let i = lateStart; i < length; i++) {
        const t = (i - lateStart) / sampleRate;
        const cutoff = 1000 + 5200 * Math.exp(-2.7 * t);
        const lowpassStep = 1 - Math.exp(-2 * Math.PI * cutoff / sampleRate);
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        colored += lowpassStep * (seed / 2147483648 - 1 - colored);
        dc += dcStep * (colored - dc);
        const envelope = (1 - Math.exp(-t / attackTime)) * Math.exp(-6.9 * t / 1.6);
        response[i] = (colored - dc) * envelope;
      }

      const energy = response.reduce((sum, sample) => sum + sample * sample, 0);
      const scale = 0.88 / Math.sqrt(energy);
      for (let i = lateStart; i < length; i++) response[i] *= scale;
      // Short, damped reflections before the diffuse hall tail.
      for (const [time, amplitude] of reflections[channel]) {
        const at = Math.round(time * sampleRate);
        response[at] += amplitude;
        response[at + 1] += amplitude * 0.35;
      }
    }
    return impulse;
  }

  function softPeak(context, ceiling) {
    const shaper = context.createWaveShaper();
    const curve = new Float32Array(2049);
    const knee = ceiling * 0.72;
    for (let i = 0; i < curve.length; i++) {
      const x = i / (curve.length - 1) * 2 - 1;
      const magnitude = Math.abs(x);
      const shaped = magnitude < knee
        ? magnitude
        : knee + (ceiling - knee) * Math.tanh((magnitude - knee) / (ceiling - knee));
      curve[i] = Math.sign(x) * shaped;
    }
    shaper.curve = curve;
    return shaper;
  }

  function createGraph(context) {
    const input = context.createBiquadFilter();
    input.type = 'highpass';
    input.frequency.value = 72;
    input.Q.value = 0.707;
    const meter = context.createAnalyser();
    meter.fftSize = 512;
    const dry = context.createGain();
    const delay = context.createDelay(0.5);
    delay.delayTime.value = 0.264;
    const echoDamping = context.createBiquadFilter();
    echoDamping.type = 'lowpass';
    echoDamping.frequency.value = 3600;
    echoDamping.Q.value = 0.707;
    const feedback = context.createGain();
    const echo = context.createGain();
    const hall = context.createConvolver();
    hall.normalize = false;
    hall.buffer = makeHall(context);
    const reverb = context.createGain();
    const effects = context.createGain();
    const output = context.createGain();

    input.connect(meter);
    meter.connect(dry).connect(output);
    meter.connect(delay).connect(echoDamping);
    echoDamping.connect(feedback).connect(delay);
    echoDamping.connect(echo).connect(effects);
    meter.connect(hall).connect(reverb).connect(effects);
    effects.connect(output);

    function change(param, value, smooth) {
      if (smooth) param.setTargetAtTime(value, context.currentTime, 0.02);
      else param.value = value;
    }
    function set(name, level, smooth = true) {
      const value = Number(level);
      const limit = name === 'reverb' ? 100 : 200;
      const amount = Math.min(limit, Math.max(0, Number.isFinite(value) ? value : 0)) / 100;
      if (name === 'gain') change(dry.gain, amount, smooth);
      if (name === 'echo') {
        change(echo.gain, 0.40 * amount, smooth);
        change(feedback.gain, 0.22 + 0.11 * amount, smooth);
      }
      if (name === 'reverb') change(reverb.gain, 0.90 * amount, smooth);
    }
    set('gain', 100, false);
    set('echo', 25, false);
    set('reverb', 20, false);
    return { input, meter, output, effects, set };
  }

  function connectMonitoring(context, vocal, target) {
    const full = context.createGain();
    const effects = context.createGain();
    full.gain.value = effects.gain.value = 0;
    vocal.output.connect(softPeak(context, 0.92)).connect(full).connect(target);
    vocal.effects.connect(softPeak(context, 0.92)).connect(effects).connect(target);
    return (mode, smooth = true) => {
      for (const [name, bus] of [['full', full], ['effects', effects]]) {
        const volume = Number(name === mode);
        if (smooth) bus.gain.setTargetAtTime(volume, context.currentTime, 0.02);
        else bus.gain.value = volume;
      }
    };
  }

  function connectRecordingMix(context, backing, vocal, target) {
    const backingGain = context.createGain();
    backingGain.gain.value = 0.62;
    const vocalDelay = context.createDelay(0.3);
    vocalDelay.delayTime.value = 0.06;
    const vocalGain = context.createGain();
    vocalGain.gain.value = 0.82;
    const vocalPeak = softPeak(context, 0.37);
    backing.connect(backingGain).connect(target);
    vocal.connect(vocalDelay).connect(vocalGain).connect(vocalPeak).connect(target);
    return () => {
      vocal.disconnect(vocalDelay);
      for (const node of [backingGain, vocalDelay, vocalGain, vocalPeak]) node.disconnect();
    };
  }

  window.karaokeVocal = {
    createGraph, connectMonitoring, connectRecordingMix,
    isLoopback: name => loopbackName.test(name || ''),
  };
})();
