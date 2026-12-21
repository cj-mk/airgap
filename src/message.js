// The message layer, above the modem: text -> (compress) -> (encrypt) -> chunks, and back.

import { FLAGS } from "./modem.js";

const enc = new TextEncoder(), dec = new TextDecoder("utf-8", { fatal: true });
export const CHUNK_BYTES = 64;
export const MAX_CHUNKS = 255; // the header counts chunks in one byte
export const MAX_PACKED_BYTES = 255 * 48; // so that even the smallest chunks stay within MAX_CHUNKS
/**
 * Bytes per chunk for each mode. Every chunk pays a fixed cost (sync chirp + header), so fast modes
 * use bigger chunks (up to 240 bytes, the modem's limit); slow modes keep chunks small so a lost chunk
 * is cheap to re-send.
 */
export const CHUNK_FOR = { robust: 48, quiet: 48, party: 64, fast: 64, turbo: 128, ultra: 240 };
export const chunkSize = profile => CHUNK_FOR[profile] ?? CHUNK_BYTES;

// ---------------------------------------------------------------------------------------------
// Compression: Huffman coding with a FIXED English model, built into both ends (so short messages
// need no code table). The alphabet is every byte value, plus an end-of-message symbol, a
// "capitalise the next word" symbol, and 520 common English WORDS as single symbols:
// "the" costs ~6 bits instead of ~13 for three letters. Word weights follow Zipf's law
// (the r-th most common word appears ~1/r as often), so common words get the shortest codes.
// ---------------------------------------------------------------------------------------------
const EOM = 256, CAP = 257, WORD0 = 258;
export const WORDS = "the of and to a in is it you that he was for on are with as i his they be at one have this from or had by not word but what some we can out other were all there when up use your how said an each she which do their time if will way about many then them write would like so these her long make thing see him two has look more day could go come did number sound no most people my over know water than call first who may down side been now find any new work part take get place made live where after back little only round man year came show every good me give our under name very through just form sentence great think say help low line differ turn cause much mean before move right boy old too same tell does set three want air well also play small end put home read hand port large spell add even land here must big high such follow act why ask men change went light kind off need house picture try us again animal point mother world near build self earth father head stand own page should country found answer school grow study still learn plant cover food sun four between state keep eye never last let thought city tree cross farm hard start might story saw far sea draw left late run while press close night real life few north open seem together next white children begin got walk example ease paper group always music those both mark often letter until mile river car feet care second book carry took science eat room friend began idea fish mountain stop once base hear horse cut sure watch color face wood main enough plain girl usual young ready above ever red list though feel talk bird soon body dog family direct pose leave song measure door product black short numeral class wind question happen complete ship area half rock order fire south problem piece told knew pass since top whole king space heard best hour better true during hundred five remember step early hold west ground interest reach fast verb sing listen six table travel less morning ten simple several vowel toward war lay against pattern slow center love person money serve appear road map rain rule govern pull cold notice voice unit power town fine certain fly fall lead cry dark machine note wait plan figure star box noun field rest correct able pound done beauty drive stood contain front teach week final gave green oh quick develop ocean warm free minute strong special mind behind clear tail produce fact street inch multiply nothing course stay wheel full force blue object decide surface deep moon island foot system busy test record boat common gold possible plane stead dry wonder laugh thousand ago ran check game shape equate hot miss brought heat snow tire bring yes distant fill east paint language among thanks thank please meet tomorrow today tonight yesterday lecture notes library maths sorry okay ok hello hi hey message phone laptop".split(" ");
const WORD_INDEX = new Map(WORDS.map((w, i) => [w, i]));

function englishWeights() {
  const w = new Array(WORD0 + WORDS.length).fill(0.02); // every byte stays encodable (UTF-8 for emoji etc.)
  const f = { " ": 180, e: 100, t: 72, a: 64, o: 60, i: 56, n: 56, s: 52, h: 48, r: 48, d: 34, l: 32, c: 23, u: 23, m: 20, w: 18, f: 18, g: 16, y: 16, p: 15, b: 12, v: 8, k: 6, x: 1.5, j: 1, q: 0.9, z: 0.7, ".": 9, ",": 9, "'": 3, "?": 1.5, "!": 1.5, "\n": 2, "-": 2, ":": 1, "/": 1 };
  for (const [ch, v] of Object.entries(f)) w[ch.charCodeAt(0)] = v;
  for (let c = 65; c <= 90; c++) w[c] = 2.5;   // capitals
  for (let c = 48; c <= 57; c++) w[c] = 3;     // digits
  w[EOM] = 4;
  w[CAP] = 12;
  // ~70 of every ~180 words in typical text are among these; spread that mass by Zipf's law.
  const H = WORDS.reduce((a, _, r) => a + 1 / (r + 2.7), 0);
  WORDS.forEach((_, r) => (w[WORD0 + r] = (120 / (r + 2.7)) / H));
  return w;
}

