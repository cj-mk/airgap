// Transmission "profiles": the trade-off between speed, robustness and audibility.
//
// Each symbol plays one tone in each of `bands` frequency bands at once. Each band has 16 possible
// tones, so a band carries 4 bits (one hex digit) per symbol. Tones are `spacing` Hz apart; with a
// tone of length T, any spacing that is a multiple of 1/T makes tones mathematically orthogonal
// (each detector ignores the others completely), and we use spacing = 2/T for a safety margin.
//
// Frequency hopping (`hops` = 2): even and odd symbols use two interleaved tone sets. A room's
// echo of the previous symbol keeps ringing on ITS frequencies, which the current symbol never
// uses — so reverberation stops corrupting the next symbol.

export const PROFILES = {
  fast: {
    id: 0, label: "Fast (audible)",
    bands: 4, tones: 16, hops: 2, base: 1500, spacing: 50, bandGap: 100,
    toneMs: 40, guardMs: 10, chirpMs: 250, gapMs: 60, chirp: [1400, 8200], highPass: 800,
  },
  robust: {
    id: 1, label: "Robust (audible, slower)",
    bands: 2, tones: 16, hops: 2, base: 1200, spacing: 25, bandGap: 150,
    toneMs: 80, guardMs: 20, chirpMs: 300, gapMs: 60, chirp: [1100, 2950], highPass: 600,
  },
  quiet: {
    id: 2, label: "Quiet (near-ultrasonic)",
    bands: 2, tones: 16, hops: 2, base: 17600, spacing: 100 / 3, bandGap: 100,
    toneMs: 60, guardMs: 15, chirpMs: 300, gapMs: 60, chirp: [17500, 19850], highPass: 15000,
  },
};

/** Frequency (Hz) of tone `t` (0–15) in band `b`, for symbol number `s` (selects the hop set). */
export function toneFreq(p, b, t, s = 0) {
  const H = p.hops ?? 1;
  return p.base + b * (p.tones * H * p.spacing + p.bandGap) + (t * H + (s % H)) * p.spacing;
}

/** Raw bit rate, ignoring sync and error-correction overhead. */
export function rawBitRate(p) {
  return (p.bands * Math.log2(p.tones)) / ((p.toneMs + p.guardMs) / 1000);
}

/** Highest frequency the profile uses (sender needs sampleRate > 2× this). */
export function maxFreq(p) {
  return Math.max(p.chirp[1], toneFreq(p, p.bands - 1, p.tones - 1, (p.hops ?? 1) - 1));
}
