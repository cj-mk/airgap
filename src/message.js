// The message layer, above the modem: text -> (compress) -> (encrypt) -> chunks, and back.

import { FLAGS } from "./modem.js";

const enc = new TextEncoder(), dec = new TextDecoder("utf-8", { fatal: true });
export const CHUNK_BYTES = 64;
export const MAX_CHUNKS = 40;

// ---------------------------------------------------------------------------------------------
// Huffman coding with a FIXED English-text model.
// Common symbols get short codes (space ≈ 3 bits, 'e' ≈ 4) and rare ones long codes. Because
// the code is fixed and built into both ends, short messages need no code table: a typical
// English sentence shrinks by ~40%. An end-of-message symbol (256) marks where the bits stop.
// ---------------------------------------------------------------------------------------------
const EOM = 256;
function englishWeights() {
  const w = new Array(257).fill(0.02); // every byte stays encodable (UTF-8 for emoji etc.)
  const f = { " ": 180, e: 100, t: 72, a: 64, o: 60, i: 56, n: 56, s: 52, h: 48, r: 48, d: 34, l: 32, c: 23, u: 23, m: 20, w: 18, f: 18, g: 16, y: 16, p: 15, b: 12, v: 8, k: 6, x: 1.5, j: 1, q: 0.9, z: 0.7, ".": 9, ",": 9, "'": 3, "?": 1.5, "!": 1.5, "\n": 2, "-": 2, ":": 1, "/": 1 };
  for (const [ch, v] of Object.entries(f)) w[ch.charCodeAt(0)] = v;
  for (let c = 65; c <= 90; c++) w[c] = 2.5;   // capitals
  for (let c = 48; c <= 57; c++) w[c] = 3;     // digits
  w[EOM] = 4;
  return w;
}

/** Code lengths by the classic Huffman construction (repeatedly merge the two lightest nodes). */
export function huffmanLengths(weights) {
  let nodes = weights.map((w, s) => ({ w, syms: [s], order: s }));
  const len = new Array(weights.length).fill(0);
  let next = weights.length;
  while (nodes.length > 1) {
    nodes.sort((a, b) => a.w - b.w || a.order - b.order); // deterministic tie-breaking
    const [a, b] = nodes.splice(0, 2);
    for (const s of [...a.syms, ...b.syms]) len[s]++;
    nodes.push({ w: a.w + b.w, syms: [...a.syms, ...b.syms], order: next++ });
  }
  return len;
}

/** Canonical codes from lengths: both ends rebuild identical codes from the lengths alone. */
export function canonicalCodes(lengths) {
  const syms = lengths.map((l, s) => [l, s]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const codes = new Array(lengths.length);
  let code = 0, prevLen = syms[0][0];
  for (const [l, s] of syms) {
    code <<= l - prevLen;
    codes[s] = { code, len: l };
    code++;
    prevLen = l;
  }
  return codes;
}

const CODES = canonicalCodes(huffmanLengths(englishWeights()));
const DECODE = new Map(CODES.map((c, s) => [`${c.len}:${c.code}`, s]));

export function huffmanEncode(bytes) {
  const out = [];
  let acc = 0, n = 0;
  for (const s of [...bytes, EOM]) {
    const { code, len } = CODES[s];
    for (let i = len - 1; i >= 0; i--) {
      acc = (acc << 1) | ((code >> i) & 1);
      if (++n === 8) { out.push(acc); acc = 0; n = 0; }
    }
  }
  if (n) out.push(acc << (8 - n));
  return out;
}

export function huffmanDecode(bytes) {
  const out = [];
  let code = 0, len = 0;
  for (const b of bytes) {
    for (let i = 7; i >= 0; i--) {
      code = (code << 1) | ((b >> i) & 1);
      len++;
      const s = DECODE.get(`${len}:${code}`);
      if (s !== undefined) {
        if (s === EOM) return out;
        out.push(s);
        code = 0; len = 0;
      }
      if (len > 32) throw new Error("corrupt compressed data");
    }
  }
  throw new Error("missing end-of-message");
}

// ---------------------------------------------------------------------------------------------
// Encryption: AES-GCM with a key derived from a shared passphrase (PBKDF2, 100 000 rounds).
// Anyone nearby can HEAR a transmission, so this is what makes it private. Overhead is kept
// small for a slow channel: an 8-byte random salt (a fresh key per message, so a fixed nonce is
// safe) and a 64-bit authentication tag, which also rejects a wrong passphrase.
// ---------------------------------------------------------------------------------------------
const subtle = () => globalThis.crypto.subtle;

async function deriveKey(passphrase, salt) {
  const base = await subtle().importKey("raw", enc.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return subtle().deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, base, { name: "AES-GCM", length: 128 }, false, ["encrypt", "decrypt"]);
}
const IV = new Uint8Array(12); // safe: every message uses a new key (new random salt)

export async function encrypt(bytes, passphrase) {
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(8));
  const key = await deriveKey(passphrase, salt);
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv: IV, tagLength: 64 }, key, new Uint8Array(bytes)));
  return [...salt, ...ct];
}

