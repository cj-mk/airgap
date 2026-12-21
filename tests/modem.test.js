import { test } from "node:test";
import assert from "node:assert/strict";
import { modulate, modulateFrame, frameDigits, frameLayout, frameSamples, paritySize, MAX_BYTES, FLAGS, bytesToBits, bitsToBytes, ChunkMemory, hearFrame } from "../src/modem.js";
import { PROFILES, toneFreq, maxFreq, rawBitRate, digitsPerSymbol, timing } from "../src/profiles.js";
import { chirp } from "../src/dsp.js";
import { transmit, speechLike, makeRng } from "../src/channel.js";
import { SR, receive, join } from "./helpers.js";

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

test("frame layout: whole symbols, at least 30% parity plus the checksum, for every length and mode", () => {
  for (const p of Object.values(PROFILES)) for (let n = 1; n <= MAX_BYTES; n++) {
    const lay = frameLayout(p, n);
    assert.ok(lay.payloadBits - 8 * (n + 3) >= 8 * (paritySize(n + 2) - 1));
    const symbols = lay.headerSymbols + lay.payloadSymbols;
    if (n % 60 === 1) assert.equal(frameDigits(new Array(n).fill(7), p).length, symbols * digitsPerSymbol(p));
  }
});

test("frame length matches the modulated signal", () => {
  assert.equal(modulate("hello", "fast", SR, { lead: 0 }).length, frameSamples(PROFILES.fast, SR, 5));
});

test("rejects empty and over-long payloads", () => {
  assert.throws(() => frameDigits([], PROFILES.fast));
  assert.throws(() => frameDigits(new Array(MAX_BYTES + 1).fill(65), PROFILES.fast));
});

test("bytes <-> bits round trip", () => {
  const b = [0, 255, 0xa5, 17];
  assert.deepEqual(bitsToBytes(bytesToBits(b)), b);
});

test("the sound never clips, in any mode or parity version", () => {
  for (const name of Object.keys(PROFILES)) for (const version of [0, 1, 2, 3])
    assert.ok(modulateFrame([1, 2, 3], name, SR, { version }, { volume: 1 }).every(v => Math.abs(v) <= 1.0001), name);
});

test("header fields (flags, message id, chunk number, version) survive the trip", () => {
  const y = transmit(modulateFrame([1, 2, 3, 250], "fast", SR, { flags: FLAGS.COMPRESSED | FLAGS.ENCRYPTED, msgId: 77, seq: 2, total: 5, version: 3 }), SR, { snrDb: 20, seed: 3 });
  const m = receive(y)[0];
  assert.equal(m.ok, true);
  assert.deepEqual(m.data, [1, 2, 3, 250]);
  assert.deepEqual(m.header, { flags: 6, msgId: 77, seq: 2, total: 5, length: 4, version: 3 });
});

test("the longest chunk gets through in the fastest mode", () => {
  const data = Array.from({ length: MAX_BYTES }, (_, i) => (i * 73) & 255);
  assert.deepEqual(receive(transmit(modulateFrame(data, "ultra", SR), SR, { snrDb: 12, drrDb: 10, seed: 2 }), { profiles: ["ultra"] })[0]?.data, data);
});

for (const name of Object.keys(PROFILES)) {
  test(`${name}: round trip through a realistic room, with emoji and accents`, () => {
    const msg = `${name} test — café ☕ 123`;
    const room = PROFILES[name].scheme === "dpsk" ? { snrDb: 20, rt60: 0.3, drrDb: 10, seed: 7 } : { snrDb: 10, rt60: 0.4, drrDb: 4, seed: 7 }; // turbo = close range
    const m = receive(transmit(modulate(msg, name, SR), SR, room));
    assert.equal(m.length, 1);
    assert.equal(m[0].ok, true, m[0].reason);
    assert.equal(m[0].text, msg);
    assert.equal(m[0].profile, name);
  });
}

test("no mode's chirp is mistaken for another's while all six are being listened for", () => {
  for (const name of ["turbo", "robust"]) for (let seed = 0; seed < 6; seed++) {
    const got = receive(transmit(modulate("which mode", name, SR), SR, { snrDb: 18, rt60: 0.3, drrDb: 10, seed, pad: 0.3 + seed * 0.013 }));
    assert.deepEqual(got.map(m => [m.profile, m.text]), [[name, "which mode"]], `seed ${seed}`);
  }
});

