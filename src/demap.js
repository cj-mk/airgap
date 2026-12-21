// Soft demodulation: sound -> how likely each bit is to be 0 or 1.
//
// Instead of picking the loudest pitch or the nearest phase and throwing the rest away, these work out
// the probability of EVERY possible digit and pass bit-by-bit log-likelihood ratios to the error
// correction (see ldpc.js). Both return { map(prior, out), snrDb }, where map() can be called again and
// again as the decoder grows more certain, so each symbol's bits help to settle one another.

import { tonePower, tonePhasor, toneWindow } from "./dsp.js";
import { toneFreq, carrierFreq, timing, GRAY, RAMP_MS } from "./profiles.js";

const median = arr => { const v = Float64Array.from(arr).sort(); return v[v.length >> 1] || 0; };

/** ln I₀(x), the Bessel function that appears when a tone's phase is unknown (polynomial approximation). */
function lnBesselI0(x) {
  if (x < 3.75) {
    const t = (x / 3.75) ** 2;
    return Math.log(1 + t * (3.5156229 + t * (3.0899424 + t * (1.2067492 + t * (0.2659732 + t * (0.0360768 + t * 0.0045813))))));
  }
  const t = 3.75 / x;
  return x - 0.5 * Math.log(x) + Math.log(0.39894228 + t * (0.01328592 + t * (0.00225319 - t * 0.00157565)));
}

/** Keep beliefs finite. Every use of a prior must go through this, or the subtraction in bitLLRs goes wrong. */
const clip = L => Math.max(-30, Math.min(30, L));

/** Turn weights over 2^bits digit values into extrinsic LLRs for each bit (most significant first). */
function bitLLRs(weight, bits, prior, at, out, valueOf) {
  // weight[d] already includes the priors, so each bit's own prior is taken back out at the end.
  for (let b = 0; b < bits; b++) {
    let p0 = 1e-300, p1 = 1e-300;
    for (let d = 0; d < weight.length; d++) if (((valueOf ? valueOf[d] : d) >> (bits - 1 - b)) & 1) p1 += weight[d]; else p0 += weight[d];
    out[at + b] = clip(Math.log(p0 / p1) - clip(prior[at + b]));
  }
}

/**
 * What the room sounds like just before the chirp: how far each pitch (or carrier) stands above the
 * general background, e.g. because of a hum or a whistle. `powers(at)` measures all of them at sample
 * `at`; `spots` are where to look. Returns the excess noise power at each one.
 */
function steadyTones(spots, powers) {
  const rows = spots.map(powers);
  if (!rows.length) return null;
  const mid = rows[0].map((_, t) => median(rows.map(r => r[t]))), usual = median(mid);
  return mid.map(v => (v > 4 * usual ? 1.5 * v : 0));
}
/** Up to n sample positions for blocks of `len` samples, going back from `end`. */
const spotsBefore = (end, len, n) => Array.from({ length: n }, (_, i) => end - (i + 1) * len).filter(at => at >= 0);

// ------------------------------------------------------------------------------------------------
// FSK
// ------------------------------------------------------------------------------------------------
/** Energy of every pitch in every symbol: rows of bands × tones values. */
export function toneEnergies(x, start, first, count, p, sampleRate) {
  const T = timing(p, sampleRate), win = toneWindow(T.tone, Math.round((RAMP_MS * sampleRate) / 1000));
  const measure = (at, s) => {
    const row = new Float64Array(p.bands * p.tones);
    for (let b = 0; b < p.bands; b++) for (let t = 0; t < p.tones; t++) row[b * p.tones + t] = tonePower(x, at, win, toneFreq(p, b, t, s), sampleRate);
    return row;
  };
  const rows = Array.from({ length: count }, (_, i) => measure(start + (first + i) * T.symbol, first + i));
  rows.steady = [0, 1].map(h => steadyTones(spotsBefore(start - T.gap - T.chirp, T.tone, 8), at => measure(at, h)));
  return rows;
}

/**
 * Soft FSK. The noise level is modelled as (this pitch's usual background) × (how noisy this symbol is):
 *  • per pitch: the median energy over the frame. A pitch is only used ~1/16 of the time, so its median
 *    is background: a hum or whistle sitting on a pitch stops looking like data.
 *  • per symbol: the median over all pitches. During a burst of talking it rises, so those symbols
 *    count for less, smoothly, instead of being thrown away.
 * @param all   energies of every symbol available (for the noise estimate)
 * @param from  index in `all` of the first symbol to demodulate; `count` how many
 */
