import { test } from "node:test";
import assert from "node:assert/strict";
import { encode, decode, gfMul, gfDiv, gfInverse, gfPow, generatorPoly, ReedSolomonError } from "../src/rs.js";
import { makeRng } from "../src/channel.js";

test("GF(256) arithmetic: inverse, division, distributivity", () => {
  for (let a = 1; a < 256; a++) assert.equal(gfMul(a, gfInverse(a)), 1);
  assert.equal(gfDiv(gfMul(37, 201), 201), 37);
  for (const [a, b, c] of [[3, 7, 200], [91, 15, 255]]) assert.equal(gfMul(a, b ^ c), gfMul(a, b) ^ gfMul(a, c));
  assert.equal(gfPow(2, 255), 1); // α has order 255
});

test("generator polynomial has α^0..α^(n-1) as roots", () => {
  const g = generatorPoly(6);
  for (let i = 0; i < 6; i++) {
    let y = g[0];
    for (let k = 1; k < g.length; k++) y = gfMul(y, gfPow(2, i)) ^ g[k];
    assert.equal(y, 0);
  }
});

test("encoding is systematic: the message is kept, parity appended", () => {
  const cw = encode([1, 2, 3, 4], 4);
  assert.deepEqual(cw.slice(0, 4), [1, 2, 3, 4]);
  assert.equal(cw.length, 8);
});

test("corrects any mix with 2·errors + erasures ≤ nsym (1000 random trials)", () => {
  const r = makeRng(11);
  for (let t = 0; t < 1000; t++) {
    const k = 1 + Math.floor(r.uniform() * 120), nsym = 2 + 2 * Math.floor(r.uniform() * 16);
    const msg = Array.from({ length: k }, () => Math.floor(r.uniform() * 256));
    const cw = encode(msg, nsym);
    const nE = Math.floor(r.uniform() * (nsym + 1));
    const nX = Math.floor(((nsym - nE) / 2) * r.uniform());
    const pos = [...cw.keys()].sort(() => r.uniform() - 0.5);
    const bad = cw.slice();
    for (const p of pos.slice(0, nE + nX)) bad[p] ^= 1 + Math.floor(r.uniform() * 255);
    assert.deepEqual(decode(bad, nsym, pos.slice(0, nE)).data, msg);
  }
});

test("too much damage is detected, not silently mis-corrected (usually)", () => {
  const r = makeRng(3);
  let detected = 0;
  for (let t = 0; t < 200; t++) {
    const msg = Array.from({ length: 40 }, () => Math.floor(r.uniform() * 256));
    const bad = encode(msg, 10);
    for (let i = 0; i < 9; i++) bad[i * 5] ^= 0x5a; // 9 errors > capacity of 5
    try { decode(bad, 10); } catch (e) { if (e instanceof ReedSolomonError) detected++; }
  }
  assert.ok(detected > 190, `only ${detected}/200 detected`);
});
