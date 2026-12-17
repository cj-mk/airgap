// The modem: text <-> sound.
//
// A transmission looks like this:
//
//   [chirp]  [gap]  [header symbols]  [payload symbols]
//
// • chirp   — a rising sweep the receiver can find in noise by correlation (matched filter),
//             which also pins down exactly where the data starts.
// • header  — message length, protected by its own small Reed–Solomon code.
// • payload — UTF-8 text + CRC-16, Reed–Solomon encoded (~30% redundancy).
//
// Bytes are split into 4-bit nibbles; each symbol sends one nibble per frequency band
// (multi-band 16-FSK), so the "fast" profile sends 4 nibbles = 2 bytes every 50 ms.

import { encode as rsEncode, decode as rsDecode } from "./rs.js";
import { chirp, tonePower, crc16, normalisedCorrelation, HighPass } from "./dsp.js";
import { PROFILES, toneFreq } from "./profiles.js";

export const MAX_BYTES = 180;
const HEADER_DATA = 3, HEADER_NSYM = 6;
const RAMP_MS = 4;          // fade in/out of each tone (avoids clicks / spectral splatter)
const WINDOW_MARGIN_MS = 3; // detector ignores the edges of each tone (tolerates timing error)

const enc = new TextEncoder(), dec = new TextDecoder("utf-8", { fatal: true });

/** Parity bytes for a payload of n data bytes: ~30%, at least 8, even. */
export function paritySize(n) {
  return Math.max(8, 2 * Math.ceil((0.3 * n) / 2));
}

const toNibbles = bytes => bytes.flatMap(b => [b >> 4, b & 15]);
const fromNibbles = nib => Array.from({ length: nib.length >> 1 }, (_, i) => (nib[2 * i] << 4) | nib[2 * i + 1]);

/** Layout of a frame for a given payload length: how many symbols each part needs. */
export function frameLayout(p, payloadBytes) {
  const headerNibbles = 2 * (HEADER_DATA + HEADER_NSYM);
  const nsym = paritySize(payloadBytes + 2);
  const payloadNibbles = 2 * (payloadBytes + 2 + nsym);
  const headerSymbols = Math.ceil(headerNibbles / p.bands);
  const payloadSymbols = Math.ceil(payloadNibbles / p.bands);
  return { nsym, headerNibbles, payloadNibbles, headerSymbols, payloadSymbols };
}

/** Samples per part of the signal for a profile at a given sample rate. */
export function timing(p, sampleRate) {
  const s = ms => Math.round((ms * sampleRate) / 1000);
  return { chirp: s(p.chirpMs), gap: s(p.gapMs), tone: s(p.toneMs), symbol: s(p.toneMs + p.guardMs), ramp: s(RAMP_MS), margin: s(WINDOW_MARGIN_MS) };
}

/** Text -> the list of nibbles to send (header codeword then payload codeword). */
export function textToNibbles(text, p) {
  const data = [...enc.encode(text)];
  if (data.length === 0) throw new RangeError("empty message");
  if (data.length > MAX_BYTES) throw new RangeError(`message too long (${data.length} bytes, max ${MAX_BYTES})`);
  const L = data.length;
  const { nsym, headerSymbols } = frameLayout(p, L);
  const crc = crc16(data);
  const header = rsEncode([L, L ^ 0xff, p.id], HEADER_NSYM);
  const payload = rsEncode([...data, crc >> 8, crc & 255], nsym);
  const hn = toNibbles(header);
  while (hn.length < headerSymbols * p.bands) hn.push(0);
  return [...hn, ...toNibbles(payload)];
}

/**
 * Text -> audio samples (Float32, -1..1).
 * @param profileName "fast" | "robust" | "quiet"
 */
export function modulate(text, profileName = "fast", sampleRate = 48000, { volume = 0.9, lead = 0.15 } = {}) {
  const p = PROFILES[profileName];
  const T = timing(p, sampleRate);
  const nib = textToNibbles(text, p);
  const nSymbols = Math.ceil(nib.length / p.bands);
  const leadN = Math.round(lead * sampleRate);
  const total = leadN + T.chirp + T.gap + nSymbols * T.symbol + leadN;
  const out = new Float32Array(total);
  out.set(chirp(p.chirp[0], p.chirp[1], T.chirp, sampleRate).map(v => v * volume), leadN);
  let pos = leadN + T.chirp + T.gap;
  for (let s = 0; s < nSymbols; s++) {
    for (let b = 0; b < p.bands; b++) {
      const t = nib[s * p.bands + b] ?? 0;
      const f = toneFreq(p, b, t, s), w = (2 * Math.PI * f) / sampleRate, amp = volume / p.bands;
      for (let i = 0; i < T.tone; i++) {
        let a = amp;
        if (i < T.ramp) a *= 0.5 - 0.5 * Math.cos((Math.PI * i) / T.ramp);
        else if (i > T.tone - T.ramp) a *= 0.5 - 0.5 * Math.cos((Math.PI * (T.tone - i)) / T.ramp);
        out[pos + i] += a * Math.sin(w * i);
      }
    }
    pos += T.symbol;
  }
  return out;
}

