// Transmission "profiles": the trade-off between speed, robustness and audibility.
//
// Two modulation schemes:
//
// FSK (fast / robust / quiet) — each symbol plays one tone in each of `bands` frequency bands.
//   A band has 16 possible pitches, so it carries 4 bits per symbol. Tones are `spacing` Hz
//   apart; for a tone of length T, any multiple of 1/T makes tones orthogonal (each detector
//   ignores the others), and we use 2/T for margin. Frequency hopping (`hops` = 2): even and
//   odd symbols use two interleaved tone sets, so a room's echo of the previous symbol rings
//   on frequencies the current symbol doesn't use.
//
// DPSK-OFDM (turbo) — each symbol plays ALL `carriers` tones at once, spaced exactly 1/T apart
//   (orthogonal), and the information is in how each tone's PHASE changes from one symbol to
//   the next (differential QPSK: 0°, 90°, 180°, 270° = 2 bits per carrier). Differential means
//   the receiver never needs to know the absolute phase, which the room and the speaker scramble.
//   Each symbol is preceded by a "cyclic prefix" (a copy of its own tail) that absorbs short
//   echoes. Far more bits per second, but it needs a cleaner channel.

export const PROFILES = {
  fast: {
    id: 10, label: "Fast", scheme: "fsk",
    bands: 4, tones: 16, hops: 2, base: 1500, spacing: 50, bandGap: 100,
    toneMs: 40, guardMs: 10, chirpMs: 250, gapMs: 60, chirp: [1400, 8200],
  },
  robust: {
    id: 11, label: "Robust", scheme: "fsk",
    bands: 2, tones: 16, hops: 2, base: 1200, spacing: 25, bandGap: 150,
    toneMs: 80, guardMs: 20, chirpMs: 300, gapMs: 60, chirp: [1100, 2950],
  },
  party: {
    id: 14, label: "Party", scheme: "fsk",
    bands: 4, tones: 16, hops: 2, base: 8000, spacing: 50, bandGap: 100,
    toneMs: 40, guardMs: 10, chirpMs: 250, gapMs: 60, chirp: [7900, 14900],
  },
  quiet: {
    id: 12, label: "Quiet", scheme: "fsk",
    bands: 2, tones: 16, hops: 2, base: 17600, spacing: 100 / 3, bandGap: 100,
    toneMs: 60, guardMs: 15, chirpMs: 300, gapMs: 60, chirp: [17500, 19850],
  },
  turbo: {
    id: 13, label: "Turbo", scheme: "dpsk",
    carriers: 32, base: 2000, spacing: 25, toneMs: 40, cpMs: 10,
    chirpMs: 250, gapMs: 40, chirp: [1800, 3600],
  },
  ultra: {
    // Turbo's method over 4× the bandwidth: 128 tones from 1.8 to 5 kHz. Each tone gets less power,
    // so it needs a close, quiet setup (phones side by side). Chosen over a 64-tone/20 ms design
    // that was 8% faster but failed at lower SNR.
    id: 15, label: "Ultra", scheme: "dpsk",
    carriers: 128, base: 1800, spacing: 25, toneMs: 40, cpMs: 10,
    chirpMs: 150, gapMs: 30, chirp: [1700, 5100],
  },
};

/** Digits per symbol and bits per digit (FSK: one 4-bit digit per band; DPSK: one 2-bit digit per carrier). */
export function digitsPerSymbol(p) {
  return p.scheme === "dpsk" ? p.carriers : p.bands;
}
export function bitsPerDigit(p) {
  return p.scheme === "dpsk" ? 2 : 4;
}

/** FSK: frequency (Hz) of tone `t` (0–15) in band `b` for symbol number `s` (selects the hop set). */
export function toneFreq(p, b, t, s = 0) {
  const H = p.hops ?? 1;
  return p.base + b * (p.tones * H * p.spacing + p.bandGap) + (t * H + (s % H)) * p.spacing;
}

/** DPSK: frequency of carrier k. */
export function carrierFreq(p, k) {
  return p.base + k * p.spacing;
}

/** Symbol period in ms (tone + guard, or tone + cyclic prefix). */
export function symbolMs(p) {
  return p.scheme === "dpsk" ? p.toneMs + p.cpMs : p.toneMs + p.guardMs;
}

/** Raw bit rate, ignoring sync and error-correction overhead. */
export function rawBitRate(p) {
  return (digitsPerSymbol(p) * bitsPerDigit(p)) / (symbolMs(p) / 1000);
}

/** The frequency range the data occupies, [low, high] in Hz. */
export function dataBand(p) {
  if (p.scheme === "dpsk") return [carrierFreq(p, 0), carrierFreq(p, p.carriers - 1)];
  return [toneFreq(p, 0, 0, 0), toneFreq(p, p.bands - 1, p.tones - 1, (p.hops ?? 1) - 1)];
}

/** Highest frequency the profile uses (needs sampleRate > 2× this). */
export function maxFreq(p) {
  return Math.max(p.chirp[1], dataBand(p)[1]);
}

export const RAMP_MS = 4; // FSK: fade in/out of each tone (avoids clicks)

/** DPSK: digit -> quarter turns, so that neighbouring phases differ in only one bit (Gray code; its own inverse). */
export const GRAY = [0, 1, 3, 2];

/** Sample counts for a profile at a sample rate. */
export function timing(p, sampleRate) {
  const s = ms => Math.round((ms * sampleRate) / 1000);
  return {
    chirp: s(p.chirpMs), gap: s(p.gapMs), tone: s(p.toneMs), symbol: s(symbolMs(p)),
    cp: p.cpMs ? s(p.cpMs) : 0,
    ref: p.scheme === "dpsk" ? s(symbolMs(p)) : 0, // DPSK phase-reference symbol
  };
}
