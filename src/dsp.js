// Signal-processing building blocks: FFT, Goertzel tone detector, chirp, CRC-16, high-pass filter.

/** In-place iterative radix-2 FFT on separate real/imaginary arrays (length a power of 2). */
export function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

export const nextPow2 = n => 1 << Math.ceil(Math.log2(Math.max(1, n)));

/**
 * Goertzel algorithm: the power of ONE frequency in a block of samples, in O(N) — cheaper than
 * an FFT when we only care about a handful of tones. A Hann window reduces leakage from
 * neighbouring tones.
 */
export function tonePower(x, start, len, freq, sampleRate) {
  const w = (2 * Math.PI * freq) / sampleRate, coeff = 2 * Math.cos(w);
  let s1 = 0, s2 = 0;
  for (let i = 0; i < len; i++) {
    const win = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (len - 1));
    const s = (x[start + i] ?? 0) * win + coeff * s1 - s2;
    s2 = s1; s1 = s;
  }
  return s1 * s1 + s2 * s2 - coeff * s1 * s2;
}

/** Linear chirp from f0 to f1 Hz over `len` samples, with short raised-cosine fades. */
export function chirp(f0, f1, len, sampleRate, fade = 0.08) {
  const out = new Float32Array(len), T = len / sampleRate, k = (f1 - f0) / T, nf = Math.floor(len * fade);
  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    let a = 1;
    if (i < nf) a = 0.5 - 0.5 * Math.cos((Math.PI * i) / nf);
    else if (i > len - nf) a = 0.5 - 0.5 * Math.cos((Math.PI * (len - i)) / nf);
    out[i] = a * Math.sin(2 * Math.PI * (f0 * t + (k * t * t) / 2));
  }
  return out;
}

/**
 * Normalised cross-correlation of a template against a signal, via FFT:
 *   c[n] = Σ_k t[k] x[n+k] / ( ||t|| · ||x[n..n+L)|| )    ∈ [-1, 1]
 * A value near 1 means the template is (a scaled copy of) the signal at offset n, whatever
 * the volume. Returns a Float32Array of length x.length - t.length + 1.
 */
export function normalisedCorrelation(x, t) {
  const L = t.length, M = x.length - L + 1;
  if (M <= 0) return new Float32Array(0);
  const N = nextPow2(x.length + L);
  const xr = new Float64Array(N), xi = new Float64Array(N), tr = new Float64Array(N), ti = new Float64Array(N);
  xr.set(x);
  for (let i = 0; i < L; i++) tr[i] = t[L - 1 - i]; // time-reversed template = correlation
  fft(xr, xi); fft(tr, ti);
  for (let i = 0; i < N; i++) {
    const r = xr[i] * tr[i] - xi[i] * ti[i], im = xr[i] * ti[i] + xi[i] * tr[i];
    xr[i] = r; xi[i] = im;
  }
  fft(xr, xi, true);
  let tn = 0;
  for (let i = 0; i < L; i++) tn += t[i] * t[i];
  tn = Math.sqrt(tn);
  const out = new Float32Array(M);
  let e = 0;
  for (let i = 0; i < L; i++) e += x[i] * x[i];
  for (let n = 0; n < M; n++) {
    out[n] = xr[n + L - 1] / (tn * Math.sqrt(Math.max(e, 1e-12)));
    e += (x[n + L] ?? 0) ** 2 - x[n] ** 2;
  }
  return out;
}

/** CRC-16/CCITT-FALSE: a 2-byte checksum to catch the rare case where error correction "fixes" to the wrong message. */
export function crc16(bytes) {
  let crc = 0xffff;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

/** One-pole high-pass filter (removes hum, rumble and handling noise below the data band). */
export class HighPass {
  constructor(cutoff, sampleRate) {
    const rc = 1 / (2 * Math.PI * cutoff), dt = 1 / sampleRate;
    this.a = rc / (rc + dt);
    this.px = 0; this.py = 0;
  }
  process(x) {
    const y = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) {
      this.py = this.a * (this.py + x[i] - this.px);
      this.px = x[i];
      y[i] = this.py;
    }
    return y;
  }
}
