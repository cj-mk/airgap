// The modem: bytes <-> sound.
//
//   [chirp] [gap] [header symbols] [payload symbols]          (Turbo adds a phase-reference symbol)
//
// • chirp   — a rising sweep the receiver finds by correlation; it also marks exactly where data starts.
// • header  — 6 bytes, Reed–Solomon protected: payload length, flags, profile, message id,
//             chunk number and chunk count (long messages are split into chunks).
// • payload — data bytes + CRC-16 (over header and data), Reed–Solomon encoded (~30% parity).
//
// Bytes become a stream of "digits": 4-bit digits (one pitch out of 16) for FSK, 2-bit digits
// (one phase step out of 4) for DPSK. Each symbol carries one digit per band / carrier.

import { encode as rsEncode, decode as rsDecode } from "./rs.js";
import { chirp, tonePower, crc16, normalisedCorrelation, HighPass } from "./dsp.js";
import { PROFILES, toneFreq, carrierFreq, digitsPerSymbol, bitsPerDigit, symbolMs } from "./profiles.js";

export const MAX_BYTES = 180;
export const FLAGS = { ACK: 1, COMPRESSED: 2, ENCRYPTED: 4, TEST: 8, FORUM: 16, PAIR: 32, PAIRED: 64, IMAGE: 128 };
const HEADER_DATA = 6, HEADER_NSYM = 6;
const RAMP_MS = 4;          // FSK: fade in/out of each tone (avoids clicks)
const WINDOW_MARGIN_MS = 3; // FSK: detector ignores the edges of each tone (timing tolerance)
const GRAY = [0, 1, 3, 2];  // DPSK: digit -> phase quadrant, so neighbouring phases differ by 1 bit
const UNGRAY = [0, 1, 3, 2];

const enc = new TextEncoder(), dec = new TextDecoder("utf-8", { fatal: true });

/** Parity bytes for n data bytes: ~30%, at least 8, even. */
export function paritySize(n) {
  return Math.max(8, 2 * Math.ceil((0.3 * n) / 2));
}

// ---------- bytes <-> digits ----------
export function bytesToDigits(bytes, bits) {
  const out = [];
  for (const b of bytes) for (let s = 8 - bits; s >= 0; s -= bits) out.push((b >> s) & ((1 << bits) - 1));
  return out;
}
export function digitsToBytes(digits, conf, bits) {
  const per = 8 / bits, bytes = [], bconf = [];
  for (let i = 0; i + per <= digits.length; i += per) {
    let b = 0, c = 1;
    for (let j = 0; j < per; j++) { b = (b << bits) | digits[i + j]; c = Math.min(c, conf[i + j]); }
    bytes.push(b); bconf.push(c);
  }
  return { bytes, conf: bconf };
}

/** How many symbols the header and the payload take, for a payload of n bytes. */
export function frameLayout(p, n) {
  const per = digitsPerSymbol(p), bits = bitsPerDigit(p);
  const nsym = paritySize(n + 2);
  const headerDigits = ((HEADER_DATA + HEADER_NSYM) * 8) / bits;
  const payloadDigits = ((n + 2 + nsym) * 8) / bits;
  return { nsym, headerDigits, payloadDigits, headerSymbols: Math.ceil(headerDigits / per), payloadSymbols: Math.ceil(payloadDigits / per) };
}

/** Sample counts for a profile at a sample rate. */
export function timing(p, sampleRate) {
  const s = ms => Math.round((ms * sampleRate) / 1000);
  return {
    chirp: s(p.chirpMs), gap: s(p.gapMs), tone: s(p.toneMs), symbol: s(symbolMs(p)), ramp: s(RAMP_MS), margin: s(WINDOW_MARGIN_MS),
    cp: p.cpMs ? s(p.cpMs) : 0,
    ref: p.scheme === "dpsk" ? s(symbolMs(p)) : 0, // DPSK phase-reference symbol
  };
}

/** Total samples from the chirp's start to the end of a frame with n payload bytes. */
export function frameSamples(p, sampleRate, n) {
  const T = timing(p, sampleRate), lay = frameLayout(p, n);
  return T.chirp + T.gap + T.ref + (lay.headerSymbols + lay.payloadSymbols) * T.symbol;
}

/**
 * Build the digit stream for one frame.
 * @param data  payload bytes (≤ 180)
 * @param h     header fields { flags, msgId, seq, total }
 */
