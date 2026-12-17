// Benchmark AirGap through the simulated acoustic channel.
//   node bench/benchmark.mjs   -> prints tables, writes docs/benchmark.json
//
// 1. Success rate vs noise for each profile, in a moderately echoey room.
// 2. The effect of frequency hopping on echo (fast profile, hops = 1 vs 2).
// A trial succeeds only if the exact text comes out; failures are counted whether the receiver
// reported an error or missed the message entirely. Wrong-but-"successful" decodes are tracked too.

import { modulate, Receiver } from "../src/modem.js";
import { PROFILES } from "../src/profiles.js";
import { transmit, makeRng } from "../src/channel.js";
import { writeFileSync, mkdirSync } from "node:fs";

const SR = 48000, TRIALS = 16;
const WORDS = "market maker probability option delta gamma signal noise warwick maths sound phone laptop message quick brown fox".split(" ");

function randomMessage(rng, chars = 40) {
  let s = "";
  while (s.length < chars) s += WORDS[Math.floor(rng.uniform() * WORDS.length)] + " ";
  return s.slice(0, chars).trim();
}

function trial(profile, channel, seed) {
  const rng = makeRng(seed);
  const msg = randomMessage(rng);
  const y = transmit(modulate(msg, profile, SR), SR, { ...channel, seed });
  const got = [];
  const rx = new Receiver(SR, { profiles: [profile], onMessage: m => got.push(m) });
  for (let i = 0; i < y.length; i += 4096) rx.push(y.subarray(i, i + 4096));
  const m = got[0];
  return { ok: !!(m?.ok && m.text === msg), wrong: !!(m?.ok && m.text !== msg) };
}

function rate(profile, channel, base) {
  let ok = 0, wrong = 0;
  for (let t = 0; t < TRIALS; t++) {
    const r = trial(profile, channel, base + t);
    ok += r.ok; wrong += r.wrong;
  }
  return { success: ok / TRIALS, wrong };
}

const out = { trials: TRIALS, sampleRate: SR, noise: {}, echo: {}, speed: {} };

// 1. Noise sweep
const SNRS = [-20, -17.5, -15, -12.5, -10, -7.5, -5, -2.5, 0];
const room = { rt60: 0.4, drrDb: 4 };
let totalWrong = 0;
for (const name of Object.keys(PROFILES)) {
  out.noise[name] = SNRS.map((snrDb, k) => {
    const r = rate(name, { ...room, snrDb }, 1000 * k + 7);
    totalWrong += r.wrong;
    return { snrDb, ...r };
  });
  console.log(name.padEnd(7), out.noise[name].map(r => `${r.snrDb}dB:${Math.round(100 * r.success)}%`).join("  "));
  const sig = modulate("x".repeat(40), name, SR);
  out.speed[name] = { seconds40chars: sig.length / SR, charsPerSecond: 40 / (sig.length / SR) };
}

// 2. Echo: fast profile with and without frequency hopping
const DRRS = [8, 4, 2, 0, -2, -4, -6];
for (const hops of [1, 2]) {
  PROFILES.fast.hops = hops;
  out.echo[hops] = DRRS.map((drrDb, k) => ({ drrDb, ...rate("fast", { snrDb: 10, rt60: 0.7, drrDb }, 5000 + 100 * k) }));
  console.log(`fast hops=${hops}`, out.echo[hops].map(r => `${r.drrDb}dB:${Math.round(100 * r.success)}%`).join("  "));
  totalWrong += out.echo[hops].reduce((a, r) => a + r.wrong, 0);
}
PROFILES.fast.hops = 2;
out.totalWrongDecodes = totalWrong;
console.log("speed:", JSON.stringify(out.speed));
console.log("wrong-but-accepted decodes across all trials:", totalWrong);
mkdirSync(new URL("../docs/", import.meta.url), { recursive: true });
writeFileSync(new URL("../docs/benchmark.json", import.meta.url), JSON.stringify(out, null, 2));
