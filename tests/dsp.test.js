import { test } from "node:test";
import assert from "node:assert/strict";
import { fft, tonePower, chirp, normalisedCorrelation, crc16, HighPass } from "../src/dsp.js";

test("FFT of a pure cosine has a single peak, and inverse FFT round-trips", () => {
  const n = 64, re = Float64Array.from({ length: n }, (_, i) => Math.cos((2 * Math.PI * 5 * i) / n)), im = new Float64Array(n);
  const orig = re.slice();
  fft(re, im);
  assert.ok(Math.abs(re[5] - n / 2) < 1e-9 && Math.abs(re[n - 5] - n / 2) < 1e-9);
  assert.ok(Math.abs(re[6]) < 1e-9);
  fft(re, im, true);
  for (let i = 0; i < n; i++) assert.ok(Math.abs(re[i] - orig[i]) < 1e-9);
});

test("Goertzel: orthogonal tones (spacing = 2/T) don't leak into each other", () => {
  const sr = 48000, len = 1920; // 40 ms
  const x = Float32Array.from({ length: len }, (_, i) => Math.sin((2 * Math.PI * 2000 * i) / sr));
  const on = tonePower(x, 0, len, 2000, sr), off = tonePower(x, 0, len, 2050, sr);
  assert.ok(off / on < 1e-3, `leak ratio ${off / on}`);
});

test("normalised correlation finds a chirp at the right offset and is volume-independent", () => {
  const sr = 48000, c = chirp(1000, 5000, 4800, sr);
  const x = new Float32Array(20000);
  x.set(c.map(v => v * 0.01), 7321);
  const r = normalisedCorrelation(x, c);
  let best = 0;
  for (let i = 1; i < r.length; i++) if (r[i] > r[best]) best = i;
  assert.equal(best, 7321);
  assert.ok(r[best] > 0.999);
});

test("CRC-16/CCITT-FALSE check value", () => {
  assert.equal(crc16([..."123456789"].map(c => c.charCodeAt(0))), 0x29b1);
});

test("high-pass filter removes DC", () => {
  const y = new HighPass(400, 48000).process(new Float32Array(48000).fill(1));
  assert.ok(Math.abs(y[47999]) < 1e-3);
});
