// The modem: bytes <-> sound.
//
//   [chirp] [gap] [header symbols] [payload symbols]          (Turbo/Ultra add a phase-reference symbol)
//
// • chirp   — a rising sweep the receiver finds by correlation; it also marks exactly where data starts.
// • header  — 6 bytes + CRC-8: payload length, flags, mode, message id, chunk number and chunk count.
// • payload — data bytes + CRC-24 (over header and data).
//
// Header and payload are each protected by a soft-decision LDPC code (ldpc.js). Coded bits are scrambled
// (so the sound never settles into a pattern) and spread out (so one bad symbol or pitch hits bits that
// are far apart in the code), then sent as "digits": 4-bit digits (one pitch out of 16) for FSK, 2-bit
// digits (one phase step out of 4) for DPSK. Each symbol carries one digit per band / carrier.

import { encode as ldpcEncode, decode as ldpcDecode, intRng } from "./ldpc.js";
import { chirp, crc8, crc24, ChirpFinder, HighPass, toneWindow } from "./dsp.js";
import { PROFILES, toneFreq, carrierFreq, digitsPerSymbol, bitsPerDigit, timing, GRAY, RAMP_MS } from "./profiles.js";
import { toneEnergies, fskSoft, carrierPhasors, dpskSoft } from "./demap.js";

export const MAX_BYTES = 240;
export const VERSIONS = 4; // parity versions: each re-send of a chunk uses the next one
export const FLAGS = { ACK: 1, COMPRESSED: 2, ENCRYPTED: 4, TEST: 8, FORUM: 16, PAIR: 32, PAIRED: 64, IMAGE: 128 };
const HEADER_BITS = 56, HEADER_CODED = 96, CRC_BYTES = 3;

const enc = new TextEncoder(), dec = new TextDecoder("utf-8", { fatal: true });

/** Parity bytes for n data bytes: ~30%, at least 8, even. (Then rounded up to fill the last symbol.) */
export function paritySize(n) {
  return Math.max(8, 2 * Math.ceil((0.3 * n) / 2));
}

export function bytesToBits(bytes) {
  const out = new Uint8Array(bytes.length * 8);
  bytes.forEach((b, i) => { for (let j = 0; j < 8; j++) out[8 * i + j] = (b >> (7 - j)) & 1; });
  return out;
}
export function bitsToBytes(bits) {
  return Array.from({ length: bits.length >> 3 }, (_, i) => { let b = 0; for (let j = 0; j < 8; j++) b = (b << 1) | bits[8 * i + j]; return b; });
}

/** How many symbols and coded bits the header and the payload take, for a payload of n bytes. */
export function frameLayout(p, n) {
  const perSymbol = digitsPerSymbol(p) * bitsPerDigit(p);
  const headerSymbols = Math.ceil(HEADER_CODED / perSymbol);
  const payloadSymbols = Math.ceil((8 * (n + 2 + paritySize(n + 2))) / perSymbol);
  return { headerSymbols, payloadSymbols, headerBits: headerSymbols * perSymbol, payloadBits: payloadSymbols * perSymbol };
}

/** Total samples from the chirp's start to the end of a frame with n payload bytes. */
export function frameSamples(p, sampleRate, n) {
  const T = timing(p, sampleRate), lay = frameLayout(p, n);
  return T.chirp + T.gap + T.ref + (lay.headerSymbols + lay.payloadSymbols) * T.symbol;
}

// ---------- coded bits <-> positions in the frame ----------
const layouts = new Map();
/** Where each coded bit goes, and which bits are flipped (scrambling). Different for each parity version. */
function bitLayout(n, version) {
  const id = `${n}:${version}`;
  let l = layouts.get(id);
  if (!l) {
    const gcd = (a, b) => (b ? gcd(b, a % b) : a);
    let step = Math.round(n * [0.618, 0.382, 0.7236, 0.2764][version]); // golden-ratio steps spread neighbours far apart
    while (gcd(step, n) !== 1) step++;
    const rnd = intRng(n * 31 + version);
    l = { pos: Int32Array.from({ length: n }, (_, i) => (i * step + version * 37) % n), flip: Uint8Array.from({ length: n }, () => rnd(2)) };
    layouts.set(id, l);
  }
  return l;
}
/** Data bits -> protected, scrambled, spread-out digits filling `total` bits of the frame. */
function protect(bits, total, version, bitsPer) {
  const coded = ldpcEncode(bits, total - bits.length, version), { pos, flip } = bitLayout(total, version);
  const out = new Array(total / bitsPer).fill(0);
  for (let i = 0; i < total; i++) out[Math.floor(pos[i] / bitsPer)] |= (coded[i] ^ flip[pos[i]]) << (bitsPer - 1 - (pos[i] % bitsPer));
  return out;
}
/** The reverse, softly: wrap a demapper so it works in the code's own bit order. */
function unspread(soft, total, version) {
  const { pos, flip } = bitLayout(total, version), a = new Float64Array(total), b = new Float64Array(total);
  return (prior, out) => {
    for (let i = 0; i < total; i++) a[pos[i]] = flip[pos[i]] ? -prior[i] : prior[i];
    soft.map(a, b);
    for (let i = 0; i < total; i++) out[i] = flip[pos[i]] ? -b[pos[i]] : b[pos[i]];
  };
}