/** Code lengths by the classic Huffman construction (repeatedly merge the two lightest nodes). */
export function huffmanLengths(weights) {
  // Merge lists of symbols; a simple sorted array is fast enough for ~700 symbols, built once.
  let nodes = weights.map((w, s) => ({ w, syms: [s], order: s }));
  const len = new Array(weights.length).fill(0);
  let next = weights.length;
  nodes.sort((a, b) => a.w - b.w || a.order - b.order);
  while (nodes.length > 1) {
    const a = nodes.shift(), b = nodes.shift();
    for (const s of a.syms) len[s]++;
    for (const s of b.syms) len[s]++;
    const m = { w: a.w + b.w, syms: a.syms.concat(b.syms), order: next++ };
    let lo = 0, hi = nodes.length; // insert keeping the list sorted (deterministic tie-breaking)
    while (lo < hi) { const mid = (lo + hi) >> 1; const c = nodes[mid]; if (c.w < m.w || (c.w === m.w && c.order < m.order)) lo = mid + 1; else hi = mid; }
    nodes.splice(lo, 0, m);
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
const isLower = b => b >= 97 && b <= 122;
const isLetter = b => isLower(b) || (b >= 65 && b <= 90) || b === 39; // apostrophe stays inside words

/** UTF-8 bytes -> symbols: whole dictionary words (optionally capitalised) become one symbol. */
export function tokenize(bytes) {
  const out = [];
  let i = 0;
  while (i < bytes.length) {
    if (isLetter(bytes[i]) && (i === 0 || !isLetter(bytes[i - 1]))) {
      let j = i;
      while (j < bytes.length && isLetter(bytes[j])) j++;
      const raw = String.fromCharCode(...bytes.slice(i, j));
      const cap = raw.length > 1 && raw[0] >= "A" && raw[0] <= "Z" && raw.slice(1) === raw.slice(1).toLowerCase();
      const key = cap ? raw[0].toLowerCase() + raw.slice(1) : raw;
      if (WORD_INDEX.has(key) && j <= bytes.length && (j === bytes.length || bytes[j] < 0x80)) {
        if (cap) out.push(CAP);
        out.push(WORD0 + WORD_INDEX.get(key));
        i = j;
        continue;
      }
      for (; i < j; i++) out.push(bytes[i]);
      continue;
    }
    out.push(bytes[i++]);
  }
  return out;
}

export function huffmanEncode(bytes) {
  const out = [];
  let acc = 0, n = 0;
  for (const s of [...tokenize(bytes), EOM]) {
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
  let code = 0, len = 0, cap = false;
  for (const b of bytes) {
    for (let i = 7; i >= 0; i--) {
      code = (code << 1) | ((b >> i) & 1);
      len++;
      const s = DECODE.get(`${len}:${code}`);
      if (s !== undefined) {
        if (s === EOM) return out;
        if (s === CAP) cap = true;
        else if (s >= WORD0) {
          const w = WORDS[s - WORD0];
          for (let k = 0; k < w.length; k++) out.push(k === 0 && cap ? w.charCodeAt(0) - 32 : w.charCodeAt(k));
          cap = false;
        } else out.push(s);
        code = 0; len = 0;
      }
      if (len > 40) throw new Error("corrupt compressed data");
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

// Inside every encrypted message: [4-byte send time][text][0x80 00 00…] padded to a multiple of 16.
//  • The timestamp lets the receiver flag REPLAYS (someone re-playing an old recording).
//  • The padding hides the exact length (a one-word reply and a sentence look alike).
const PAD = 16;
function seal(bytes, now = Date.now()) {
  const t = Math.floor(now / 1000) >>> 0;
  const out = [t >>> 24, (t >>> 16) & 255, (t >>> 8) & 255, t & 255, ...bytes, 0x80];
  while (out.length % PAD) out.push(0);
  return out;
}
function unseal(bytes) {
  const sentAt = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  let end = bytes.length - 1;
  while (end > 4 && bytes[end] === 0) end--;
  if (bytes[end] !== 0x80) throw new Error("bad padding");
  return { bytes: bytes.slice(4, end), sentAt: sentAt * 1000 };
}

async function aesEncrypt(key, plain) {
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(8));
  const iv = new Uint8Array(12);
  iv.set(nonce);
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, tagLength: 64 }, key, new Uint8Array(plain)));
  return [...nonce, ...ct];
}
async function aesDecrypt(key, bytes) {
  const iv = new Uint8Array(12);
  iv.set(bytes.slice(0, 8));
  return [...new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv, tagLength: 64 }, key, new Uint8Array(bytes.slice(8))))];
}

