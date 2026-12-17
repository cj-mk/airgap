// Benchmark AirGap through the simulated acoustic channel.
//   node bench/benchmark.mjs   -> prints tables, writes docs/benchmark.json
//
// 1. Success rate vs noise for each profile (close range: modest echo).
// 2. The effect of frequency hopping on echo (fast profile, hops = 1 vs 2).
// 3. Efficiency vs the Shannon limit: net payload bits per second per Hz of bandwidth, at the
//    noise level where each profile still delivers 90% of messages.
// A trial succeeds only if the exact text comes out. Wrong-but-accepted decodes are counted too.

import { modulate, Receiver, frameText, frameSamples } from "../src/modem.js";
import { PROFILES, dataBand } from "../src/profiles.js";
import { transmit, makeRng } from "../src/channel.js";
import { writeFileSync, mkdirSync } from "node:fs";

const SR = 48000, TRIALS = 12, MSG_CHARS = 40;
const WORDS = "market maker probability option delta gamma signal noise warwick maths sound phone laptop message quick brown fox".split(" ");

function randomMessage(rng) {
  let s = "";
  while (s.length < MSG_CHARS) s += WORDS[Math.floor(rng.uniform() * WORDS.length)] + " ";
  return s.slice(0, MSG_CHARS);
}

function trial(profile, channel, seed) {
  const msg = randomMessage(makeRng(seed));
  const y = transmit(modulate(msg, profile, SR), SR, { ...channel, seed });
  let got = null;
  const rx = new Receiver(SR, { profiles: [profile], onFrame: m => { got ??= m; } });
  for (let i = 0; i < y.length; i += 4096) rx.push(y.subarray(i, i + 4096));
  return { ok: !!(got?.ok && frameText(got) === msg), wrong: !!(got?.ok && frameText(got) !== msg) };
}

function rate(profile, channel, base) {
  let ok = 0, wrong = 0;
  for (let t = 0; t < TRIALS; t++) {
    const r = trial(profile, channel, base + t);
    ok += r.ok; wrong += r.wrong;
  }
  return { success: ok / TRIALS, wrong };
}

/** Lowest SNR at which success ≥ 90%, by linear interpolation between sweep points. */
function threshold(rows, level = 0.9) {
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i];
    if (a.success < level && b.success >= level) return a.snrDb + ((level - a.success) / (b.success - a.success)) * (b.snrDb - a.snrDb);
  }
  return rows[0].success >= level ? rows[0].snrDb : null;
}

const out = { trials: TRIALS, sampleRate: SR, messageChars: MSG_CHARS, noise: {}, echo: {}, efficiency: {} };
const SNRS = [-20, -17.5, -15, -12.5, -10, -7.5, -5, -2.5, 0, 2.5, 5, 7.5, 10];
const room = { rt60: 0.3, drrDb: 10 };
let totalWrong = 0;

for (const name of ["fast", "turbo", "robust", "quiet"]) {
  out.noise[name] = SNRS.map((snrDb, k) => {
    const r = rate(name, { ...room, snrDb }, 1000 * k + 7);
    totalWrong += r.wrong;
    return { snrDb, ...r };
  });
  console.log(name.padEnd(7), out.noise[name].map(r => `${r.snrDb}:${Math.round(100 * r.success)}%`).join(" "));
  const p = PROFILES[name];
  const seconds = frameSamples(p, SR, MSG_CHARS) / SR;
  const goodput = (MSG_CHARS * 8) / seconds;                       // payload bits per second, all overhead included
  const [lo, hi] = dataBand(p), B = hi - lo + p.spacing;            // occupied bandwidth (Hz)
  const thr = threshold(out.noise[name]);
  // The simulator's SNR counts noise over the whole 0–24 kHz band; only the noise inside the
  // signal's band B matters, so in-band SNR = SNR_total · (fs/2) / B.
  const inband = thr == null ? null : thr + 10 * Math.log10(SR / 2 / B);
  const capacity = inband == null ? null : B * Math.log2(1 + 10 ** (inband / 10));
  out.efficiency[name] = { seconds40: seconds, goodput, bandwidth: B, thresholdSnrDb: thr, inbandSnrDb: inband, efficiency: goodput / B, shannonEfficiency: capacity && capacity / B, fractionOfShannon: capacity && goodput / capacity };
}

const DRRS = [8, 4, 2, 0, -2, -4, -6];
for (const hops of [1, 2]) {
  PROFILES.fast.hops = hops;
  out.echo[hops] = DRRS.map((drrDb, k) => ({ drrDb, ...rate("fast", { snrDb: 10, rt60: 0.7, drrDb }, 5000 + 100 * k) }));
  console.log(`fast hops=${hops}`, out.echo[hops].map(r => `${r.drrDb}:${Math.round(100 * r.success)}%`).join(" "));
  totalWrong += out.echo[hops].reduce((a, r) => a + r.wrong, 0);
}
PROFILES.fast.hops = 2;
out.totalWrongDecodes = totalWrong;
console.log(JSON.stringify(out.efficiency, null, 1));
console.log("wrong-but-accepted decodes across all trials:", totalWrong);
mkdirSync(new URL("../docs/", import.meta.url), { recursive: true });
writeFileSync(new URL("../docs/benchmark.json", import.meta.url), JSON.stringify(out, null, 2));
