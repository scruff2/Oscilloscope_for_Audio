// Run with: node tests/run.js
const test = require('node:test'), assert = require('node:assert');
const fs = require('node:fs'), path = require('node:path');
const D = require('../app/dsp.js');
const { Acquisition } = require('../app/acquisition.js');
const FS = 48000;
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} got ${a}, wanted ${b} +/- ${tol}`);

const micDir = path.join(__dirname, '../Microphones/UMIK-1 (SN 722-6051)');
for (const file of ['7226051.txt', '7226051_90deg.txt']) {
  test(`correction filter cancels the response in ${file}`, () => {
    const cal = D.parseCalibration(fs.readFileSync(path.join(micDir, file), 'utf8'));
    assert.equal(cal.freq.length, 615);
    const h = D.designCorrection(cal, FS);
    for (const f of [15, 20, 50, 100, 1000, 5000, 10000, 15000, 20000]) {
      let re = 0, im = 0;
      h.forEach((v, i) => { re += v * Math.cos(2 * Math.PI * f * i / FS); im -= v * Math.sin(2 * Math.PI * f * i / FS); });
      near(20 * Math.log10(Math.hypot(re, im)) + D.calibrationDb(cal, f), 0, 0.05, `${f} Hz`);
    }
    // Minimum phase: the filter's energy starts at once, with no delay.
    assert.equal(h.indexOf(h.reduce((m, v) => Math.abs(v) > Math.abs(m) ? v : m, 0)), 0);
  });
}

const feed = (acq, fn, seconds) => {
  const end = acq.total + seconds * FS;
  while (acq.total < end && acq.running) {
    const c = new Float32Array(1024).map((_, i) => fn((acq.total + i) / FS));
    acq.push([c, c, c, c]);
  }
};
const sine = f => t => 0.5 * Math.sin(2 * Math.PI * f * t);

test('triggers sit on the exact crossing, for both slopes', () => {
  for (const f of [100, 997, 9000]) for (const slope of [1, -1]) {
    const a = new Acquisition(FS, 16);
    a.configure({ level: 0.2, slope, hysteresis: 0.02, pre: 240, post: 240 });
    feed(a, sine(f), 0.5);
    const v = a.view(), t = v.trigger / FS;
    assert.equal(v.kind, 'triggered');
    near(sine(f)(t), 0.2, 0.01, `${f} Hz`);
    assert.equal(Math.sign(Math.cos(2 * Math.PI * f * t)), slope);
    assert.ok(v.trigger + 240 <= v.end);
  }
});
test('auto mode free-runs without a trigger; normal mode waits', () => {
  const a = new Acquisition(FS, 16);
  a.configure({ level: 0.9, hysteresis: 0.02, post: 100, mode: 'auto' });
  feed(a, sine(100), 0.5);
  assert.equal(a.view().kind, 'auto');
  const n = new Acquisition(FS, 16);
  n.configure({ level: 0.9, hysteresis: 0.02, post: 100, mode: 'normal' });
  feed(n, sine(100), 0.5);
  assert.equal(n.view(), null);
});
test('single captures the first event and stops', () => {
  const a = new Acquisition(FS, 16);
  a.configure({ level: 0.3, hysteresis: 0.02, pre: 100, post: 4800, mode: 'single' });
  feed(a, t => (t > 0.3 && t < 0.31) || t > 0.6 ? 0.5 : 0, 1);
  assert.equal(a.running, false);
  near(a.view().trigger / FS, 0.3, 0.0001);
});
test('single keeps recording for its tail, then stops', () => {
  const a = new Acquisition(FS, 17);
  let stops = 0; a.onStop = () => stops++;
  a.configure({ level: 0.3, hysteresis: 0.02, post: 480, mode: 'single', tail: 30000 });
  feed(a, t => (t > 0.3 && t < 0.31) || t > 0.6 ? 0.5 : 0, 3);
  const v = a.view();
  near(v.trigger / FS, 0.3, 0.0001); near(v.end - v.trigger, 30000, 1024); assert.equal(stops, 1);
});
test('normal keeps an old capture after the memory wraps', () => {
  const a = new Acquisition(FS, 16);
  a.configure({ level: 0.3, hysteresis: 0.02, pre: 480, post: 480, mode: 'normal' });
  feed(a, t => t > 0.3 && t < 0.31 ? 0.5 : 0, 5);
  const v = a.view(), at = i => v.rings[0][(Math.round(v.trigger) + i) & v.mask];
  near(v.trigger / FS, 0.3, 0.0001);
  assert.equal(at(100), 0.5); assert.equal(at(-100), 0); assert.ok(v.start <= v.trigger - 480);
});
test('interpolation follows a sine between samples', () => {
  const ring = new Float32Array(1024).map((_, i) => sine(9000)(i / FS));
  for (let x = 100; x < 110; x += 0.37) near(D.interpolate(ring, 1023, x, 0, 1024), sine(9000)(x / FS), 0.006);
  assert.ok(Number.isNaN(D.interpolate(ring, 1023, 1024.5, 0, 1024)));
});
test('analysis finds frequency and amplitude', () => {
  let seed = 1; const noise = () => ((seed = seed * 16807 % 2147483647) / 2147483647 - 0.5);
  for (const f of [25, 60, 440, 1000, 7300, 12000, 15000, 19000]) {
    const r = D.analyze(Float32Array.from({ length: 32768 }, (_, i) => sine(f)(i / FS) + 0.02 * noise()), FS);
    near(r.freq, f, f * 0.002); near(r.vpp, 1, 0.05);
  }
  const square = Float32Array.from({ length: 32768 }, (_, i) => Math.floor(i / 96) % 2 ? 0.2 : -0.2);
  near(D.analyze(square, FS).freq, 250, 2);
  assert.equal(D.analyze(Float32Array.from({ length: 32768 }, noise), FS).freq, 0);
  assert.equal(D.analyze(new Float32Array(32768), FS).freq, 0);
});
test('number formatting and steps', () => {
  assert.equal(D.si(0.001, 's'), '1 ms'); assert.equal(D.si(-0.02345, 'V', 3), '-23.4 mV');
  assert.equal(D.si(0, 'V'), '0 V'); assert.equal(D.si(NaN, 'V'), '--'); assert.equal(D.si(1234.5, 'Hz'), '1.234 kHz');
  assert.deepEqual(D.steps125(1e-3, 1e-2), [1e-3, 2e-3, 5e-3, 1e-2]);
});

// ---- Spectrum ----
const rng = seed => () => ((seed = seed * 16807 % 2147483647) / 2147483647 - 0.5);
test('spectrum reads level and frequency, and keeps two channels apart', () => {
  for (const n of [4096, 16384, 65536]) for (const f of [50, 1003.3, 12345]) {
    const x = Float64Array.from({ length: n }, (_, i) => 0.3 + sine(f)(i / FS));
    const y = Float64Array.from({ length: n }, (_, i) => 0.001 * Math.sin(2 * Math.PI * 7000 * i / FS));
    const [px, py] = D.powerSpectra([x, y], n), a = D.spectrumPeak(px, FS), b = D.spectrumPeak(py, FS);
    near(a.db, -6.02, 0.1, `level at ${f} Hz, n ${n}`); near(a.freq, f, 0.1 * FS / n);
    near(b.db, -60, 0.1); near(b.freq, 7000, 0.1 * FS / n);
    if (f === 12345) assert.ok(D.db(px[Math.round(7000 * n / FS)]) < -88, 'leakage');
  }
  assert.equal(D.spectrumPeak(D.powerSpectra([new Float64Array(4096)], 4096)[0], FS), null);
});

// ---- Clap alignment ----
const { ClapAligner } = require('../app/align.js');
// A clap as heard by a microphone: a decaying burst, room echoes, the
// microphone's own tone (low-pass amount) and its own background noise.
function clapAt(seconds, { seed, tone, late = 0, gain = 1, noise = 0.0005, echo = 0.3, length = 4 }) {
  const burst = rng(7), own = rng(seed), out = new Float32Array(length * FS), start = Math.round(seconds * FS) + late;
  const dry = Float32Array.from({ length: 0.02 * FS }, (_, i) => burst() * Math.exp(-i / 150));
  const tail = Float32Array.from({ length: 0.3 * FS }, (_, i) => own() < 0.49 ? 0 : echo * (own() * 2) * Math.exp(-i / 3000));
  dry.forEach((v, i) => { out[start + i] += v; tail.forEach((e, j) => { if (e && start + i + j < out.length) out[start + i + j] += v * e; }); });
  let lp = 0;
  return out.map(v => { lp += tone * (v - lp); return gain * lp + noise * own(); });
}
function align(a, b) {
  let result = null;
  const al = new ClapAligner(FS, r => { result = r; });
  for (let i = 0; i + 1024 <= a.length && !result; i += 1024) al.push(a.subarray(i, i + 1024), b.subarray(i, i + 1024));
  return result;
}
test('a clap gives the delay between two different microphones', () => {
  const seen = [];
  for (const late of [0, 1, -37, 480, 5000, -12000, 20000]) for (const gain of [1, -0.2]) {
    const r = align(clapAt(1.5, { seed: 3, tone: 0.9 }), clapAt(1.5, { seed: 11, tone: 0.5, late, gain }));
    assert.ok(!r.error, r.error); near(r.delay, late, 1, 'delay'); seen.push(r.confidence);
  }
  console.log('lowest clap confidence', Math.min(...seen).toFixed(3));
});
test('alignment refuses silence, a one-sided clap and unrelated sounds', () => {
  const quiet = seed => Float32Array.from({ length: 12 * FS }, (n => () => 0.001 * n())(rng(seed)));
  assert.match(align(quiet(1), quiet(2)).error, /No clap/);
  assert.match(align(clapAt(1.5, { seed: 3, tone: 0.9 }), quiet(5).subarray(0, 4 * FS)).error, /Only channel A/);
  const bursts = seed => { const n = rng(seed); return Float32Array.from({ length: 4 * FS }, (_, i) => n() * (i > 1.5 * FS && i < 1.9 * FS ? 0.5 : 0.001)); };
  const r = align(bursts(21), bursts(99));
  console.log('unrelated-sound confidence', r.confidence.toFixed(3));
  assert.match(r.error, /different sounds/);
});
test('triggering on an aligned channel reports shared time', () => {
  for (const offset of [300, -300]) {
    const a = new Acquisition(FS, 16);
    a.configure({ signal: 2, level: 0.3, hysteresis: 0.02, pre: 700, post: 700, mode: 'single', offset });
    while (a.running) {
      const ch = late => new Float32Array(1024).map((_, i) => a.total + i >= 10000 + late ? 0.5 : 0);
      a.push([ch(0), ch(0), ch(offset), ch(offset)]);
    }
    near(a.view().trigger, 10000, 1);
    assert.ok(a.view().end >= 10000 + 700);
  }
});

// ---- Averaging, persistence and export ----
const { SweepAverager, Persistence } = require('../app/sweeps.js');
const { csv, wav } = require('../app/export.js');
test('averaging removes noise but keeps the waveform', () => {
  const a = new Acquisition(FS, 16), avg = new SweepAverager(), noise = rng(5);
  a.configure({ level: 0, hysteresis: 0.1, pre: 240, post: 240 });
  avg.configure(240, 240);
  // Channel A triggers cleanly; channel B is the same tone buried in noise.
  a.onSweep = v => avg.add(v, 64);
  while (avg.count < 64) {
    const x = new Float32Array(1024).map((_, i) => sine(997)((a.total + i) / FS));
    const y = x.map(v => 0.2 * v + noise());
    a.push([x, x, y, y]);
  }
  const v = avg.view();
  let err = 0, errA = 0;
  for (let i = -240; i < 240; i++) {
    const at = i / FS;
    errA = Math.max(errA, Math.abs(v.rings[0][v.trigger + i] - sine(997)(at)));
    err += (v.rings[2][v.trigger + i] - 0.2 * sine(997)(at)) ** 2;
  }
  near(errA, 0, 0.005, 'clean channel');
  const rms = Math.sqrt(err / 480);           // noise was 0.289 rms; 64 sweeps give 1/8 of that
  assert.ok(rms < 0.045 && rms > 0.02, `residual noise ${rms}`);
  assert.ok(Number.isFinite(D.interpolate(v.rings[0], v.mask, v.trigger - 239.5, v.start, v.end)));
});
test('averaging skips sweeps whose start was not recorded', () => {
  const avg = new SweepAverager(); avg.configure(500, 100);
  const ring = new Float32Array(1024);
  avg.add({ rings: [ring], mask: 1023, start: 0, end: 1024, trigger: 300 }, 4);
  assert.equal(avg.view(), null);
});
test('persistence keeps a one-off glitch until it fades', () => {
  const { COLS, ROWS } = Persistence;
  for (const span of [200, 48000]) {          // stretched and compressed sweeps
    const p = new Persistence(), at = fn => ({ ch: 'A', at: fn, row: v => 0.5 - v / 2,
      copy: (from, out) => out.map((_, i) => fn(from + i)) });
    const glitch = x => Math.abs(x - span / 2) < span / 100 ? 0.8 : 0;
    p.add([at(glitch)], 0, span, 1);
    for (let k = 1; k <= 20; k++) p.add([at(() => 0)], 0, span, 1 + k / 10);
    const px = new Uint8ClampedArray(COLS * ROWS * 4), alpha = (col, v) => px[4 * (Math.floor((0.5 - v / 2) * ROWS) * COLS + col) + 3];
    p.paint(px, [['A', [1, 2, 3]]], 3, 5);
    assert.ok(alpha(500, 0.8) > 40 && alpha(500, 0.8) < alpha(500, 0), `glitch visible but dimmer, span ${span}`);
    assert.equal(alpha(100, 0.8), 0);
    p.paint(px, [['A', [1, 2, 3]]], 6.5, 5); assert.equal(alpha(500, 0.8), 0); assert.ok(alpha(500, 0) > 0);
    p.paint(px, [['A', [1, 2, 3]]], 9999, -1); assert.ok(alpha(500, 0.8) > 0);
  }
});
test('CSV has a header, exact values and blanks for gaps', () => {
  assert.equal(csv([{ name: 'Time (s)', values: [-1 / 48000, 0] }, { name: 'A÷B', values: [NaN, 0.25] }]),
    '"Time (s)","A÷B"\r\n-0.000020833333,\r\n0,0.25\r\n');
});
test('WAV header and samples follow the format', () => {
  const b = Buffer.from(wav([[0.5, -1.25], [NaN, 1]], 48000));
  assert.equal(b.toString('latin1', 0, 4) + b.toString('latin1', 8, 16) + b.toString('latin1', 38, 42) + b.toString('latin1', 50, 54), 'RIFFWAVEfmt factdata');
  assert.equal(b.readUInt32LE(4), b.length - 8); assert.equal(b.readUInt32LE(54), b.length - 58);
  assert.deepEqual([20, 22, 32, 34].map(i => b.readUInt16LE(i)), [3, 2, 8, 32]);
  assert.deepEqual([b.readUInt32LE(24), b.readUInt32LE(28), b.readUInt32LE(46)], [48000, 384000, 2]);
  assert.deepEqual([58, 62, 66, 70].map(i => b.readFloatLE(i)), [0.5, 0, -1.25, 1]);
});
