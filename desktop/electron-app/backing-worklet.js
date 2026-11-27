const CAPTURE_RATE = 44100;
const CAPACITY = 16384;
const TARGET = Math.round(CAPTURE_RATE * 0.06);

class ChromeBacking extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ring = [new Float32Array(CAPACITY), new Float32Array(CAPACITY)];
    this.read = 0;
    this.write = 0;
    this.started = false;
    this.port.onmessage = ({ data }) => {
      const pcm = new DataView(data.buffer, data.byteOffset, data.byteLength);
      for (let byte = 0; byte + 3 < pcm.byteLength; byte += 4) {
        const slot = this.write++ % CAPACITY;
        this.ring[0][slot] = pcm.getInt16(byte, true) / 32768;
        this.ring[1][slot] = pcm.getInt16(byte + 2, true) / 32768;
      }
      if (this.write - this.read >= CAPACITY) this.read = this.write - TARGET;
    };
  }

  process(_inputs, [outputs]) {
    if (!outputs?.length) return true;
    const buffered = this.write - this.read;
    if (!this.started && buffered < TARGET) return true;
    this.started = true;
    const drift = Math.max(-0.006, Math.min(0.006, (buffered - TARGET) / CAPTURE_RATE));
    const step = CAPTURE_RATE / sampleRate * (1 + drift);
    for (let frame = 0; frame < outputs[0].length; frame++) {
      const first = Math.floor(this.read);
      if (first + 1 >= this.write) {
        this.started = false;
        break;
      }
      const fraction = this.read - first;
      for (let channel = 0; channel < outputs.length; channel++) {
        const ring = this.ring[channel];
        const a = ring[first % CAPACITY];
        outputs[channel][frame] = a + (ring[(first + 1) % CAPACITY] - a) * fraction;
      }
      this.read += step;
    }
    return true;
  }
}

registerProcessor('chrome-backing', ChromeBacking);
