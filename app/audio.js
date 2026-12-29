// Microphone and test-signal inputs, routed to the capture worklet.
(function () {
  'use strict';
  const RATE = 48000;

  class AudioInput {
    constructor(onBlock, onLost) {
      this.onBlock = onBlock;
      this.onLost = onLost;                   // called with a source id when a mic disconnects
      this.mics = new Map();                  // deviceId -> promise of { stream, node, splitter, inputs }
      this.channels = {
        A: { index: 0, token: 0, src: '', from: null, conv: null },
        B: { index: 2, token: 0, src: '', from: null, conv: null },
      };
    }

    async start() {
      if (!this.ctx) {
        this.ctx = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' });
        await this.ctx.audioWorklet.addModule('capture-worklet.js');
        this.capture = new AudioWorkletNode(this.ctx, 'capture', { numberOfInputs: 4, numberOfOutputs: 1 });
        this.capture.port.onmessage = e => this.onBlock(e.data);
        // The worklet writes nothing to its output, so the speakers stay silent.
        // The connection is only there to keep the audio graph running.
        this.capture.connect(this.ctx.destination);
        for (const ch of Object.values(this.channels)) {
          ch.bus = new GainNode(this.ctx, { channelCount: 1, channelCountMode: 'explicit' });
          ch.bus.connect(this.capture, 0, ch.index);
        }
      }
      await this.ctx.resume();
    }

    async listMics() {
      const all = await navigator.mediaDevices.enumerateDevices();
      return all.filter(d => d.kind === 'audioinput' && d.deviceId &&
        !['default', 'communications'].includes(d.deviceId));
    }

    // Asks for permission, without which the browser hides microphone names.
    async askPermission() {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach(t => t.stop());
    }

    _openMic(id) {
      if (!this.mics.has(id)) {
        const opening = (async () => {
          const stream = await navigator.mediaDevices.getUserMedia({
            audio: {
              deviceId: { exact: id },
              // These are voice-call effects that would distort a measurement.
              echoCancellation: false, noiseSuppression: false, autoGainControl: false,
              channelCount: { ideal: 2 }, sampleRate: { ideal: RATE },
            },
          });
          const track = stream.getAudioTracks()[0];
          track.addEventListener('ended', () => { this.mics.delete(id); this.onLost('mic:' + id); });
          const node = this.ctx.createMediaStreamSource(stream);
          const splitter = this.ctx.createChannelSplitter(2);
          node.connect(splitter);
          return { stream, node, splitter, inputs: track.getSettings().channelCount || 1 };
        })();
        opening.catch(() => this.mics.delete(id));
        this.mics.set(id, opening);
      }
      return this.mics.get(id);
    }

    _testSignals() {
      if (!this.tests) {
        const osc = (type, frequency, level) => {
          const o = new OscillatorNode(this.ctx, { type, frequency });
          const g = new GainNode(this.ctx, { gain: level });
          o.connect(g); o.start();
          return g;
        };
        const sine = osc('sine', 1000, 0.5);
        const late = new DelayNode(this.ctx, { delayTime: 0.00025 });
        sine.connect(late);
        this.tests = { sine, late, square: osc('square', 250, 0.2) };
      }
      return this.tests;
    }

    // src is '' (off), 'test:<name>' or 'mic:<deviceId>'. Returns the input count.
    async setSource(name, src, input) {
      const ch = this.channels[name], token = ++ch.token;
      let from = null, output = 0, inputs = 1;
      if (src.startsWith('test:')) from = this._testSignals()[src.slice(5)] || null;
      else if (src.startsWith('mic:')) {
        const mic = await this._openMic(src.slice(4));
        if (token !== ch.token) return null;  // a newer choice replaced this one
        from = mic.splitter; inputs = mic.inputs;
        output = Math.min(input, inputs - 1);
      }
      if (ch.from) ch.from.node.disconnect(ch.bus, ch.from.output);
      ch.from = from && { node: from, output };
      ch.src = src;
      if (from) from.connect(ch.bus, output);
      this._closeUnusedMics();
      return inputs;
    }

    _closeUnusedMics() {
      const used = Object.values(this.channels).map(c => c.src);
      for (const [id, opening] of this.mics) {
        if (used.includes('mic:' + id)) continue;
        opening.then(m => {
          if (Object.values(this.channels).some(c => c.src === 'mic:' + id)) return;
          m.node.disconnect();
          m.stream.getTracks().forEach(t => t.stop());
          if (this.mics.get(id) === opening) this.mics.delete(id);
        }, () => {});
      }
    }

    // Raw and corrected signals are always both captured, so calibration can be
    // switched on and off even for a waveform that is already stopped.
    setCorrection(name, taps) {
      const ch = this.channels[name];
      if (ch.conv) { ch.bus.disconnect(ch.conv); ch.conv.disconnect(); ch.conv = null; }
      if (!taps) return;
      const buffer = new AudioBuffer({ length: taps.length, numberOfChannels: 1, sampleRate: RATE });
      buffer.copyToChannel(taps, 0);
      ch.conv = new ConvolverNode(this.ctx, { disableNormalization: true, buffer });
      ch.bus.connect(ch.conv);
      ch.conv.connect(this.capture, 0, ch.index + 1);
    }
  }

  AudioInput.RATE = RATE;
  window.AudioInput = AudioInput;
})();
