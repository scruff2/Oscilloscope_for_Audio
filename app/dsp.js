// Pure signal-processing helpers. No DOM or audio APIs, so Node can test them.
(function (root) {
  'use strict';

  // ---- FFT (in-place, radix-2) -------------------------------------------
  const twiddles = new Map();                // FFT size -> { cos, sin }
  function twiddle(n) {
    if (!twiddles.has(n)) {
      const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
      for (let i = 0; i < n / 2; i++) {
        cos[i] = Math.cos(2 * Math.PI * i / n);
        sin[i] = Math.sin(2 * Math.PI * i / n);
      }
      twiddles.set(n, { cos, sin });
    }
    return twiddles.get(n);
  }
  function fft(re, im, inverse) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        [re[i], re[j]] = [re[j], re[i]];
        [im[i], im[j]] = [im[j], im[i]];
      }
    }
    const dir = inverse ? 1 : -1;
    const { cos, sin } = twiddle(n);
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1, step = n / len;
      for (let i = 0; i < n; i += len) {
        for (let k = 0; k < half; k++) {
          const wr = cos[k * step], wi = dir * sin[k * step];
          const a = i + k, b = a + half;
          const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
        }
      }
    }
    if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }

  // ---- Microphone calibration --------------------------------------------
  // Reads "frequency  dB" rows and ignores headers and blank lines.
  function parseCalibration(text) {
    const rows = [];
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*([+-]?[\d.]+(?:[eE][+-]?\d+)?)[\s,;]+([+-]?[\d.]+(?:[eE][+-]?\d+)?)/);
      if (!m) continue;
      const f = Number(m[1]), db = Number(m[2]);
      if (f > 0 && Number.isFinite(db)) rows.push([f, db]);
    }
    rows.sort((a, b) => a[0] - b[0]);
    if (rows.length < 2) throw new Error('No calibration data found in this file');
    return { freq: rows.map(r => r[0]), db: rows.map(r => r[1]) };
  }

  // Microphone response in dB, interpolated on log frequency.
  // The end values are held outside the measured range.
  function calibrationDb(cal, f) {
    const { freq, db } = cal, n = freq.length;
    if (f <= freq[0]) return db[0];
    if (f >= freq[n - 1]) return db[n - 1];
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (freq[m] <= f) lo = m; else hi = m; }
    const x = Math.log(f / freq[lo]) / Math.log(freq[hi] / freq[lo]);
    return db[lo] + x * (db[hi] - db[lo]);
  }

  // FIR filter that undoes the microphone's response. It is minimum-phase:
  // that matches how a capsule behaves, and it adds no delay, so a corrected
  // channel stays lined up with an uncorrected one.
  function designCorrection(cal, fs, taps) {
    taps = taps || 16384;
    const n = 65536;
    const re = new Float64Array(n), im = new Float64Array(n);
    for (let k = 0; k <= n / 2; k++) {
      const gainDb = Math.max(-30, Math.min(30, -calibrationDb(cal, k * fs / n)));
      re[k] = gainDb * Math.LN10 / 20;
      if (k > 0 && k < n / 2) re[n - k] = re[k];
    }
    fft(re, im, true);                       // real cepstrum
    for (let i = 1; i < n / 2; i++) re[i] *= 2;
    for (let i = n / 2 + 1; i < n; i++) re[i] = 0;
    im.fill(0);
    fft(re, im, false);
    for (let i = 0; i < n; i++) {
      const m = Math.exp(re[i]), p = im[i];
      re[i] = m * Math.cos(p); im[i] = m * Math.sin(p);
    }
    fft(re, im, true);
    const h = new Float32Array(taps), fade = taps >> 2;
    for (let i = 0; i < taps; i++) {
      const left = taps - i;
      h[i] = re[i] * (left < fade ? 0.5 - 0.5 * Math.cos(Math.PI * left / fade) : 1);
    }
    return h;
  }

  // ---- Band-limited interpolation -----------------------------------------
  const TAPS = 16, PHASES = 512;
  const sincTable = (() => {
    const t = new Float32Array((PHASES + 1) * TAPS);
    for (let p = 0; p <= PHASES; p++) {
      let sum = 0;
      for (let k = 0; k < TAPS; k++) {
        const x = k - (TAPS / 2 - 1) - p / PHASES;
        const s = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
        const w = Math.abs(x) >= TAPS / 2 ? 0 : Math.cos(Math.PI * x / TAPS) ** 2;
        t[p * TAPS + k] = s * w; sum += s * w;
      }
      for (let k = 0; k < TAPS; k++) t[p * TAPS + k] /= sum;
    }
    return t;
  })();

  // Value of a ring buffer at fractional sample x; NaN outside [start, end).
  function interpolate(ring, mask, x, start, end) {
    const i = Math.floor(x), frac = x - i;
    if (i < start || i >= end) return NaN;
    if (i - 7 < start || i + 8 >= end) {     // too near an edge for the kernel
      if (frac === 0) return ring[i & mask];
      return i + 1 < end ? ring[i & mask] * (1 - frac) + ring[(i + 1) & mask] * frac : NaN;
    }
    const base = Math.round(frac * PHASES) * TAPS;
    let v = 0;
    for (let k = 0; k < TAPS; k++) v += ring[(i - 7 + k) & mask] * sincTable[base + k];
    return v;
  }

  // ---- Signal analysis for the Auto button ---------------------------------
  // Returns { min, max, vpp, freq }, with freq = 0 if nothing repeats.
  function analyze(x, fs) {
    let min = Infinity, max = -Infinity, mean = 0;
    for (const v of x) { if (v < min) min = v; if (v > max) max = v; mean += v; }
    mean /= x.length;
    const out = { min, max, vpp: max - min, freq: 0 };
    if (!(out.vpp > 0)) return out;

    let n = 1; while (n < 2 * x.length) n <<= 1;
    const re = new Float64Array(n), im = new Float64Array(n);
    for (let i = 0; i < x.length; i++) re[i] = x[i] - mean;
    fft(re, im, false);
    for (let i = 0; i < n; i++) { re[i] = re[i] * re[i] + im[i] * im[i]; im[i] = 0; }
    fft(re, im, true);

    // Normalised autocorrelation: 1.0 means a perfect repeat at that lag.
    const lags = x.length >> 1, nac = new Float64Array(lags);
    let energy = 2 * re[0];
    for (let lag = 0; lag < lags; lag++) {
      nac[lag] = energy > 0 ? 2 * re[lag] / energy : 0;
      const a = x[lag] - mean, b = x[x.length - 1 - lag] - mean;
      energy -= a * a + b * b;
    }
    let first = 1;
    while (first < lags && nac[first] > 0) first++;
    let best = 0;
    for (let i = first; i < lags - 1; i++) if (nac[i] > best) best = nac[i];
    if (best < 0.5) return out;
    // The first strong peak is one period. High frequencies have only a few
    // samples per period, so look between samples at short lags.
    const near = new Float32Array(256);
    for (let k = -127; k < 128; k++) near[128 + k] = nac[Math.min(Math.abs(k), lags - 1)];
    const fine = lag => interpolate(near, 255, 128 + lag, 0, 256);
    const isPeak = (f, x, d) => f(x) >= 0.85 * best && f(x) >= f(x - d) && f(x) > f(x + d);
    let period = 0;
    for (let x = first; x < 32 && !period; x += 0.125) if (isPeak(fine, x, 0.125)) period = x;
    for (let i = Math.max(first, 32); i < lags - 1 && !period; i++) if (isPeak(k => nac[k], i, 1)) period = i;
    if (!period) return out;

    // Then measure over many periods at once, which is far more accurate.
    const peak = k => {
      const a = nac[k - 1], b = nac[k], c = nac[k + 1], d = a - 2 * b + c;
      return k + (d ? 0.5 * (a - c) / d : 0);
    };
    if (period >= 32) period = peak(period);
    for (let mult = 2; mult * period < lags - 3; mult *= 2) {
      let k = Math.round(mult * period);
      if (nac[k + 1] > nac[k]) k++; else if (nac[k - 1] > nac[k]) k--;
      if (nac[k] < nac[k - 1] || nac[k] < nac[k + 1]) break;
      if (nac[k] < 0.7 * best && period >= 8) break;
      period = peak(k) / mult;
    }
    out.freq = fs / period;
    return out;
  }

  // ---- Spectrum --------------------------------------------------------------
  // Power spectra of one or two equally long signals, using n FFT points.
  // Scaled so a sine of amplitude 1 (digital full scale) peaks at 1, i.e. 0 dB.
  // The Blackman-Harris window keeps strong tones from hiding weak ones nearby.
  function powerSpectra(signals, n) {
    const len = signals[0].length, parts = [new Float64Array(n), new Float64Array(n)];
    let sum = 0;
    const win = new Float64Array(len);
    for (let i = 0; i < len; i++) {
      const p = 2 * Math.PI * i / len;
      sum += win[i] = 0.35875 - 0.48829 * Math.cos(p) + 0.14128 * Math.cos(2 * p) - 0.01168 * Math.cos(3 * p);
    }
    signals.forEach((x, s) => {
      let mean = 0;
      for (let i = 0; i < len; i++) mean += x[i];
      mean /= len;
      for (let i = 0; i < len; i++) parts[s][i] = (x[i] - mean) * win[i];
    });
    // Two real signals fit in one complex FFT and separate by symmetry.
    const [re, im] = parts;
    fft(re, im, false);
    return signals.map((_, s) => {
      const out = new Float64Array(n / 2 + 1);
      for (let k = 0; k <= n / 2; k++) {
        const j = (n - k) & (n - 1), sign = s ? -1 : 1;
        const a = re[k] + sign * re[j], b = im[k] - sign * im[j];
        out[k] = (a * a + b * b) / (sum * sum);      // |2X/sum|^2, with X = (a + ib) / 2
      }
      return out;
    });
  }

  const db = power => 10 * Math.log10(Math.max(power, 1e-30));

  // Strongest component at or above 10 Hz, placed between bins: { freq, db }.
  function spectrumPeak(power, fs) {
    const bin = fs / 2 / (power.length - 1);
    let k = Math.max(3, Math.ceil(10 / bin));
    for (let i = k; i < power.length - 1; i++) if (power[i] > power[k]) k = i;
    if (!(power[k] > 1e-20)) return null;
    const a = db(power[k - 1]), b = db(power[k]), c = db(power[k + 1]), d = a - 2 * b + c;
    const x = d < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / d)) : 0;
    return { freq: (k + x) * bin, db: b - 0.25 * (a - c) * x };
  }

  // ---- Delay between two recordings of one sound ---------------------------------
  // Returns { delay, confidence }: delay is how many samples b is behind a.
  // Confidence is 1 for a perfect copy and near 0 for unrelated signals.
  function findDelay(a, b, fs, maxLag) {
    let n = 1; while (n < a.length + maxLag) n <<= 1;
    const ar = Float64Array.from({ length: n }, (_, i) => a[i] || 0), ai = new Float64Array(n);
    const br = Float64Array.from({ length: n }, (_, i) => b[i] || 0), bi = new Float64Array(n);
    fft(ar, ai, false); fft(br, bi, false);
    let total = 0;
    for (let k = 0; k < n; k++) {
      const f = Math.min(k, n - k) * fs / n;
      let re = ar[k] * br[k] + ai[k] * bi[k], im = ar[k] * bi[k] - ai[k] * br[k];
      // Ignore rumble, and partly even out the spectrum: that gives a sharp
      // peak even when the two microphones sound different.
      const mag = Math.hypot(re, im), w = f < 300 || f > 15000 || !mag ? 0 : 1 / Math.sqrt(mag);
      ar[k] = re * w; ai[k] = im * w; total += mag * w;
    }
    fft(ar, ai, true);
    let delay = 0, best = 0;
    for (let lag = -maxLag; lag <= maxLag; lag++) {
      const v = Math.abs(ar[lag & (n - 1)]);        // a microphone may be wired inverted
      if (v > best) { best = v; delay = lag; }
    }
    return { delay, confidence: total ? best * n / total : 0 };
  }

  // ---- Scale steps and number formatting ------------------------------------
  function steps125(lo, hi) {
    const out = [];
    for (let e = Math.floor(Math.log10(lo)) - 1; e <= Math.ceil(Math.log10(hi)); e++)
      for (const m of [1, 2, 5]) {
        const v = Number(`${m}e${e}`);
        if (v >= lo * 0.999 && v <= hi * 1.001) out.push(v);
      }
    return out;
  }
  const stepAtLeast = (steps, v) => steps.find(s => s >= v * 0.9999) || steps[steps.length - 1];

  function si(v, unit, digits) {
    if (!Number.isFinite(v)) return '--';
    digits = digits || 4;
    const a = Math.abs(v);
    if (a < 1e-12) return unit ? `0 ${unit}` : '0';
    const table = [[1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p']];
    const [scale, prefix] = table.find(([s]) => a >= s * 0.99995) || table[table.length - 1];
    return `${Number((v / scale).toPrecision(digits))} ${prefix}${unit}`.trim();
  }

  const api = {
    fft, parseCalibration, calibrationDb, designCorrection, interpolate, analyze,
    powerSpectra, spectrumPeak, findDelay, db,
    steps125, stepAtLeast, si,
  };
  if (typeof module !== 'undefined') module.exports = api; else root.DSP = api;
})(globalThis);
