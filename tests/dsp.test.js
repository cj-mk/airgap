import { test } from "node:test";
import assert from "node:assert/strict";
import { fft, tonePower, tonePhasor, toneWindow, chirp, ChirpFinder, crc24, crc8, HighPass } from "../src/dsp.js";

test("FFT of a pure cosine has a single peak, and inverse FFT round-trips", () => {
  const n = 64, re = Float64Array.from({ length: n }, (_, i) => Math.cos((2 * Math.PI * 5 * i) / n)), im = new Float64Array(n);
  const orig = re.slice();
  fft(re, im);
  assert.ok(Math.abs(re[5] - n / 2) < 1e-9 && Math.abs(re[n - 5] - n / 2) < 1e-9);
  assert.ok(Math.abs(re[6]) < 1e-9);
  fft(re, im, true);
  for (let i = 0; i < n; i++) assert.ok(Math.abs(re[i] - orig[i]) < 1e-9);
});

test("Goertzel: orthogonal tones (spacing = 2/T) barely leak into each other", () => {
  const sr = 48000, win = toneWindow(1920, 192); // 40 ms, 4 ms edges
  const x = Float32Array.from({ length: win.length }, (_, i) => Math.sin((2 * Math.PI * 2000 * i) / sr));
  const on = tonePower(x, 0, win, 2000, sr);
  for (const f of [1900, 1950, 2050, 2100]) assert.ok(tonePower(x, 0, win, f, sr) / on < 0.03, `leak at ${f} Hz`);
});

test("tonePhasor recovers amplitude and phase", () => {
  const sr = 48000, n = 1920;
  for (const ph of [0, 1, -2.5]) {
    const x = Float32Array.from({ length: n }, (_, i) => 0.3 * Math.cos((2 * Math.PI * 2025 * i) / sr + ph));
    const [re, im] = tonePhasor(x, 0, n, 2025, sr);
    assert.ok(Math.abs(Math.hypot(re, im) - (0.3 * n) / 2) < 0.1);
    assert.ok(Math.abs(Math.atan2(im, re) - ph) < 1e-3);
  }
});

const SR = 48000, C = chirp(1000, 5000, 4800, SR);
const peak = c => c.reduce((b, v, i) => (v > c[b] ? i : b), 0);

test("ChirpFinder finds a chirp at the right offset, whatever the volume", () => {
  const x = new Float32Array(20000);
  x.set(C.map(v => v * 0.01), 7321);
  const [c] = new ChirpFinder([{ samples: C, lo: 1000, hi: 5000 }], SR).correlate(x);
  assert.equal(c.length, x.length - C.length + 1);
  assert.equal(peak(c), 7321);
  assert.ok(c[7321] > 0.99, `${c[7321]}`);
});

test("ChirpFinder ignores loud sound outside the chirp's band, and tells chirps apart", () => {
  const down = chirp(5000, 1000, 4800, SR), x = Float32Array.from({ length: 20000 }, (_, i) => Math.sin((2 * Math.PI * 12000 * i) / SR));
  C.forEach((v, i) => (x[5000 + i] += v * 0.1)); // 20 dB below the whistle
  const [a, b] = new ChirpFinder([{ samples: C, lo: 1000, hi: 5000 }, { samples: down, lo: 1000, hi: 5000 }], SR).correlate(x);
  assert.equal(peak(a), 5000);
  assert.ok(a[5000] > 0.9);
  assert.ok(Math.max(...b) < 0.3);
});

test("checksums: CRC-24 check value, and both catch every 1- and 2-bit error", () => {
  const msg = [..."123456789"].map(c => c.charCodeAt(0));
  assert.equal(crc24(msg), 0x21cf02);
  for (const crc of [crc24, crc8]) for (let i = 0; i < 72; i++) for (let j = i; j < 72; j++) {
    const bad = msg.slice();
    bad[i >> 3] ^= 1 << (i & 7);
    if (j !== i) bad[j >> 3] ^= 1 << (j & 7);
    assert.notEqual(crc(bad), crc(msg));
  }
});

test("high-pass filter removes DC", () => {
  const y = new HighPass(400, 48000).process(new Float32Array(48000).fill(1));
  assert.ok(Math.abs(y[47999]) < 1e-3);
});
