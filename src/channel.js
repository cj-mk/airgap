// A simulated acoustic channel (phone speaker -> air/room -> laptop microphone), used by the
// tests and the benchmark. Everything is seeded, so experiments are reproducible.

import { fft, nextPow2 } from "./dsp.js";

export function makeRng(seed = 1) {
  let s = seed >>> 0;
  const uniform = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const gauss = () => Math.sqrt(-2 * Math.log(uniform() + 1e-12)) * Math.cos(2 * Math.PI * uniform());
  return { uniform, gauss };
}

/** Linear convolution via FFT. */
export function convolve(x, h) {
  const n = nextPow2(x.length + h.length);
  const ar = new Float64Array(n), ai = new Float64Array(n), br = new Float64Array(n), bi = new Float64Array(n);
  ar.set(x); br.set(h);
  fft(ar, ai); fft(br, bi);
  for (let i = 0; i < n; i++) {
    const r = ar[i] * br[i] - ai[i] * bi[i], im = ar[i] * bi[i] + ai[i] * br[i];
    ar[i] = r; ai[i] = im;
  }
  fft(ar, ai, true);
  return Float32Array.from(ar.subarray(0, x.length + h.length - 1));
}

/**
 * Room impulse response: a direct path, a few early reflections, and an exponentially decaying
 * noise tail. rt60 = time for the reverb to fall by 60 dB; drrDb = direct-to-reverberant ratio
 * (high when the phone is close to the laptop, low when far away).
 */
export function roomImpulse(sampleRate, { rt60 = 0.4, drrDb = 6, rng = makeRng(5) } = {}) {
  const len = Math.round(rt60 * sampleRate);
  const h = new Float32Array(len);
  h[0] = 1;
  const decay = Math.log(1000) / (rt60 * sampleRate); // amplitude e^{-decay·n} hits -60 dB at rt60
  const start = Math.round(0.003 * sampleRate);
  for (let i = start; i < len; i++) h[i] = rng.gauss() * Math.exp(-decay * i);
  for (const [ms, g] of [[4.1, 6], [7.3, 4], [11.9, 3]]) h[Math.round((ms * sampleRate) / 1000)] += g; // early reflections
  let tailEnergy = 0;
  for (let i = start; i < len; i++) tailEnergy += h[i] * h[i];
  const want = 10 ** (-drrDb / 10); // everything after the direct path, relative to it (energy 1)
  const k = Math.sqrt(want / tailEnergy);
  for (let i = start; i < len; i++) h[i] *= k;
  return h;
}

/** Resample by linear interpolation: models a sender and receiver with different clocks/rates. */
export function resample(x, ratio) {
  const n = Math.floor(x.length * ratio);
  const y = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / ratio, k = Math.floor(t), f = t - k;
    y[i] = (x[k] ?? 0) * (1 - f) + (x[k + 1] ?? 0) * f;
  }
  return y;
}

/** First-order low-pass "tilt": small phone speakers and cheap mics lose treble. */
export function lowPass(x, cutoff, sampleRate) {
  const a = Math.exp((-2 * Math.PI * cutoff) / sampleRate);
  const y = new Float32Array(x.length);
  let s = 0;
  for (let i = 0; i < x.length; i++) y[i] = s = (1 - a) * x[i] + a * s;
  return y;
}

/**
 * Full channel. Returns the received samples (with silence padding before and after).
 * @param snrDb   signal-to-noise ratio of the received audio, measured over the transmission
 * @param babble  add speech-like noise bursts (band-limited, amplitude-modulated)
 */
export function transmit(signal, sampleRate, { snrDb = 20, rt60 = 0.3, drrDb = 8, gain = 0.3, tilt = null, rateRatio = 1, babble = false, clip = 1, seed = 1, pad = 0.5, speechDb = null, hum = null } = {}) {
  const rng = makeRng(seed);
  let x = Float32Array.from(signal, v => Math.max(-clip, Math.min(clip, v)) * gain);
  if (rateRatio !== 1) x = resample(x, rateRatio);
  if (rt60 > 0) x = convolve(x, roomImpulse(sampleRate, { rt60, drrDb, rng }));
  if (tilt) x = lowPass(x, tilt, sampleRate);
  let p = 0, active = 0;
  for (const v of x) if (Math.abs(v) > 1e-4) { p += v * v; active++; }
  const sigRms = Math.sqrt(p / Math.max(1, active));
  const noiseRms = sigRms / 10 ** (snrDb / 20);
  const padN = Math.round(pad * sampleRate);
  const out = new Float32Array(x.length + 2 * padN);
  let env = 0;
  for (let i = 0; i < out.length; i++) {
    let n = rng.gauss() * noiseRms;
    if (babble) {
      env = 0.999 * env + 0.001 * (rng.uniform() < 0.5 ? 0 : 2); // slowly varying "syllables"
      n += 1.5 * noiseRms * env * Math.sin((2 * Math.PI * (180 + 40 * Math.sin(i / 4000)) * i) / sampleRate) * (1 + 0.5 * Math.sin((2 * Math.PI * 900 * i) / sampleRate));
    }
    out[i] = n + (i >= padN && i < padN + x.length ? x[i - padN] : 0);
  }
  if (speechDb != null) {
    const sp = speechLike(out.length, sampleRate, rng);
    const k = (sigRms * 10 ** (speechDb / 20)) / sp.activeRms;
    for (let i = 0; i < out.length; i++) out[i] += k * sp.x[i];
  }
  if (hum) for (const [f, db] of hum) {
    const a = sigRms * 10 ** (db / 20) * Math.SQRT2;
    for (let i = 0; i < out.length; i++) out[i] += a * Math.sin((2 * Math.PI * f * i) / sampleRate);
  }
  return out;
}

/**
 * People talking nearby: noise shaped like the speech spectrum (mostly 200 Hz–4 kHz, falling off
 * above), switched on and off in syllable-length bursts (120–400 ms on, 80–600 ms off).
 * Returns the samples and the RMS while "talking", so callers can set a speech-to-signal ratio.
 */
export function speechLike(n, sampleRate, rng = makeRng(9)) {
  const x = new Float32Array(n);
  let on = false, left = 0, env = 0, lp1 = 0, lp2 = 0, hp = 0, prev = 0, sq = 0, cnt = 0;
  const aLp = Math.exp((-2 * Math.PI * 3000) / sampleRate), aHp = Math.exp((-2 * Math.PI * 200) / sampleRate);
  for (let i = 0; i < n; i++) {
    if (left-- <= 0) { on = !on; left = Math.round((on ? 0.12 + 0.28 * rng.uniform() : 0.08 + 0.52 * rng.uniform()) * sampleRate); }
    env += ((on ? 1 : 0) - env) * 0.002;
    const w = rng.gauss();
    lp1 = (1 - aLp) * w + aLp * lp1;          // two low-pass stages: energy falls off above ~3 kHz
    lp2 = (1 - aLp) * lp1 + aLp * lp2;
    hp = aHp * (hp + lp2 - prev); prev = lp2; // remove rumble below ~200 Hz
    x[i] = env * hp;
    if (on) { sq += x[i] * x[i]; cnt++; }
  }
  return { x, activeRms: Math.sqrt(sq / Math.max(1, cnt)) || 1 };
}
