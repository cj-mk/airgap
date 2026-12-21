// Signal-processing building blocks: FFT, Goertzel tone detector, chirp finder, checksums, high-pass filter.

const twiddles = new Map(); // n -> [cos, sin] tables (computing them once makes the FFT ~2x faster)
function twiddle(n) {
  let t = twiddles.get(n);
  if (!t) {
    t = [new Float64Array(n / 2), new Float64Array(n / 2)];
    for (let i = 0; i < n / 2; i++) { t[0][i] = Math.cos((2 * Math.PI * i) / n); t[1][i] = -Math.sin((2 * Math.PI * i) / n); }
    twiddles.set(n, t);
  }
  return t;
}

/** In-place iterative radix-2 FFT on separate real/imaginary arrays (length a power of 2). */
export function fft(re, im, inverse = false) {
  const n = re.length;
  if (n < 2) return;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { const a = re[i], b = im[i]; re[i] = re[j]; im[i] = im[j]; re[j] = a; im[j] = b; }
  }
  const [wc, ws] = twiddle(n), sign = inverse ? -1 : 1;
  for (let half = 1; half < n; half <<= 1) {
    const step = n / (2 * half);
    for (let k = 0; k < half; k++) {
      const cr = wc[k * step], ci = sign * ws[k * step];
      for (let a = k; a < n; a += 2 * half) {
        const b = a + half;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

export const nextPow2 = n => 1 << Math.ceil(Math.log2(Math.max(1, n)));

const windows = new Map();
/**
 * Detector window: flat, with short raised-cosine edges. It is the exact shape of the tones we send, so it
 * is their matched filter (the most sensitive detector possible in white noise).
 */
export function toneWindow(len, ramp) {
  const key = `${len}:${ramp}`;
  let w = windows.get(key);
  if (!w) {
    w = new Float64Array(len).fill(1);
    for (let i = 0; i < ramp; i++) w[i] = w[len - 1 - i] = 0.5 - 0.5 * Math.cos((Math.PI * (i + 0.5)) / ramp);
    windows.set(key, w);
  }
  return w;
}

/**
 * Goertzel algorithm: the power of ONE frequency in a block of samples, in O(N), which is cheaper than
 * an FFT when we only care about a handful of tones.
 */
export function tonePower(x, start, win, freq, sampleRate) {
  const coeff = 2 * Math.cos((2 * Math.PI * freq) / sampleRate), len = win.length;
  let s1 = 0, s2 = 0;
  for (let i = 0; i < len; i++) {
    const s = x[start + i] * win[i] + coeff * s1 - s2;
    s2 = s1; s1 = s;
  }
  return s1 * s1 + s2 * s2 - coeff * s1 * s2;
}

/** Goertzel again, keeping the PHASE: X = Σ x[n]·e^(-jwn), for a tone with whole cycles in the block. */
export function tonePhasor(x, start, len, freq, sampleRate) {
  const w = (2 * Math.PI * freq) / sampleRate, c = Math.cos(w), coeff = 2 * c;
  let s1 = 0, s2 = 0;
  for (let i = 0; i < len; i++) {
    const s = x[start + i] + coeff * s1 - s2;
    s2 = s1; s1 = s;
  }
  return [c * s1 - s2, Math.sin(w) * s1];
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
 * Finds chirps: normalised cross-correlation of a signal with several templates, via the FFT.
 *   c[n] = Σ_k t[k]·x[n+k] / ( ‖t‖ · ‖x[n..n+L)‖ )   ∈ [-1, 1]
 * A value near 1 means the template is a (scaled) copy of the signal at offset n, whatever the volume.
 * The energy ‖x‖ only counts sound INSIDE the template's own band [lo, hi]: a hiss, hum or voice
 * outside the band no longer hides a chirp. One forward FFT is shared by all the templates, and
 * each needs one inverse FFT, which yields both the correlation (real part) and the filtered signal
 * (imaginary part).
 * @param templates [{ samples, lo, hi }]
 * @returns one Float32Array per template, of length x.length - samples.length + 1
 */
export class ChirpFinder {
  constructor(templates, sampleRate) {
    this.sampleRate = sampleRate;
    this.templates = templates.map(t => ({ ...t, norm: Math.sqrt(t.samples.reduce((a, v) => a + v * v, 0)), spectra: new Map() }));
  }
  spectrum(t, N) {
    let s = t.spectra.get(N);
    if (!s) {
      s = [new Float64Array(N), new Float64Array(N)];
      s[0].set(t.samples);
      fft(s[0], s[1]);
      t.spectra.set(N, s);
    }
    return s;
  }
  correlate(x) {
    const N = nextPow2(x.length), re = new Float64Array(N), im = new Float64Array(N);
    re.set(x);
    fft(re, im);
    return this.templates.map(t => {
      const L = t.samples.length, M = x.length - L + 1;
      if (M <= 0) return new Float32Array(0);
      const [tr, ti] = this.spectrum(t, N), yr = new Float64Array(N), yi = new Float64Array(N);
      const a = Math.floor((t.lo * N) / this.sampleRate), b = Math.ceil((t.hi * N) / this.sampleRate);
      for (const [from, to] of [[a, b], [N - b, N - a]]) for (let i = from; i <= to; i++) {
        const cr = re[i] * tr[i] + im[i] * ti[i], ci = im[i] * tr[i] - re[i] * ti[i]; // X·conj(T)
        yr[i] = cr - im[i]; yi[i] = ci + re[i];                                       // + j·X
      }
      fft(yr, yi, true);
      const out = new Float32Array(M);
      let e = 0;
      for (let i = 0; i < L; i++) e += yi[i] * yi[i];
      for (let n = 0; n < M; n++) {
        out[n] = yr[n] / (t.norm * Math.sqrt(Math.max(e, 1e-12)));
        if (n + L < x.length) e += yi[n + L] ** 2 - yi[n] ** 2;
      }
      return out;
    });
  }
}

/** CRC-24 (the OpenPGP polynomial): a 3-byte checksum. Damage slips past it about once in 17 million. */
export function crc24(bytes) {
  let crc = 0xb704ce;
  for (const b of bytes) {
    crc ^= b << 16;
    for (let i = 0; i < 8; i++) { crc <<= 1; if (crc & 0x1000000) crc ^= 0x1864cfb; }
  }
  return crc & 0xffffff;
}

/** CRC-8 (polynomial 0x2F), for the short frame header. */
export function crc8(bytes) {
  let crc = 0xff;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = crc & 0x80 ? ((crc << 1) ^ 0x2f) & 0xff : (crc << 1) & 0xff;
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
