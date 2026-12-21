// A small QR code encoder, from scratch: text -> a square grid of dark (1) and light (0) modules.
// Byte mode, versions 1–10 (up to 213 bytes), error-correction level M (survives ~15% damage).

// Per version 1–10, at level M: [total codewords, parity codewords per block, blocks], alignment centres.
const SPEC = [[26, 10, 1], [44, 16, 1], [70, 26, 1], [100, 18, 2], [134, 24, 2], [172, 16, 4], [196, 18, 4], [242, 22, 4], [292, 22, 5], [346, 26, 5]];
const ALIGN = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

/** Multiply in GF(256), the field QR's Reed–Solomon code works in (x⁸+x⁴+x³+x²+1). */
function mul(a, b) {
  let r = 0;
  for (; b; b >>= 1) {
    if (b & 1) r ^= a;
    a = (a << 1) ^ (a & 0x80 ? 0x11d : 0);
  }
  return r;
}

/** Reed–Solomon parity: the remainder of data(x)·xⁿ divided by (x-1)(x-2)(x-4)…(x-2ⁿ⁻¹). */
function parity(data, n) {
  let gen = [1];
  for (let i = 0, root = 1; i < n; i++, root = mul(root, 2)) {
    const next = [...gen, 0];
    gen.forEach((g, j) => (next[j + 1] ^= mul(g, root)));
    gen = next;
  }
  const rem = new Array(n).fill(0);
  for (const d of data) {
    const f = d ^ rem.shift();
    rem.push(0);
    for (let j = 0; j < n; j++) rem[j] ^= mul(gen[j + 1], f);
  }
  return rem;
}

/** Data + parity codewords, in the interleaved order they are drawn. */
function codewords(bytes, version) {
  const [total, ec, blocks] = SPEC[version - 1], capacity = total - ec * blocks;
  const bits = [];
  const put = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1); };
  put(4, 4); // byte mode
  put(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, capacity * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad);
  // Split into blocks (the later ones may be one codeword longer), then interleave.
  const short = Math.floor(capacity / blocks), firstLong = blocks - (capacity % blocks), D = [];
  for (let b = 0, at = 0; b < blocks; b++) { const n = short + (b >= firstLong ? 1 : 0); D.push(data.slice(at, at + n)); at += n; }
  const P = D.map(d => parity(d, ec)), out = [];
  for (let i = 0; i <= short; i++) for (const d of D) if (i < d.length) out.push(d[i]);
  for (let i = 0; i < ec; i++) for (const p of P) out.push(p[i]);
  return out;
}

