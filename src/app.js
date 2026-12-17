// AirGap UI: Send (play a message as sound) and Receive (listen, decode, show).
import { modulate, frameSamples, MAX_BYTES } from "./modem.js";
import { PROFILES, toneFreq } from "./profiles.js";
import { encodeWav } from "./wav.js";

const $ = id => document.getElementById(id);
const enc = new TextEncoder();
let ctx = null;

/** One shared AudioContext, created inside a click (browsers require a user gesture). */
async function audio() {
  ctx ??= new AudioContext();
  if (ctx.state === "suspended") await ctx.resume();
  return ctx;
}

// ---------- tabs ----------
function selectTab(name) {
  for (const t of ["send", "receive"]) {
    $(`tab-${t}`).setAttribute("aria-selected", String(t === name));
    $(t).hidden = t !== name;
  }
}
$("tab-send").onclick = () => selectTab("send");
$("tab-receive").onclick = () => selectTab("receive");
// Phones usually send, laptops usually receive.
if (!matchMedia("(pointer: coarse)").matches) selectTab("receive");

// ---------- send ----------
const mode = () => document.querySelector('input[name="mode"]:checked').value;

function updateCount() {
  const n = enc.encode($("message").value).length;
  $("bytes").textContent = `${n} / ${MAX_BYTES} bytes`;
  $("bytes").classList.toggle("over", n > MAX_BYTES);
  $("btn-send").disabled = $("btn-wav").disabled = n === 0 || n > MAX_BYTES;
  if (n > 0 && n <= MAX_BYTES) {
    const secs = frameSamples(PROFILES[mode()], 48000, n) / 48000;
    $("duration").textContent = `≈ ${secs.toFixed(1)} s of sound`;
  } else $("duration").textContent = "";
}
$("message").oninput = updateCount;
document.querySelectorAll('input[name="mode"]').forEach(r => (r.onchange = updateCount));
updateCount();

$("btn-send").onclick = async () => {
  const ac = await audio();
  const samples = modulate($("message").value, mode(), ac.sampleRate, { volume: +$("volume").value });
  const buf = ac.createBuffer(1, samples.length, ac.sampleRate);
  buf.copyToChannel(samples, 0);
  const src = ac.createBufferSource();
  src.buffer = buf;
  src.connect(ac.destination);
  const bar = $("send-progress"), t0 = ac.currentTime, dur = buf.duration;
  bar.hidden = false;
  $("btn-send").disabled = true;
  const tick = () => {
    bar.value = Math.min(1, (ac.currentTime - t0) / dur);
    if (bar.value < 1) requestAnimationFrame(tick);
  };
  src.onended = () => { bar.hidden = true; updateCount(); };
  src.start();
  tick();
};

$("btn-wav").onclick = () => {
  const sr = 48000;
  const wav = encodeWav(modulate($("message").value, mode(), sr, { volume: +$("volume").value }), sr);
  const url = URL.createObjectURL(new Blob([wav], { type: "audio/wav" }));
  Object.assign(document.createElement("a"), { href: url, download: "airgap-message.wav" }).click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
};

// ---------- receive ----------
let listening = null;

$("btn-listen").onclick = async () => {
  if (listening) return stopListening();
  const status = $("rx-status");
  try {
    const ac = await audio();
    // Turn OFF the browser's voice processing: echo cancellation and noise suppression treat our
    // tones as noise and remove them, and automatic gain control pumps the volume.
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    const src = ac.createMediaStreamSource(stream);
    await ac.audioWorklet.addModule(new URL("./capture-worklet.js", import.meta.url));
    const node = new AudioWorkletNode(ac, "airgap-capture");
    const worker = new Worker(new URL("./rx-worker.js", import.meta.url), { type: "module" });
    const profiles = Object.keys(PROFILES).filter(k => 2.1 * Math.max(PROFILES[k].chirp[1], toneFreq(PROFILES[k], PROFILES[k].bands - 1, 15, 1)) < ac.sampleRate);
    worker.postMessage({ type: "init", sampleRate: ac.sampleRate, profiles });
    node.port.onmessage = ({ data }) => worker.postMessage({ type: "audio", samples: data }, [data.buffer]);
    worker.onmessage = ({ data }) => (data.type === "message" ? showMessage(data.message) : showDetect(data));
    const silent = ac.createGain();
    silent.gain.value = 0;
    src.connect(node).connect(silent).connect(ac.destination); // keep the worklet running, without playing the mic
    const analyser = ac.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0;
    src.connect(analyser);
    listening = { stream, node, worker, analyser, src };
    status.textContent = `Listening · ${(ac.sampleRate / 1000).toFixed(1)} kHz`;
    status.className = "status live";
    $("btn-listen").textContent = "Stop listening";
    drawSpectrogram();
  } catch (e) {
    status.textContent = e.name === "NotAllowedError" ? "Microphone permission denied" : `Couldn't start: ${e.message}`;
    status.className = "status";
  }
};

