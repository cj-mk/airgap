import { test } from "node:test";
import assert from "node:assert/strict";
import { modulate, modulateFrame, Receiver, frameDigits, paritySize, frameSamples, MAX_BYTES, decodeWithConfidence, frameText, bytesToDigits, digitsToBytes, FLAGS } from "../src/modem.js";
import { PROFILES, toneFreq, maxFreq, rawBitRate } from "../src/profiles.js";
import { transmit } from "../src/channel.js";
import { encode } from "../src/rs.js";

const receive = (samples, sr, chunk = 1024) => {
  const out = [];
  const rx = new Receiver(sr, { onFrame: m => out.push({ ...m, text: m.ok ? frameText(m) : null }) });
  for (let i = 0; i < samples.length; i += chunk) rx.push(samples.subarray(i, i + chunk));
  return out;
};

test("profiles: tones are on the orthogonal grid and below Nyquist at 44.1 kHz", () => {
  for (const p of Object.values(PROFILES)) {
    assert.ok(maxFreq(p) < 22050 * 0.95);
    assert.ok(rawBitRate(p) > 0);
    if (p.scheme === "dpsk") {
      assert.ok(Math.abs(p.spacing * (p.toneMs / 1000) - 1) < 1e-9, "OFDM carriers must be exactly 1/T apart");
      assert.ok(Math.abs((p.base * p.toneMs) / 1000 - Math.round((p.base * p.toneMs) / 1000)) < 1e-9, "whole cycles per symbol (cyclic prefix)");
      continue;
    }
    assert.ok(p.spacing * (p.toneMs / 1000) >= 1.999, "spacing must be ≥ 2/T");
    assert.ok(maxFreq(p) < 22050 * 0.95);
    const set = new Set();
    for (let s = 0; s < 2; s++) for (let b = 0; b < p.bands; b++) for (let t = 0; t < 16; t++) set.add(toneFreq(p, b, t, s).toFixed(3));
    assert.equal(set.size, 2 * p.bands * 16, "hop sets must not overlap");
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

test("rejects empty and over-long payloads", () => {
  assert.throws(() => frameDigits([], PROFILES.fast));
  assert.throws(() => frameDigits(new Array(MAX_BYTES + 1).fill(65), PROFILES.fast));
});

test("bytes <-> digits round trip for 4-bit and 2-bit digits", () => {
  const b = [0, 255, 0xa5, 17];
  for (const bits of [2, 4]) {
    const d = bytesToDigits(b, bits);
    assert.equal(d.length, (b.length * 8) / bits);
    assert.deepEqual(digitsToBytes(d, d.map(() => 1), bits).bytes, b);
  }
});

test("header fields (flags, message id, chunk number) survive the trip", () => {
  const sr = 48000;
  const y = transmit(modulateFrame([1, 2, 3, 250], "fast", sr, { flags: FLAGS.COMPRESSED | FLAGS.ENCRYPTED, msgId: 77, seq: 2, total: 5 }), sr, { snrDb: 20, seed: 3 });
  const m = receive(y, sr)[0];
  assert.equal(m.ok, true);
  assert.deepEqual(m.data, [1, 2, 3, 250]);
  assert.deepEqual({ ...m.header, length: undefined }, { flags: 6, msgId: 77, seq: 2, total: 5, length: undefined });
});

for (const name of Object.keys(PROFILES)) {
  test(`${name}: round trip through a realistic room, with emoji and accents`, () => {
    const msg = `${name} test — café ☕ 123`;
    const room = PROFILES[name].scheme === "dpsk" ? { snrDb: 20, rt60: 0.3, drrDb: 10, seed: 7 } : { snrDb: 10, rt60: 0.4, drrDb: 4, seed: 7 }; // turbo = close range
    const m = receive(transmit(modulate(msg, name, 48000), 48000, room), 48000);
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
  const conf = cw.map(() => 0.9);
  for (const i of [0, 3, 6, 9, 12, 15]) { cw[i] ^= 0x5a; conf[i] = 0.01; } // 6 bad bytes > 4 = plain capacity
  const r = decodeWithConfidence(cw, conf, 8);
  assert.ok(r && r.erasures > 0);
  assert.deepEqual(r.data, data);
});
