// Builds CSV and WAV files. No DOM or audio APIs, so Node can test it.
(function (root) {
  'use strict';

  // columns: [{ name, values }], all equally long. Missing values become blanks.
  function csv(columns) {
    const cell = v => Number.isFinite(v) ? String(Number(v.toPrecision(8))) : '';
    const rows = [columns.map(c => `"${c.name.replace(/"/g, '""')}"`).join(',')];
    const n = columns[0].values.length;
    for (let i = 0; i < n; i++) rows.push(columns.map(c => cell(c.values[i])).join(','));
    return rows.join('\r\n') + '\r\n';
  }

  // channels: equally long arrays. Writes 32-bit float samples, which keep full
  // precision and do not clip if calibration lifts a peak above full scale.
  function wav(channels, rate) {
    const n = channels[0].length, frame = 4 * channels.length, bytes = n * frame;
    const out = new DataView(new ArrayBuffer(58 + bytes));
    const text = (at, s) => { for (let i = 0; i < 4; i++) out.setUint8(at + i, s.charCodeAt(i)); };
    text(0, 'RIFF'); out.setUint32(4, 50 + bytes, true); text(8, 'WAVE');
    text(12, 'fmt '); out.setUint32(16, 18, true);
    out.setUint16(20, 3, true);                       // 3 = floating point
    out.setUint16(22, channels.length, true);
    out.setUint32(24, rate, true); out.setUint32(28, rate * frame, true);
    out.setUint16(32, frame, true); out.setUint16(34, 32, true); out.setUint16(36, 0, true);
    text(38, 'fact'); out.setUint32(42, 4, true); out.setUint32(46, n, true);
    text(50, 'data'); out.setUint32(54, bytes, true);
    channels.forEach((x, c) => {
      for (let i = 0; i < n; i++) out.setFloat32(58 + i * frame + 4 * c, Number.isFinite(x[i]) ? x[i] : 0, true);
    });
    return out.buffer;
  }

  const api = { csv, wav };
  if (typeof module !== 'undefined') module.exports = api; else root.Export = api;
})(globalThis);