export async function decrypt(bytes, passphrase) {
  const salt = new Uint8Array(bytes.slice(0, 8));
  const key = await deriveKey(passphrase, salt);
  return [...new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: IV, tagLength: 64 }, key, new Uint8Array(bytes.slice(8))))];
}

// ---------------------------------------------------------------------------------------------
// Packing: text -> bytes + flags, and back.
// ---------------------------------------------------------------------------------------------
export async function pack(text, { passphrase = "", compress = true, test = false } = {}) {
  let bytes = [...enc.encode(text)], flags = test ? FLAGS.TEST : 0;
  if (bytes.length === 0) throw new RangeError("empty message");
  if (compress) {
    const c = huffmanEncode(bytes);
    if (c.length < bytes.length) { bytes = c; flags |= FLAGS.COMPRESSED; }
  }
  if (passphrase) { bytes = await encrypt(bytes, passphrase); flags |= FLAGS.ENCRYPTED; }
  if (bytes.length > CHUNK_BYTES * MAX_CHUNKS) throw new RangeError("message too long");
  return { bytes, flags };
}

/** Returns { text } or { locked: true } when it's encrypted and the passphrase is missing/wrong. */
export async function unpack(bytes, flags, passphrase = "") {
  if (flags & FLAGS.ENCRYPTED) {
    if (!passphrase) return { locked: true };
    try { bytes = await decrypt(bytes, passphrase); } catch { return { locked: true, wrongPassphrase: true }; }
  }
  if (flags & FLAGS.COMPRESSED) bytes = huffmanDecode(bytes);
  return { text: dec.decode(new Uint8Array(bytes)), encrypted: !!(flags & FLAGS.ENCRYPTED), compressed: !!(flags & FLAGS.COMPRESSED) };
}

export function chunk(bytes, size = CHUNK_BYTES) {
  const out = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------------------------
// Receipts (ACK frames): [msgId, total, bitmap of received chunks...]
// ---------------------------------------------------------------------------------------------
export function ackPayload(msgId, total, have) {
  const bm = new Array(Math.ceil(total / 8)).fill(0);
  have.forEach((ok, i) => { if (ok) bm[i >> 3] |= 1 << (i & 7); });
  return [msgId, total, ...bm];
}
export function parseAck(data) {
  const [msgId, total, ...bm] = data;
  return { msgId, total, have: Array.from({ length: total }, (_, i) => !!(bm[i >> 3] & (1 << (i & 7)))) };
}

/**
 * Collects chunks into messages. add() returns the completed message's bytes once every chunk
 * of it has arrived (only the first time), and keeps track of what to put in a receipt.
 */
export class Reassembler {
  constructor() {
    this.msgs = new Map();
  }
  add({ msgId, seq, total, flags }, data, now = Date.now()) {
    let m = this.msgs.get(msgId);
    if (!m || m.total !== total || now - m.last > 120000) {
      m = { total, flags: flags & ~FLAGS.ACK, parts: new Array(total).fill(null), done: false, last: now };
      this.msgs.set(msgId, m);
    }
    m.last = now;
    if (!m.parts[seq]) m.parts[seq] = data;
    if (!m.done && m.parts.every(Boolean)) {
      m.done = true;
      return { msgId, flags: m.flags, bytes: m.parts.flat(), total };
    }
    return null;
  }
  status(msgId) {
    const m = this.msgs.get(msgId);
    return m ? { total: m.total, have: m.parts.map(Boolean), done: m.done } : null;
  }
}

// ---------------------------------------------------------------------------------------------
// Delivery with receipts (selective repeat): send every chunk, wait for a receipt listing which
// arrived, resend only the missing ones, up to maxRounds. Transport-agnostic so it's testable:
//   transmit(chunkIndices) -> Promise (resolves when the sound has finished playing)
//   waitForAck(timeoutMs)  -> Promise<{ have: bool[] } | null>
// ---------------------------------------------------------------------------------------------
export async function deliver(total, { transmit, waitForAck, maxRounds = 4, ackTimeoutMs = 4000, onProgress = () => {} }) {
  let missing = [...Array(total).keys()];
  for (let round = 1; round <= maxRounds; round++) {
    onProgress({ round, sending: missing.slice(), total });
    await transmit(missing);
    const ack = await waitForAck(ackTimeoutMs);
    if (ack) missing = ack.have.map((ok, i) => (ok ? -1 : i)).filter(i => i >= 0);
    if (ack && missing.length === 0) return { delivered: true, rounds: round };
  }
  return { delivered: false, rounds: maxRounds, missing };
}

// ---------------------------------------------------------------------------------------------
// Range test: both ends can regenerate test message i of run r, so the receiver can check each
// one exactly (and count any that came out wrong).
// ---------------------------------------------------------------------------------------------
export const RANGE_COUNT = 20;
const WORDS = "signal noise phone laptop warwick maths market maker delta gamma sound chirp tone phase quick brown fox".split(" ");
export function testText(run, i) {
  let s = (run * 7919 + i * 104729) >>> 0, out = `T${run}.${i} `;
  while (out.length < 40) { s = (s * 1664525 + 1013904223) >>> 0; out += WORDS[s % WORDS.length] + " "; }
  return out.slice(0, 40);
}
