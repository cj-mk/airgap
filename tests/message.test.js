import { test } from "node:test";
import assert from "node:assert/strict";
import { huffmanEncode, huffmanDecode, huffmanLengths, canonicalCodes, pack, unpack, encrypt, decrypt, chunk, Reassembler, ackPayload, parseAck, deliver, CHUNK_BYTES } from "../src/message.js";
import { FLAGS } from "../src/modem.js";
import { makeRng } from "../src/channel.js";

const enc = new TextEncoder();

test("Huffman: code lengths satisfy Kraft's equality (a complete prefix code)", () => {
  const len = huffmanLengths([5, 9, 12, 13, 16, 45]);
  const kraft = len.reduce((s, l) => s + 2 ** -l, 0);
  assert.ok(Math.abs(kraft - 1) < 1e-12);
  assert.deepEqual(len, [4, 4, 3, 3, 3, 1]); // the textbook example
});

test("Huffman: canonical codes are prefix-free", () => {
  const codes = canonicalCodes([2, 2, 3, 3, 3, 3]);
  const strs = codes.map(c => c.code.toString(2).padStart(c.len, "0"));
  for (const a of strs) for (const b of strs) if (a !== b) assert.ok(!b.startsWith(a));
});

test("Huffman round trip on English, emoji and every byte value", () => {
  for (const s of ["the quick brown fox jumps over the lazy dog", "Meet at 3pm? ☕ café — ok!", ""]) {
    const b = [...enc.encode(s)];
    assert.deepEqual(huffmanDecode(huffmanEncode(b)), b);
  }
  const all = [...Array(256).keys()];
  assert.deepEqual(huffmanDecode(huffmanEncode(all)), all);
});

test("Huffman shrinks ordinary English by roughly 40%", () => {
  const b = [...enc.encode("hello, can you send me the notes from the lecture this morning please")];
  const ratio = huffmanEncode(b).length / b.length;
  assert.ok(ratio < 0.5, `ratio ${ratio}`);
});

test("encryption round trip; wrong passphrase is rejected; ciphertext differs every time", async () => {
  const b = [...enc.encode("secret meeting at 9")];
  const c1 = await encrypt(b, "hunter2"), c2 = await encrypt(b, "hunter2");
  assert.notDeepEqual(c1, c2);
  assert.equal((c1.length - 16) % 16, 0);     // 8-byte salt + 64-bit tag + padded plaintext
  assert.deepEqual((await decrypt(c1, "hunter2")).bytes, b);
  await assert.rejects(() => decrypt(c1, "wrong"));
});

test("pack/unpack with compression and encryption", async () => {
  const text = "the library at three, bring the probability notes";
  const p = await pack(text, { passphrase: "warwick" });
  assert.ok(p.flags & FLAGS.COMPRESSED && p.flags & FLAGS.ENCRYPTED);
  assert.equal((await unpack(p.bytes, p.flags)).locked, true);
  assert.equal((await unpack(p.bytes, p.flags, "nope")).wrongPassphrase, true);
  assert.equal((await unpack(p.bytes, p.flags, "warwick")).text, text);
});

test("compression is skipped when it wouldn't help (e.g. emoji)", async () => {
  const p = await pack("😀😃😄😁😆😅");
  assert.equal(p.flags & FLAGS.COMPRESSED, 0);
  assert.equal((await unpack(p.bytes, p.flags)).text, "😀😃😄😁😆😅");
});

test("chunking and reassembly in any order, with duplicates", () => {
  const bytes = Array.from({ length: 150 }, (_, i) => i);
  const parts = chunk(bytes);
  assert.equal(parts.length, Math.ceil(150 / CHUNK_BYTES));
  const r = new Reassembler();
  const h = seq => ({ msgId: 9, seq, total: parts.length, flags: 0 });
  assert.equal(r.add(h(2), parts[2]), null);
  assert.equal(r.add(h(0), parts[0]), null);
  assert.equal(r.add(h(0), parts[0]), null);
  const done = r.add(h(1), parts[1]);
  assert.deepEqual(done.bytes, bytes);
  assert.equal(r.add(h(1), parts[1]), null); // reported once only
});

test("receipt bitmap round trip", () => {
  const have = [true, false, true, true, false, false, false, true, true];
  assert.deepEqual(parseAck(ackPayload(5, 9, have)), { msgId: 5, total: 9, have });
});

test("delivery with receipts recovers from lost chunks and lost receipts", async () => {
  const rng = makeRng(4);
  let delivered = 0, rounds = 0;
  for (let t = 0; t < 200; t++) {
    const total = 1 + Math.floor(rng.uniform() * 8);
    const have = new Array(total).fill(false);
    const res = await deliver(total, {
      transmit: async idx => idx.forEach(i => { if (rng.uniform() > 0.25) have[i] = true; }), // 25% chunk loss
      waitForAck: async () => (rng.uniform() > 0.15 ? { have: have.slice() } : null),         // 15% receipt loss
    });
    if (res.delivered) { delivered++; rounds += res.rounds; assert.ok(have.every(Boolean)); }
  }
  assert.ok(delivered >= 190, `delivered ${delivered}/200`);
  assert.ok(rounds / delivered < 2.5);
});

