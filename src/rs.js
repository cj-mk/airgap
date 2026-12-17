// Reed–Solomon error correction over GF(2^8) — the same family of codes used in QR codes,
// CDs and deep-space probes.
//
// A message of k bytes is extended with nsym "parity" bytes. The decoder can then repair
//   2·(errors) + (erasures) ≤ nsym
// where an error is a wrong byte at an unknown position and an erasure is a byte we already
// know is unreliable (here: a tone the demodulator wasn't confident about).
//
// Field: GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d), generator α = 2.
// Algorithms: syndrome computation, Berlekamp–Massey (error locator), Chien search (roots),
// Forney (error magnitudes). Polynomials are arrays of coefficients, highest degree first.

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]; // so EXP[a + b] needs no "mod 255"
}

export class ReedSolomonError extends Error {}

// ---------- field arithmetic ----------
export const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);
export const gfDiv = (a, b) => {
  if (b === 0) throw new ReedSolomonError("division by zero");
  return a === 0 ? 0 : EXP[(LOG[a] + 255 - LOG[b]) % 255];
};
export const gfPow = (a, n) => EXP[(((LOG[a] * n) % 255) + 255) % 255];
export const gfInverse = a => EXP[255 - LOG[a]];

// ---------- polynomials ----------
const polyScale = (p, x) => p.map(c => gfMul(c, x));
function polyAdd(p, q) {
  const r = new Array(Math.max(p.length, q.length)).fill(0);
  for (let i = 0; i < p.length; i++) r[i + r.length - p.length] = p[i];
  for (let i = 0; i < q.length; i++) r[i + r.length - q.length] ^= q[i];
  return r;
}
function polyMul(p, q) {
  const r = new Array(p.length + q.length - 1).fill(0);
  for (let j = 0; j < q.length; j++) for (let i = 0; i < p.length; i++) r[i + j] ^= gfMul(p[i], q[j]);
  return r;
}
/** Evaluate p(x) by Horner's rule. */
function polyEval(p, x) {
  let y = p[0];
  for (let i = 1; i < p.length; i++) y = gfMul(y, x) ^ p[i];
  return y;
}
/** Synthetic division; returns [quotient, remainder]. */
function polyDiv(dividend, divisor) {
  const out = dividend.slice();
  for (let i = 0; i < dividend.length - (divisor.length - 1); i++) {
    const coef = out[i];
    if (coef !== 0) for (let j = 1; j < divisor.length; j++) if (divisor[j] !== 0) out[i + j] ^= gfMul(divisor[j], coef);
  }
  const sep = out.length - (divisor.length - 1);
  return [out.slice(0, sep), out.slice(sep)];
}

/** g(x) = (x - α^0)(x - α^1)…(x - α^(nsym-1)); every valid codeword is a multiple of it. */
export function generatorPoly(nsym) {
  let g = [1];
  for (let i = 0; i < nsym; i++) g = polyMul(g, [1, gfPow(2, i)]);
  return g;
}

/** Append nsym parity bytes: the remainder of msg(x)·x^nsym divided by g(x). */
export function encode(msg, nsym) {
  if (msg.length + nsym > 255) throw new RangeError("codeword longer than 255 bytes");
  const gen = generatorPoly(nsym);
  const [, remainder] = polyDiv([...msg, ...new Array(nsym).fill(0)], gen);
  return [...msg, ...remainder];
}

/** Syndromes S_i = c(α^i). All zero ⇔ no detectable error. (Leading 0 kept for indexing.) */
function syndromes(msg, nsym) {
  const s = [0];
  for (let i = 0; i < nsym; i++) s.push(polyEval(msg, gfPow(2, i)));
  return s;
}

/** Remove the known erasures' contribution from the syndromes (Forney syndromes). */
function forneySyndromes(synd, erasePos, n) {
  const f = synd.slice(1);
  for (const p of erasePos) {
    const x = gfPow(2, n - 1 - p);
    for (let j = 0; j < f.length - 1; j++) f[j] = gfMul(f[j], x) ^ f[j + 1];
  }
  return f;
}

