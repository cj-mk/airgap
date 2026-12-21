// LDPC error correction with SOFT decisions: a low-density parity-check code (the family used in
// Wi-Fi, 5G and digital TV), built on the fly for any message length.
//
// The code. k data bits are followed by m parity bits. Parity bit i makes check i even:
//     p[i] = p[i-1] ⊕ (the data bits wired to check i)
// That "accumulator" chain makes encoding a single pass. The wiring is a sparse random graph that avoids
// 4-step loops (two bits sharing two checks), which would let the decoder agree with its own guesses.
// (Searching further out to avoid longer loops too made no measurable difference and was 10× slower.)
// Both ends grow the same graph from the same seed, so nothing about it needs to be sent.
//
// The decoder never sees 0s and 1s, only log-likelihood ratios, L = ln P(bit=0)/P(bit=1): the sign is
// the best guess and the size is how sure we are. Belief propagation passes these along the graph:
// each check tells each of its bits what the others imply, L = 2·atanh(∏ tanh(Lⱼ/2)), and each bit adds
// up what it hears, until every check is satisfied.

/** Small deterministic integer random generator (identical in every browser). */
export function intRng(seed) {
  let s = (seed ^ 0x9e3779b9) >>> 0;
  return n => {
    s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
    return s % n;
  };
}

const cache = new Map();
/**
 * Build (or fetch) the code with k data bits and m parity bits. `version` 0–3 gives four different
 * parity sets for the same data, so a re-sent copy brings new information (see decode()).
 * Returns { k, m, rowStart, rowVar }: the variables in check i are rowVar[rowStart[i] … rowStart[i+1]).
 */
export function buildCode(k, m, version = 0) {
  const id = `${k}:${m}:${version}`;
  if (cache.has(id)) return cache.get(id);
  const rnd = intRng(k * 7919 + m * 104729 + version * 15485863 + 1);
  const rows = Array.from({ length: m }, () => []);   // data bits in each check
  const cols = Array.from({ length: k }, () => []);   // checks on each data bit
  const deg = new Int32Array(m), seen = new Int32Array(m).fill(-1);
  let stamp = 0;
  for (let v = 0; v < k; v++) {
    // One bit in four is well connected (8 checks), which gets the decoder started; the rest have 3.
    // (Codes with much more parity than data need more, or many checks would involve no data at all.)
    const want = Math.min(m, Math.round((v % 4 === 3 ? 8 : 3) * Math.max(1, (0.35 * m) / k)));
    for (let e = 0; e < want; e++) {
      stamp++;
      // Rule out checks that would close a short loop: v's own, their neighbours along the
      // accumulator chain, and any check already on a data bit that shares a check with v.
      for (const c of cols[v]) {
        seen[c] = stamp;
        if (c > 0) seen[c - 1] = stamp;
        if (c + 1 < m) seen[c + 1] = stamp;
        for (const u of rows[c]) for (const d of cols[u]) seen[d] = stamp;
      }
      // Of the rest (or, in tiny codes, of any not already used), take one with the fewest edges.
      let best = -1, bestDeg = Infinity;
      const from = rnd(m);
      const pick = ok => { for (let i = 0; i < m; i++) { const c = (from + i) % m; if (deg[c] < bestDeg && ok(c)) { best = c; bestDeg = deg[c]; } } };
      pick(c => seen[c] !== stamp);
      if (best < 0) pick(c => !cols[v].includes(c));
      rows[best].push(v); cols[v].push(best); deg[best]++;
    }
  }
  const rowStart = new Int32Array(m + 1), flat = [];
  for (let i = 0; i < m; i++) {
    flat.push(...rows[i], k + i);
    if (i > 0) flat.push(k + i - 1);
    rowStart[i + 1] = flat.length;
  }
  const code = { k, m, rowStart, rowVar: Int32Array.from(flat) };
  if (cache.size > 60) cache.delete(cache.keys().next().value);
  cache.set(id, code);
  return code;
}