/**
 * Read `count` symbols starting at sample `start`: for each band, measure all 16 tones with
 * Goertzel and pick the loudest. Confidence = 1 - (second loudest / loudest).
 */
export function readSymbols(x, start, count, p, sampleRate, firstIndex = 0) {
  const T = timing(p, sampleRate);
  const nibbles = [], conf = [];
  let signal = 0, noise = 0;
  for (let s = 0; s < count; s++) {
    const at = start + s * T.symbol + T.margin, len = T.tone - 2 * T.margin;
    for (let b = 0; b < p.bands; b++) {
      const e = Array.from({ length: p.tones }, (_, t) => tonePower(x, at, len, toneFreq(p, b, t, firstIndex + s), sampleRate));
      let best = 0, second = -1;
      for (let t = 1; t < p.tones; t++) if (e[t] > e[best]) best = t;
      for (let t = 0; t < p.tones; t++) if (t !== best && (second < 0 || e[t] > e[second])) second = t;
      nibbles.push(best);
      conf.push(e[best] > 0 ? 1 - e[second] / e[best] : 0);
      signal += e[best];
      noise += (e.reduce((a, v) => a + v, 0) - e[best]) / (p.tones - 1);
    }
  }
  return { nibbles, conf, snrDb: 10 * Math.log10((signal + 1e-20) / (noise + 1e-20)) };
}

/**
 * Reed–Solomon decode, using the demodulator's confidence: first try plain decoding; if that
 * fails, mark the least-confident bytes as ERASURES (RS can fix twice as many erasures as
 * unknown errors) and try again with progressively more.
 */
export function decodeWithConfidence(nibbles, conf, nsym, valid = () => true) {
  const bytes = fromNibbles(nibbles);
  const byteConf = bytes.map((_, i) => Math.min(conf[2 * i], conf[2 * i + 1]));
  const order = byteConf.map((c, i) => [c, i]).sort((a, b) => a[0] - b[0]).map(([, i]) => i);
  // Never erase ALL the parity: with zero redundancy left, RS would "succeed" on anything.
  const tries = [...new Set([0, Math.ceil(nsym / 4), Math.ceil(nsym / 2), Math.ceil((3 * nsym) / 4), nsym - 2])].filter(k => k >= 0 && k <= nsym - 2);
  for (const k of tries) {
    try {
      const r = rsDecode(bytes, nsym, order.slice(0, k));
      if (valid(r.data)) return { ...r, erasures: k };   // e.g. checksum OK
    } catch { /* try with more erasures */ }
  }
  return null;
}

/** Decode the header at sample `start` (the first data symbol). Returns { length } or null. */
export function readHeader(x, start, p, sampleRate) {
  const { headerSymbols, headerNibbles } = frameLayout(p, 1);
  const r = readSymbols(x, start, headerSymbols, p, sampleRate);
  const ok = ([L, notL, id]) => (L ^ 0xff) === notL && id === p.id && L >= 1 && L <= MAX_BYTES;
  const d = decodeWithConfidence(r.nibbles.slice(0, headerNibbles), r.conf.slice(0, headerNibbles), HEADER_NSYM, ok);
  if (!d) return null;
  const [L, notL, id] = d.data;
  if ((L ^ 0xff) !== notL || id !== p.id || L < 1 || L > MAX_BYTES) return null;
  return { length: L, corrected: d.corrected };
}

/** Decode a whole frame whose first data symbol is at sample `start`. */
export function readFrame(x, start, p, sampleRate) {
  const h = readHeader(x, start, p, sampleRate);
  if (!h) return { ok: false, reason: "header" };
  const lay = frameLayout(p, h.length);
  const T = timing(p, sampleRate);
  const pStart = start + lay.headerSymbols * T.symbol;
  const r = readSymbols(x, pStart, lay.payloadSymbols, p, sampleRate, lay.headerSymbols);
  const crcOk = b => crc16(b.slice(0, h.length)) === ((b[h.length] << 8) | b[h.length + 1]);
  const d = decodeWithConfidence(r.nibbles.slice(0, lay.payloadNibbles), r.conf.slice(0, lay.payloadNibbles), lay.nsym, crcOk);
  const end = pStart + lay.payloadSymbols * T.symbol;
  if (!d) return { ok: false, reason: "too many errors", end, snrDb: r.snrDb };
  const data = d.data.slice(0, h.length), crc = (d.data[h.length] << 8) | d.data[h.length + 1];
  if (crc16(data) !== crc) return { ok: false, reason: "checksum", end, snrDb: r.snrDb };
  let text;
  try { text = dec.decode(new Uint8Array(data)); } catch { return { ok: false, reason: "utf-8", end }; }
  return { ok: true, text, end, snrDb: r.snrDb, corrected: d.corrected + h.corrected, erasures: d.erasures, bytes: h.length };
}