export function fskSoft(all, first, from, count, p) {
  const n = p.bands * p.tones, H = p.hops, LN2 = Math.LN2;
  const row = all.map(e => median(e) / LN2 || 1e-20);             // noise per symbol
  const overall = median(row);
  const pitch = Array.from({ length: H }, () => new Float64Array(n).fill(1)); // relative noise per pitch
  for (let h = 0; h < H; h++) {
    const idx = all.map((_, i) => i).filter(i => (first + i) % H === h);
    if (idx.length < 6) continue;
    for (let t = 0; t < n; t++) {
      const r = median(idx.map(i => all[i][t] / row[i])) / LN2;
      // Few symbols give a rough estimate: trust it when it's far from normal, otherwise lean towards 1.
      const w = r > 1 + 6 / Math.sqrt(idx.length) ? 1 : idx.length / (idx.length + (12));
      pitch[h][t] = Math.max(0.2, r) ** w;
    }
  }
  // Echo: how much of a pitch's energy is still ringing `lag` symbols later. Measured where the answer is
  // clear: at the pitch that was loudest `lag` symbols ago (which is only rarely the one playing now).
  const ringing = lag => {
    const r = [];
    for (let s = lag; s < all.length; s++) for (let b = 0; b < p.bands; b++) {
      const near = lag % H ? [0, (first + s) % H ? 1 : -1] : [0]; // other hop set: the two nearest pitches
      let top = 0;
      for (let t = 1; t < p.tones; t++) if (all[s - lag][b * p.tones + t] > all[s - lag][b * p.tones + top]) top = t;
      for (const o of near) if (top + o >= 0 && top + o < p.tones) r.push((all[s][b * p.tones + top + o] - row[s]) / all[s - lag][b * p.tones + top]);
    }
    return r.length < 6 ? 0.03 : Math.max(0, Math.min(0.5, median(r) / LN2));
  };
  const lags = [1, 2].map(lag => [lag, ringing(lag)]);
  const background = (s, b, t) => {
    const h = (first + s) % H;
    let v = row[s] * pitch[h][b * p.tones + t] + (all.steady[h]?.[b * p.tones + t] ?? 0);
    // A tone spills a little into the pitches beside it (its fade in and out isn't perfectly narrow).
    // Without this, very clean audio looks as if several pitches were playing.
    const cur = all[s], o = b * p.tones;
    let loudest = 0;
    for (let i = 0; i < p.tones; i++) if (cur[o + i] > loudest) loudest = cur[o + i];
    v += 1e-4 * loudest + 0.005 * ((t > 0 ? cur[o + t - 1] : 0) + (t + 1 < p.tones ? cur[o + t + 1] : 0)) + 0.001 * ((t > 1 ? cur[o + t - 2] : 0) + (t + 2 < p.tones ? cur[o + t + 2] : 0));
    for (const [lag, g] of lags) if (s >= lag) {
      const e = all[s - lag], i = b * p.tones + t;
      if (lag % H === 0) v += g * e[i];
      else { // the other hop set's pitches sit either side of this one
        const j = (first + s) % H ? 1 : -1;
        v += g * (e[i] + (t + j >= 0 && t + j < p.tones ? e[i + j] : 0));
      }
    }
    return v;
  };
  // Signal strength per band: what's left of the energy after the expected noise.
  const strength = new Float64Array(p.bands);
  let signal = 0, noise = 0;
  for (let b = 0; b < p.bands; b++) {
    let e = 0, c = 0;
    for (let s = 0; s < all.length; s++) {
      let v = 0;
      for (let t = 0; t < p.tones; t++) v += all[s][b * p.tones + t] - row[s] * pitch[(first + s) % H][b * p.tones + t];
      if (row[s] < 3 * overall) { e += v; c++; }
    }
    strength[b] = Math.max(e / Math.max(1, c), overall);
    signal += strength[b]; noise += overall;
  }
  const mean = signal / p.bands;
  for (let b = 0; b < p.bands; b++) strength[b] = Math.sqrt(strength[b] * mean); // hedge between per-band and overall
  // Log-likelihood of each pitch being the one played.
  const metric = [];
  for (let i = 0; i < count; i++) {
    const s = from + i;
    for (let b = 0; b < p.bands; b++) {
      const m = new Float64Array(p.tones);
      let best = -Infinity;
      for (let t = 0; t < p.tones; t++) {
        const N0 = background(s, b, t), lambda = all[s][b * p.tones + t] / N0, rho = strength[b] / N0;
        const steady = lnBesselI0(2 * Math.sqrt(rho * lambda)) - rho, faded = (lambda * rho) / (1 + rho) - Math.log(1 + rho);
        const hi = Math.max(steady, faded), w = 0.9;
        m[t] = hi + Math.log(w * Math.exp(steady - hi) + (1 - w) * Math.exp(faded - hi));
        if (m[t] > best) best = m[t];
      }
      for (let t = 0; t < p.tones; t++) m[t] = Math.exp(Math.max(-60, m[t] - best));
      metric.push(m);
    }
  }
  const weight = new Float64Array(p.tones);
  const map = (prior, out) => {
    for (let g = 0; g < metric.length; g++) {
      const at = 4 * g, m = metric[g];
      const q = [0, 1, 2, 3].map(b => Math.exp(-clip(prior[at + b]))); // P(1)/P(0)
      for (let t = 0; t < p.tones; t++) weight[t] = m[t] * (t & 8 ? q[0] : 1) * (t & 4 ? q[1] : 1) * (t & 2 ? q[2] : 1) * (t & 1 ? q[3] : 1);
      bitLLRs(weight, 4, prior, at, out);
    }
  };
  return { map, snrDb: 10 * Math.log10(signal / noise) };
}

