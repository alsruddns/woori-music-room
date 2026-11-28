(() => {
  const loopbackName = /loop[\s-]*back|루프[\s-]*백|stereo[\s-]*mix|스테레오\s*믹스|what\s+(?:u|you)\s+hear|wave\s*out\s*mix/i;

  function makeAmbience(context) {
    const rate = context.sampleRate;
    const duration = 0.145;
    const impulse = context.createBuffer(2, Math.round(duration * rate), rate);
    const first = Math.round(0.007 * rate);
    const warm = 1 - Math.exp(-2 * Math.PI * 4200 / rate);
    const bass = 1 - Math.exp(-2 * Math.PI * 180 / rate);
    for (let channel = 0; channel < impulse.numberOfChannels; channel++) {
      const response = impulse.getChannelData(channel);
      let seed = channel ? 0x31e709da : 0xb8f43c25;
      let upper = 0;
      let lower = 0;
      let energy = 0;
      // Many closely spaced reflections, with no distinct tap or feedback loop.
      for (let frame = first; frame < response.length; frame++) {
        const time = (frame - first) / rate;
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        upper += warm * (seed / 2147483648 - 1 - upper);
        lower += bass * (upper - lower);
        const onset = Math.min(1, time / 0.009);
        const decay = Math.exp(-time / 0.027);
        const end = Math.min(1, (response.length - frame - 1) / (rate * 0.022));
        const value = (upper - lower) * onset * decay * end;
        response[frame] = value;
        energy += value * value;
      }
      const level = 1 / Math.sqrt(energy);
      for (let frame = first; frame < response.length; frame++) response[frame] *= level;
    }
    return impulse;
  }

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
    const room = context.createConvolver();
    room.normalize = false;
    room.buffer = makeAmbience(context);
    const echo = context.createGain();
    const hall = context.createConvolver();
    hall.normalize = false;
    const reverb = context.createGain();
    const effects = context.createGain();
    const output = context.createGain();

    input.connect(meter);
    meter.connect(dry).connect(output);
    room.connect(echo).connect(effects);
    hall.connect(reverb).connect(effects);
    effects.connect(output);
    let roomActive = false;
    let hallActive = false;

    function connectInput(node, active, enabled) {
      if (enabled && !active) meter.connect(node);
      if (!enabled && active) meter.disconnect(node);
      return enabled;
    }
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
        roomActive = connectInput(room, roomActive, amount > 0);
        change(echo.gain, 0.42 * amount, smooth);
      }
      if (name === 'reverb') {
        if (amount > 0 && !hall.buffer) hall.buffer = makeHall(context);
        hallActive = connectInput(hall, hallActive, amount > 0);
        change(reverb.gain, 0.90 * amount, smooth);
      }
    }
    set('gain', 100, false);
    set('echo', 5, false);
    set('reverb', 0, false);
    return { input, meter, dry, output, effects, echo, set };
  }

  function connectMonitoring(context, vocal, target) {
    const dry = context.createGain();
    const effects = context.createGain();
    const echoPresence = context.createGain();
    const meter = context.createAnalyser();
    const output = softPeak(context, 0.92);
    meter.fftSize = 2048;
    echoPresence.gain.value = 0.75;
    dry.gain.value = effects.gain.value = 0;
    vocal.dry.connect(dry).connect(output);
    vocal.effects.connect(effects);
    vocal.echo.connect(echoPresence).connect(effects);
    effects.connect(meter).connect(output);
    output.connect(target);
    return {
      meter,
      set(mode, smooth = true) {
        for (const [bus, enabled] of [[dry, mode === 'full'], [effects, mode !== 'off']]) {
          if (smooth) bus.gain.setTargetAtTime(Number(enabled), context.currentTime, 0.02);
          else bus.gain.value = Number(enabled);
        }
      },
    };
  }

  function connectRecordingMix(context, backing, vocal, target, timingMs = 0) {
    const backingGain = context.createGain();
    backingGain.gain.value = 0.62;
    const offset = Math.max(-500, Math.min(500, Number(timingMs) || 0)) / 1000;
    const backingDelay = vocal && offset > 0 ? context.createDelay(0.5) : null;
    backing.connect(backingGain);
    if (backingDelay) {
      backingDelay.delayTime.value = offset;
      backingGain.connect(backingDelay).connect(target);
    } else backingGain.connect(target);
    if (!vocal) return () => backingGain.disconnect();
    const vocalGain = context.createGain();
    vocalGain.gain.value = 0.82;
    const vocalPeak = softPeak(context, 0.37);
    const vocalDelay = offset < 0 ? context.createDelay(0.5) : null;
    if (vocalDelay) {
      vocalDelay.delayTime.value = -offset;
      vocal.connect(vocalDelay).connect(vocalGain);
    } else vocal.connect(vocalGain);
    vocalGain.connect(vocalPeak).connect(target);
    return () => {
      vocal.disconnect(vocalDelay || vocalGain);
      for (const node of [backingGain, backingDelay, vocalDelay, vocalGain, vocalPeak]) node?.disconnect();
    };
  }

  function recordingVoice(vocal, captureMode, monitorMode, sameOutput) {
    if (captureMode !== 'output' || !sameOutput || monitorMode === 'off') return vocal.output;
    return monitorMode === 'effects' ? vocal.dry : null;
  }

  window.karaokeVocal = {
    createGraph, connectMonitoring, connectRecordingMix, recordingVoice,
    isLoopback: name => loopbackName.test(name || ''),
  };
})();
