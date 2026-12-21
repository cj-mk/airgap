// Benchmark AirGap through the simulated acoustic channel, on all CPU cores.
//   node bench/benchmark.mjs                          -> prints tables, writes docs/benchmark.json
//   TRIALS=4 OUT=/tmp/b.json node bench/benchmark.mjs -> a quick look, without touching docs/
//
// 1. Success rate vs noise for every mode, next to version 2.9 (stored in baseline-v2.9.json).
// 2. Success rate vs echo.
// 3. Combining: does a chunk get through from one copy, and from two (the second a re-send)?
// 4. Efficiency vs the Shannon limit, at the noise level where each mode delivers 90% of messages.
// A trial succeeds only if the exact text comes out. Wrong-but-accepted decodes are counted too.
import { Worker, isMainThread, parentPort } from "node:worker_threads";
import { availableParallelism } from "node:os";
import { readFileSync, writeFileSync } from "node:fs";
import { modulateFrame, Receiver, frameText, frameSamples } from "../src/modem.js";
import { PROFILES, dataBand } from "../src/profiles.js";
import { transmit, makeRng } from "../src/channel.js";

const SR = 48000, MSG_CHARS = 40, TRIALS = +(process.env.TRIALS ?? 40), COMBINE_TRIALS = Math.ceil(TRIALS / 2);
const WORDS = "market maker probability option delta gamma signal noise warwick maths sound phone laptop message quick brown fox".split(" ");

function randomMessage(rng) {
  let s = "";
  while (s.length < MSG_CHARS) s += WORDS[Math.floor(rng.uniform() * WORDS.length)] + " ";
  return s.slice(0, MSG_CHARS);
}

/** Send one message `copies` times (each re-send with fresh noise, in its next parity version). */
function trial({ profile, channel, seed, copies = 1 }) {
  const msg = randomMessage(makeRng(seed)), data = [...new TextEncoder().encode(msg)], heard = [];
  const rx = new Receiver(SR, { profiles: [profile], onFrame: m => heard.push(m) });
  const okAfter = [];
  for (let c = 0; c < copies; c++) {
    const y = transmit(modulateFrame(data, profile, SR, { version: c }), SR, { ...channel, seed: seed + 100003 * c });
    for (let i = 0; i < y.length; i += 4096) rx.push(y.subarray(i, i + 4096));
    okAfter.push(heard.some(m => m.ok && frameText(m) === msg));
  }
  return { ok: okAfter, wrong: heard.some(m => m.ok && frameText(m) !== msg) };
}

if (!isMainThread) parentPort.on("message", job => parentPort.postMessage(trial(job)));
else await main();

