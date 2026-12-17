import { test } from "node:test";
import assert from "node:assert/strict";
import { convolve, roomImpulse, resample, makeRng } from "../src/channel.js";

test("convolution with a delayed impulse shifts the signal", () => {
  const y = convolve(Float32Array.from([1, 2, 3]), Float32Array.from([0, 0, 1]));
  [0, 0, 1, 2, 3].forEach((v, i) => assert.ok(Math.abs(y[i] - v) < 1e-9));
});

test("room impulse has the requested direct-to-reverberant ratio", () => {
  const h = roomImpulse(48000, { rt60: 0.5, drrDb: 3, rng: makeRng(2) });
  let tail = 0;
  for (let i = 1; i < h.length; i++) tail += h[i] * h[i];
  const drr = 10 * Math.log10(1 / tail);
  assert.ok(Math.abs(drr - 3) < 0.01, `DRR ${drr}`);
});

test("resampling preserves a slow sine", () => {
  const x = Float32Array.from({ length: 1000 }, (_, i) => Math.sin(i / 50));
  const y = resample(x, 2);
  assert.ok(Math.abs(y[400] - Math.sin(200 / 50)) < 1e-3);
});