/** Data bits -> data bits followed by parity bits. */
export function encode(data, m, version = 0) {
  const k = data.length, { rowStart, rowVar } = buildCode(k, m, version);
  const out = new Uint8Array(k + m);
  out.set(data);
  for (let i = 0; i < m; i++) {
    let p = 0;
    for (let e = rowStart[i]; e < rowStart[i + 1]; e++) if (rowVar[e] !== k + i) p ^= out[rowVar[e]];
    out[k + i] = p;
  }
  return out;
}

const MAX_L = 25;
/**
 * Belief propagation over one or more received copies of the same k data bits.
 * Each copy is { m, version, demap(prior, out) }: demap turns the received sound into one LLR per coded
 * bit, given what the decoder currently believes about those bits (`prior`, zeros at first). Going
 * back and forth between the two ("iterative demapping") helps because a symbol carries several bits:
 * knowing one narrows down which tone or phase it was, which sharpens the others.
 * Copies may use different parity versions: the data bits are shared, so all their checks are solved
 * together as one bigger, stronger code.
 * @returns { bits, llr, coded, iterations } with bits = null if `valid(bits)` never agreed.
 */
export function decode(copies, k, valid, { maxIter = 60, demapEvery = 2, known = null } = {}) {
  const parts = copies.map(c => ({ ...c, code: buildCode(k, c.m, c.version) }));
  let nv = k, ne = 0;
  for (const p of parts) { p.base = nv; p.edge0 = ne; nv += p.m; ne += p.code.rowVar.length; p.prior = new Float64Array(k + p.m); p.ch = new Float64Array(k + p.m); }
  const total = new Float64Array(nv), msg = new Float64Array(ne), bits = new Uint8Array(k);
  if (known) total.set(known); // data bits the receiver already knows (as LLRs)
  const T = new Float64Array(512), F = new Float64Array(512);
  const at = (p, i) => (i < k ? i : p.base + i - k); // coded bit i of a copy -> variable number
  let it = 0;
  for (; it < maxIter; it++) {
    if (it % demapEvery === 0) for (const p of parts) {
      const n = k + p.m;
      for (let i = 0; i < n; i++) p.prior[i] = total[at(p, i)] - p.ch[i];
      const old = p.ch.slice();
      p.demap(p.prior, p.ch);
      for (let i = 0; i < n; i++) total[at(p, i)] += p.ch[i] - old[i];
    }
    let bad = 0;
    for (const p of parts) {
      const { rowStart, rowVar } = p.code;
      for (let r = 0; r < p.m; r++) {
        const a = rowStart[r], d = rowStart[r + 1] - a;
        let fwd = 1, parity = 0;
        for (let j = 0; j < d; j++) {
          const v = at(p, rowVar[a + j]), L = total[v] - msg[p.edge0 + a + j];
          if (total[v] < 0) parity ^= 1;
          T[j] = Math.tanh(Math.max(-MAX_L, Math.min(MAX_L, L)) / 2);
          F[j] = fwd; fwd *= T[j];
        }
        bad += parity;
        let back = 1;
        for (let j = d - 1; j >= 0; j--) {
          const x = Math.max(-0.999999999, Math.min(0.999999999, F[j] * back)), e = p.edge0 + a + j;
          const m2 = Math.log((1 + x) / (1 - x)); // = 2·atanh(x)
          back *= T[j];
          total[at(p, rowVar[a + j])] += m2 - msg[e];
          msg[e] = m2;
        }
      }
    }
    if (bad === 0 && it > 0) {
      for (let i = 0; i < k; i++) bits[i] = total[i] < 0 ? 1 : 0;
      if (valid(bits)) return { bits, llr: total, iterations: it + 1, parts };
    }
  }
  for (let i = 0; i < k; i++) bits[i] = total[i] < 0 ? 1 : 0;
  return { bits: valid(bits) ? bits : null, llr: total, iterations: it, parts };
}
