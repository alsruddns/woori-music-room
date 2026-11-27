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
    this.port.onmessage = ({ data }) => {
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
    if (!outputs?.length) return true;
    const buffered = this.write - this.read;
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
