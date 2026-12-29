// Finds how late channel B is compared with channel A, from one clap that both
// microphones hear. No DOM or audio APIs, so Node can test it.
(function (root) {
  'use strict';
  const { findDelay } = typeof module !== 'undefined' ? require('./dsp.js') : root.DSP;

  const SETTLE = 0.7;        // s: skips the mouse click and measures the background
  const LISTEN = 10;         // s: how long to wait for the clap
  const BEFORE = 0.6;        // s kept before the first sound
  const AFTER = 0.8;         // s kept after it, so the later microphone hears it too
  const MAX_DELAY = 0.5;     // s
  const LOUDER = 5;          // the clap must peak this many times above the background
  const MIN_CONFIDENCE = 0.12;

  class ClapAligner {
    // onDone receives { delay } in samples, or { error }.
    constructor(fs, onDone) {
      this.fs = fs; this.onDone = onDone;
      this.a = new Float32Array(Math.ceil((SETTLE + LISTEN + AFTER + 1) * fs));
      this.b = new Float32Array(this.a.length);
      this.n = 0; this.peaks = []; this.limit = null; this.onset = -1;
    }

    push(a, b) {
      if (!this.onDone || this.n + a.length > this.a.length) return;
      this.a.set(a, this.n); this.b.set(b, this.n);
      const loud = [a, b].map(x => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0));
      const start = this.n;
      this.n += a.length;
      if (start < SETTLE * this.fs) { this.peaks.push(loud); return; }
      if (!this.limit) this.limit = [0, 1].map(c => {
        const sorted = this.peaks.map(p => p[c]).sort((x, y) => x - y);
        return Math.max(0.002, LOUDER * sorted[sorted.length >> 1]);
      });
      if (this.onset < 0) {
        if (loud.some((v, c) => v > this.limit[c])) this.onset = start;
        else if (this.n > (SETTLE + LISTEN) * this.fs) this._finish({ error: 'No clap was heard. Try again, closer to the microphones.' });
      } else if (this.n >= this.onset + AFTER * this.fs) this._measure();
    }

    _measure() {
      const from = Math.max(0, Math.round(this.onset - BEFORE * this.fs));
      const a = this.a.subarray(from, this.n), b = this.b.subarray(from, this.n);
      const heard = [a, b].map((x, c) => x.some(v => Math.abs(v) > this.limit[c]));
      if (!heard[0] || !heard[1])
        return this._finish({ error: `Only channel ${heard[0] ? 'A' : 'B'} heard that clearly. Put the microphones side by side and try again.` });
      const { delay, confidence } = findDelay(a, b, this.fs, Math.round(MAX_DELAY * this.fs));
      this._finish(confidence < MIN_CONFIDENCE
        ? { error: 'The two microphones heard different sounds. Try again somewhere quieter.', confidence }
        : { delay, confidence });
    }

    _finish(result) { const done = this.onDone; this.onDone = null; done(result); }
    cancel() { this.onDone = null; }
  }

  if (typeof module !== 'undefined') module.exports = { ClapAligner }; else root.ClapAligner = ClapAligner;
})(globalThis);
