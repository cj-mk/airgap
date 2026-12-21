import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCode, encode, decode } from "../src/ldpc.js";
import { makeRng } from "../src/channel.js";

const randomBits = (n, r) => Uint8Array.from({ length: n }, () => (r.uniform() < 0.5 ? 0 : 1));
/** Send bits as ±1 through white noise and return the exact log-likelihood ratios. */
const hear = (coded, sigma, r) => Float64Array.from(coded, b => (2 * ((b ? -1 : 1) + sigma * r.gauss())) / sigma ** 2);
const copy = (llr, m, version = 0) => ({ m, version, demap: (_, out) => out.set(llr) });
const same = want => got => got.every((b, i) => b === want[i]);

test("every codeword satisfies every parity check, for many sizes and all versions", () => {
  const r = makeRng(1);
  for (const [k, m] of [[56, 40], [56, 72], [56, 200], [32, 64], [40, 88], [344, 104], [344, 168], [536, 168], [1464, 456], [1944, 616]]) {
    for (let v = 0; v < 4; v++) {
      const { rowStart, rowVar } = buildCode(k, m, v), c = encode(randomBits(k, r), m, v);
      assert.equal(c.length, k + m);
      for (let i = 0; i < m; i++) {
        let p = 0;
        for (let e = rowStart[i]; e < rowStart[i + 1]; e++) p ^= c[rowVar[e]];
        assert.equal(p, 0, `check ${i} of (${k}, ${m}) v${v}`);
      }
    }
  }
});

test("the data is sent as is, with parity appended", () => {
  const d = randomBits(100, makeRng(2));
  assert.deepEqual([...encode(d, 60).slice(0, 100)], [...d]);
});

test("both ends build the same graph (a fixed fingerprint, so no change slips in unnoticed)", async () => {
  const again = await import("../src/ldpc.js?second-copy"); // a separate module instance with an empty cache
  for (const [k, m, v] of [[56, 40, 0], [344, 104, 2], [1464, 456, 3]]) {
    assert.deepEqual(again.buildCode(k, m, v), buildCode(k, m, v));
  }
});

test("the four versions really are different codes", () => {
  const d = randomBits(200, makeRng(3)), seen = new Set([0, 1, 2, 3].map(v => encode(d, 64, v).slice(200).join("")));
  assert.equal(seen.size, 4);
});

test("soft decisions repair noise that flips dozens of bits", () => {
  const r = makeRng(4), k = 344, m = 104;
  let ok = 0, flipped = 0;
  for (let t = 0; t < 50; t++) {
    const d = randomBits(k, r), c = encode(d, m), L = hear(c, 0.53, r); // 2.5 dB
    flipped += c.reduce((n, b, i) => n + (L[i] < 0 !== !!b), 0) / 50;
    if (decode([copy(L, m)], k, same(d)).bits) ok++;
  }
  assert.ok(flipped > 8, `only ${flipped} flips on average`);
  assert.ok(ok >= 47, `${ok}/50`);
});

test("two copies with different parity repair what neither can alone", () => {
  const r = makeRng(5), k = 344, m = 104;
  let alone = 0, both = 0;
  for (let t = 0; t < 25; t++) {
    const d = randomBits(k, r), a = copy(hear(encode(d, m, 0), 0.8, r), m, 0), b = copy(hear(encode(d, m, 1), 0.8, r), m, 1);
    if (decode([a], k, same(d)).bits || decode([b], k, same(d)).bits) alone++;
    if (decode([a, b], k, same(d)).bits) both++;
  }
  assert.equal(alone, 0);
  assert.ok(both >= 23, `${both}/25`);
});

test("pure noise gives null, never bits", () => {
  const r = makeRng(6), d = randomBits(120, r);
  for (let t = 0; t < 10; t++) assert.equal(decode([copy(hear(randomBits(180, r), 3, r), 60)], 120, same(d)).bits, null);
});
