// Settings, controls, Auto set, markers and saving.
(async function () {
  'use strict';
  const $ = (q, el) => (el || document).querySelector(q);
  const { si, steps125, stepAtLeast, analyze, parseCalibration, designCorrection, powerSpectra, spectrumPeak } = DSP;
  const { MATH, XDIV, YDIV, isActive, signalIndex, reader, validRange, geometry } = Display;
  const FS = AudioInput.RATE, STORE = 'audio-oscilloscope';
  const TDIV = steps125(20e-6, 1), VDIV = steps125(10e-6, 1), MDIV = steps125(1e-9, 10);
  const ROLL_FROM = 0.1;                      // Auto mode rolls at this time/div and slower
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  // ---- Settings ------------------------------------------------------------
  const S = {
    tdiv: 1e-3, hpos: 0,
    A: { on: true, src: '', input: 0, vdiv: 0.1, pos: 0, cal: false, calFile: '' },
    B: { on: true, src: '', input: 0, vdiv: 0.1, pos: 0, cal: false, calFile: '' },
    M: { on: false, op: 'A+B', vdiv: 0.1, pos: 0 },
    trigger: { src: 'A', level: 0, slope: 1, mode: 'auto' },
    markers: { A: { n: 0, t: [0, 0] }, B: { n: 0, t: [0, 0] } },
    fft: { show: 'off', log: true, size: 16384, average: false, top: 0, range: 120 },
    average: 1,                               // sweeps to average; 1 is off
    persist: 0,                               // seconds; 0 is off, -1 keeps everything
    wavAll: false,
    skew: 0,                                  // samples that B is behind A, from clap alignment
  };
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) || '{}');
    for (const k of Object.keys(S)) {
      if (typeof saved[k] !== typeof S[k]) continue;
      if (typeof S[k] === 'object') Object.assign(S[k], saved[k]); else S[k] = saved[k];
    }
    if (!MATH[S.M.op]) S.M.op = 'A+B';
  } catch { /* unreadable settings: keep the defaults */ }
  S.skew = 0;                                 // device delays change on every start

  const acq = new Acquisition(FS);
  const audio = new AudioInput(onBlock, onLost);
  const analysis = new Analysis(FS);
  const averager = new SweepAverager(), persistence = new Persistence();
  const clipUntil = { A: 0, B: 0 };
  const inputs = { A: 1, B: 1 };
  let mics = [], cals = [], started = false, selected = null, hover = null, aligner = null, undoStack = [], dirty = true;

  let messageTimer;
  function say(text, stay) {
    $('#message').textContent = text;
    clearTimeout(messageTimer);
    if (!stay) messageTimer = setTimeout(() => { $('#message').textContent = ''; }, 7000);
  }

  // Call after any settings change.
  function changed() {
    const half = XDIV / 2 * S.tdiv, T = S.trigger;
    checkSweeps();
    acq.configure({
      signal: signalIndex(S, T.src), level: T.level, slope: T.slope, mode: T.mode,
      pre: Math.max(0, (half + S.hpos) * FS) + Math.max(0, -S.skew),
      post: Math.max(0, (half - S.hpos) * FS) + Math.max(0, S.skew),
      offset: T.src === 'B' ? S.skew : 0,
      tail: 0.7 * FS + Math.max(0, S.skew),   // half of the longest FFT, plus a little
      hysteresis: 0.2 * S[T.src].vdiv,
      roll: T.mode === 'auto' && S.tdiv >= ROLL_FROM,
    });
    localStorage.setItem(STORE, JSON.stringify(S));
    sync();
    dirty = true;
  }

  // ---- Controls --------------------------------------------------------------
  function fill(select, options) {            // options: [value, label]
    select.replaceChildren(...options.map(([v, label]) => new Option(label, v)));
  }
  function stepper(select, steps, unit) {
    fill(select, steps.map(v => [v, si(v, unit)]));
    if (select.parentElement.children.length > 1) return;
    const move = d => () => {
      const i = clamp(select.selectedIndex + d, 0, select.options.length - 1);
      if (i !== select.selectedIndex) { select.selectedIndex = i; select.dispatchEvent(new Event('change')); }
    };
    for (const [text, d, name] of [['−', -1, 'Smaller'], ['+', 1, 'Larger']]) {
      const b = document.createElement('button');
      b.textContent = text; b.ariaLabel = `${name} value per division`; b.onclick = move(d);
      if (d < 0) select.before(b); else select.after(b);
    }
  }
  function segmented(el, pick) {
    for (const o of el.dataset.options.split('|')) {
      const [value, label] = o.split(':'), b = document.createElement('button');
      b.textContent = label; b.value = value; b.onclick = () => pick(value);
      el.append(b);
    }
  }
  const press = (el, value) => { for (const b of el.children) b.ariaPressed = String(b.value === String(value)); };

  const panel = {};
  for (const name of ['A', 'B', 'M']) {
    const el = panel[name] = $(`section[data-ch=${name}]`), ch = S[name];
    if (name !== 'M') {
      el.append($('#channel').content.cloneNode(true));
      $('.title', el).textContent = `Channel ${name}`;
      segmented($('.seg', el), v => { ch.input = Number(v); applySource(name); });
      $('[data-k=src]', el).onchange = e => { ch.src = e.target.value; ch.on = true; setSkew(0); pickCalibration(name); applySource(name); };
      $('[data-k=calFile]', el).onchange = e => { ch.calFile = e.target.value; ch.cal = !!ch.calFile; applyCalibration(name); changed(); };
      $('[data-k=cal]', el).onchange = e => { ch.cal = e.target.checked; changed(); };
    } else {
      fill($('#op'), Object.keys(MATH).map(k => [k, Display.mathLabel(k)]));
      $('#op').onchange = e => { ch.op = e.target.value; stepper(vdiv, MDIV, MATH[ch.op].unit); changed(); };
    }
    const vdiv = $('[data-k=vdiv]', el), pos = $('[data-k=pos]', el);
    stepper(vdiv, name === 'M' ? MDIV : VDIV, name === 'M' ? MATH[ch.op].unit : 'V');
    vdiv.ariaLabel = `${$('.title', el).textContent} volts per division`;
    pos.ariaLabel = `${$('.title', el).textContent} vertical position`;
    vdiv.onchange = () => { ch.vdiv = Number(vdiv.value); changed(); };
    pos.oninput = () => { ch.pos = Number(pos.value); changed(); };
    $('.zero', el).onclick = () => { ch.pos = 0; changed(); };
    $('[data-k=on]', el).onchange = e => { ch.on = e.target.checked; changed(); };
  }

  stepper($('#tdiv'), TDIV, 's');
  $('#tdiv').onchange = e => { S.tdiv = Number(e.target.value); changed(); };
  $('#hpos').oninput = e => { S.hpos = Number(e.target.value) * S.tdiv; changed(); };
  $('[data-zero=hpos]').onclick = () => { S.hpos = 0; changed(); };
  segmented($('#trig-src'), v => { S.trigger.src = v; changed(); });
  segmented($('#trig-slope'), v => { S.trigger.slope = Number(v); changed(); });
  segmented($('#trig-mode'), v => {
    S.trigger.mode = v; changed();
    if (v === 'single' && started) { startSweep(); checkSweeps(); sync(); }
  });
  $('#level').oninput = e => {
    const c = S[S.trigger.src];
    S.trigger.level = (Number(e.target.value) - c.pos) * c.vdiv; changed();
  };

  for (const ch of ['A', 'B']) segmented($(`#mk-${ch}`), v => {
    const m = S.markers[ch], had = m.n;
    m.n = Number(v);
    for (let i = had; i < m.n; i++) if (!inView(m.t[i]) || m.t[0] === m.t[1]) home(ch, i);
    if (m.n) selected = ch + m.n;
    changed();
  });
  $('#mk-home').onclick = () => { for (const ch of ['A', 'B']) { home(ch, 0); home(ch, 1); } changed(); };
  const inView = t => Math.abs(t + S.hpos) <= XDIV / 2 * S.tdiv;
  function home(ch, i) { S.markers[ch].t[i] = ((i ? 2 : -2) + (ch === 'B' ? 0.5 : 0)) * S.tdiv - S.hpos; }

  fill($('#fft-top'), [10, 0, -10, -20, -30, -40, -50, -60, -70, -80].map(v => [v, `${v} dB`.replace('-', '−')]));
  fill($('#fft-range'), [40, 60, 80, 100, 120, 140].map(v => [v, `${v} dB`]));
  segmented($('#fft-show'), v => { S.fft.show = v; changed(); });
  segmented($('#fft-log'), v => { S.fft.log = v === 'true'; changed(); });
  segmented($('#fft-size'), v => { S.fft.size = Number(v); changed(); });
  segmented($('#fft-average'), v => { S.fft.average = v === 'true'; changed(); });
  $('#fft-top').onchange = e => { S.fft.top = Number(e.target.value); changed(); };
  $('#fft-range').onchange = e => { S.fft.range = Number(e.target.value); changed(); };

  segmented($('#average'), v => { S.average = Number(v); averager.reset(); changed(); });
  segmented($('#persist'), v => { S.persist = Number(v); changed(); });
  segmented($('#wav-all'), v => { S.wavAll = v === 'true'; changed(); });

  // Copies the settings into the controls.
  function sync() {
    const T = S.trigger;
    $('#tdiv').value = S.tdiv;
    $('#hpos').value = S.hpos / S.tdiv;
    press($('#trig-src'), T.src); press($('#trig-mode'), T.mode); press($('#trig-slope'), T.slope);
    $('#level').value = T.level / S[T.src].vdiv + S[T.src].pos;
    $('#level-out').textContent = si(T.level, 'V', 3);
    for (const name of ['A', 'B', 'M']) {
      const el = panel[name], ch = S[name];
      for (const k of ['on', 'cal']) if (k in ch) $(`[data-k=${k}]`, el).checked = ch[k];
      for (const k of ['src', 'calFile', 'vdiv', 'pos', 'op']) if (k in ch) $(`[data-k=${k}]`, el).value = ch[k];
      if (name === 'M') continue;
      $('[data-k=cal]', el).disabled = !ch.calFile;
      $('.input-row', el).hidden = !(ch.src.startsWith('mic:') && inputs[name] > 1);
      press($('.seg', el), ch.input);
      press($(`#mk-${name}`), S.markers[name].n);
    }
    press($('#average'), S.average); press($('#persist'), S.persist); press($('#wav-all'), S.wavAll);
    const combining = S.average > 1 || S.persist !== 0, rolling = T.mode === 'auto' && S.tdiv >= ROLL_FROM;
    $('#sweep-clear').disabled = !combining;
    $('#sweep-note').textContent = combining && rolling ? 'Paused while the display rolls. Use Normal mode or a faster time/div.'
      : S.average > 1 && T.mode === 'single' ? 'Averaging is not used in Single mode.' : '';
    for (const id of ['csv', 'wav', 'fft']) $(`#save-${id}`).disabled = !started;
    $('#save-fft').hidden = S.fft.show === 'off';
    $('#export-note').textContent = `CSV holds what is on screen. WAV holds channels A and B, ${S.wavAll ? 'from the last Run up to now, 43 s at most' : 'on screen only'}.`;
    for (const k of ['show', 'log', 'size', 'average']) press($(`#fft-${k}`), S.fft[k]);
    for (const k of ['top', 'range']) $(`#fft-${k}`).value = S.fft[k];
    $('#align').textContent = aligner ? 'Cancel' : S.skew || aligned ? 'Align again' : 'Align with a clap';
    $('#align').disabled = !started || !S.A.src || !S.B.src;
    $('#align-clear').hidden = !aligned || !!aligner;
    $('#align-note').textContent = aligner ? 'Listening. Clap once now.'
      : aligned ? `B was ${S.skew ? `${si(Math.abs(S.skew) / FS, 's', 3)} ${S.skew > 0 ? 'later' : 'earlier'} than` : 'already in step with'} A. This is now corrected.`
      : 'Removes the delay between two microphones. Hold them side by side, press the button and clap once.';
    const separate = S.A.src.startsWith('mic:') && S.B.src.startsWith('mic:') && S.A.src !== S.B.src;
    $('.note', panel.B).hidden = !separate;
    $('.note', panel.B).textContent = 'A and B are separate devices, each with its own clock. Align them with a clap, and again now and then, because they drift apart.';
    $('#run').textContent = acq.running && started ? 'Stop' : 'Run';
    $('#undo').disabled = !undoStack.length;
  }

  // ---- Sources and calibration -------------------------------------------------
  const TESTS = [['test:sine', 'Test: 1 kHz sine'], ['test:late', 'Test: 1 kHz sine, 90° later'], ['test:square', 'Test: 250 Hz square']];
  function sourceName(ch) {
    const o = [...$('[data-k=src]', panel[ch]).options].find(x => x.value === S[ch].src);
    return o ? o.text : '';
  }
  function fillSources() {
    for (const ch of ['A', 'B'])
      fill($('[data-k=src]', panel[ch]), [['', 'None'], ...mics.map((m, i) => ['mic:' + m.deviceId, m.label || `Microphone ${i + 1}`]), ...TESTS]);
  }

  // Matches "Microphones/UMIK-1 (SN ...)" to a device called "Microphone (UMIK-1)".
  function matchingFiles(label) {
    return cals.filter(c => {
      const model = c.mic.replace(/\(.*?\)/g, '').trim().toLowerCase();
      return model && label.toLowerCase().includes(model);
    });
  }
  function pickCalibration(name) {
    const mic = mics.find(m => 'mic:' + m.deviceId === S[name].src);
    const files = mic ? matchingFiles(mic.label) : [];
    // Two microphones of one model look alike here, so then the user has to choose.
    const sure = new Set(files.map(f => f.mic)).size === 1;
    if (!files.some(f => f.id === S[name].calFile)) {
      S[name].calFile = sure ? files[0].id : '';
      S[name].cal = false;
    }
    applyCalibration(name);
  }
  function applyCalibration(name) {
    if (!started) return;
    const file = cals.find(c => c.id === S[name].calFile);
    try {
      audio.setCorrection(name, file ? designCorrection(parseCalibration(file.text), FS) : null);
    } catch (e) {
      say(`${file.file}: ${e.message}`, true);
      S[name].calFile = ''; S[name].cal = false;
      audio.setCorrection(name, null);
    }
  }
  async function applySource(name) {
    changed();
    if (!started) { if (S[name].src) await start(false); return; }
    const src = S[name].src;
    try {
      const n = await audio.setSource(name, src, S[name].input);
      if (n !== null) inputs[name] = n;
    } catch (e) {
      if (S[name].src !== src) return;
      S[name].src = '';
      await audio.setSource(name, '', 0);
      say(`Could not open that microphone: ${e.message}`, true);
    }
    changed();
  }
  function onLost(src) {
    for (const ch of ['A', 'B']) if (S[ch].src === src) {
      S[ch].src = ''; setSkew(0); applySource(ch);
      say(`Channel ${ch}: the microphone was disconnected`, true);
    }
  }

  async function start(withMics) {
    try {
      await audio.start();
      if (withMics) await audio.askPermission();
      mics = await audio.listMics();
    } catch (e) {
      const text = { NotAllowedError: 'Microphone access is blocked. Allow it with the icon in the address bar, then try again.', NotFoundError: 'No microphone was found.' }[e.name];
      say(text || `Could not start audio: ${e.message}`, true);
      return;
    }
    started = true;
    fillSources();
    for (const ch of ['A', 'B'])
      if (S[ch].src.startsWith('mic:') && !mics.some(m => 'mic:' + m.deviceId === S[ch].src)) S[ch].src = '';
    if (withMics && !S.A.src.startsWith('mic:')) {
      const best = mics.find(m => matchingFiles(m.label).length) || mics[0];
      S.A.src = best ? 'mic:' + best.deviceId : '';
      if (S.B.src.startsWith('test:')) S.B.src = '';
      pickCalibration('A');
    }
    $('#welcome').hidden = true;
    say('');
    for (const ch of ['A', 'B']) applyCalibration(ch);
    startSweep();
    await Promise.all(['A', 'B'].map(applySource));
  }
  $('#connect').onclick = () => start(true);
  $('#demo').onclick = () => { S.A.src = 'test:sine'; S.B.src = 'test:late'; S.A.on = S.B.on = true; start(false); };
  navigator.mediaDevices.addEventListener('devicechange', async () => {
    if (!started) return;
    mics = await audio.listMics(); fillSources(); sync();
  });

  // ---- Aligning A and B ------------------------------------------------------------
  let aligned = false;
  function setSkew(samples, done) {
    // Keep a waveform that was triggered by B in place on the shared time axis.
    if (acq.record && acq.record.kind === 'triggered' && S.trigger.src === 'B') acq.record.trigger -= samples - S.skew;
    S.skew = samples; aligned = !!done;
    if (aligner) { aligner.cancel(); aligner = null; }
  }
  $('#align').onclick = () => {
    if (aligner) { aligner.cancel(); aligner = null; return sync(); }
    aligner = new ClapAligner(FS, result => {
      aligner = null;
      if (result.error) say(result.error, true);
      else { setSkew(result.delay, true); say('Channels A and B are aligned'); }
      changed();
    });
    sync();
  };
  $('#align-clear').onclick = () => { setSkew(0); changed(); };

  // ---- Acquisition ---------------------------------------------------------------
  function startSweep() { acq.run(); analysis.reset(); averager.reset(); persistence.reset(); }

  // ---- Averaging and persistence ---------------------------------------------------
  acq.onSweep = view => {
    if (S.average > 1 && S.trigger.mode !== 'single') averager.add(view, S.average);
    if (S.persist) {
      const span = XDIV * S.tdiv * FS;
      const traces = ['A', 'B', 'M'].filter(ch => isActive(S, ch)).map(ch => {
        const { vdiv, pos } = S[ch];
        return { ch, ...reader(S, view, ch), row: v => 0.5 - (v / vdiv + pos) / YDIV };
      });
      persistence.add(traces, view.trigger - S.hpos * FS - span / 2, span, acq.total / FS);
    }
  };

  // Earlier sweeps no longer match once a setting that shapes them changes.
  function checkSweeps() {
    const channel = ch => [S[ch].src, S[ch].input, S[ch].cal, S[ch].calFile, S[ch].op];
    const common = [S.tdiv, S.hpos, S.trigger, S.skew, S.A.src, S.A.input, S.B.src, S.B.input];
    const avgKey = JSON.stringify(common);
    const persistKey = JSON.stringify([common, S.persist > 0 || S.persist, ...['A', 'B', 'M'].flatMap(ch => [channel(ch), S[ch].vdiv, S[ch].pos])]);
    // A stopped average stays, so it can be zoomed and measured.
    if (avgKey !== checkSweeps.avgKey && acq.running) {
      const half = XDIV / 2 * S.tdiv;
      averager.configure(Math.max(0, (half + S.hpos) * FS) + Math.max(0, -S.skew), Math.max(0, (half - S.hpos) * FS) + Math.max(0, S.skew));
      checkSweeps.avgKey = avgKey;
    }
    if (persistKey !== checkSweeps.persistKey) { persistence.reset(); checkSweeps.persistKey = persistKey; }
  }
  $('#sweep-clear').onclick = () => { averager.reset(); persistence.reset(); dirty = true; };

  const usesAverage = view => S.average > 1 && S.trigger.mode !== 'single' && averager.count > 0 && !!view && view.kind === 'triggered';
  // What the display shows: the average if there is one, otherwise the record itself.
  const shown = view => usesAverage(view) ? averager.view() : view;

  let historyCanvas, historyPixels;
  function drawHistory() {
    if (!S.persist || persistence.empty) return null;
    const { COLS, ROWS } = Persistence;
    if (!historyCanvas) {
      historyCanvas = document.createElement('canvas');
      historyCanvas.width = COLS; historyCanvas.height = ROWS;
      historyPixels = new ImageData(COLS, ROWS);
    }
    const layers = ['A', 'B', 'M'].filter(ch => isActive(S, ch))
      .map(ch => [ch, [1, 3, 5].map(i => parseInt(Display.COLOR[ch].slice(i, i + 2), 16))]);
    persistence.paint(historyPixels.data, layers, acq.total / FS, S.persist);
    historyCanvas.getContext('2d').putImageData(historyPixels, 0, 0);
    return historyCanvas;
  }
  function onBlock(chunks) {
    ['A', 'B'].forEach((ch, i) => {
      if (acq.running && chunks[2 * i].some(v => Math.abs(v) >= 0.999)) clipUntil[ch] = acq.total + FS / 2;
    });
    if (aligner) aligner.push(chunks[0], chunks[2]);
    acq.push(chunks);
    if (acq.running) dirty = true;
  }
  acq.onStop = () => { sync(); dirty = true; };
  $('#run').onclick = () => {
    if (!started) return start(true);
    if (acq.running) acq.stop(); else { startSweep(); checkSweeps(); }
    sync(); dirty = true;
  };

  function status(view) {
    if (!started) return 'Ready';
    if (!acq.running) return 'Stopped';
    if (!view) return 'Waiting';
    return { triggered: S.trigger.mode === 'auto' ? 'Triggered' : 'Captured', auto: 'Untriggered', roll: 'Rolling' }[view.kind];
  }

  // ---- Auto set ---------------------------------------------------------------------
  const AUTO_KEYS = ['tdiv', 'hpos', 'A', 'B', 'M', 'trigger', 'fft'];
  $('#auto').onclick = () => {
    const view = acq.view(), n = 32768;
    const { start: first, end: last } = view ? validRange(S, view) : { start: 0, end: 0 };
    if (last - first < 4096) return say('Auto set needs a moment of signal first.');
    const active = ['A', 'B'].filter(ch => S[ch].src);
    if (!active.length) return say('Choose a source for channel A or B first.');
    const before = {};
    for (const k of AUTO_KEYS) before[k] = structuredClone(S[k]);
    undoStack.push(before);

    // While running, use the newest samples. When stopped, use what is on screen.
    let to = last;
    if (!acq.running) to = clamp(Math.round(view.trigger + n / 2), Math.min(last, first + n), last);
    const from = Math.max(first, to - n);
    const loudest = [];
    const measure = ch => {
      const x = reader(S, view, ch).copy(from, new Float32Array(to - from)).map(v => v || 0);
      const peak = spectrumPeak(powerSpectra([x], n)[0], FS);
      if (peak) loudest.push(peak.db);
      return analyze(x, FS);
    };
    for (const ch of active) S[ch].on = true;
    const shown = [...active, ...(isActive(S, 'M') ? ['M'] : [])];
    const slots = { 1: [0], 2: [2, -2], 3: [2.65, 0, -2.65] }[shown.length];
    const height = { 1: 6, 2: 3.2, 3: 2.4 }[shown.length];
    const found = {};
    shown.forEach((ch, i) => {
      const m = found[ch] = measure(ch);
      S[ch].vdiv = stepAtLeast(ch === 'M' ? MDIV : VDIV, m.vpp / height);
      S[ch].pos = clamp(slots[i] - (m.min + m.max) / 2 / S[ch].vdiv, -4, 4);
    });

    // Trigger on a repeating signal if there is one, otherwise on the larger one.
    const src = [...active].sort((a, b) => (found[b].freq > 0) - (found[a].freq > 0) || found[b].vpp - found[a].vpp)[0];
    const { freq, min, max } = found[src];
    S.trigger = { src, level: (min + max) / 2, slope: 1, mode: 'auto' };
    S.tdiv = freq ? stepAtLeast(TDIV, 2.5 / freq / XDIV) : 5e-3;
    S.hpos = 0;
    if (loudest.length) S.fft.top = clamp(Math.ceil((Math.max(...loudest) + 3) / 10) * 10, -80, 10);
    changed();
    say(freq ? `Auto set: about ${si(freq, 'Hz', 3)} on channel ${src}` : 'Auto set: no steady pitch found, so time/div is 5 ms');
  };
  $('#undo').onclick = () => {
    const old = undoStack.pop();
    // Auto set never touches sources, calibration or markers, so undo leaves them alone too.
    for (const k of AUTO_KEYS) {
      if (k === 'A' || k === 'B') Object.assign(S[k], { on: old[k].on, vdiv: old[k].vdiv, pos: old[k].pos });
      else if (k === 'M') Object.assign(S.M, { vdiv: old.M.vdiv, pos: old.M.pos });
      else if (k === 'fft') S.fft.top = old.fft.top;
      else S[k] = old[k];
    }
    changed();
    say('Settings restored to before Auto set');
  };

  // ---- Drawing and saving --------------------------------------------------------------
  const canvas = $('#scope'), ctx = canvas.getContext('2d');
  const env = view => ({
    view: shown(view), fs: FS, status: status(view), selected, hover,
    history: S.fft.show === 'full' ? null : drawHistory(),
    sweeps: [usesAverage(view) && `Avg ${averager.count < S.average ? `${averager.count} of ` : ''}${S.average}`,
      S.persist && `Persist ${S.persist < 0 ? 'hold' : `${S.persist} s`}`].filter(Boolean).join('  '),
    measure: analysis.measure(S, view, acq.total, acq.running),
    spectrum: analysis.spectrum(S, view, acq.total, acq.running),
    sourceName: { A: sourceName('A'), B: sourceName('B') },
    clip: { A: clipUntil.A > acq.total, B: clipUntil.B > acq.total },
  });
  function frame() {
    requestAnimationFrame(frame);
    if (!dirty) return;
    dirty = false;
    const dpr = devicePixelRatio, w = canvas.clientWidth, h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    Display.draw(ctx, w, h, S, env(acq.view()));
  }
  new ResizeObserver(() => { dirty = true; }).observe(canvas);

  $('#save').onclick = () => {
    const out = document.createElement('canvas'), W = 1280, H = 800;
    out.width = W * 2; out.height = H * 2;
    const c = out.getContext('2d'), d = new Date();
    c.scale(2, 2);
    Display.draw(c, W, H, S, { ...env(acq.view()), selected: null, hover: null, date: d.toLocaleString() });
    out.toBlob(blob => download(blob, 'png', d));
  };

  function download(blob, ending, d = new Date()) {
    const p = x => String(x).padStart(2, '0');
    const name = `scope_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`
      + (ending.includes('.') ? `_${ending}` : `.${ending}`);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    say(`Saved ${name} to your downloads folder`);
  }

  // The samples of each channel that are on screen, or everything recorded.
  function samples(channels, all) {
    const live = { rings: acq.rings, mask: acq.mask, start: acq.start, end: acq.total, trigger: acq.total };
    const view = all ? live : shown(acq.view());
    if (!view) return null;
    const range = validRange(S, view), left = view.trigger - (S.hpos + XDIV / 2 * S.tdiv) * FS;
    const from = all ? range.start : Math.max(range.start, Math.ceil(left));
    const to = all ? range.end : Math.min(range.end, Math.floor(left + XDIV * S.tdiv * FS) + 1);
    if (to <= from) return null;
    const data = channels.map(ch => reader(S, view, ch).copy(from, new Float32Array(to - from)));
    return { data, time: Float64Array.from({ length: to - from }, (_, i) => (from + i - view.trigger) / FS) };
  }
  const nothing = () => say('There is nothing on screen to save yet.');
  $('#save-csv').onclick = () => {
    const channels = ['A', 'B', 'M'].filter(ch => isActive(S, ch)), got = channels.length && samples(channels, false);
    if (!got) return nothing();
    const name = ch => ch !== 'M' ? `${ch} (V)` : Display.mathLabel(S.M.op) + (MATH[S.M.op].unit && ` (${MATH[S.M.op].unit})`);
    saveCsv([{ name: 'Time (s)', values: got.time }, ...channels.map((ch, i) => ({ name: name(ch), values: got.data[i] }))], 'csv');
  };
  $('#save-wav').onclick = () => {
    const channels = ['A', 'B'].filter(ch => isActive(S, ch)), got = channels.length && samples(channels, S.wavAll);
    if (!got) return nothing();
    download(new Blob([Export.wav(got.data, FS)], { type: 'audio/wav' }), 'wav');
  };
  $('#save-fft').onclick = () => {
    const spec = analysis.spectrum(S, acq.view(), acq.total, acq.running);
    if (!spec) return nothing();
    const power = Object.entries(spec.power);
    saveCsv([{ name: 'Frequency (Hz)', values: power[0][1].map((_, k) => k * spec.bin) },
      ...power.map(([ch, p]) => ({ name: `${ch === 'M' ? Display.mathLabel(S.M.op) : ch} (dB)`, values: p.map(DSP.db) }))], 'spectrum.csv');
  };
  // The byte-order mark makes Excel read symbols such as × and ÷ correctly.
  function saveCsv(columns, ending) {
    download(new Blob(['\ufeff', Export.csv(columns)], { type: 'text/csv' }), ending);
  }

  // ---- Dragging on the display ------------------------------------------------------------
  const geo = () => geometry(S, canvas.clientWidth, canvas.clientHeight);
  function hit(x, y) {
    const g = geo(), T = S.trigger;
    if (!g.wave) return null;
    if (x > g.left + g.w - 4 && Math.abs(y - clamp(g.y(T.level, T.src), g.top, g.top + g.h)) < 14) return { kind: 'level' };
    if (x < g.left + 2) for (const ch of ['A', 'B', 'M'])
      if (isActive(S, ch) && Math.abs(y - clamp(g.y(0, ch), g.top, g.top + g.h)) < 10) return { kind: 'pos', ch };
    if (y < g.top || y > g.top + g.h) return null;
    let best = null;
    for (const ch of ['A', 'B']) for (let i = 0; i < S.markers[ch].n; i++) {
      // Where two markers overlap, A is picked in the top half and B in the bottom.
      const far = (ch === 'A') === (y < g.top + g.h / 2) ? 0 : 0.5;
      const d = Math.abs(x - g.x(S.markers[ch].t[i])) + far;
      if (d < 9 && (!best || d < best.d)) best = { kind: 'marker', ch, i, d };
    }
    return best || (x >= g.left && x <= g.left + g.w ? { kind: 'time' } : null);
  }
  let drag = null;
  const at = e => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const CURSOR = { level: 'ns-resize', pos: 'ns-resize', marker: 'ew-resize', time: 'grab' };
  canvas.onpointerdown = e => {
    const [x, y] = at(e);
    drag = hit(x, y);
    if (!drag) return;
    canvas.setPointerCapture(e.pointerId);
    if (drag.kind === 'marker') selected = drag.ch + (drag.i + 1);
    Object.assign(drag, { x, hpos: S.hpos });
    dirty = true;
  };
  canvas.onpointermove = e => {
    const [x, y] = at(e), g = geo();
    hover = !drag && g.spec && y >= g.spec.top && y <= g.spec.top + g.spec.h ? x : null;
    if (g.spec) dirty = true;
    if (hover !== null) { canvas.style.cursor = 'crosshair'; return; }
    if (!drag) { canvas.style.cursor = CURSOR[(hit(x, y) || {}).kind] || 'default'; return; }
    const div = (0.5 - (y - g.top) / g.h) * YDIV, c = S[S.trigger.src];
    if (drag.kind === 'level') S.trigger.level = (clamp(div, -4, 4) - c.pos) * c.vdiv;
    if (drag.kind === 'pos') S[drag.ch].pos = clamp(div, -4, 4);
    if (drag.kind === 'marker') S.markers[drag.ch].t[drag.i] = g.t(clamp(x, g.left, g.left + g.w));
    if (drag.kind === 'time') S.hpos = clamp(drag.hpos + (x - drag.x) / g.w * XDIV * S.tdiv, -10, 10);
    changed();
  };
  canvas.onpointerup = canvas.onpointercancel = () => { drag = null; };
  canvas.onpointerleave = () => { hover = null; dirty = true; };
  canvas.addEventListener('wheel', e => {
    const g = geo();
    if (!g.wave || at(e)[1] > g.top + g.h) return;
    e.preventDefault();
    S.tdiv = TDIV[clamp(TDIV.indexOf(S.tdiv) + Math.sign(e.deltaY), 0, TDIV.length - 1)];
    changed();
  }, { passive: false });
  canvas.onkeydown = e => {
    const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!d || !selected || S.markers[selected[0]].n < Number(selected[1])) return;
    e.preventDefault();
    S.markers[selected[0]].t[selected[1] - 1] += d * S.tdiv / (e.shiftKey ? 5 : 50);
    changed();
  };

  // ---- Go ------------------------------------------------------------------------------------
  try {
    const list = await (await fetch('/api/calibrations')).json();
    cals = list.map(c => ({ ...c, id: `${c.mic}/${c.file}` }));
  } catch { say('Calibration files could not be listed. Open the app with Start Oscilloscope.bat.', true); }
  for (const ch of ['A', 'B']) {
    fill($('[data-k=calFile]', panel[ch]), [['', cals.length ? 'No file' : 'No files found'], ...cals.map(c => [c.id, `${c.file.replace(/\.txt$/i, '')} · ${c.mic}`])]);
    if (!cals.some(c => c.id === S[ch].calFile)) { S[ch].calFile = ''; S[ch].cal = false; }
  }
  fillSources();
  changed();
  requestAnimationFrame(frame);
})();