export function frameDigits(data, p, { flags = 0, msgId = 0, seq = 0, total = 1 } = {}) {
  if (data.length === 0) throw new RangeError("empty payload");
  if (data.length > MAX_BYTES) throw new RangeError(`payload too long (${data.length} bytes, max ${MAX_BYTES})`);
  const head = [data.length, flags, p.id, msgId, seq, total];
  const { nsym, headerSymbols } = frameLayout(p, data.length);
  const crc = crc16([...head, ...data]);
  const bits = bitsPerDigit(p), per = digitsPerSymbol(p);
  const hd = bytesToDigits(rsEncode(head, HEADER_NSYM), bits);
  while (hd.length < headerSymbols * per) hd.push(0);
  const pd = bytesToDigits(rsEncode([...data, crc >> 8, crc & 255], nsym), bits);
  while (pd.length % per) pd.push(0);
  return [...hd, ...pd];
}

// ---------- modulation ----------
function writeFsk(out, pos, digits, p, sampleRate, volume) {
  const T = timing(p, sampleRate), n = Math.ceil(digits.length / p.bands);
  for (let s = 0; s < n; s++) {
    for (let b = 0; b < p.bands; b++) {
      const f = toneFreq(p, b, digits[s * p.bands + b] ?? 0, s), w = (2 * Math.PI * f) / sampleRate, amp = volume / p.bands;
      for (let i = 0; i < T.tone; i++) {
        let a = amp;
        if (i < T.ramp) a *= 0.5 - 0.5 * Math.cos((Math.PI * i) / T.ramp);
        else if (i > T.tone - T.ramp) a *= 0.5 - 0.5 * Math.cos((Math.PI * (T.tone - i)) / T.ramp);
        out[pos + i] += a * Math.sin(w * i);
      }
    }
    pos += T.symbol;
  }
}

function writeDpsk(out, pos, digits, p, sampleRate, volume) {
  const T = timing(p, sampleRate), K = p.carriers, n = Math.ceil(digits.length / K);
  // Reference symbol: "Newman" phases π k²/K keep the peak-to-average ratio low.
  const phase = Array.from({ length: K }, (_, k) => (Math.PI * k * k) / K);
  const amp = volume / (Math.sqrt(K / 2) * 3.2);
  const fade = Math.round(0.001 * sampleRate);
  const writeSymbol = at => {
    // Continuous sinusoids from -CP to T: because each carrier fits a whole number of cycles in T,
    // the prefix is automatically an exact copy of the symbol's tail (a cyclic prefix).
    for (let i = 0; i < T.symbol; i++) {
      const t = (i - T.cp) / sampleRate;
      let v = 0;
      for (let k = 0; k < K; k++) v += Math.cos(2 * Math.PI * carrierFreq(p, k) * t + phase[k]);
      const a = i < fade ? i / fade : 1;
      out[at + i] += Math.max(-1, Math.min(1, amp * a * v));
    }
  };
  writeSymbol(pos);
  pos += T.symbol;
  for (let s = 0; s < n; s++) {
    for (let k = 0; k < K; k++) phase[k] += (GRAY[digits[s * K + k] ?? 0] * Math.PI) / 2;
    writeSymbol(pos);
    pos += T.symbol;
  }
}

/** Frame (bytes + header fields) -> samples. */
export function modulateFrame(data, profileName = "fast", sampleRate = 48000, header = {}, { volume = 0.9, lead = 0.15 } = {}) {
  const p = PROFILES[profileName];
  const T = timing(p, sampleRate);
  const digits = frameDigits(data, p, header);
  const leadN = Math.round(lead * sampleRate);
  const out = new Float32Array(leadN + frameSamples(p, sampleRate, data.length) + leadN);
  out.set(chirp(p.chirp[0], p.chirp[1], T.chirp, sampleRate).map(v => v * volume), leadN);
  const pos = leadN + T.chirp + T.gap;
  (p.scheme === "dpsk" ? writeDpsk : writeFsk)(out, pos, digits, p, sampleRate, volume);
  return out;
}

/** Convenience: one plain-text frame. */
export function modulate(text, profileName = "fast", sampleRate = 48000, opts = {}) {
  return modulateFrame([...enc.encode(text)], profileName, sampleRate, {}, opts);
}

// ---------- demodulation ----------
/**
 * Detector options (switchable so the benchmark can compare before/after).
 * `bursts` (flag loud symbols as erasures) is OFF: measured with simulated chatter it made things
 * WORSE (69% -> 56% delivered), because talking covers ~40% of symbols, so most flagged bytes were
 * fine and the decoder wasted its repair budget on them. Party mode (above speech) works instead.
 */
export const DETECTOR = { normalise: true, bursts: false };

const pct = (arr, q) => { const v = [...arr].sort((x, y) => x - y); return v[Math.min(v.length - 1, Math.floor(q * v.length))]; };

