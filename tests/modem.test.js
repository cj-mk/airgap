import { test } from "node:test";
import assert from "node:assert/strict";
import { modulate, Receiver, textToNibbles, paritySize, frameSamples, MAX_BYTES, decodeWithConfidence } from "../src/modem.js";
import { PROFILES, toneFreq, maxFreq, rawBitRate } from "../src/profiles.js";
import { transmit } from "../src/channel.js";
import { encode } from "../src/rs.js";

const receive = (samples, sr, chunk = 1024) => {
  const out = [];
  const rx = new Receiver(sr, { onMessage: m => out.push(m) });
  for (let i = 0; i < samples.length; i += chunk) rx.push(samples.subarray(i, i + chunk));
  return out;
};

test("profiles: tones are on the orthogonal grid and below Nyquist at 44.1 kHz", () => {
  for (const p of Object.values(PROFILES)) {
    assert.ok(p.spacing * (p.toneMs / 1000) >= 1.999, "spacing must be ≥ 2/T");
    assert.ok(maxFreq(p) < 22050 * 0.95);
    const set = new Set();
    for (let s = 0; s < 2; s++) for (let b = 0; b < p.bands; b++) for (let t = 0; t < 16; t++) set.add(toneFreq(p, b, t, s).toFixed(3));
    assert.equal(set.size, 2 * p.bands * 16, "hop sets must not overlap");
    assert.ok(rawBitRate(p) > 0);
  }
});

test("parity is ~30%, even, and fits the 255-byte codeword limit", () => {
  for (let n = 1; n <= MAX_BYTES; n++) {
    const k = paritySize(n + 2);
    assert.ok(k % 2 === 0 && k >= 8 && n + 2 + k <= 255);
  }
});

test("frame length matches the modulated signal", () => {
  const sr = 48000, p = PROFILES.fast, txt = "hello";
  const s = modulate(txt, "fast", sr, { lead: 0 });
  assert.equal(s.length, frameSamples(p, sr, 5));
});

test("rejects empty and over-long messages", () => {
  assert.throws(() => textToNibbles("", PROFILES.fast));
  assert.throws(() => textToNibbles("x".repeat(MAX_BYTES + 1), PROFILES.fast));
});

for (const name of Object.keys(PROFILES)) {
  test(`${name}: round trip through a realistic room, with emoji and accents`, () => {
    const msg = `${name} test — café ☕ 123`;
    const m = receive(transmit(modulate(msg, name, 48000), 48000, { snrDb: 10, rt60: 0.4, drrDb: 4, seed: 7 }), 48000);
    assert.equal(m.length, 1);
    assert.equal(m[0].ok, true, m[0].reason);
    assert.equal(m[0].text, msg);
    assert.equal(m[0].profile, name);
  });
}

test("sender at 44.1 kHz, receiver at 48 kHz", () => {
  const msg = "different sample rates";
  const m = receive(transmit(modulate(msg, "fast", 44100), 48000, { rateRatio: 48000 / 44100, snrDb: 20, seed: 2 }), 48000);
  assert.equal(m[0]?.text, msg);
});

test("two messages back to back are both received", () => {
  const sr = 48000;
  const a = modulate("first", "fast", sr), b = modulate("second", "robust", sr);
  const both = new Float32Array(a.length + b.length);
  both.set(a); both.set(b, a.length);
  const m = receive(transmit(both, sr, { snrDb: 20, seed: 4 }), sr);
  assert.deepEqual(m.map(x => x.text), ["first", "second"]);
});

test("chunk size doesn't matter (128-sample AudioWorklet blocks)", () => {
  const msg = "tiny chunks";
  const m = receive(transmit(modulate(msg, "fast", 48000), 48000, { snrDb: 20, seed: 9 }), 48000, 128);
  assert.equal(m[0]?.text, msg);
});

test("pure noise and speech-like babble produce no false messages", () => {
  const sr = 48000;
  const silence = new Float32Array(sr * 6);
  const noisy = transmit(silence.map((_, i) => 0.3 * Math.sin(i / 7) * Math.sin(i / 9000)), sr, { snrDb: -5, babble: true, rt60: 0, seed: 5 });
  assert.equal(receive(noisy, sr).filter(m => m.ok).length, 0);
});

test("never returns wrong text: heavy damage gives a failure, not garbage", () => {
  const sr = 48000;
  let wrong = 0;
  for (let seed = 1; seed <= 6; seed++) {
    const y = transmit(modulate("integrity matters here", "fast", sr), sr, { snrDb: -12, rt60: 0.8, drrDb: -6, seed });
    for (const m of receive(y, sr)) if (m.ok && m.text !== "integrity matters here") wrong++;
  }
  assert.equal(wrong, 0);
});

test("erasure decoding uses confidence to repair more than plain decoding could", () => {
  const data = Array.from({ length: 20 }, (_, i) => i * 7);
  const cw = encode(data, 8);
  const nib = cw.flatMap(b => [b >> 4, b & 15]);
  const conf = nib.map(() => 0.9);
  for (const i of [0, 6, 12, 18, 24, 30]) { nib[i] ^= 9; conf[i] = 0.01; } // 6 bad bytes > 4 = plain capacity
  const r = decodeWithConfidence(nib, conf, 8);
  assert.ok(r && r.erasures > 0);
  assert.deepEqual(r.data, data);
});