const headerDigits = (h, p) => protect(bytesToBits([...h, crc8(h)]), frameLayout(p, 1).headerBits, 0, bitsPerDigit(p));

/**
 * Build the digit stream for one frame.
 * @param data  payload bytes (≤ MAX_BYTES)
 * @param h     header fields { flags, msgId, seq, total, version }
 */
export function frameDigits(data, p, { flags = 0, msgId = 0, seq = 0, total = 1, version = 0 } = {}) {
  if (data.length === 0) throw new RangeError("empty payload");
  if (data.length > MAX_BYTES) throw new RangeError(`payload too long (${data.length} bytes, max ${MAX_BYTES})`);
  version %= VERSIONS;
  const head = [data.length, flags, p.id | (version << 6), msgId, seq, total];
  const crc = crc24([data.length, flags, p.id, msgId, seq, total, ...data]); // the same for every version
  const bits = bytesToBits([...data, crc >> 16, (crc >> 8) & 255, crc & 255]);
  return [...headerDigits(head, p), ...protect(bits, frameLayout(p, data.length).payloadBits, version, bitsPerDigit(p))];
}

// ---------- modulation ----------
/** Add a sinusoid cos(2πft + phase), shaped by `win`, using a rotation per sample instead of Math.cos. */
function addTone(out, at, win, freq, phase, amp, sampleRate) {
  const w = (2 * Math.PI * freq) / sampleRate, c = Math.cos(w), s = Math.sin(w);
  let re = amp * Math.cos(phase), im = amp * Math.sin(phase);
  for (let i = 0; i < win.length; i++) {
    out[at + i] += win[i] * re;
    const t = re * c - im * s;
    im = re * s + im * c; re = t;
  }
}

function writeFsk(out, pos, digits, p, sampleRate, volume) {
  const T = timing(p, sampleRate), win = toneWindow(T.tone, Math.round((RAMP_MS * sampleRate) / 1000));
  for (let s = 0; s * p.bands < digits.length; s++, pos += T.symbol)
    for (let b = 0; b < p.bands; b++) addTone(out, pos, win, toneFreq(p, b, digits[s * p.bands + b], s), -Math.PI / 2, volume / p.bands, sampleRate);
}