async function main() {
  const workers = Array.from({ length: availableParallelism() }, () => new Worker(new URL(import.meta.url)));
  const queue = [], started = Date.now();
  let done = 0, total = 0, wrong = 0;
  const feed = w => {
    const next = queue.shift();
    if (!next) { w.idle = true; return; }
    w.idle = false;
    w.once("message", r => { wrong += r.wrong; done++; next.resolve(r); feed(w); });
    w.postMessage(next.job);
  };
  const run = job => new Promise(resolve => { queue.push({ job, resolve }); total++; const w = workers.find(w => w.idle !== false); if (w) feed(w); });
  const progress = setInterval(() => process.stderr.isTTY && process.stderr.write(`\r  ${done}/${total} trials, ${Math.round((Date.now() - started) / 1000)} s `), 1000);
  const pct = v => `${Math.round(100 * v)}%`.padStart(4);

  async function rate(profile, channel, copies = 1, trials = TRIALS) {
    const seedOf = t => (7 + t * 13 + Math.round((channel.seedKey ?? channel.snrDb) * 10) * 1000) >>> 0;
    const rs = await Promise.all(Array.from({ length: trials }, (_, t) => run({ profile, channel, seed: seedOf(t), copies })));
    return Array.from({ length: copies }, (_, c) => rs.filter(r => r.ok[c]).length / trials);
  }
  const range = (a, b, step) => Array.from({ length: Math.round((b - a) / step) + 1 }, (_, i) => a + i * step);

  const v29 = JSON.parse(readFileSync(new URL("./baseline-v2.9.json", import.meta.url)));
  const out = { trials: TRIALS, combineTrials: COMBINE_TRIALS, sampleRate: SR, messageChars: MSG_CHARS, noise: {}, echo: {}, combine: {}, efficiency: {}, v29 };
  // Grids: 1 dB steps around where each mode gives out (below that nothing arrives, above it everything).
  const GRID = { robust: [-23, -17], quiet: [-22, -16], party: [-16, -11], fast: [-16, -11], turbo: [-8, -2], ultra: [-4, 3] };
  const room = { rt60: 0.3, drrDb: 10 };
  console.log(`Noise: % of messages delivered (${TRIALS} per point)`);
  for (const name of Object.keys(GRID)) {
    const [a, b] = GRID[name], xs = range(a, b, 1), ys = await Promise.all(xs.map(snrDb => rate(name, { ...room, snrDb })));
    out.noise[name] = xs.map((snrDb, i) => ({ snrDb, success: ys[i][0] }));
    console.log("  " + name.padEnd(7), out.noise[name].map(r => `${r.snrDb}:${pct(r.success)}`).join(" "));
    const p = PROFILES[name], seconds = frameSamples(p, SR, MSG_CHARS) / SR;
    const goodput = (MSG_CHARS * 8) / seconds;            // payload bits per second, all overhead included
    const [lo, hi] = dataBand(p), B = hi - lo + p.spacing; // occupied bandwidth (Hz)
    const thr = threshold(out.noise[name]);
    // The simulator's SNR counts noise over the whole 0–24 kHz band; only the noise inside the
    // signal's band B matters, so in-band SNR = SNR_total · (fs/2) / B.
    const inband = thr == null ? null : thr + 10 * Math.log10(SR / 2 / B);
    const capacity = inband == null ? null : B * Math.log2(1 + 10 ** (inband / 10));
    out.efficiency[name] = { seconds40: seconds, goodput, bandwidth: B, thresholdSnrDb: thr, v29SnrDb: v29.threshold[name], gainDb: thr == null ? null : v29.threshold[name] - thr, inbandSnrDb: inband, efficiency: goodput / B, shannonEfficiency: capacity && capacity / B, fractionOfShannon: capacity && goodput / capacity };
  }

  console.log("Echo: % delivered, by direct-to-reverb ratio (RT60 0.7 s, SNR 10 dB)");
  for (const [name, xs] of [["fast", range(-14, 0, 2)], ["robust", range(-18, -2, 2)]]) {
    const ys = await Promise.all(xs.map(drrDb => rate(name, { snrDb: 10, rt60: 0.7, drrDb, seedKey: drrDb })));
    out.echo[name] = xs.map((drrDb, i) => ({ drrDb, success: ys[i][0] }));
    console.log("  " + name.padEnd(7), out.echo[name].map(r => `${r.drrDb}:${pct(r.success)}`).join(" "));
  }

  console.log("Re-sends: % delivered after one copy / after two");
  for (const [name, xs] of [["fast", range(-19, -13, 1)], ["turbo", range(-10, -4, 1)]]) {
    const ys = await Promise.all(xs.map(snrDb => rate(name, { ...room, snrDb }, 2, COMBINE_TRIALS)));
    // "Two tries without combining" is what independent attempts would give: 1 - (1 - p)².
    out.combine[name] = xs.map((snrDb, i) => ({ snrDb, one: ys[i][0], two: ys[i][1], twoTries: 1 - (1 - ys[i][0]) ** 2 }));
    console.log("  " + name.padEnd(7), out.combine[name].map(r => `${r.snrDb}:${pct(r.one)}/${pct(r.two)}`).join(" "));
  }

  clearInterval(progress);
  if (process.stderr.isTTY) process.stderr.write("\r".padEnd(40) + "\r");
  out.totalTrials = done; out.totalWrongDecodes = wrong;
  console.log("\nSNR for 90% success:   v2.9     now    gain   of Shannon limit");
  for (const [k, e] of Object.entries(out.efficiency)) console.log("  " + k.padEnd(18), String(e.v29SnrDb).padStart(6), (e.thresholdSnrDb?.toFixed(1) ?? "?").padStart(7), (e.gainDb == null ? "?" : e.gainDb.toFixed(1) + " dB").padStart(8), (e.fractionOfShannon == null ? "?" : (100 * e.fractionOfShannon).toFixed(0) + "%").padStart(6));
  console.log(`wrong-but-accepted decodes: ${wrong} in ${done} trials (${Math.round((Date.now() - started) / 1000)} s)`);
  writeFileSync(process.env.OUT ?? new URL("../docs/benchmark.json", import.meta.url), JSON.stringify(out, null, 1) + "\n");
  await Promise.all(workers.map(w => w.terminate()));
}

/** Lowest SNR at which success reaches 90%, by linear interpolation between sweep points. */
function threshold(rows, level = 0.9) {
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i];
    if (a.success < level && b.success >= level) return a.snrDb + ((level - a.success) / (b.success - a.success)) * (b.snrDb - a.snrDb);
  }
  return null;
}
