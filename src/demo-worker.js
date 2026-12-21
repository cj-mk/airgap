// Web Worker for the Demo tab: message -> sound -> simulated room -> the real receiver.
// Everything between the text and the result is the same code the app uses with real sound; only the
// loudspeaker, the air and the microphone are replaced by channel.js.
import { modulateFrame, Receiver, VERSIONS } from "./modem.js";
import { PROFILES, maxFreq } from "./profiles.js";
import { pack, unpack, chunk, chunkSize } from "./message.js";
import { transmit, convolve, roomImpulse, makeRng } from "./channel.js";
import { fft } from "./dsp.js";

const SR = 48000;
const ROOMS = { none: null, room: { rt60: 0.3, drrDb: 10 }, hall: { rt60: 0.7, drrDb: 0 } };
let latest = 0;

/** Loudness of each pitch over time as bytes: `w` columns (time) × `h` rows (0 Hz at the bottom). */
function spectrogram(x, top, w = 480, h = 160) {
  const N = 2048, out = new Uint8Array(w * h), win = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  const db = new Float32Array(w * h);
  for (let c = 0; c < w; c++) {
    const at = Math.floor((c / w) * Math.max(0, x.length - N)), re = new Float64Array(N), im = new Float64Array(N);
    for (let i = 0; i < N; i++) re[i] = (x[at + i] ?? 0) * win[i];
    fft(re, im);
    for (let r = 0; r < h; r++) {
      const a = Math.floor((((h - 1 - r) / h) * top * N) / SR), b = Math.max(a + 1, Math.floor((((h - r) / h) * top * N) / SR));
      let p = 0;
      for (let k = a; k < b; k++) p = Math.max(p, re[k] ** 2 + im[k] ** 2);
      db[r * w + c] = 10 * Math.log10(p + 1e-12);
    }
  }
  const sorted = Float32Array.from(db).sort(), lo = sorted[Math.floor(0.5 * sorted.length)], hi = sorted[Math.floor(0.999 * sorted.length)];
  for (let i = 0; i < db.length; i++) out[i] = Math.max(0, Math.min(255, (255 * (db[i] - lo)) / Math.max(15, hi - lo)));
  return { w, h, top, pixels: out };
}

const pause = () => new Promise(r => setTimeout(r)); // lets a newer request in

async function run({ id, text, mode, snrDb, room, resend, seed }) {
  const say = (m, moved = []) => id === latest && postMessage({ id, ...m }, moved);
  const { bytes, flags } = await pack(text);
  const parts = chunk(bytes, chunkSize(mode)), got = new Array(parts.length).fill(null), all = [];
  let frame = null;
  const rx = new Receiver(SR, { profiles: [mode], onFrame: f => { if (!frame?.ok) frame = f; } });
  const impulse = ROOMS[room] && roomImpulse(SR, { ...ROOMS[room], rng: makeRng(seed) }); // the room stays the same; the noise doesn't
  let combined = 1, repaired = 0, snr = 0, heard = 0;
  for (let round = 1; round <= (resend ? VERSIONS : 1) && got.includes(null); round++) {
    for (let i = 0; i < parts.length; i++) {
      if (got[i]) continue;
      await pause();
      if (id !== latest) return;
      const clean = modulateFrame(parts[i], mode, SR, { flags, msgId: 1, seq: i, total: parts.length, version: round - 1 });
      const sound = transmit(impulse ? convolve(clean, impulse) : clean, SR, { snrDb, rt60: 0, seed: seed + 97 * round + i, pad: 0.2 });
      frame = null;
      for (let n = 0; n < sound.length; n += 4096) rx.push(sound.slice(n, n + 4096));
      all.push(sound);
      const f = frame, ok = !!f?.ok && f.header.seq === i;
      if (f?.header) { snr += f.snrDb; heard++; }
      if (ok) { got[i] = f.data; combined = Math.max(combined, f.copies); repaired += f.corrected; }
      say({ type: "step", round, tries: resend ? VERSIONS : 1, chunk: i + 1, total: parts.length, ok, copies: ok ? f.copies : 0, seconds: sound.length / SR, why: ok ? "" : !f ? "nothing" : f.reason === "header" ? "start" : "payload" });
    }
  }
  const samples = new Float32Array(all.reduce((a, s) => a + s.length, 0));
  let o = 0, peak = 1e-9;
  for (const s of all) { samples.set(s, o); o += s.length; }
  for (const v of samples) peak = Math.max(peak, Math.abs(v));
  for (let i = 0; i < samples.length; i++) samples[i] *= 0.5 / peak;
  const spec = spectrogram(samples, Math.min(SR / 2, Math.max(6000, maxFreq(PROFILES[mode]) * 1.15)));
  let decoded = null;
  if (!got.includes(null)) decoded = (await unpack(got.flat(), flags)).text;
  say({ type: "done", text: decoded, correct: decoded === text, snrDb: heard ? snr / heard : null, repaired, combined, lost: got.filter(g => !g).length, total: parts.length, seconds: samples.length / SR, spec, samples }, [samples.buffer, spec.pixels.buffer]);
}

onmessage = ({ data }) => {
  latest = data.id;
  run(data).catch(e => postMessage({ id: data.id, type: "error", message: String(e?.message ?? e) }));
};