/** Passphrase: the random 8 bytes are the PBKDF2 salt, so every message gets a fresh key. */
export async function encrypt(bytes, passphrase, now) {
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(8));
  const key = await deriveKey(passphrase, salt);
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv: IV, tagLength: 64 }, key, new Uint8Array(seal(bytes, now))));
  return [...salt, ...ct];
}
export async function decrypt(bytes, passphrase) {
  const salt = new Uint8Array(bytes.slice(0, 8));
  const key = await deriveKey(passphrase, salt);
  return unseal([...new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: IV, tagLength: 64 }, key, new Uint8Array(bytes.slice(8))))]);
}

// ---------------------------------------------------------------------------------------------
// Pairing: Elliptic-curve Diffie–Hellman (P-256). Each device makes a key pair and plays its
// PUBLIC key (65 bytes). Both combine their own private key with the other's public key and get
// the same shared secret, which an eavesdropper who heard both public keys cannot compute (that
// would mean solving the elliptic-curve discrete logarithm problem). HKDF turns the secret into
// an AES key. A short "safety code" from both public keys lets the two people check on screen
// that nobody swapped in their own keys mid-air (a man-in-the-middle).
// ---------------------------------------------------------------------------------------------
export async function newKeyPair() {
  const kp = await subtle().generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  return { kp, pub: [...new Uint8Array(await subtle().exportKey("raw", kp.publicKey))] };
}

const EMOJI = ["🐬", "🦊", "🌵", "🚀", "🍉", "🎈", "🐙", "🌙", "🍀", "🦉", "🔔", "🧩", "🐝", "🍩", "⚓", "🎲"];

