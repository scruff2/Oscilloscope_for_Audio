// Runs on the audio thread: gathers the four mono inputs (A raw, A corrected,
// B raw, B corrected) sample-for-sample and sends them to the page in blocks.
const BLOCK = 1024;

class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.reset();
  }
  reset() {
    this.fill = 0;
    this.buf = Array.from({ length: 4 }, () => new Float32Array(BLOCK));
  }
  process(inputs) {
    const n = 128;
    for (let s = 0; s < 4; s++) {
      const x = inputs[s][0];
      if (x) this.buf[s].set(x, this.fill);   // otherwise the block stays zero
    }
    this.fill += n;
    if (this.fill >= BLOCK) {
      this.port.postMessage(this.buf, this.buf.map(b => b.buffer));
      this.reset();
    }
    return true;
  }
}
registerProcessor('capture', Capture);