function stopListening() {
  const l = listening;
  listening = null;
  l.stream.getTracks().forEach(t => t.stop());
  l.node.disconnect();
  l.worker.terminate();
  $("btn-listen").textContent = "Start listening 🎙";
  $("rx-status").textContent = "Not listening";
  $("rx-status").className = "status";
}

function showDetect({ profile }) {
  $("rx-status").textContent = `Incoming (${PROFILES[profile].label.split(" ")[0].toLowerCase()} mode)…`;
  $("rx-status").className = "status busy";
}

function showMessage(m) {
  $("rx-status").textContent = `Listening · ${(ctx.sampleRate / 1000).toFixed(1)} kHz`;
  $("rx-status").className = "status live";
  const box = $("inbox");
  box.querySelector(".empty")?.remove();
  const li = document.createElement("li");
  li.className = m.ok ? "ok" : "fail";
  const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  if (m.ok) {
    li.innerHTML = `<div class="text"></div><div class="meta"><span>${time}</span><span>${m.profile}</span><span>${m.bytes} bytes</span><span>SNR ${m.snrDb.toFixed(0)} dB</span><span>${m.corrected} byte${m.corrected === 1 ? "" : "s"} repaired</span><button>Copy</button></div>`;
    li.querySelector(".text").textContent = m.text; // textContent: never interpret received text as HTML
    li.querySelector("button").onclick = () => navigator.clipboard?.writeText(m.text);
  } else {
    const tip = m.reason === "header" ? "heard a sync chirp but couldn't read the header" : "too noisy to repair";
    li.innerHTML = `<div class="text">Message lost: ${tip}.</div><div class="meta"><span>${time}</span><span>${m.profile}</span><span>Try moving closer, turning the volume up, or Robust mode.</span></div>`;
  }
  box.prepend(li);
}

// Scrolling spectrogram ("waterfall"): time runs downwards, frequency left to right.
function drawSpectrogram() {
  const c = $("spectrogram"), g = c.getContext("2d", { willReadFrequently: false });
  const dpr = devicePixelRatio || 1;
  c.width = c.clientWidth * dpr;
  c.height = c.clientHeight * dpr;
  const { analyser } = listening;
  const bins = new Uint8Array(analyser.frequencyBinCount), wave = new Float32Array(analyser.fftSize);
  const nyq = ctx.sampleRate / 2, maxF = Math.min(20000, nyq);
  $("scope-max").textContent = `${(maxF / 1000).toFixed(0)} kHz`;
  const row = g.createImageData(c.width, 1);
  const frame = () => {
    if (!listening) return;
    analyser.getByteFrequencyData(bins);
    analyser.getFloatTimeDomainData(wave);
    g.drawImage(c, 0, 1); // scroll down one pixel
    for (let x = 0; x < c.width; x++) {
      const v = bins[Math.min(bins.length - 1, Math.floor(((x / c.width) * maxF) / nyq * bins.length))] / 255;
      const i = 4 * x;
      row.data[i] = 30 + 225 * Math.max(0, v - 0.55) * 2.2;
      row.data[i + 1] = 15 + 220 * v ** 1.6;
      row.data[i + 2] = 40 + 120 * v;
      row.data[i + 3] = 255;
    }
    g.putImageData(row, 0, 0);
    let rms = 0;
    for (const s of wave) rms += s * s;
    $("level").firstElementChild.style.width = `${Math.min(100, Math.sqrt(rms / wave.length) * 400)}%`;
    requestAnimationFrame(frame);
  };
  frame();
}

// ---------- offline support ----------
if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

window.__airgap = { modulate, showMessage };
