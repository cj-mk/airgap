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
  assert.ok(ratio < 0.65, `ratio ${ratio}`);
});

test("encryption round trip; wrong passphrase is rejected; ciphertext differs every time", async () => {
  const b = [...enc.encode("secret meeting at 9")];
  const c1 = await encrypt(b, "hunter2"), c2 = await encrypt(b, "hunter2");
  assert.notDeepEqual(c1, c2);
  assert.equal(c1.length, b.length + 8 + 8); // 8-byte salt + 64-bit tag
  assert.deepEqual(await decrypt(c1, "hunter2"), b);
  await assert.rejects(() => decrypt(c1, "wrong"));
});

test("pack/unpack with compression and encryption", async () => {
  const text = "the library at three, bring the probability notes";
  const p = await pack(text, { passphrase: "warwick" });
  assert.ok(p.flags & FLAGS.COMPRESSED && p.flags & FLAGS.ENCRYPTED);
  assert.deepEqual(await unpack(p.bytes, p.flags), { locked: true });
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