/** Samples needed from the chirp start to the end of a frame of L payload bytes. */
export function frameSamples(p, sampleRate, L) {
  const T = timing(p, sampleRate), lay = frameLayout(p, L);
  return T.chirp + T.gap + (lay.headerSymbols + lay.payloadSymbols) * T.symbol;
}

/**
 * Streaming receiver: feed it microphone samples in chunks; it calls onMessage(result) for each
 * decoded (or failed) frame. It searches for every profile's chirp at once ("auto" mode).
 */
export class Receiver {
  constructor(sampleRate, { profiles = Object.keys(PROFILES), threshold = 0.25, onMessage = () => {}, onDetect = () => {} } = {}) {
    Object.assign(this, { sampleRate, threshold, onMessage, onDetect });
    this.profiles = profiles.map(name => ({ name, p: PROFILES[name], T: timing(PROFILES[name], sampleRate), tpl: chirp(PROFILES[name].chirp[0], PROFILES[name].chirp[1], timing(PROFILES[name], sampleRate).chirp, sampleRate) }));
    this.hp = new HighPass(400, sampleRate);
    this.buf = new Float32Array(sampleRate * 2);
    this.len = 0;          // samples currently in buf
    this.offset = 0;       // absolute index of buf[0]
    this.searchFrom = 0;   // absolute index where the next chirp search starts
    this.pending = null;   // { prof, start (abs), score }
    this.maxKeep = Math.ceil(sampleRate * 40);
  }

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

  /** Absolute end index of the data we have. */
  get end() { return this.offset + this.len; }

  process() {
    if (this.pending) return this.tryDecode();
    for (const prof of this.profiles) {
      const L = prof.T.chirp;
      const from = Math.max(this.searchFrom, this.offset);
      const startLocal = from - this.offset;
      if (this.len - startLocal < L + 256) continue;
      const c = normalisedCorrelation(this.buf.subarray(startLocal, this.len), prof.tpl);
      let best = 0;
      for (let i = 1; i < c.length; i++) if (c[i] > c[best]) best = i;
      // Only accept a peak that isn't at the very end of what we've searched (a stronger
      // alignment might still be arriving); otherwise wait for more audio.
      if (c[best] >= this.threshold && best < c.length - Math.round(0.02 * this.sampleRate)) {
        if (!this.pending || c[best] > this.pending.score) this.pending = { prof, start: from + best, score: c[best] };
      }
    }
    if (this.pending) {
      this.onDetect({ profile: this.pending.prof.name, score: this.pending.score });
      return this.tryDecode();
    }
    // Nothing found: next time, start just far enough back to catch a chirp spanning chunks.
    const longest = Math.max(...this.profiles.map(q => q.T.chirp));
    this.searchFrom = Math.max(this.searchFrom, this.end - longest - 512);
  }

  tryDecode() {
    const { prof, start, score } = this.pending;
    const { p, T } = prof;
    const dataStart = start + T.chirp + T.gap;
    const local = dataStart - this.offset;
    const { headerSymbols } = frameLayout(p, 1);
    if (this.end < dataStart + headerSymbols * T.symbol) return; // wait for the header
    const h = readHeader(this.buf, local, p, this.sampleRate);
    if (!h) {
      // False alarm (or unreadable header): skip past this chirp and keep listening.
      this.pending = null;
      this.searchFrom = start + Math.round(T.chirp / 2);
      return;
    }
    const need = start + frameSamples(p, this.sampleRate, h.length);
    if (this.end < need) return; // wait for the whole payload
    const r = readFrame(this.buf, local, p, this.sampleRate);
    this.pending = null;
    this.searchFrom = need;
    this.onMessage({ ...r, profile: prof.name, score });
  }

  trim() {
    const keepFrom = Math.min(this.pending ? this.pending.start : this.searchFrom, this.end - this.sampleRate * 2) - this.sampleRate;
    const drop = Math.max(0, keepFrom - this.offset);
    if (drop > this.sampleRate * 5 || this.len > this.maxKeep) {
      const d = Math.min(this.len, Math.max(drop, this.len - this.maxKeep));
      this.buf.copyWithin(0, d, this.len);
      this.len -= d;
      this.offset += d;
    }
  }
}