/**
 * FSK: for each band measure all 16 pitches (Goertzel) and pick the strongest. Two defences for
 * busy rooms:
 *  • Background comparison: each pitch is judged against ITS OWN background level in this frame
 *    (its 10th-percentile energy across symbols), so steady noise that is loud at some pitches —
 *    a hum, a fan, the spectrum of chatter — stops looking like data.
 *  • Burst flags: a symbol far louder than the frame's typical symbol (a word, a laugh, a cough)
 *    gets its digits marked low-confidence, so error correction treats them as erasures.
 * Confidence = 1 - second/best score.
 */
function readFsk(x, start, first, count, p, sampleRate) {
  const T = timing(p, sampleRate), H = p.hops ?? 1;
  const E = [], total = [];
  for (let s = 0; s < count; s++) {
    const at = start + (first + s) * T.symbol + T.margin, len = T.tone - 2 * T.margin;
    const row = [];
    let tot = 0;
    for (let b = 0; b < p.bands; b++) {
      const e = Array.from({ length: p.tones }, (_, t) => tonePower(x, at, len, toneFreq(p, b, t, first + s), sampleRate));
      tot += e.reduce((a, v) => a + v, 0);
      row.push(e);
    }
    E.push(row);
    total.push(tot);
  }
  // Background per (hop set, band, pitch). Needs enough symbols to estimate; the short header uses raw scores.
  const floor = new Map();
  const sig = pct(E.map(r => Math.max(...r.flat())), 0.5) || 1e-20;
  if (DETECTOR.normalise) {
    for (let h = 0; h < H; h++) {
      const idx = [...Array(count).keys()].filter(s => (first + s) % H === h);
      if (idx.length < 8) continue;
      for (let b = 0; b < p.bands; b++)
        for (let t = 0; t < p.tones; t++)
          floor.set(`${h}:${b}:${t}`, Math.min(pct(idx.map(s => E[s][b][t]), 0.1), 0.05 * sig)); // cap: a heavily used pitch mustn't hide itself
    }
  }
  const medTotal = pct(total, 0.5) || 1e-20;
  const digits = [], conf = [];
  let signal = 0, noise = 0;
  for (let s = 0; s < count; s++) {
    const burst = DETECTOR.bursts && total[s] > 4 * medTotal;
    for (let b = 0; b < p.bands; b++) {
      const e = E[s][b];
      const score = e.map((v, t) => {
        const f = floor.get(`${(first + s) % H}:${b}:${t}`);
        return f === undefined ? v : v / (f + 1e-3 * sig);
      });
      let best = 0, second = -1;
      for (let t = 1; t < p.tones; t++) if (score[t] > score[best]) best = t;
      for (let t = 0; t < p.tones; t++) if (t !== best && (second < 0 || score[t] > score[second])) second = t;
      digits.push(best);
      conf.push((score[best] > 0 ? 1 - score[second] / score[best] : 0) * (burst ? 0.15 : 1));
      signal += e[best];
      noise += (e.reduce((a, v) => a + v, 0) - e[best]) / (p.tones - 1);
    }
  }
  return { digits, conf, snrDb: 10 * Math.log10((signal + 1e-20) / (noise + 1e-20)) };
}

/** DPSK: complex amplitude of every carrier in symbol `s` (s = -1 is the reference symbol). */
function carrierPhasors(x, start, s, p, sampleRate) {
  const T = timing(p, sampleRate);
  const w0 = start + (s + 1) * T.symbol + Math.round(T.cp * 0.85); // skip most of the prefix (echoes)
  const out = [];
  for (let k = 0; k < p.carriers; k++) {
    const w = (2 * Math.PI * carrierFreq(p, k)) / sampleRate;
    let re = 0, im = 0;
    for (let n = 0; n < T.tone; n++) {
      const v = x[w0 + n] ?? 0;
      re += v * Math.cos(w * n);
      im -= v * Math.sin(w * n);
    }
    out.push([re, im]);
  }
  return out;
}

/**
 * DPSK: the phase CHANGE of each carrier between consecutive symbols, z = X_s · conj(X_{s-1}),
 * rounded to the nearest quarter turn. Confidence = how close it was to that quarter turn.
 */