const MASKS = [
  (r, c) => (r + c) % 2 === 0, r => r % 2 === 0, (r, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0, (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

/** Append BCH check bits: value·2ⁿ plus the remainder on division by `poly` (degree n). */
function bch(value, n, poly) {
  let rem = value << n;
  for (let i = 31 - Math.clz32(rem || 1); i >= n; i--) if ((rem >> i) & 1) rem ^= poly << (i - n);
  return (value << n) | rem;
}

/** How hard a pattern would be to scan (runs, 2×2 blocks, finder look-alikes, uneven dark/light). */
function penalty(m) {
  const n = m.length;
  let score = 0, dark = 0;
  for (const get of [(a, b) => m[a][b], (a, b) => m[b][a]]) for (let a = 0; a < n; a++) {
    let run = 0, prev = -1, line = "";
    for (let b = 0; b < n; b++) {
      const v = get(a, b);
      line += v;
      run = v === prev ? run + 1 : 1;
      prev = v;
      if (run === 5) score += 3; else if (run > 5) score++;
    }
    for (const look of ["10111010000", "00001011101"]) for (let i = line.indexOf(look); i >= 0; i = line.indexOf(look, i + 1)) score += 40;
  }
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    dark += m[r][c];
    if (r && c && m[r][c] === m[r - 1][c] && m[r][c] === m[r][c - 1] && m[r][c] === m[r - 1][c - 1]) score += 3;
  }
  return score + 10 * Math.floor(Math.abs((100 * dark) / (n * n) - 50) / 5);
}

/** Text -> rows of 0/1 modules (without the blank border a scanner needs: see qrSvg). */
export function qrMatrix(text) {
  const bytes = new TextEncoder().encode(text);
  const version = 1 + SPEC.findIndex(([total, ec, blocks], i) => bytes.length <= total - ec * blocks - (i < 9 ? 2 : 3));
  if (!version) throw new RangeError("too long for a QR code");
  const n = 17 + 4 * version;
  const m = Array.from({ length: n }, () => new Array(n).fill(0)), fixed = Array.from({ length: n }, () => new Array(n).fill(false));
  const set = (r, c, v) => { if (r >= 0 && c >= 0 && r < n && c < n) { m[r][c] = v ? 1 : 0; fixed[r][c] = true; } };
  // Timing lines, the three corner finders (with their light border), and alignment squares.
  for (let i = 0; i < n; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [R, C] of [[3, 3], [3, n - 4], [n - 4, 3]])
    for (let r = -4; r <= 4; r++) for (let c = -4; c <= 4; c++) { const d = Math.max(Math.abs(r), Math.abs(c)); set(R + r, C + c, d !== 2 && d !== 4); }
  const centres = ALIGN[version - 1], last = centres.length - 1;
  centres.forEach((R, i) => centres.forEach((C, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return; // finders are there
    for (let r = -2; r <= 2; r++) for (let c = -2; c <= 2; c++) set(R + r, C + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);
  }));
  const format = mask => {
    const f = bch(mask, 10, 0x537) ^ 0x5412; // level M is 00, so the 5 data bits are just the mask
    const bit = i => (f >> i) & 1;
    for (let i = 0; i < 15; i++) {
      if (i < 8) set(i < 6 ? i : i + 1, 8, bit(i)); else set(8, i === 8 ? 7 : 14 - i, bit(i));
      if (i < 8) set(8, n - 1 - i, bit(i)); else set(n - 15 + i, 8, bit(i));
    }
    set(n - 8, 8, 1);
  };
  format(0); // reserves the space
  if (version >= 7) {
    const v = bch(version, 12, 0x1f25);
    for (let i = 0; i < 18; i++) { const a = Math.floor(i / 3), b = n - 11 + (i % 3); set(a, b, (v >> i) & 1); set(b, a, (v >> i) & 1); }
  }
  // Data zigzags up and down in two-module columns from the right, skipping the timing column.
  const words = codewords(bytes, version);
  let k = 0;
  for (let right = n - 1, up = true; right > 0; right -= 2, up = !up) {
    if (right === 6) right--;
    for (let i = 0; i < n; i++) for (const c of [right, right - 1]) {
      const r = up ? n - 1 - i : i;
      if (!fixed[r][c]) { m[r][c] = k < words.length * 8 ? (words[k >> 3] >> (7 - (k & 7))) & 1 : 0; k++; }
    }
  }
  // Try all eight masks and keep the one that is easiest to scan.
  const flip = mask => { for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (!fixed[r][c] && MASKS[mask](r, c)) m[r][c] ^= 1; };
  let best = 0, bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    flip(mask); format(mask);
    const s = penalty(m);
    if (s < bestScore) { best = mask; bestScore = s; }
    flip(mask);
  }
  flip(best); format(best);
  return m;
}

/** Text -> an SVG string: black on white, with the 4-module blank border scanners rely on. */
export function qrSvg(text) {
  const m = qrMatrix(text), size = m.length + 8;
  const path = m.map((row, r) => row.map((v, c) => (v ? `M${c + 4} ${r + 4}h1v1h-1z` : "")).join("")).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" aria-hidden="true"><path fill="#fff" d="M0 0h${size}v${size}H0z"/><path d="${path}"/></svg>`;
}