// ------------------------------------------------------------------------------------------------
// DPSK
// ------------------------------------------------------------------------------------------------
/** Complex amplitude of every carrier in symbols first … first+count-1 (symbol -1 is the reference). */
export function carrierPhasors(x, start, first, count, p, sampleRate) {
  const T = timing(p, sampleRate);
  const measure = at => {
    const re = new Float64Array(p.carriers), im = new Float64Array(p.carriers);
    for (let k = 0; k < p.carriers; k++) [re[k], im[k]] = tonePhasor(x, at, T.tone, carrierFreq(p, k), sampleRate);
    return { re, im };
  };
  const rows = Array.from({ length: count }, (_, i) => measure(start + (first + i + 1) * T.symbol + Math.round(T.cp * 0.85))); // skip most of the prefix (echoes)
  rows.steady = steadyTones(spotsBefore(start - T.gap - T.chirp, T.tone, 3), at => { const m = measure(at); return m.re.map((v, k) => v * v + m.im[k] ** 2); });
  return rows;
}

const PHASES = 32, STEP = PHASES / 4; // the unknown carrier phase, in 11.25° steps

/**
 * Soft DPSK. Comparing each symbol only with the one before it (plain differential detection) wastes
 * signal, because the "before" is noisy too. Here each carrier's true phase is tracked over the WHOLE
 * frame as a hidden Markov model: 32 possible phases, each data digit turns it by a known quarter turn,
 * and it may wander slightly. The forward–backward algorithm (BCJR) then gives the probability of every
 * digit using all the symbols before and after it.
 * @param X      phasors, starting with the reference symbol
 * @param known  digits already known at the start (the decoded header): they act as pilot tones
 */
