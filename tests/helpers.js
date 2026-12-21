// Shared by the modem tests: feed samples to a Receiver the way the app does.
import { Receiver, frameText } from "../src/modem.js";

export const SR = 48000;
export function receive(samples, { sr = SR, chunk = 4096, profiles } = {}) {
  const out = [];
  const rx = new Receiver(sr, { ...(profiles ? { profiles } : {}), onFrame: m => out.push({ ...m, text: m.ok ? frameText(m) : null }) });
  for (let i = 0; i < samples.length; i += chunk) rx.push(samples.subarray(i, i + chunk));
  return out;
}
export function join(...parts) {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
