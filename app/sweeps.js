// Combines many triggered sweeps: averaging (removes noise from a repeating
// signal) and persistence (keeps earlier sweeps visible). No DOM or audio APIs,
// so Node can test it.
(function (root) {
  'use strict';
  const { interpolate } = typeof module !== 'undefined' ? require('./dsp.js') : root.DSP;
  const EDGE = 8;                 // extra samples so the average can be interpolated too

  class SweepAverager {
    constructor() { this.count = 0; this.rings = null; }

    // Samples before and after the trigger that each sweep needs.
    configure(pre, post) {
      this.pre = Math.ceil(pre) + EDGE;
      this.length = this.pre + Math.ceil(post) + EDGE;
      this.reset();
    }
    reset() { this.count = 0; }

    // Adds one sweep. Up to `depth` sweeps all count equally; after that, older
    // ones fade out, so the average follows slow changes.
    add(view, depth) {
      const first = view.trigger - this.pre;
      if (first - EDGE < view.start || first + this.length > view.end) return;
      let size = 1; while (size < this.length) size <<= 1;
      if (!this.rings || this.rings[0].length !== size)
        this.rings = view.rings.map(() => new Float32Array(size));
      this.count = Math.min(this.count + 1, depth);
      const weight = 1 / this.count;
      view.rings.forEach((ring, s) => {
        const avg = this.rings[s];
        for (let i = 0; i < this.length; i++) {
          const v = interpolate(ring, view.mask, first + i, view.start, view.end);
          avg[i] = this.count === 1 ? v : avg[i] + weight * (v - avg[i]);
        }
      });
    }

    // Looks like an ordinary record, so everything that reads one can show it.
    view() {
      if (!this.count) return null;
      return { rings: this.rings, mask: this.rings[0].length - 1, start: 0, end: this.length, trigger: this.pre, kind: 'triggered' };
    }
  }

  const COLS = 1000, ROWS = 512;  // resolution of the persistence picture

  // For every point of the plot, remembers when a trace last passed through it.
  class Persistence {
    constructor() { this.maps = {}; }
    reset() { this.maps = {}; }
    get empty() { return !Object.keys(this.maps).length; }

    // traces: [{ ch, at, copy, row }], where row(volts) is 0 at the top of the
    // plot and 1 at the bottom. x0 is the sample at the left edge, span the
    // number of samples across the plot, time the present in seconds.
    add(traces, x0, span, time) {
      const perCol = span / COLS;
      for (const { ch, at, copy, row } of traces) {
        const map = this.maps[ch] || (this.maps[ch] = new Float32Array(COLS * ROWS).fill(-Infinity));
        const fill = (col, a, b) => {                // rows a..b, in either order
          let lo = Math.floor(Math.min(a, b) * ROWS), hi = Math.floor(Math.max(a, b) * ROWS) + 1;
          if (!(hi >= 0 && lo < ROWS)) return;       // off screen, or no data
          lo = Math.max(0, lo); hi = Math.min(ROWS - 1, hi);
          for (let k = lo * COLS + col; k <= hi * COLS + col; k += COLS) map[k] = time;
        };
        if (perCol <= 1) {
          // 8 points per sample draw a smooth curve; join them across the columns.
          const step = Math.max(1, 0.125 / perCol), points = Math.ceil(COLS / step);
          let prev = row(at(x0));
          for (let p = 1; p <= points; p++) {
            const next = row(at(x0 + p * step * perCol));
            const c0 = Math.round((p - 1) * step), c1 = Math.min(COLS, Math.round(p * step));
            for (let c = c0; c < c1; c++)
              fill(c, prev + (next - prev) * (c - c0) / (c1 - c0), prev + (next - prev) * (c + 1 - c0) / (c1 - c0));
            prev = next;
          }
        } else {
          const from = Math.ceil(x0), data = copy(from, new Float32Array(Math.ceil(span) + 1));
          let last = NaN;
          for (let c = 0; c < COLS; c++) {
            const a = Math.max(0, Math.ceil(x0 + c * perCol) - from), b = Math.min(data.length, Math.ceil(x0 + (c + 1) * perCol) - from);
            let lo = Number.isNaN(last) ? Infinity : last, hi = Number.isNaN(last) ? -Infinity : last;
            for (let i = a; i < b; i++) { const v = data[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
            if (b > a) last = data[b - 1];
            if (lo <= hi) fill(c, row(lo), row(hi));
          }
        }
      }
    }

    // Paints RGBA pixels. life: seconds until a sweep has faded; -1 keeps all.
    // layers: [[channel, [r, g, b]]], topmost first.
    paint(pixels, layers, time, life) {
      const out = new Uint32Array(pixels.buffer);     // one RGBA pixel per entry, little-endian
      out.fill(0);
      const oldest = life < 0 ? -Infinity : time - life;
      for (const [ch, [r, g, b]] of [...layers].reverse()) {
        const map = this.maps[ch], rgb = r | g << 8 | b << 16;
        if (!map) continue;
        for (let k = 0; k < out.length; k++) {
          const hit = map[k];
          if (hit > oldest) out[k] = rgb | (life < 0 ? 140 : 40 + 120 * (hit - oldest) / life) << 24;
        }
      }
    }
  }
  Persistence.COLS = COLS; Persistence.ROWS = ROWS;

  const api = { SweepAverager, Persistence };
  if (typeof module !== 'undefined') module.exports = api; else Object.assign(root, api);
})(globalThis);