export async function pairKey(myKp, myPub, peerPub) {
  const peer = await subtle().importKey("raw", new Uint8Array(peerPub), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const secret = await subtle().deriveBits({ name: "ECDH", public: peer }, myKp.privateKey, 256);
  // Both sides must use the same order of public keys: sort them.
  const [a, b] = [myPub, peerPub].sort((x, y) => { for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; });
  const both = new Uint8Array([...a, ...b]);
  const hk = await subtle().importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  const key = await subtle().deriveKey({ name: "HKDF", hash: "SHA-256", salt: both, info: new TextEncoder().encode("airgap pairing v1") }, hk, { name: "AES-GCM", length: 128 }, false, ["encrypt", "decrypt"]);
  const h = new Uint8Array(await subtle().digest("SHA-256", both));
  const code = `${EMOJI[h[0] & 15]} ${String(((h[1] << 8) | h[2]) % 10000).padStart(4, "0")}`;
  return { key, code };
}

/** Rough strength of a passphrase: bits of guessing work, a label, and crack time at 100k guesses/s. */
export function passphraseStrength(p) {
  if (!p) return null;
  const words = p.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  let bits;
  if (words.length >= 2 && words.every(w => w.length >= 3)) bits = words.length * Math.log2(7776); // diceware-style words
  else {
    const pool = (/[a-z]/.test(p) ? 26 : 0) + (/[A-Z]/.test(p) ? 26 : 0) + (/[0-9]/.test(p) ? 10 : 0) + (/[^a-zA-Z0-9]/.test(p) ? 32 : 0);
    bits = p.length * Math.log2(Math.max(pool, 2)) * 0.45; // humans aren't random: discount
  }
  if (WORD_INDEX.has(p.toLowerCase()) || /^(password|qwerty|letmein|123456|warwick)/i.test(p)) bits = Math.min(bits, 20);
  const seconds = 2 ** bits / 1e5 / 2;
  const human = seconds < 60 ? "seconds" : seconds < 3600 ? "minutes" : seconds < 86400 ? "hours" : seconds < 3.15e7 ? "days" : seconds < 3.15e9 ? "years" : seconds < 3.15e12 ? "centuries" : "longer than the universe has existed";
  return { bits: Math.round(bits), label: bits < 40 ? "weak" : bits < 60 ? "okay" : "strong", crack: human };
}

// ---------------------------------------------------------------------------------------------
// Packing: text -> bytes + flags, and back.
// ---------------------------------------------------------------------------------------------
export async function pack(text, { passphrase = "", key = null, compress = true, test = false, now, image = null } = {}) {
  let bytes = image ? [...image] : [...enc.encode(text)], flags = (test ? FLAGS.TEST : 0) | (image ? FLAGS.IMAGE : 0);
  if (bytes.length === 0) throw new RangeError("empty message");
  if (compress && !image) { // photos are already compressed (JPEG)
    const c = huffmanEncode(bytes);
    if (c.length < bytes.length) { bytes = c; flags |= FLAGS.COMPRESSED; }
  }
  if (key) { bytes = await aesEncrypt(key, seal(bytes, now)); flags |= FLAGS.ENCRYPTED | FLAGS.PAIRED; }
  else if (passphrase) { bytes = await encrypt(bytes, passphrase, now); flags |= FLAGS.ENCRYPTED; }
  if (bytes.length > MAX_PACKED_BYTES) throw new RangeError("message too long");
  return { bytes, flags };
}

/** Returns { text } or { locked: true } when it's encrypted and the passphrase is missing/wrong. */
export async function unpack(bytes, flags, passphrase = "", key = null, now = Date.now()) {
  let sentAt = null;
  if (flags & FLAGS.ENCRYPTED) {
    const paired = !!(flags & FLAGS.PAIRED);
    if (paired ? !key : !passphrase) return { locked: true, paired };
    try { ({ bytes, sentAt } = paired ? unseal(await aesDecrypt(key, bytes)) : await decrypt(bytes, passphrase)); }
    catch { return { locked: true, paired, wrongPassphrase: !paired }; }
  }
  const ageSec0 = sentAt == null ? null : (now - sentAt) / 1000;
  if (flags & FLAGS.IMAGE) return { image: bytes, encrypted: !!(flags & FLAGS.ENCRYPTED), paired: !!(flags & FLAGS.PAIRED), ageSec: ageSec0, replay: ageSec0 != null && (ageSec0 > 600 || ageSec0 < -120) };
  if (flags & FLAGS.COMPRESSED) bytes = huffmanDecode(bytes);
  // Replay check: an encrypted message stamped long ago (or in the future) is suspicious.
  const ageSec = sentAt == null ? null : (now - sentAt) / 1000;
  const replay = ageSec != null && (ageSec > 600 || ageSec < -120);
  return { text: dec.decode(new Uint8Array(bytes)), encrypted: !!(flags & FLAGS.ENCRYPTED), paired: !!(flags & FLAGS.PAIRED), compressed: !!(flags & FLAGS.COMPRESSED), ageSec, replay };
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
    // Message ids are only 1–254, so a different message can turn up with an id we've seen: it doesn't match
    // what we stored, so start again instead of dropping it as a duplicate.
    const clash = m && (m.total !== total || m.flags !== (flags & ~FLAGS.ACK) || (m.parts[seq] && (m.parts[seq].length !== data.length || m.parts[seq].some((b, i) => b !== data[i]))));
    if (!m || clash || now - m.last > 120000) {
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
//   transmit(chunkIndices, round) -> Promise (resolves when the sound has finished playing). The round
//     picks the parity version, so every re-sent copy adds new information (see modem.js)
//   waitForAck(timeoutMs)  -> Promise<{ have: bool[] } | null>
// ---------------------------------------------------------------------------------------------
export async function deliver(total, { transmit, waitForAck, maxRounds = 4, ackTimeoutMs = 4000, onProgress = () => {} }) {
  let missing = [...Array(total).keys()], receipts = 0, heard = false;
  for (let round = 1; round <= maxRounds; round++) {
    onProgress({ round, sending: missing.slice(), total, heard });
    await transmit(missing, round);
    const ack = await waitForAck(ackTimeoutMs);
    heard = !!ack;
    if (ack) receipts++;
    if (ack) missing = ack.have.map((ok, i) => (ok ? -1 : i)).filter(i => i >= 0);
    if (ack && missing.length === 0) return { delivered: true, rounds: round };
  }
  return { delivered: false, rounds: maxRounds, missing, receipts };
}

// ---------------------------------------------------------------------------------------------
// Range test: both ends can regenerate test message i of run r, so the receiver can check each
// one exactly (and count any that came out wrong).
// ---------------------------------------------------------------------------------------------
export const RANGE_COUNT = 20;
const TEST_WORDS = "signal noise phone laptop warwick maths market maker delta gamma sound chirp tone phase quick brown fox".split(" ");
export function testText(run, i) {
  let s = (run * 7919 + i * 104729) >>> 0, out = `T${run}.${i} `;
  while (out.length < 40) { s = (s * 1664525 + 1013904223) >>> 0; out += TEST_WORDS[s % TEST_WORDS.length] + " "; }
  return out.slice(0, 40);
}
