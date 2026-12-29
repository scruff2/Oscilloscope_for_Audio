// Live measurements and spectra of the channels on display.
// While running in Auto trigger mode they follow the newest sound. When stopped,
// or in Normal and Single, they describe what is on screen.
(function () {
  'use strict';
  const { analyze, powerSpectra, spectrumPeak } = DSP;
  const CHANNELS = ['A', 'B', 'M'];
  const MEASURE_SPAN = 0.2;    // s: shorter screens are measured over this long
  const MEASURE_EVERY = 0.25;  // s: slow enough to read
  const FREQ_SAMPLES = 32768;

  class Analysis {
    constructor(fs) { this.fs = fs; this.reset(); }
    reset() { this.spec = null; this.meas = null; }

    // Shared bookkeeping: returns the cached result if it is still good.
    _cached(old, key, s, view, now, running, every) {
      if (!old || old.key !== key) return null;
      const live = running && s.trigger.mode === 'auto';
      if (running && now - old.now < every) return old;
      if (live) return null;
      if (!old.centred && view.end > old.end) return null;    // more of the event has arrived
      const sameEvent = s.trigger.mode === 'auto' || old.trigger === view.trigger;
      return old.hpos === s.hpos && sameEvent ? old : null;
    }

    // Reads `length` samples of each channel: the newest, or centred on screen.
    // If the samples after the centre have not arrived yet, it reads the newest
    // and reports centred = false, so the result is refreshed once they have.
    _read(s, view, running, length, channels) {
      const { start, end } = Display.validRange(s, view);
      const len = Math.min(length, end - start);
      if (len < 1024) return null;
      let from = end - len, centred = true;
      if (!(running && s.trigger.mode === 'auto'))
      {
        const ideal = Math.round(view.trigger - s.hpos * this.fs - len / 2);
        centred = ideal <= from;
        from = Math.max(start, Math.min(from, ideal));
      }
      const data = channels.map(ch => {
        const x = Display.reader(s, view, ch).copy(from, new Float32Array(len));
        if (ch === 'M') for (let i = 0; i < len; i++) if (Number.isNaN(x[i])) x[i] = 0;   // division by zero
        return x;
      });
      return { data, centred, end: view.end };
    }

    _key(s, channels, ...more) {
      return JSON.stringify([channels, s.A.src, s.B.src, s.A.input, s.B.input, Display.signalIndex(s, 'A'),
        Display.signalIndex(s, 'B'), s.M.op, s.skew, s.trigger.mode, ...more]);
    }

    measure(s, view, now, running) {
      if (!view) return null;
      const channels = CHANNELS.filter(ch => Display.isActive(s, ch));
      const key = this._key(s, channels, s.tdiv), old = this.meas;
      const hit = this._cached(old, key, s, view, now, running, MEASURE_EVERY * this.fs);
      if (hit) { if (running) hit.hpos = s.hpos; return hit; }
      const span = Math.max(MEASURE_SPAN, Display.XDIV * s.tdiv) * this.fs;
      const read = this._read(s, view, running, Math.round(span), channels);
      if (!read) return null;
      const { data, centred, end } = read, out = { centred, end, key, now, hpos: s.hpos, trigger: view.trigger };
      channels.forEach((ch, c) => {
        const x = data[c];
        let min = Infinity, max = -Infinity, sum = 0;
        for (const v of x) { if (v < min) min = v; if (v > max) max = v; sum += v * v; }
        const mid = Math.max(0, (x.length - FREQ_SAMPLES) >> 1);
        out[ch] = { vpp: max - min, rms: Math.sqrt(sum / x.length), freq: analyze(x.subarray(mid, mid + FREQ_SAMPLES), this.fs).freq };
      });
      return this.meas = out;
    }

    spectrum(s, view, now, running) {
      if (!view || s.fft.show === 'off') return null;
      const channels = CHANNELS.filter(ch => Display.isActive(s, ch)), n = s.fft.size;
      const key = this._key(s, channels, n, s.fft.average), old = this.spec;
      const hit = this._cached(old, key, s, view, now, running, Math.max(1024, n / 16));
      if (hit) { if (running) hit.hpos = s.hpos; return hit; }
      const read = channels.length ? this._read(s, view, running, n, channels) : null;
      if (!read) return null;
      const { data, centred, end } = read, out = { centred, end, key, now, hpos: s.hpos, trigger: view.trigger, bin: this.fs / n, power: {}, peak: {} };
      const power = [...powerSpectra(data.slice(0, 2), n), ...(data[2] ? powerSpectra(data.slice(2), n) : [])];
      // Averaging has a time constant of one second.
      const blend = s.fft.average && running && old && old.key === key ? 1 - Math.exp(-(now - old.now) / this.fs) : 1;
      channels.forEach((ch, c) => {
        const p = power[c];
        if (blend < 1) for (let k = 0; k < p.length; k++) p[k] = old.power[ch][k] + blend * (p[k] - old.power[ch][k]);
        out.power[ch] = p;
        out.peak[ch] = spectrumPeak(p, this.fs);
      });
      return this.spec = out;
    }
  }
  window.Analysis = Analysis;
})();