export function dpskSoft(X, p, sampleRate, known = null) {
  const K = p.carriers, S = X.length, nk = known ? known.length / K : 0, Tsym = (p.toneMs + p.cpMs) / 1000;
  // Noise from how much each carrier's power varies between symbols: for a steady tone plus noise of
  // variance N, Var|X|² = 2·E|X|²·N - N². With pilots we can measure it directly as well.
  const pw = Array.from({ length: K }, (_, k) => X.map(r => r.re[k] ** 2 + r.im[k] ** 2));
  let P = 0, V = 0, meanSq = 0, n = 0;
  pw.forEach((w, k) => {
    if (X.steady?.[k]) return; // a hum is sitting on this carrier
    const m = w.reduce((a, v) => a + v, 0) / S;
    P += m; meanSq += m * m; n++;
    V += w.reduce((a, v) => a + (v - m) ** 2, 0) / Math.max(1, S - 1);
  });
  P /= n || 1; V /= n || 1; meanSq = meanSq / (n || 1) || 1;
  let N = P - Math.sqrt(Math.max(P * P - Math.min(V, P * P) * (P * P / meanSq), 0));
  let turn = 0; // clock difference between the devices, as phase drift in radians per symbol per Hz
  if (nk > 0) {
    const zr = new Float64Array(K), zi = new Float64Array(K);
    for (let s = 1; s <= nk; s++) for (let k = 0; k < K; k++) {
      if (X.steady?.[k]) continue; // a loud hum would drown out the pilots
      const a = X[s], b = X[s - 1], q = (GRAY[known[(s - 1) * K + k]] * Math.PI) / 2;
      const r = a.re[k] * b.re[k] + a.im[k] * b.im[k], i = a.im[k] * b.re[k] - a.re[k] * b.im[k];
      zr[k] += r * Math.cos(q) + i * Math.sin(q); zi[k] += i * Math.cos(q) - r * Math.sin(q);
    }
    let best = -Infinity;
    for (let ppm = -1000; ppm <= 1000; ppm += 25) {
      let v = 0;
      for (let k = 0; k < K; k++) { const w = 2 * Math.PI * carrierFreq(p, k) * Tsym * ppm * 1e-6; v += zr[k] * Math.cos(w) + zi[k] * Math.sin(w); }
      v -= Math.abs(ppm) * 1e-5 * Math.abs(v); // when it's a close call, assume the clocks agree
      if (v > best) { best = v; turn = 2 * Math.PI * Tsym * ppm * 1e-6; }
    }
  }
  // Likelihood of each of the 32 phases, per symbol and carrier, with the clock drift taken out.
  const like = Array.from({ length: S }, () => new Float64Array(K * PHASES));
  const floor = P / 1000;
  const usual = Math.max(N, floor, 1e-20);
  let signal = 0;
  for (let k = 0; k < K; k++) {
    N = usual + (X.steady?.[k] ?? 0);
    const mean = pw[k].reduce((a, v) => a + v, 0) / S, A = Math.sqrt(Math.max(mean - N, 0.1 * N));
    signal += Math.max(0, mean - N);
    for (let s = 0; s < S; s++) {
      const mag = (2 * A * Math.sqrt(pw[k][s])) / N, ang = Math.atan2(X[s].im[k], X[s].re[k]) - s * turn * carrierFreq(p, k);
      for (let j = 0; j < PHASES; j++) like[s][k * PHASES + j] = Math.exp(mag * (Math.cos(ang - (2 * Math.PI * j) / PHASES) - 1)) + 1e-30;
    }
  }
  const wander = 0.05, count = S - 1 - nk;
  const blur = (v, o) => { // the phase stays put, or slips one step either way
    for (let j = 0; j < PHASES; j++) o[j] = (1 - 2 * wander) * v[j] + wander * (v[(j + 1) % PHASES] + v[(j + PHASES - 1) % PHASES]);
  };
  const fwd = Array.from({ length: S }, () => new Float64Array(PHASES)), back = Array.from({ length: S }, () => new Float64Array(PHASES));
  const tmp = new Float64Array(PHASES), w4 = new Float64Array(4), q = new Float64Array(4 * S);
  const map = (prior, out) => {
    for (let k = 0; k < K; k++) {
      // Probability of each quarter-turn from the priors (indexed by turn, not by digit).
      for (let s = 0; s < S - 1; s++) {
        if (s < nk) { for (let g = 0; g < 4; g++) q[4 * s + g] = GRAY[known[s * K + k]] === g ? 1 : 0; continue; }
        const at = 2 * ((s - nk) * K + k), r1 = Math.exp(-clip(prior[at])), r0 = Math.exp(-clip(prior[at + 1]));
        for (let d = 0; d < 4; d++) q[4 * s + GRAY[d]] = (d & 2 ? r1 : 1) * (d & 1 ? r0 : 1);
      }
      const o = k * PHASES;
      let f = fwd[0];
      for (let j = 0; j < PHASES; j++) f[j] = like[0][o + j];
      for (let s = 1; s < S; s++) {
        blur(fwd[s - 1], tmp);
        f = fwd[s];
        let sum = 0;
        for (let j = 0; j < PHASES; j++) {
          let v = 0;
          for (let g = 0; g < 4; g++) v += q[4 * (s - 1) + g] * tmp[(j - g * STEP + PHASES) % PHASES];
          sum += f[j] = v * like[s][o + j];
        }
        for (let j = 0; j < PHASES; j++) f[j] /= sum;
      }
      back[S - 1].fill(1);
      for (let s = S - 1; s > nk; s--) {
        const b = back[s];
        blur(fwd[s - 1], tmp);
        for (let g = 0; g < 4; g++) {
          let v = 0;
          for (let j = 0; j < PHASES; j++) v += tmp[(j - g * STEP + PHASES) % PHASES] * like[s][o + j] * b[j];
          w4[g] = v * q[4 * (s - 1) + g];
        }
        bitLLRs(w4, 2, prior, 2 * ((s - 1 - nk) * K + k), out, GRAY);
        let sum = 0;
        for (let i = 0; i < PHASES; i++) {
          let v = 0;
          for (let g = 0; g < 4; g++) { const j = (i + g * STEP) % PHASES; v += q[4 * (s - 1) + g] * like[s][o + j] * b[j]; }
          sum += tmp[i] = v;
        }
        for (let i = 0; i < PHASES; i++) tmp[i] /= sum;
        blur(tmp, back[s - 1]);
      }
    }
  };
  return { map, count, snrDb: 10 * Math.log10(Math.max(signal / K, 1e-3 * usual) / usual) };
}
