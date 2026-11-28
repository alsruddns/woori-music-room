// PCM is stereo Int16, four bytes per frame. The newest audio wins if rendering stalls.
function createPcmBuffer(sampleRate) {
  const buffer = Buffer.alloc(Math.ceil(sampleRate * 0.4) * 4);
  const batch = Math.ceil(sampleRate * 0.06) * 4;
  let read = 0;
  let length = 0;

  return {
    push(chunk) {
      if (chunk.length > buffer.length) chunk = chunk.subarray(chunk.length - buffer.length);
      const overflow = Math.max(0, length + chunk.length - buffer.length);
      read = (read + overflow) % buffer.length;
      length -= overflow;
      const at = (read + length) % buffer.length;
      const first = Math.min(chunk.length, buffer.length - at);
      chunk.copy(buffer, at, 0, first);
      if (first < chunk.length) chunk.copy(buffer, 0, first);
      length += chunk.length;
    },
    pull() {
      const size = Math.min(length, batch);
      if (!size) return null;
      const result = new Uint8Array(size);
      const first = Math.min(size, buffer.length - read);
      buffer.copy(result, 0, read, read + first);
      if (first < size) buffer.copy(result, first, 0, size - first);
      read = (read + size) % buffer.length;
      length -= size;
      return result;
    },
  };
}

module.exports = { createPcmBuffer };
