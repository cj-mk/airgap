// The Demo tab: sends a message through a simulated noisy room, for people with only one device.
// The work happens in demo-worker.js, so the page stays smooth.
import { encodeWav } from "./wav.js";

const $ = id => document.getElementById(id);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function initDemo() {
  let worker = null, id = 0, used = false, audio = null, url = null, seed = 0;
  const player = new Audio();

  const describeNoise = () => {
    const n = +$("demo-noise").value;
    $("demo-noise-text").textContent = n === 0 ? "The noise is as loud as the message." : `The noise is ${Math.abs(n)} dB ${n > 0 ? "louder" : "quieter"} than the message${n >= 10 ? ": hard to make out by ear" : ""}.`;
  };

  function stopSound() {
    player.pause();
    $("demo-play").textContent = "Hear what arrived 🔊";
  }

  function start() {
    const text = $("demo-text").value.trim();
    if (!text) { $("demo-text").focus(); return; }
    used = true;
    stopSound();
    if (!worker) {
      worker = new Worker(new URL("./demo-worker.js", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }) => data.id === id && show(data);
      worker.onerror = e => { worker = null; show({ type: "error", message: e.message || "the decoder couldn't load" }); };
    }
    $("demo-out").hidden = false;
    $("demo-steps").replaceChildren();
    $("demo-play").hidden = true;
    result("Sending…", "", "");
    worker.postMessage({ id: ++id, text, mode: $("demo-mode").value, snrDb: -$("demo-noise").value, room: $("demo-echo").value, resend: $("demo-resend").checked, seed: (seed += 1009) });
  }

  function result(text, meta, cls) {
    const box = $("demo-result");
    box.className = `demo-result ${cls}`;
    box.innerHTML = '<div class="text"></div><div class="meta"></div>';
    box.firstChild.textContent = text;
    box.lastChild.textContent = meta;
  }

  function show(m) {
    if (m.type === "error") return result("The demo hit a problem.", m.message, "fail");
    if (m.type === "step") {
      const li = document.createElement("li");
      const what = (m.total > 1 ? `Part ${m.chunk} of ${m.total}, copy ${m.round}` : `Copy ${m.round}`) + ` (${m.seconds.toFixed(1)} s of sound): `;
      li.className = m.ok ? "good" : "poor";
      li.textContent = what + (m.ok ? (m.copies > 1 ? `read by combining ${m.copies} copies ✓` : "read ✓") : m.why === "nothing" ? "lost in the noise, nothing heard" : m.why === "start" ? "heard the start, couldn't read the rest" : `too noisy to read${m.round < m.tries ? ", kept for combining" : ""}`);
      $("demo-steps").append(li);
      return;
    }
    const meta = [m.snrDb == null ? null : `signal ${m.snrDb.toFixed(0)} dB above the noise, per tone`, m.text == null ? null : `${plural(m.repaired, "bit")} repaired`, m.combined > 1 ? `needed ${m.combined} copies combined` : null, `${m.seconds.toFixed(1)} s of sound`];
    if (m.text != null) result(m.text, meta.filter(Boolean).join(" · "), "ok");
    else result(`Not received${m.total > 1 ? `: ${m.lost} of ${m.total} parts were lost` : ""}. Try less noise${$("demo-mode").value === "robust" ? "" : " or Robust mode"}.`, `A message that can't be verified is never shown. · ${m.seconds.toFixed(1)} s of sound`, "fail");
    audio = m.samples;
    $("demo-play").hidden = false;
    draw(m.spec);
    $("demo-spec-time").textContent = `time → (${m.seconds.toFixed(1)} s)`;
    $("demo-spec-freq").textContent = `pitch ↑ (0–${(m.spec.top / 1000).toFixed(0)} kHz)`;
  }

  function draw({ w, h, pixels }) {
    const c = $("demo-spec"), g = c.getContext("2d");
    c.width = w; c.height = h;
    const img = g.createImageData(w, h);
    for (let i = 0; i < pixels.length; i++) {
      const v = pixels[i] / 255; // the same colours as the live spectrogram
      img.data.set([5 + 250 * Math.max(0, v - 0.5) * 2, 8 + 230 * v ** 1.3, 11 + 140 * v, 255], 4 * i);
    }
    g.putImageData(img, 0, 0);
  }

  $("demo-run").onclick = start;
  $("demo-text").onkeydown = e => { if (e.key === "Enter") start(); };
  $("demo-noise").oninput = describeNoise;
  // After the first run, changing a setting runs it again.
  for (const el of ["demo-noise", "demo-mode", "demo-echo", "demo-resend"]) $(el).onchange = () => used && start();
  $("demo-play").onclick = () => {
    if (!player.paused) return stopSound();
    URL.revokeObjectURL(url);
    url = URL.createObjectURL(new Blob([encodeWav(audio, 48000)], { type: "audio/wav" }));
    player.src = url;
    player.play().then(() => ($("demo-play").textContent = "Stop ■"), stopSound);
  };
  player.onended = stopSound;
  document.addEventListener("click", e => { if (e.target.closest?.(".tabs button")) stopSound(); });
  describeNoise();
}