test("sender at 44.1 kHz, receiver at 48 kHz, and the other way round", () => {
  const msg = "different sample rates";
  for (const name of ["fast", "turbo"]) for (const [a, b] of [[44100, 48000], [48000, 44100]])
    assert.equal(receive(transmit(modulate(msg, name, a), b, { rateRatio: b / a, snrDb: 20, drrDb: 12, seed: 2 }), { sr: b, profiles: [name] })[0]?.text, msg, `${name} ${a}`);
});

test("two messages back to back are both received", () => {
  const both = join(modulate("first", "fast", SR), modulate("second", "robust", SR));
  assert.deepEqual(receive(transmit(both, SR, { snrDb: 20, seed: 4 })).map(x => x.text), ["first", "second"]);
});

test("chunk size doesn't matter (128-sample blocks, or everything at once)", () => {
  const y = transmit(modulate("tiny chunks", "fast", SR), SR, { snrDb: 20, seed: 9 });
  for (const chunk of [128, y.length]) assert.equal(receive(y, { chunk, profiles: ["fast"] })[0]?.text, "tiny chunks");
});

// ---------- hard conditions: v2.9 lost all or most of these ----------
const count = (name, channel, n = 6) => {
  let ok = 0;
  for (let seed = 1; seed <= n; seed++) ok += receive(transmit(modulate("hard conditions", name, SR), SR, { rt60: 0.3, drrDb: 10, ...channel, seed }), { profiles: [name] }).some(m => m.text === "hard conditions");
  return ok;
};
for (const [name, snrDb] of [["fast", -11], ["party", -11], ["robust", -18], ["quiet", -17], ["turbo", -2], ["ultra", 2]])
  test(`${name}: works at an SNR of ${snrDb} dB`, () => assert.ok(count(name, { snrDb }) >= 5));
test("fast: works when echoes carry four times the energy of the direct sound", () => assert.ok(count("fast", { snrDb: 10, rt60: 0.7, drrDb: -6 }) >= 5));
test("ultra: works when the two devices' clocks differ by 0.03%", () => assert.ok(count("ultra", { snrDb: 6, rateRatio: 1.0003 }) >= 5));
test("fast: works with a hum and a whistle right on top of its tones", () => assert.ok(count("fast", { snrDb: 5, hum: [[1850, 0], [2600, 0]] }) >= 5));
test("party: works with people talking 20 dB louder", () => assert.ok(count("party", { snrDb: 15, speechDb: 20 }) >= 5));

// ---------- never wrong, never confused ----------
test("noise and people talking produce no messages, and hardly any false alarms", () => {
  const r = makeRng(5), n = SR * 8, talk = speechLike(n, SR, makeRng(8)).x;
  assert.equal(receive(Float32Array.from({ length: n }, () => 0.1 * r.gauss())).length, 0);
  const heard = receive(talk);
  assert.equal(heard.filter(m => m.ok).length, 0);
  assert.ok(heard.length <= 3, `${heard.length} false alarms`);
});

test("never returns wrong text: heavy damage gives a failure, not garbage", () => {
  for (const [name, snrDb] of [["fast", -14.5], ["turbo", -6], ["ultra", -2]]) for (let seed = 1; seed <= 8; seed++)
    for (const m of receive(transmit(modulate("integrity matters here", name, SR), SR, { snrDb, seed }), { profiles: [name] })) if (m.ok) assert.equal(m.text, "integrity matters here");
});

// ---------- combining re-sent copies ----------
const SAY = "say that again please";
/** One frame whose payload (not its header) is buried in fresh noise, `level` times as loud as the frame. */
function damaged(name, header, level, seed) {
  const p = PROFILES[name], T = timing(p, SR), r = makeRng(seed);
  const x = modulateFrame([...SAY].map(c => c.charCodeAt(0)), name, SR, header, { lead: 0.2 });
  const from = SR * 0.2 + T.chirp + T.gap + T.ref + frameLayout(p, 1).headerSymbols * T.symbol;
  let e = 0;
  for (let i = from; i < x.length - SR * 0.2; i++) e += x[i] ** 2;
  const rms = Math.sqrt(e / (x.length - SR * 0.2 - from));
  return x.map((v, i) => v + rms * (i < from ? 0.05 : level) * r.gauss());
}

