class ChromeBacking extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.captureRate = options.processorOptions.sampleRate;
    this.target = Math.round(this.captureRate * 0.06);
    this.capacity = Math.max(4096, Math.ceil(this.captureRate * 0.5));
    this.ring = [new Float32Array(this.capacity), new Float32Array(this.capacity)];
    this.read = 0;
    this.write = 0;
    this.started = false;
    this.active = true;
    this.requestPending = false;
    this.nextPull = 0;
    this.port.onmessage = ({ data }) => {
      if (data === 'stop') {
        this.active = false;
        this.ring = null;
        this.port.onmessage = null;
        this.port.postMessage('stopped');
        return;
      }
      this.requestPending = false;
      if (!data) return;
      const pcm = new DataView(data.buffer, data.byteOffset, data.byteLength);
      for (let byte = 0; byte + 3 < pcm.byteLength; byte += 4) {
        const slot = this.write++ % this.capacity;
        this.ring[0][slot] = pcm.getInt16(byte, true) / 32768;
        this.ring[1][slot] = pcm.getInt16(byte + 2, true) / 32768;
      }
      if (this.write - this.read >= this.capacity) this.read = this.write - this.target;
    };
  }

  process(_inputs, [outputs]) {
    if (!this.active) return false;
    if (!outputs?.length) return true;
    const buffered = this.write - this.read;
    if (!this.requestPending && buffered < this.target * 2 && currentFrame >= this.nextPull) {
      this.nextPull = currentFrame + Math.round(sampleRate * 0.03);
      this.requestPending = true;
      this.port.postMessage('pull');
    }
    if (!this.started && buffered < this.target) return true;
    this.started = true;
    const drift = Math.max(-0.006, Math.min(0.006, (buffered - this.target) / this.captureRate));
    const step = this.captureRate / sampleRate * (1 + drift);
    for (let frame = 0; frame < outputs[0].length; frame++) {
      const first = Math.floor(this.read);
      if (first + 1 >= this.write) {
        this.started = false;
        break;
      }
      const fraction = this.read - first;
      for (let channel = 0; channel < outputs.length; channel++) {
        const ring = this.ring[channel];
        const a = ring[first % this.capacity];
        outputs[channel][frame] = a + (ring[(first + 1) % this.capacity] - a) * fraction;
      }
      this.read += step;
    }
    return true;
  }
}

registerProcessor('chrome-backing', ChromeBacking);

class WavRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = Math.round(sampleRate * 0.2) * 6;
    this.bytes = new Uint8Array(this.capacity);
    this.used = 0;
    this.inFlight = 0;
    this.recording = false;
    this.closed = false;
    this.port.onmessage = ({ data }) => {
      if (data === 'start' && !this.closed) this.recording = true;
      if (data === 'ack' && this.inFlight) this.inFlight--;
      if (data === 'stop') this.close();
    };
  }

  flush() {
    if (!this.used) return true;
    if (this.inFlight >= 6) return false;
    const frame = this.used === this.capacity ? this.bytes : this.bytes.slice(0, this.used);
    this.port.postMessage(frame, [frame.buffer]);
    this.inFlight++;
    this.used = 0;
    this.bytes = new Uint8Array(this.capacity);
    return true;
  }

  close() {
    if (this.closed) return;
    const saved = this.flush();
    this.closed = true;
    this.recording = false;
    this.bytes = null;
    this.port.onmessage = null;
    this.port.postMessage(saved ? 'stopped' : 'overrun');
  }

  write(sample) {
    const clamped = Math.max(-1, Math.min(1, sample));
    const signed = Math.round(clamped * (clamped < 0 ? 8388608 : 8388607));
    this.bytes[this.used++] = signed & 255;
    this.bytes[this.used++] = (signed >> 8) & 255;
    this.bytes[this.used++] = (signed >> 16) & 255;
  }

  process([input]) {
    if (this.closed) return false;
    if (!this.recording) return true;
    const left = input?.[0];
    const right = input?.[1] || left;
    const frames = left?.length ?? 128;
    for (let i = 0; i < frames; i++) {
      this.write(left?.[i] || 0);
      this.write(right?.[i] || 0);
      if (this.used === this.capacity && !this.flush()) {
        this.close();
        return false;
      }
    }
    return true;
  }
}

registerProcessor('wav-recorder', WavRecorder);