function readDpsk(x, start, first, count, p, sampleRate) {
  const digits = [], conf = [];
  let prev = carrierPhasors(x, start, first - 1, p, sampleRate);
  let errSq = 0, mag = 0;
  const all = [];
  for (let s = 0; s < count; s++) all.push(carrierPhasors(x, start, first + s, p, sampleRate));
  const power = all.map(c => c.reduce((a, [r, i]) => a + r * r + i * i, 0));
  const medPower = pct(power, 0.5) || 1e-20;
  for (let s = 0; s < count; s++) {
    const cur = all[s], burst = DETECTOR.bursts && power[s] > 4 * medPower;
    for (let k = 0; k < p.carriers; k++) {
      const [a, b] = cur[k], [c, d] = prev[k];
      const zr = a * c + b * d, zi = b * c - a * d;
      const ang = Math.atan2(zi, zr);
      const q = ((Math.round(ang / (Math.PI / 2)) % 4) + 4) % 4;
      const dif = ang - (q * Math.PI) / 2;
      const e = Math.abs(Math.atan2(Math.sin(dif), Math.cos(dif))); // distance to the nearest quarter turn
      digits.push(UNGRAY[q]);
      conf.push(Math.max(0, 1 - e / (Math.PI / 4)) * (burst ? 0.15 : 1));
      errSq += e * e; mag++;
    }
    prev = cur;
  }
  // Phase-error SNR estimate: for small errors, Var(phase) ≈ 1 / (2·SNR) per differential pair.
  const v = errSq / Math.max(1, mag);
  return { digits, conf, snrDb: 10 * Math.log10(1 / Math.max(2 * v, 1e-6)) };
}

/** Read `count` symbols starting at symbol index `first` of the frame whose data starts at `start`. */
export function readSymbols(x, start, first, count, p, sampleRate) {
  return (p.scheme === "dpsk" ? readDpsk : readFsk)(x, start, first, count, p, sampleRate);
}

/**
 * Reed–Solomon decode using the demodulator's confidence: try plain decoding, then mark the
 * least-confident bytes as ERASURES (RS fixes twice as many erasures as unknown errors) and
 * retry with more. Never erase all the parity (with no redundancy left, anything "decodes"),
 * and accept a result only if `valid` (e.g. the checksum) agrees.
 */
export function decodeWithConfidence(bytes, byteConf, nsym, valid = () => true) {
  const order = byteConf.map((c, i) => [c, i]).sort((a, b) => a[0] - b[0]).map(([, i]) => i);
  const tries = [...new Set([0, Math.ceil(nsym / 4), Math.ceil(nsym / 2), Math.ceil((3 * nsym) / 4), nsym - 2])].filter(k => k >= 0 && k <= nsym - 2);
  for (const k of tries) {
    try {
      const r = rsDecode(bytes, nsym, order.slice(0, k));
      if (valid(r.data)) return { ...r, erasures: k };
    } catch { /* try with more erasures */ }
  }
  return null;
}

/** Decode the header of the frame whose data starts at sample `start`. */
export function readHeader(x, start, p, sampleRate) {
  const { headerSymbols, headerDigits } = frameLayout(p, 1);
  const r = readSymbols(x, start, 0, headerSymbols, p, sampleRate);
  const { bytes, conf } = digitsToBytes(r.digits.slice(0, headerDigits), r.conf.slice(0, headerDigits), bitsPerDigit(p));
  const ok = ([L, , id, , seq, total]) => id === p.id && L >= 1 && L <= MAX_BYTES && total >= 1 && seq < total;
  const d = decodeWithConfidence(bytes, conf, HEADER_NSYM, ok);
  if (!d) return null;
  const [length, flags, , msgId, seq, total] = d.data;
  return { length, flags, msgId, seq, total, raw: d.data, corrected: d.corrected };
}

/** Decode a whole frame whose data starts at sample `start`. Returns { ok, data, header, … }. */
export function readFrame(x, start, p, sampleRate) {
  const h = readHeader(x, start, p, sampleRate);
  if (!h) return { ok: false, reason: "header" };
  const lay = frameLayout(p, h.length);
  const r = readSymbols(x, start, lay.headerSymbols, lay.payloadSymbols, p, sampleRate);
  const { bytes, conf } = digitsToBytes(r.digits.slice(0, lay.payloadDigits), r.conf.slice(0, lay.payloadDigits), bitsPerDigit(p));
  const crcOk = b => crc16([...h.raw, ...b.slice(0, h.length)]) === ((b[h.length] << 8) | b[h.length + 1]);
  const d = decodeWithConfidence(bytes, conf, lay.nsym, crcOk);
  const header = { flags: h.flags, msgId: h.msgId, seq: h.seq, total: h.total, length: h.length };
  if (!d) return { ok: false, reason: "too many errors", header, snrDb: r.snrDb };
  return { ok: true, data: d.data.slice(0, h.length), header, snrDb: r.snrDb, corrected: d.corrected + h.corrected, erasures: d.erasures };
}

