// Sample memory and trigger logic. No DOM or audio APIs, so Node can test it.
(function (root) {
  'use strict';
  const { interpolate } = typeof module !== 'undefined' ? require('./dsp.js') : root.DSP;

  const MARGIN = 16;           // extra samples the interpolator needs after a window
  const SIGNALS = 4;           // A raw, A corrected, B raw, B corrected

  class Acquisition {
    constructor(fs, bits) {
      this.fs = fs;
      this.size = 1 << (bits || 21);          // 2^21 samples = 43 s at 48 kHz
      this.mask = this.size - 1;
      this.rings = Array.from({ length: SIGNALS }, () => new Float32Array(this.size));
      this.total = 0;                         // samples received so far
      this.start = 0;                         // oldest sample that is still valid
      this.running = true;
      this.record = null;                     // what is on screen
      this.cfg = { signal: 0, level: 0, slope: 1, mode: 'auto', pre: 0, post: 0, hysteresis: 0, roll: false, offset: 0, tail: 0 };
      this.onStop = null;
      this.onSweep = null;                    // called with the record of every triggered sweep
      this.stopAt = null;                     // set once Single has triggered
      this._rearm(0);
      this.lastCapture = 0;
    }

    _rearm(from) { this.scan = from; this.armed = false; this.pending = null; }

    // pre/post: samples needed before/after the trigger to fill the screen.
    // tail: how long Single keeps recording after its trigger, for the spectrum.
    // offset: how many samples late the trigger channel is, if it was aligned.
    configure(cfg) {
      const old = this.cfg;
      this.cfg = { ...old, ...cfg };
      if (this.cfg.mode !== 'single') this.stopAt = null;
      if (['signal', 'level', 'slope', 'mode', 'hysteresis', 'roll', 'offset'].some(k => old[k] !== this.cfg[k]))
        this._rearm(this.total);
    }

    run() {
      this.running = true;
      this.stopAt = null;
      this.start = this.total;                // there is a time gap, so older data is unusable
      this.record = null;
      this.lastCapture = this.total;
      this._rearm(this.total);
    }

    stop() {
      if (!this.running) return;
      this.running = false;
      if (!this.record && this.total > this.start) this._show('auto', this.total - this.cfg.post - MARGIN);
    }

    push(chunks) {
      if (!this.running) return;
      const n = chunks[0].length;
      for (let s = 0; s < SIGNALS; s++) {
        const ring = this.rings[s], src = chunks[s];
        for (let i = 0; i < n; i++) ring[(this.total + i) & this.mask] = src[i];
      }
      this.total += n;
      this.start = Math.max(this.start, this.total - this.size);
      if (this.stopAt === null) this._process();
      if (this.stopAt !== null && this.total >= this.stopAt) {
        this.running = false;
        if (this.onStop) this.onStop();
      }
    }

    _show(kind, trigger) { this.record = { kind, trigger, copy: null }; }

    _process() {
      const c = this.cfg, needed = c.post + MARGIN;
      if (c.roll) {
        this._show('roll', this.total - needed);
        this.lastCapture = this.total;
        return;
      }
      for (;;) {
        if (this.pending === null) this.pending = this._findCrossing();
        if (this.pending === null || this.pending - c.offset + needed > this.total) break;
        const trigger = this._refine(this.pending);
        this._show('triggered', trigger - c.offset);
        if (this.onSweep) this.onSweep(this.view());
        this.lastCapture = this.total;
        // As on a real scope, look for the next trigger only once this sweep is done.
        this._rearm(Math.max(this.pending + 1, Math.ceil(trigger + c.post)));
        if (c.mode === 'single') { this.stopAt = Math.ceil(trigger + c.tail); return; }
      }
      if (c.mode === 'auto' && this.pending === null &&
          this.total - this.lastCapture > Math.max(0.1 * this.fs, c.pre + c.post))
        this._show('auto', this.total - needed);

      // Keep a rare Normal-mode capture alive before the ring overwrites it.
      const r = this.record;
      if (r && r.kind === 'triggered' && !r.copy &&
          r.trigger - c.pre - MARGIN < this.total - this.size + 16384)
        r.copy = { rings: this.rings.map(x => x.slice()), start: this.start, end: this.total };
    }

    // First sample at or past the level, once the signal has been clearly on
    // the other side of it. The hysteresis stops noise from causing triggers.
    _findCrossing() {
      const { signal, level, slope, hysteresis } = this.cfg;
      const ring = this.rings[signal], mask = this.mask;
      let i = Math.max(this.scan, this.start), armed = this.armed;
      for (; i < this.total; i++) {
        const v = (ring[i & mask] - level) * slope;
        if (armed) {
          if (v >= 0) { this.scan = i + 1; this.armed = false; return i; }
        } else if (v < -hysteresis) armed = true;
      }
      this.scan = i; this.armed = armed;
      return null;
    }

    // Finds the crossing between two samples, which keeps fast sweeps steady.
    _refine(i) {
      const { signal, level, slope } = this.cfg;
      let lo = i - 1, hi = i;
      if (lo < this.start) return i;
      for (let k = 0; k < 10; k++) {
        const mid = (lo + hi) / 2;
        const v = interpolate(this.rings[signal], this.mask, mid, this.start, this.total);
        if ((v - level) * slope >= 0) hi = mid; else lo = mid;
      }
      return hi;
    }

    // The record on screen: { rings, mask, start, end, trigger, kind } or null.
    view() {
      const r = this.record;
      if (!r) return null;
      const src = r.copy || { rings: this.rings, start: this.start, end: this.total };
      return { rings: src.rings, start: src.start, end: src.end, mask: this.mask, trigger: r.trigger, kind: r.kind };
    }
  }

  if (typeof module !== 'undefined') module.exports = { Acquisition }; else root.Acquisition = Acquisition;
})(globalThis);
