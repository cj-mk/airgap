import { test } from "node:test";
import assert from "node:assert/strict";
import { toneEnergies, fskSoft, carrierPhasors, dpskSoft } from "../src/demap.js";
import { modulateFrame, frameDigits, frameLayout } from "../src/modem.js";
import { PROFILES, timing, bitsPerDigit } from "../src/profiles.js";
import { transmit } from "../src/channel.js";
import { SR } from "./helpers.js";

const DATA = [..."soft decisions"].map(c => c.charCodeAt(0));

/** Soft-demodulate a whole frame at the exact position; also return the bits that were really sent. */
function soft(name, channel) {
  const p = PROFILES[name], T = timing(p, SR), lay = frameLayout(p, DATA.length), n = lay.headerSymbols + lay.payloadSymbols;
  const x = transmit(modulateFrame(DATA, name, SR, {}, { lead: 0.5 }), SR, { rt60: 0.3, drrDb: 10, pad: 0, seed: 3, ...channel });
  const start = SR / 2 + T.chirp + T.gap, bits = bitsPerDigit(p);
  const s = p.scheme === "dpsk" ? dpskSoft(carrierPhasors(x, start, -1, n + 1, p, SR), p, SR) : fskSoft(toneEnergies(x, start, 0, n, p, SR), 0, 0, n, p);
  const sent = frameDigits(DATA, p).flatMap(d => Array.from({ length: bits }, (_, b) => (d >> (bits - 1 - b)) & 1));
  return { s, sent };
}
const zeros = n => new Float64Array(n);

for (const name of Object.keys(PROFILES)) {
  test(`${name}: every bit has the right sign and is confident in a clean room`, () => {
    const { s, sent } = soft(name, { snrDb: 25, drrDb: 20 }), out = zeros(sent.length);
    s.map(zeros(sent.length), out);
    const wrong = sent.filter((b, i) => out[i] < 0 !== !!b).length;
    assert.ok(wrong <= sent.length * 0.01, `${wrong} of ${sent.length} wrong`);
    assert.ok(s.snrDb > 10);
  });

  test(`${name}: confidence is honest: wrong bits have weaker LLRs than right ones`, () => {
    const { s, sent } = soft(name, { snrDb: PROFILES[name].scheme === "dpsk" ? -3 : PROFILES[name].bands === 2 ? -22 : -15 }), out = zeros(sent.length);
    s.map(zeros(sent.length), out);
    const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
    const right = [], wrong = [];
    sent.forEach((b, i) => (out[i] < 0 === !!b ? right : wrong).push(Math.abs(out[i])));
    assert.ok(wrong.length > 0 && mean(wrong) < 0.6 * mean(right), `${mean(wrong)} vs ${mean(right)}`);
  });

  test(`${name}: a decoder that is already certain never gets its own certainty flipped`, () => {
    const { s, sent } = soft(name, { snrDb: 10 }), out = zeros(sent.length);
    s.map(Float64Array.from(sent, b => (b ? -80 : 80)), out);
    const flipped = sent.filter((b, i) => (b ? out[i] > 5 : out[i] < -5)).length;
    assert.ok(out.every(Number.isFinite));
    assert.equal(flipped, 0);
  });
}