/** Plain text from a single, uncompressed, unencrypted frame (used by tests and the simple path). */
export function frameText(frame) {
  try { return dec.decode(new Uint8Array(frame.data)); } catch { return null; }
}

/**
 * Streaming receiver: feed it microphone samples in chunks of any size. It searches for every
 * profile's chirp at once and calls onFrame(result) for each frame it decodes (or fails to).
 */
export class Receiver {
  constructor(sampleRate, { profiles = Object.keys(PROFILES), threshold = 0.25, onFrame = () => {}, onDetect = () => {} } = {}) {
    Object.assign(this, { sampleRate, threshold, onFrame, onDetect });
    this.profiles = profiles.map(name => {
      const p = PROFILES[name], T = timing(p, sampleRate);
      return { name, p, T, tpl: chirp(p.chirp[0], p.chirp[1], T.chirp, sampleRate) };
    });
    this.hp = new HighPass(400, sampleRate);
    this.buf = new Float32Array(sampleRate * 2);
    this.len = 0;
    this.offset = 0;       // absolute sample index of buf[0]
    this.searchFrom = 0;   // absolute index where the next chirp search starts
    this.pending = null;   // { prof, start, score, header? }
  }

  get end() { return this.offset + this.len; }

  push(chunk) {
    const x = this.hp.process(chunk);
    if (this.len + x.length > this.buf.length) {
      const nb = new Float32Array(Math.max(this.buf.length * 2, this.len + x.length));
      nb.set(this.buf.subarray(0, this.len));
      this.buf = nb;
    }
    this.buf.set(x, this.len);
    this.len += x.length;
    this.process();
    this.trim();
  }

  /** Skip everything heard so far (e.g. our own transmission). */
  skipTo(absIndex) {
    this.pending = null;
    this.searchFrom = Math.max(this.searchFrom, absIndex);
  }

  process() {
    if (this.pending) return this.tryDecode();
    for (const prof of this.profiles) {
      const L = prof.T.chirp, from = Math.max(this.searchFrom, this.offset), local = from - this.offset;
      if (this.len - local < L + 256) continue;
      const c = normalisedCorrelation(this.buf.subarray(local, this.len), prof.tpl);
      let best = 0;
      for (let i = 1; i < c.length; i++) if (c[i] > c[best]) best = i;
      // A peak at the very end might still be growing: wait for more audio before accepting it.
      if (c[best] >= this.threshold && best < c.length - Math.round(0.02 * this.sampleRate)) {
        if (!this.pending || c[best] > this.pending.score) this.pending = { prof, start: from + best, score: c[best] };
      }
    }
    if (this.pending) {
      this.onDetect({ profile: this.pending.prof.name, score: this.pending.score });
      return this.tryDecode();
    }
    const longest = Math.max(...this.profiles.map(q => q.T.chirp));
    this.searchFrom = Math.max(this.searchFrom, this.end - longest - 512);
  }

  tryDecode() {
    const pend = this.pending, { prof, start, score } = pend, { p, T } = prof;
    const body = start + T.chirp + T.gap; // first sample after the sync (DPSK: its reference symbol)
    const lay1 = frameLayout(p, 1);
    if (this.end < body + T.ref + (lay1.headerSymbols + 1) * T.symbol) return; // wait for the header
    if (!pend.header) {
      pend.header = readHeader(this.buf, body - this.offset, p, this.sampleRate);
      if (!pend.header) {
        this.pending = null;
        this.searchFrom = start + Math.round(T.chirp / 2);
        this.onFrame({ ok: false, reason: "header", profile: prof.name, score });
        return;
      }
      this.onDetect({ profile: prof.name, score, header: pend.header, expectedEnd: start + frameSamples(p, this.sampleRate, pend.header.length) });
    }
    const need = start + frameSamples(p, this.sampleRate, pend.header.length);
    if (this.end < need + T.symbol) return; // wait for the whole payload
    const r = readFrame(this.buf, body - this.offset, p, this.sampleRate);
    this.pending = null;
    this.searchFrom = need;
    this.onFrame({ ...r, profile: prof.name, score, endSample: need });
  }

  trim() {
    const keepFrom = Math.min(this.pending ? this.pending.start : this.searchFrom, this.end - this.sampleRate * 2) - this.sampleRate;
    const drop = Math.max(0, keepFrom - this.offset);
    if (drop > this.sampleRate * 5) {
      this.buf.copyWithin(0, drop, this.len);
      this.len -= drop;
      this.offset += drop;
    }
  }
}