function writeDpsk(out, pos, digits, p, sampleRate, volume) {
  const T = timing(p, sampleRate), K = p.carriers;
  // Reference symbol: "Newman" phases π k²/K keep the peak-to-average ratio low.
  const phase = Array.from({ length: K }, (_, k) => (Math.PI * k * k) / K);
  const amp = volume / (Math.sqrt(K / 2) * 3.2);
  const fade = Math.round(0.001 * sampleRate), win = Float64Array.from({ length: T.symbol }, (_, i) => Math.min(1, i / fade));
  for (let s = -1; s * K < digits.length; s++, pos += T.symbol) {
    for (let k = 0; k < K; k++) {
      if (s >= 0) phase[k] += (GRAY[digits[s * K + k]] * Math.PI) / 2;
      // Continuous from -CP to T: each carrier fits a whole number of cycles in T, so the prefix is
      // automatically an exact copy of the symbol's tail (a cyclic prefix).
      addTone(out, pos, win, carrierFreq(p, k), phase[k] - (2 * Math.PI * carrierFreq(p, k) * T.cp) / sampleRate, amp, sampleRate);
    }
    for (let i = pos; i < pos + T.symbol; i++) out[i] = Math.max(-1, Math.min(1, out[i]));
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
/** Decode the header of the frame whose data starts at sample `start`. */
export function readHeader(x, start, p, sampleRate) {
  const { headerSymbols, headerBits } = frameLayout(p, 1);
  let soft;
  if (p.scheme === "dpsk") soft = dpskSoft(carrierPhasors(x, start, -1, headerSymbols + 1, p, sampleRate), p, sampleRate);
  else soft = fskSoft(toneEnergies(x, start, 0, headerSymbols, p, sampleRate), 0, 0, headerSymbols, p);
  const ok = bits => {
    const h = bitsToBytes(bits), [L, , id, , seq, total] = h;
    return crc8(h.slice(0, 6)) === h[6] && (id & 63) === p.id && L >= 1 && L <= MAX_BYTES && total >= 1 && seq < total;
  };
  // The chirp already told us the mode, so those 6 header bits are known: handing them to the decoder
  // makes the header a little more robust for free.
  const known = new Float64Array(HEADER_BITS);
  bytesToBits([p.id]).forEach((b, i) => { if (i >= 2) known[16 + i] = b ? -30 : 30; });
  const r = ldpcDecode([{ m: headerBits - HEADER_BITS, version: 0, demap: unspread(soft, headerBits, 0) }], HEADER_BITS, ok, { known });
  if (!r.bits) return null;
  const raw = bitsToBytes(r.bits).slice(0, 6), [length, flags, id, msgId, seq, total] = raw;
  return { length, flags, msgId, seq, total, version: id >> 6, raw };
}

/**
 * Listen to a whole frame whose data starts at sample `start`, without deciding anything yet: returns
 * { header, copy, snrDb }, where `copy` holds the soft information for the decoder.
 */
export function hearFrame(x, start, p, sampleRate, h = readHeader(x, start, p, sampleRate)) {
  if (!h) return null;
  const lay = frameLayout(p, h.length);
  let soft;
  if (p.scheme === "dpsk") soft = dpskSoft(carrierPhasors(x, start, -1, 1 + lay.headerSymbols + lay.payloadSymbols, p, sampleRate), p, sampleRate, headerDigits(h.raw, p));
  else soft = fskSoft(toneEnergies(x, start, 0, lay.headerSymbols + lay.payloadSymbols, p, sampleRate), 0, lay.headerSymbols, lay.payloadSymbols, p);
  const copy = { m: lay.payloadBits - 8 * (h.length + CRC_BYTES), version: h.version, demap: unspread(soft, lay.payloadBits, h.version) };
  return { header: { flags: h.flags, msgId: h.msgId, seq: h.seq, total: h.total, length: h.length, version: h.version }, copy, snrDb: soft.snrDb };
}

/** Decode the payload from one or more copies of the same chunk. Returns { data, corrected } or null. */
export function decodeCopies(copies, header, p) {
  const { length, flags, msgId, seq, total } = header, k = 8 * (length + CRC_BYTES);
  const valid = bits => {
    const b = bitsToBytes(bits), crc = (b[length] << 16) | (b[length + 1] << 8) | b[length + 2];
    return crc24([length, flags, p.id, msgId, seq, total, ...b.slice(0, length)]) === crc;
  };
  const r = ldpcDecode(copies, k, valid);
  if (!r.bits) return null;
  // How many bits the newest copy got wrong on first impression: "bits repaired".
  const last = r.parts[r.parts.length - 1], first = new Float64Array(k + last.m);
  last.demap(new Float64Array(k + last.m), first);
  let corrected = 0;
  for (let i = 0; i < k + last.m; i++) if (first[i] < 0 !== r.llr[i < k ? i : last.base + i - k] < 0) corrected++;
  return { data: bitsToBytes(r.bits).slice(0, length), corrected };
}

/** Decode a whole frame whose data starts at sample `start`. Returns { ok, data, header, … }. */
export function readFrame(x, start, p, sampleRate) {
  const f = hearFrame(x, start, p, sampleRate);
  if (!f) return { ok: false, reason: "header" };
  const d = decodeCopies([f.copy], f.header, p);
  return d ? { ok: true, ...d, header: f.header, snrDb: f.snrDb, copies: 1 } : { ok: false, reason: "too many errors", header: f.header, snrDb: f.snrDb };
}

/** Plain text from a single, uncompressed, unencrypted frame (used by tests and the simple path). */
export function frameText(frame) {
  try { return dec.decode(new Uint8Array(frame.data)); } catch { return null; }
}

/**
 * Remembers what was heard of chunks that failed, so a re-sent copy can be decoded TOGETHER with them.
 * Two copies carry twice the signal energy, and because a re-send uses another parity version they also
 * carry twice the parity.
 */
export class ChunkMemory {
  constructor({ maxChunks = 300, maxAge = 120 } = {}) { Object.assign(this, { maxChunks, maxAge, chunks: new Map() }); }
  key(name, h) { return [name, h.msgId, h.seq, h.total, h.length, h.flags].join(":"); }
  /** Try to decode a frame, alone and then with earlier copies. `now` is in seconds. */
  decode(name, frame, now) {
    const p = PROFILES[name], key = this.key(name, frame.header);
    const alone = decodeCopies([frame.copy], frame.header, p);
    if (alone) { this.chunks.delete(key); return { ...alone, copies: 1 }; }
    const old = this.chunks.get(key), copies = old && now - old.at < this.maxAge ? [...old.copies, frame.copy].slice(-4) : [frame.copy];
    const both = copies.length > 1 ? decodeCopies(copies, frame.header, p) : null;
    this.chunks.delete(key);
    if (both) return { ...both, copies: copies.length };
    this.chunks.set(key, { copies, at: now });
    if (this.chunks.size > this.maxChunks) this.chunks.delete(this.chunks.keys().next().value);
    return null;
  }
}

/**
 * Streaming receiver: feed it microphone samples in chunks of any size. It searches for every
 * profile's chirp at once and calls onFrame(result) for each frame it decodes (or fails to).
 */
export class Receiver {
  constructor(sampleRate, { profiles = Object.keys(PROFILES), threshold = 0.2, onFrame = () => {}, onDetect = () => {}, combine = true } = {}) {
    Object.assign(this, { sampleRate, threshold, onFrame, onDetect });
    this.profiles = profiles.map(name => ({ name, p: PROFILES[name], T: timing(PROFILES[name], sampleRate) }));
    this.finder = new ChirpFinder(this.profiles.map(({ p, T }) => ({ samples: chirp(p.chirp[0], p.chirp[1], T.chirp, sampleRate), lo: p.chirp[0], hi: p.chirp[1] })), sampleRate);
    this.memory = combine ? new ChunkMemory() : null;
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
    while (this.process());
    this.trim();
  }

  /** Do one step; returns true if there may be more to do with the audio already here. */
  process() {
    if (this.pending) return this.tryDecode();
    const longest = Math.max(...this.profiles.map(q => q.T.chirp));
    const from = Math.max(this.searchFrom, this.offset), local = from - this.offset;
    if (this.len - local < longest + 512) return false;
    const corr = this.finder.correlate(this.buf.subarray(local, this.len));
    corr.forEach((c, i) => {
      let best = 0;
      for (let n = 1; n < c.length; n++) if (c[n] > c[best]) best = n;
      // A peak at the very end might still be growing: wait for more audio before accepting it.
      if (c[best] >= this.threshold && best < c.length - Math.round(0.02 * this.sampleRate) && !(this.pending?.score >= c[best])) this.pending = { prof: this.profiles[i], start: from + best, score: c[best] };
    });
    // A half-arrived chirp of one mode can look faintly like another mode's. So don't commit to a weak
    // match until any longer or later chirp around it has had time to arrive and score higher.
    if (this.pending?.score < 0.5 && this.end < this.pending.start + 2 * longest + Math.round(0.025 * this.sampleRate)) {
      this.pending = null;
      return false;
    }
    if (this.pending) {
      this.onDetect({ profile: this.pending.prof.name, score: this.pending.score });
      return true;
    }
    this.searchFrom = Math.max(this.searchFrom, this.end - longest - Math.round(0.025 * this.sampleRate));
    return false;
  }

  tryDecode() {
    const pend = this.pending, { prof, start, score } = pend, { p, T } = prof;
    const body = start + T.chirp + T.gap; // first sample after the sync (DPSK: its reference symbol)
    const lay1 = frameLayout(p, 1);
    if (this.end < body + T.ref + lay1.headerSymbols * T.symbol) return false; // wait for the header
    if (!pend.header) {
      pend.header = readHeader(this.buf, body - this.offset, p, this.sampleRate);
      if (!pend.header) {
        this.pending = null;
        this.searchFrom = start + Math.round(T.chirp / 2);
        this.onFrame({ ok: false, reason: "header", profile: prof.name, score });
        return true;
      }
      this.onDetect({ profile: prof.name, score, header: pend.header, expectedEnd: start + frameSamples(p, this.sampleRate, pend.header.length) });
    }
    const need = start + frameSamples(p, this.sampleRate, pend.header.length);
    if (this.end < need) return false; // wait for the whole payload
    const { header, copy, snrDb } = hearFrame(this.buf, body - this.offset, p, this.sampleRate, pend.header);
    const d = this.memory ? this.memory.decode(prof.name, { header, copy }, start / this.sampleRate) : decodeCopies([copy], header, p);
    this.pending = null;
    this.searchFrom = need;
    this.onFrame({ ...(d ? { ok: true, copies: 1, ...d } : { ok: false, reason: "too many errors" }), header, snrDb, profile: prof.name, score, endSample: need });
    return true;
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