test("word dictionary: common words become single symbols, capitals handled", async () => {
  const { tokenize, WORDS } = await import("../src/message.js");
  const enc = new TextEncoder();
  const t = tokenize([...enc.encode("The cat")]);
  assert.equal(t.length, 2 + 4); // CAP + "the" + " cat" as bytes (cat isn't in the list)
  assert.ok(WORDS.length > 400 && new Set(WORDS).size === WORDS.length);
  for (const s of ["The THE tHe the", "don't", "théatre the", "notes:the,the.", "tHE"]) {
    const b = [...enc.encode(s)];
    assert.deepEqual(huffmanDecode(huffmanEncode(b)), b, s);
  }
});

test("pairing: both sides derive the same key and safety code; messages round-trip", async () => {
  const { newKeyPair, pairKey } = await import("../src/message.js");
  const A = await newKeyPair(), B = await newKeyPair(), C = await newKeyPair();
  const ka = await pairKey(A.kp, A.pub, B.pub), kb = await pairKey(B.kp, B.pub, A.pub), kc = await pairKey(C.kp, C.pub, A.pub);
  assert.equal(ka.code, kb.code);
  assert.notEqual(ka.code, kc.code); // a man-in-the-middle shows a different code
  const m = await pack("private", { key: ka.key });
  assert.ok(m.flags & FLAGS.PAIRED);
  assert.equal((await unpack(m.bytes, m.flags, "", kb.key)).text, "private");
  assert.equal((await unpack(m.bytes, m.flags, "", kc.key)).locked, true);
});

test("replays are flagged; padding hides length; weak passphrases are called weak", async () => {
  const { passphraseStrength } = await import("../src/message.js");
  const old = await pack("old", { passphrase: "a b c d", now: Date.now() - 3600e3 });
  assert.equal((await unpack(old.bytes, old.flags, "a b c d")).replay, true);
  const fresh = await pack("new", { passphrase: "a b c d" });
  assert.equal((await unpack(fresh.bytes, fresh.flags, "a b c d")).replay, false);
  const s1 = await pack("hi", { passphrase: "p", compress: false }), s2 = await pack("hey you", { passphrase: "p", compress: false });
  assert.equal(s1.bytes.length, s2.bytes.length); // padded to the same 16-byte block
  assert.equal(passphraseStrength("warwick").label, "weak");
  assert.equal(passphraseStrength("Tr0ub4dor&3").label, "weak");
  assert.equal(passphraseStrength("correct horse battery staple fish").label, "strong");
});

test("photos: packed without text compression, unpacked as bytes, encryption works too", async () => {
  const jpeg = [0xff, 0xd8, ...Array.from({ length: 900 }, (_, i) => (i * 37) & 255), 0xff, 0xd9];
  const p = await pack("", { image: jpeg, passphrase: "otter lamp" });
  assert.ok(p.flags & FLAGS.IMAGE && !(p.flags & FLAGS.COMPRESSED));
  const r = await unpack(p.bytes, p.flags, "otter lamp");
  assert.deepEqual(r.image, jpeg);
});

test("bigger chunks for faster modes, never above the 240-byte frame limit", async () => {
  const { chunkSize } = await import("../src/message.js");
  assert.ok(chunkSize("ultra") > chunkSize("fast") && chunkSize("ultra") <= 240 && chunkSize("robust") <= 64);
});

test("deliver tells transmit which round it is, so re-sent copies can carry new parity", async () => {
  const calls = [], acks = [{ have: [true, false] }, null, { have: [true, true] }], heard = [];
  const res = await deliver(2, { transmit: async (idx, round) => calls.push([round, ...idx]), waitForAck: async () => acks.shift(), onProgress: p => heard.push(p.heard) });
  assert.deepEqual(calls, [[1, 0, 1], [2, 1], [3, 1]]);
  assert.deepEqual(heard, [false, true, false]);
  assert.equal(res.delivered, true);
});

test("deliver says whether it never heard a receipt, or heard that chunks were lost", async () => {
  const none = await deliver(1, { transmit: async () => {}, waitForAck: async () => null, maxRounds: 2 });
  assert.deepEqual([none.delivered, none.receipts, none.missing], [false, 0, [0]]);
  const lost = await deliver(2, { transmit: async () => {}, waitForAck: async () => ({ have: [true, false] }), maxRounds: 2 });
  assert.deepEqual([lost.delivered, lost.receipts, lost.missing], [false, 2, [1]]);
});

test("a new message that happens to reuse an id is not mistaken for a repeat", () => {
  const r = new Reassembler(), h = { msgId: 9, seq: 0, total: 1, flags: 0 };
  assert.deepEqual(r.add(h, [1, 2, 3]).bytes, [1, 2, 3]);
  assert.equal(r.add(h, [1, 2, 3]), null, "a true repeat is ignored");
  assert.deepEqual(r.add(h, [4, 5, 6]).bytes, [4, 5, 6]);
});

test("the longest message fits the header's chunk count in every mode", async () => {
  const { chunkSize, MAX_PACKED_BYTES, MAX_CHUNKS } = await import("../src/message.js");
  for (const m of ["robust", "quiet", "party", "fast", "turbo", "ultra"]) assert.ok(Math.ceil(MAX_PACKED_BYTES / chunkSize(m)) <= MAX_CHUNKS);
});