for (const [name, level] of [["fast", 7.5], ["robust", 14.5], ["turbo", 3.8], ["ultra", 2.3]]) test(`${name}: two copies that each fail alone are decoded together`, () => {
  let lost = 0, rescued = 0;
  for (let s = 1; s <= 8; s++) {
    const h = { msgId: 5, seq: 1, total: 3 }, one = damaged(name, h, level, s), two = damaged(name, { ...h, version: 1 }, level, s + 100);
    if ([one, two].some(x => receive(x, { profiles: [name] })[0].ok)) continue;
    lost++;
    const last = receive(join(one, two), { profiles: [name] })[1];
    if (last.ok && last.copies === 2 && last.text === SAY) rescued++;
  }
  assert.ok(lost >= 4 && rescued >= 0.7 * lost, `${rescued} of ${lost} rescued`);
});

test("only copies of the SAME chunk are combined, and old ones are forgotten", () => {
  const p = PROFILES.fast, T = timing(p, SR), raw = version => {
    const x = transmit(modulateFrame([1, 2, 3, 4, 5, 6, 7, 8], "fast", SR, { msgId: 7, version }, { lead: 0 }), SR, { snrDb: -9, pad: 0.5, seed: 3 + version });
    return hearFrame(x, SR / 2 + T.chirp + T.gap, p, SR, { length: 8, flags: 0, msgId: 7, seq: 0, total: 1, version, raw: [8, 0, p.id, 7, 0, 1] });
  };
  const memory = new ChunkMemory({ maxChunks: 3, maxAge: 120 }), noise = { m: raw(0).copy.m, version: 0, demap: (_, out) => out.fill(0) };
  const lost = header => memory.decode("fast", { header, copy: noise }, 0);
  const good = raw(1);
  assert.equal(lost(good.header), null);
  assert.equal(memory.chunks.size, 1);
  for (const other of [{ msgId: 8 }, { seq: 1, total: 2 }, { length: 9 }, { flags: 1 }]) assert.notEqual(memory.key("fast", { ...good.header, ...other }), memory.key("fast", good.header));
  assert.notEqual(memory.key("party", good.header), memory.key("fast", good.header));
  assert.deepEqual(memory.decode("fast", good, 10).data, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(memory.chunks.size, 0, "a decoded chunk is forgotten");
  for (let id = 1; id <= 5; id++) lost({ ...good.header, msgId: id });
  assert.equal(memory.chunks.size, 3, "memory is bounded");
  memory.decode("fast", { header: { ...good.header, msgId: 5 }, copy: noise }, 500);
  assert.equal(memory.chunks.get(memory.key("fast", { ...good.header, msgId: 5 })).copies.length, 1, "copies from minutes ago don't count");
});

// ---------- old versions ----------
test("frames from AirGap 2.9 are rejected, and its mode IDs are never reused", () => {
  for (const p of Object.values(PROFILES)) assert.ok(p.id >= 10 && p.id < 64);
  assert.equal(new Set(Object.values(PROFILES).map(p => p.id)).size, 6);
  // The digits v2.9 sent for "old version" in Fast mode, played the way it played them.
  const digits = [0, 11, 0, 0, 0, 0, 0, 9, 0, 0, 0, 1, 8, 4, 12, 8, 1, 12, 9, 13, 6, 14, 10, 0, 6, 15, 6, 12, 6, 4, 2, 0, 7, 6, 6, 5, 7, 2, 7, 3, 6, 9, 6, 15, 6, 14, 1, 14, 8, 5, 8, 11, 11, 4, 11, 8, 6, 6, 0, 6, 10, 5, 4, 5, 10, 1, 0, 0];
  const p = PROFILES.fast, T = timing(p, SR), x = new Float32Array(SR * 3);
  x.set(chirp(p.chirp[0], p.chirp[1], T.chirp, SR), 9600);
  digits.forEach((d, i) => {
    const s = Math.floor(i / 4), at = 9600 + T.chirp + T.gap + s * T.symbol, w = (2 * Math.PI * toneFreq(p, i % 4, d, s)) / SR;
    for (let n = 0; n < T.tone; n++) x[at + n] += 0.22 * Math.sin(w * n);
  });
  const got = receive(x, { profiles: ["fast"] });
  assert.ok(got.length >= 1 && got.every(m => !m.ok), JSON.stringify(got));
});