/** Berlekamp–Massey: the shortest LFSR (error-locator polynomial) that generates the syndromes. */
function errorLocator(synd, nsym, eraseCount) {
  let errLoc = [1], oldLoc = [1];
  const shift = synd.length - nsym;
  for (let i = 0; i < nsym - eraseCount; i++) {
    const K = i + shift;
    let delta = synd[K];
    for (let j = 1; j < errLoc.length; j++) delta ^= gfMul(errLoc[errLoc.length - 1 - j], synd[K - j]);
    oldLoc = [...oldLoc, 0];
    if (delta !== 0) {
      if (oldLoc.length > errLoc.length) {
        const newLoc = polyScale(oldLoc, delta);
        oldLoc = polyScale(errLoc, gfInverse(delta));
        errLoc = newLoc;
      }
      errLoc = polyAdd(errLoc, polyScale(oldLoc, delta));
    }
  }
  while (errLoc.length && errLoc[0] === 0) errLoc.shift();
  const errs = errLoc.length - 1;
  if (errs * 2 + eraseCount > nsym) throw new ReedSolomonError("too many errors to correct");
  return errLoc;
}

/** Chien search: positions whose locator value is zero. */
function findErrors(errLocReversed, n) {
  const pos = [];
  for (let i = 0; i < n; i++) if (polyEval(errLocReversed, gfPow(2, i)) === 0) pos.push(n - 1 - i);
  if (pos.length !== errLocReversed.length - 1) throw new ReedSolomonError("could not locate errors");
  return pos;
}

/** Forney's algorithm: error magnitudes at the known positions; returns the corrected message. */
function correctErrata(msg, synd, errPos) {
  const coefPos = errPos.map(p => msg.length - 1 - p);
  let loc = [1];
  for (const i of coefPos) loc = polyMul(loc, polyAdd([1], [gfPow(2, i), 0]));
  const [, rem] = polyDiv(polyMul(synd.slice().reverse(), loc), [1, ...new Array(loc.length).fill(0)]);
  const evalPoly = rem.slice().reverse();
  const X = coefPos.map(p => gfPow(2, -(255 - p)));
  const E = new Array(msg.length).fill(0);
  X.forEach((Xi, i) => {
    const XiInv = gfInverse(Xi);
    let prime = 1;
    X.forEach((Xj, j) => { if (j !== i) prime = gfMul(prime, 1 ^ gfMul(XiInv, Xj)); });
    if (prime === 0) throw new ReedSolomonError("Forney: zero derivative");
    const y = gfMul(Xi, polyEval(evalPoly.slice().reverse(), XiInv));
    E[errPos[i]] = gfDiv(y, prime);
  });
  return polyAdd(msg, E);
}

/**
 * Decode a codeword (message + nsym parity bytes).
 * @param erasePos indices of bytes known to be unreliable
 * @returns { data, corrected } where corrected = number of bytes repaired
 * @throws ReedSolomonError if the damage is beyond repair
 */
export function decode(codeword, nsym, erasePos = []) {
  const msg = codeword.slice();
  if (erasePos.length > nsym) throw new ReedSolomonError("too many erasures");
  for (const p of erasePos) msg[p] = 0;
  let synd = syndromes(msg, nsym);
  if (synd.every(s => s === 0)) return { data: msg.slice(0, msg.length - nsym), corrected: countDiff(msg, codeword) };
  const fsynd = forneySyndromes(synd, erasePos, msg.length);
  const loc = errorLocator(fsynd, nsym, erasePos.length);
  const errPos = findErrors(loc.slice().reverse(), msg.length);
  const fixed = correctErrata(msg, synd, [...erasePos, ...errPos]);
  synd = syndromes(fixed, nsym);
  if (synd.some(s => s !== 0)) throw new ReedSolomonError("could not correct message");
  return { data: fixed.slice(0, fixed.length - nsym), corrected: countDiff(fixed, codeword) };
}

function countDiff(a, b) {
  let n = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++;
  return n;
}
