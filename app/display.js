// Draws the whole display: status line, waveforms, spectrum, markers and readouts.
// The saved image uses this same function, so it always carries the settings.
(function () {
  'use strict';
  const { si, interpolate, db } = DSP;
  const COLOR = { A: '#c98500', B: '#3987e5', M: '#d55181' };
  const INK = '#e6ecea', MUTED = '#9fadac', BG = '#0c1113';
  const XDIV = 10, YDIV = 8;
  const FONT = px => `${px}px "Cascadia Mono", Consolas, monospace`;

  const MATH = {
    'A+B': { f: (a, b) => a + b, unit: 'V' },
    'A-B': { f: (a, b) => a - b, unit: 'V', label: 'A−B' },
    'B-A': { f: (a, b) => b - a, unit: 'V', label: 'B−A' },
    'A*B': { f: (a, b) => a * b, unit: 'V²', label: 'A×B' },
    'A/B': { f: (a, b) => Math.abs(b) < 1e-7 ? NaN : a / b, unit: '', label: 'A÷B' },
    '(A+B)/2': { f: (a, b) => (a + b) / 2, unit: 'V', label: '(A+B)÷2' },
  };
  const mathLabel = op => MATH[op].label || op;

  // Reusable arrays, so long sweeps do not allocate megabytes on every frame.
  const buffers = {};
  function scratch(name, length) {
    if (!buffers[name] || buffers[name].length < length) buffers[name] = new Float32Array(length);
    return buffers[name].subarray(0, length);
  }

  // Which stored signal a channel shows: raw, or corrected by calibration.
  const signalIndex = (s, ch) => (ch === 'A' ? 0 : 2) + (s[ch].cal && s[ch].calFile ? 1 : 0);

  // Returns reader functions for one trace: at(x) gives the value between samples,
  // copy(from, out) fills an array with consecutive samples (NaN where there are none).
  function reader(s, view, ch) {
    const one = c => {
      const ring = view.rings[signalIndex(s, c)], { mask, start, end } = view;
      const late = c === 'B' ? s.skew : 0;     // clap alignment: B reads this much later
      return {
        at: x => interpolate(ring, mask, x + late, start, end),
        copy(from, out) {
          const first = Math.max(from + late, start), last = Math.min(from + late + out.length, end);
          if (first > from + late || last < from + late + out.length) out.fill(NaN);
          for (let i = first; i < last;) {        // the ring may wrap part-way
            const n = Math.min(last - i, mask + 1 - (i & mask));
            out.set(ring.subarray(i & mask, (i & mask) + n), i - from - late);
            i += n;
          }
          return out;
        },
      };
    };
    if (ch !== 'M') return one(ch);
    const a = one('A'), b = one('B'), f = MATH[s.M.op].f;
    return {
      at: x => f(a.at(x), b.at(x)),
      copy(from, out) {
        const other = b.copy(from, scratch('math', out.length));
        a.copy(from, out);
        for (let i = 0; i < out.length; i++) out[i] = f(out[i], other[i]);
        return out;
      },
    };
  }

  // The samples for which both channels have data once B is aligned.
  const validRange = (s, view) => ({ start: view.start + Math.max(0, -s.skew), end: view.end - Math.max(0, s.skew) });

  const isActive = (s, ch) => ch === 'M' ? !!(s.M.on && s.A.src && s.B.src) : !!(s[ch].on && s[ch].src);

  const FMIN = 10, FMAX = 24000;

  function layout(s, w, h) {
    const narrow = w < 820, show = s.fft.show;
    const left = show === 'off' ? 26 : 46, right = 18, top = 46;
    const nA = s.markers.A.n, nB = s.markers.B.n;
    const rows = (narrow ? 6 : 3) + (nA > 0) + (nB > 0) + (nA > 0 && nB > 0);
    const room = Math.max(120, h - top - rows * 20 - 22);
    const g = { left, top, w: w - left - right, h: room, narrow, readouts: top + room, wave: show !== 'full', spec: null };
    if (show !== 'off') {
      const axis = 20, gap = 22;               // frequency labels; space between the plots
      if (g.wave) g.h = Math.round((room - axis - gap) / 2);
      const y = g.wave ? top + g.h + gap : top - 20;
      g.spec = { left, top: y, w: g.w, h: top + room - axis - y };
    }
    return g;
  }

  // Converts between screen position and time/volts/frequency.
  function geometry(s, w, h) {
    const g = layout(s, w, h), span = XDIV * s.tdiv;
    g.x = t => g.left + ((t + s.hpos) / span + 0.5) * g.w;
    g.t = x => ((x - g.left) / g.w - 0.5) * span - s.hpos;
    g.y = (v, ch) => g.top + (0.5 - (v / s[ch].vdiv + s[ch].pos) / YDIV) * g.h;
    if (s.fft.log) {
      g.fx = f => g.left + Math.log(f / FMIN) / Math.log(FMAX / FMIN) * g.w;
      g.f = x => FMIN * (FMAX / FMIN) ** ((x - g.left) / g.w);
    } else {
      g.fx = f => g.left + f / FMAX * g.w;
      g.f = x => (x - g.left) / g.w * FMAX;
    }
    return g;
  }

  function markerValues(s, view, ch, fs) {
    const m = s.markers[ch];
    const r = view && isActive(s, ch) ? reader(s, view, ch) : null;
    return m.t.slice(0, m.n).map(t => ({ t, v: r ? r.at(view.trigger + t * fs) : NaN }));
  }

  function drawGrid(c, g) {
    const dx = g.w / XDIV, dy = g.h / YDIV;
    c.lineWidth = 1;
    c.strokeStyle = '#1f2a2d';
    c.beginPath();
    for (let i = 0; i <= XDIV; i++) { const x = Math.round(g.left + i * dx) + 0.5; c.moveTo(x, g.top); c.lineTo(x, g.top + g.h); }
    for (let i = 0; i <= YDIV; i++) { const y = Math.round(g.top + i * dy) + 0.5; c.moveTo(g.left, y); c.lineTo(g.left + g.w, y); }
    c.stroke();
    c.strokeStyle = '#465559';
    c.beginPath();
    const cx = Math.round(g.left + g.w / 2) + 0.5, cy = Math.round(g.top + g.h / 2) + 0.5;
    c.moveTo(cx, g.top); c.lineTo(cx, g.top + g.h); c.moveTo(g.left, cy); c.lineTo(g.left + g.w, cy);
    for (let i = 0; i <= XDIV * 5; i++) { const x = g.left + i * dx / 5; c.moveTo(x, cy - 3); c.lineTo(x, cy + 3); }
    for (let i = 0; i <= YDIV * 5; i++) { const y = g.top + i * dy / 5; c.moveTo(cx - 3, y); c.lineTo(cx + 3, y); }
    c.stroke();
  }

  function drawTrace(c, g, s, view, ch, fs) {
    const r = reader(s, view, ch);
    const perPx = XDIV * s.tdiv * fs / g.w;
    const x0 = view.trigger + g.t(g.left) * fs;
    const limit = y => Math.max(g.top - 4 * g.h, Math.min(g.top + 5 * g.h, y));
    c.strokeStyle = COLOR[ch]; c.lineWidth = 2; c.lineJoin = 'round';
    c.beginPath();
    let pen = false;
    const to = (x, v) => {
      if (Number.isNaN(v)) { pen = false; return; }
      const y = limit(g.y(v, ch));
      if (pen) c.lineTo(x, y); else c.moveTo(x, y);
      pen = true;
    };
    if (perPx <= 3) {
      const step = Math.min(1, 0.25 / perPx);
      for (let px = 0; px <= g.w; px += step) to(g.left + px, r.at(x0 + px * perPx));
    } else {
      // Many samples per pixel: fill each column from its lowest to its highest
      // sample so no peak is lost. Bars are far cheaper than a dense line.
      c.fillStyle = COLOR[ch];
      const from = Math.ceil(x0), data = r.copy(from, scratch('trace', Math.ceil(g.w * perPx) + 2));
      let last = NaN;
      for (let px = 0; px < g.w; px++) {
        const a = Math.ceil(x0 + px * perPx) - from;
        const b = Math.min(data.length, Math.ceil(x0 + (px + 1) * perPx) - from);
        // Start from the previous column's last sample so that columns join up.
        let lo = Number.isNaN(last) ? Infinity : last, hi = Number.isNaN(last) ? -Infinity : last;
        for (let i = a; i < b; i++) {
          const v = data[i];                   // comparisons with NaN are false, so gaps are skipped
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
        last = data[b - 1];
        if (lo > hi) continue;
        const top = limit(g.y(hi, ch));
        c.fillRect(g.left + px, top - 1, 1.5, limit(g.y(lo, ch)) - top + 2);
      }
      return;
    }
    c.stroke();
  }

  // Level in dB across one pixel column: the highest bin in it, or a value
  // between the two nearest bins where bins are wider than pixels.
  function levelAt(spec, ch, f1, f2) {
    const p = spec.power[ch], a = Math.max(1, Math.ceil(f1 / spec.bin)), b = Math.min(p.length - 1, Math.floor(f2 / spec.bin));
    if (a <= b) {
      let m = 0;
      for (let k = a; k <= b; k++) if (p[k] > m) m = p[k];
      return db(m);
    }
    const x = Math.max(1, Math.min(p.length - 2, (f1 + f2) / 2 / spec.bin)), k = Math.floor(x);
    return db(p[k]) + (x - k) * (db(p[k + 1]) - db(p[k]));
  }

  function drawSpectrum(c, g, s, env) {
    const q = g.spec, { top: ref, range } = s.fft, right = q.left + q.w, bottom = q.top + q.h;
    const y = level => q.top + (ref - level) / range * q.h;
    c.font = FONT(11.5); c.lineWidth = 1; c.textAlign = 'right'; c.fillStyle = MUTED;
    const lines = (strong, draw) => { c.strokeStyle = strong ? '#2c393d' : '#192224'; c.beginPath(); draw(); c.stroke(); };
    const vertical = f => { const x = Math.round(g.fx(f)) + 0.5; c.moveTo(x, q.top); c.lineTo(x, bottom); };
    const step = range / Math.min(range / 10, q.h / 24) > 10 ? 20 : 10;
    lines(true, () => {
      for (let level = ref; level >= ref - range; level -= step) {
        const ly = Math.round(y(level)) + 0.5;
        c.moveTo(q.left, ly); c.lineTo(right, ly);
        c.fillText(String(level).replace('-', '−'), q.left - 6, ly);
      }
    });
    const major = s.fft.log ? [10, 100, 1000, 10000] : [0, 5000, 10000, 15000, 20000];
    const minor = s.fft.log ? [10, 100, 1000, 10000].flatMap(d => [2, 3, 4, 5, 6, 7, 8, 9].map(m => m * d)).filter(f => f < FMAX)
      : Array.from({ length: 24 }, (_, i) => i * 1000);
    lines(false, () => minor.forEach(vertical));
    lines(true, () => major.forEach(vertical));
    c.textAlign = 'center';
    const labels = s.fft.log ? [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000] : major;
    for (const f of labels) c.fillText(g.narrow ? si(f, '').replace(' ', '') : si(f, 'Hz'), g.fx(f), bottom + 11);
    c.textAlign = 'left';

    const spec = env.spectrum;
    c.save();
    c.beginPath(); c.rect(q.left, q.top, q.w, q.h); c.clip();
    if (spec) for (const ch of ['M', 'B', 'A']) if (spec.power[ch]) {
      c.strokeStyle = COLOR[ch]; c.lineWidth = 1.5; c.lineJoin = 'round';
      c.beginPath();
      for (let px = 0; px < q.w; px++) {
        const ly = Math.min(bottom + 4, y(levelAt(spec, ch, g.f(q.left + px), g.f(q.left + px + 1))));
        if (px) c.lineTo(q.left + px + 0.5, ly); else c.moveTo(q.left + 0.5, ly);
      }
      c.stroke();
    }
    c.restore();

    // Pointer readout
    if (spec && env.hover !== null && env.hover >= q.left && env.hover <= right) {
      // Snap to a peak close to the pointer, so it need not be hit exactly.
      const chans = ['A', 'B', 'M'].filter(ch => spec.power[ch]);
      const level = px => Math.max(...chans.map(ch => levelAt(spec, ch, g.f(px - 0.5), g.f(px + 0.5))));
      let x = env.hover;
      const here = level(x);
      for (let d = -6, top = here + 6; d <= 6; d++) {
        const px = env.hover + d;
        if (px > q.left && px < right && level(px) > top) { top = level(px); x = px; }
      }
      c.strokeStyle = MUTED; c.lineWidth = 1;
      c.beginPath(); c.moveTo(x, q.top); c.lineTo(x, bottom); c.stroke();
      const parts = [[null, si(g.f(x), 'Hz', 3)]];
      for (const ch of ['A', 'B', 'M']) if (spec.power[ch])
        parts.push([COLOR[ch], `${ch} ${dbText(levelAt(spec, ch, g.f(x - 0.5), g.f(x + 0.5)))}`]);
      c.font = FONT(12.5);
      const widths = parts.map(([color, t]) => c.measureText(t).width + (color ? 18 : 0) + 14);
      const total = widths.reduce((a, b) => a + b, 6);
      let bx = x + 10 + total > right ? x - 10 - total : x + 10;
      c.fillStyle = '#1e2629'; c.beginPath(); c.roundRect(bx, q.top + 6, total, 24, 4); c.fill();
      bx += 10;
      parts.forEach(([color, t], i) => {
        if (color) { c.fillStyle = color; c.beginPath(); c.roundRect(bx, q.top + 16, 12, 4, 2); c.fill(); }
        c.fillStyle = INK; c.fillText(t, bx + (color ? 18 : 0), q.top + 18.5);
        bx += widths[i];
      });
    }
  }
  const dbText = v => `${v.toFixed(1).replace('-', '−')} dB`;

  function tag(c, x, y, text, color, align) {
    c.font = `600 ${FONT(12)}`;
    const w = c.measureText(text).width + 8;
    const x0 = align === 'left' ? x : align === 'right' ? x - w : x - w / 2;
    c.fillStyle = color;
    c.beginPath(); c.roundRect(x0, y - 8, w, 16, 3); c.fill();
    c.fillStyle = BG; c.textAlign = 'center';
    c.fillText(text, x0 + w / 2, y + 0.5);
    c.textAlign = 'left';
  }

  // env: { view, history, sweeps, fs, status, sourceName: {A, B}, clip: {A, B}, selected, hover,
  //        measure, spectrum, date }
  function draw(c, w, h, s, env) {
    const g = geometry(s, w, h), { view, fs } = env, right = g.left + g.w;
    c.fillStyle = BG; c.fillRect(0, 0, w, h);
    c.textBaseline = 'middle'; c.textAlign = 'left';

    // Status line
    const T = s.trigger;
    const parts = [
      env.status,
      `${si(s.tdiv, 's')}/div`,
      `Pos ${si(s.hpos, 's', 3)}`,
      `Trig ${T.src} ${T.slope > 0 ? 'rising' : 'falling'} ${si(T.level, 'V', 3)} ${T.mode}`,
    ];
    if (env.sweeps) parts.push(env.sweeps);
    if (!g.wave) parts.length = 1;
    if (g.spec) parts.push(`FFT ${si(env.fs / s.fft.size, 'Hz', 3)}/bin${s.fft.average ? ' averaged' : ''}`);
    if (s.skew) parts.push(`B moved ${si(-s.skew / env.fs, 's', 3)}`);
    c.font = FONT(13);
    let x = g.left;
    const limit = env.date ? right - c.measureText(env.date).width - 20 : right;
    parts.forEach((p, i) => {
      if (x + c.measureText(p).width > limit) return;
      c.fillStyle = i ? MUTED : INK;
      c.fillText(p, x, 15);
      x += (i ? c.measureText(p).width : 90) + 22;
    });
    if (env.date) { c.fillStyle = MUTED; c.textAlign = 'right'; c.fillText(env.date, right, 15); c.textAlign = 'left'; }

    const values = { A: markerValues(s, view, 'A', fs), B: markerValues(s, view, 'B', fs) };
    if (g.wave) drawWaves(c, g, s, env, values);
    if (g.spec) drawSpectrum(c, g, s, env);
    drawReadouts(c, w, g, s, env, values);
  }

  function drawWaves(c, g, s, env, values) {
    const { view, fs } = env, T = s.trigger, bottom = g.top + g.h, right = g.left + g.w;
    drawGrid(c, g);

    c.save();
    c.beginPath(); c.rect(g.left, g.top, g.w, g.h); c.clip();
    if (env.history) c.drawImage(env.history, g.left, g.top, g.w, g.h);
    if (view) for (const ch of ['M', 'B', 'A']) if (isActive(s, ch)) drawTrace(c, g, s, view, ch, fs);
    // Trigger level
    const ly = g.y(T.level, T.src);
    c.strokeStyle = COLOR[T.src]; c.globalAlpha = 0.6; c.lineWidth = 1; c.setLineDash([2, 5]);
    c.beginPath(); c.moveTo(g.left, ly); c.lineTo(right, ly); c.stroke();
    c.globalAlpha = 1; c.setLineDash([]);
    c.restore();

    // Zero-volt tags (left), trigger level (right), trigger time (top)
    const clampY = y => Math.max(g.top, Math.min(bottom, y));
    for (const ch of ['M', 'B', 'A']) if (isActive(s, ch)) tag(c, 4, clampY(g.y(0, ch)), ch, COLOR[ch], 'left');
    tag(c, right + 16, clampY(ly), 'T', COLOR[T.src], 'right');
    const tx = Math.max(g.left, Math.min(right, g.x(0)));
    c.fillStyle = INK;
    c.beginPath(); c.moveTo(tx - 6, g.top - 9); c.lineTo(tx + 6, g.top - 9); c.lineTo(tx, g.top); c.fill();

    // Markers
    for (const ch of ['A', 'B']) values[ch].forEach((m, i) => {
      const mx = g.x(m.t), name = ch + (i + 1), on = env.selected === name;
      const ty = ch === 'A' ? g.top + 12 : bottom - 12;
      if (mx < g.left - 1 || mx > right + 1) {   // off screen: show which way it went
        const isLeft = mx < g.left;
        tag(c, isLeft ? g.left + 2 : right - 2, ty + (ch === 'A' ? 18 : -18) * i, isLeft ? `‹${name}` : `${name}›`, COLOR[ch], isLeft ? 'left' : 'right');
        return;
      }
      c.strokeStyle = COLOR[ch]; c.lineWidth = on ? 2 : 1; c.setLineDash([6, 4]);
      c.beginPath(); c.moveTo(mx, g.top); c.lineTo(mx, bottom); c.stroke(); c.setLineDash([]);
      tag(c, mx, ty, name, COLOR[ch], 'center');
      const my = g.y(m.v, ch);
      if (my >= g.top && my <= bottom) {
        c.fillStyle = COLOR[ch]; c.strokeStyle = BG; c.lineWidth = 2;
        c.beginPath(); c.arc(mx, my, 5, 0, 7); c.fill(); c.stroke();
      }
    });

  }

  // One row per channel (settings and measurements), then the marker rows.
  function drawReadouts(c, w, g, s, env, values) {
    c.font = FONT(12.5);
    const cw = c.measureText('0').width, x0 = g.left + 18;
    let row = 0;
    const line = (color, cells, dim) => {
      const y = g.readouts + 20 + row++ * 20;
      if (color) { c.fillStyle = color; c.beginPath(); c.roundRect(g.left, y - 2, 12, 4, 2); c.fill(); }
      c.fillStyle = dim ? MUTED : INK;
      cells.forEach(([col, text], i) => {
        const x = x0 + col * cw, end = i + 1 < cells.length ? x0 + (cells[i + 1][0] - 1) * cw : w - 8;
        const fits = Math.floor((end - x) / cw);
        if (fits > 1) c.fillText(text.length > fits ? text.slice(0, fits - 1) + '…' : text, x, y);
      });
    };
    for (const ch of ['A', 'B', 'M']) {
      const name = ch === 'M' ? (isActive(s, 'M') ? mathLabel(s.M.op) : 'Math') : ch;
      if (!isActive(s, ch)) { line(COLOR[ch], [[0, name], [8, 'off']], true); if (g.narrow) row++; continue; }
      const unit = ch === 'M' ? MATH[s.M.op].unit : 'V';
      const m = env.measure && env.measure[ch], peak = env.spectrum && env.spectrum.peak[ch];
      const settings = [[0, name], [8, `${si(s[ch].vdiv, unit)}/div`]];
      const measured = [`Vpp ${m ? si(m.vpp, unit) : '--'}`, `RMS ${m ? si(m.rms, unit) : '--'}`, `Freq ${m && m.freq ? si(m.freq, 'Hz') : '--'}`];
      const file = ch !== 'M' && s[ch].cal && s[ch].calFile;
      const about = ch === 'M' ? '' : `${env.clip[ch] ? 'CLIPPING  ' : ''}${file ? `cal ${file.split('/').pop()}` : 'uncalibrated'}  ${env.sourceName[ch]}`;
      if (g.narrow) {
        line(COLOR[ch], [...settings, [20, about]]);
        line(null, measured.map((t, i) => [i * 14, t]));
      } else {
        const cells = [...settings, ...measured.map((t, i) => [21 + i * 14, t])];
        if (g.spec) cells.push([65, peak ? `Peak ${si(peak.freq, 'Hz')}, ${dbText(peak.db)}` : 'Peak --']);
        line(COLOR[ch], [...cells, [g.spec ? 92 : 65, about]]);
      }
    }
    for (const ch of ['A', 'B']) {
      const [p, q] = values[ch];
      if (!p) continue;
      const one = (n, m) => `${ch}${n} ${si(m.t, 's')}, ${si(m.v, 'V', 3)}`;
      const dt = q && Math.abs(q.t - p.t);
      line(COLOR[ch], [[0, one(1, p) + (q ? `   ${one(2, q)}   Δt ${si(dt, 's')}   1/Δt ${si(1 / dt, 'Hz')}   ΔV ${si(q.v - p.v, 'V', 3)}` : '')]]);
    }
    if (values.A[0] && values.B[0]) {
      const [a, a2] = values.A, [b] = values.B, dt = b.t - a.t;
      let text = `A1→B1 Δt ${si(dt, 's')}   ΔV ${si(b.v - a.v, 'V', 3)}`;
      if (a2 && a2.t !== a.t) text += `   phase ${(360 * dt / Math.abs(a2.t - a.t)).toFixed(1)}° (A1 to A2 = 360°)`;
      line(null, [[0, text]]);
    }
  }

  window.Display = { COLOR, draw, geometry, reader, validRange, isActive, signalIndex, MATH, mathLabel, XDIV, YDIV };
})();
