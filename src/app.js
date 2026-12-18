// AirGap UI.
//   Send:    text -> pack (compress, encrypt) -> chunks -> frames -> sound, with pause/resume/stop,
//            optional delivery receipts (re-send what's missing), and a range test.
//   Receive: microphone -> worker (find + decode frames) -> reassemble -> unpack -> inbox,
//            sending receipts back, and tallying range tests.
import { modulateFrame, frameSamples, FLAGS } from "./modem.js";
import { PROFILES, maxFreq } from "./profiles.js";
import { pack, unpack, chunk, Reassembler, ackPayload, parseAck, deliver, CHUNK_BYTES, chunkSize, testText, RANGE_COUNT, newKeyPair, pairKey, passphraseStrength } from "./message.js";
import { encodeWav } from "./wav.js";

export const VERSION = "2.9";
const $ = id => document.getElementById(id);
const enc = new TextEncoder();
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Playback and capture are kept completely separate:
//  • Sending plays a WAV through an ordinary <audio> element. Safari (and iOS) only allow sound that
//    starts inside a tap; an <audio> element "unlocked" by one tap can play later sounds, and on
//    iPhone it plays even with the silent switch on (Web Audio is muted by it).
//  • Listening uses a Web Audio context (capCtx) + AudioWorklet for raw microphone samples.
// If a browser still blocks sound, a "Tap to allow sound" button appears instead of failing silently.
const SR = 48000;
let capCtx = null;

/** Try to get a context running again, whatever state it's in ("suspended", "interrupted"…). */
async function wake(c) {
  if (c && c.state !== "running" && c.state !== "closed") { try { await c.resume(); } catch {} }
  return c?.state === "running";
}

const player = new Audio();
player.preload = "auto";
player.setAttribute("playsinline", "");
const SILENT_URL = URL.createObjectURL(new Blob([encodeWav(new Float32Array(SR / 20), SR)], { type: "audio/wav" }));
player.addEventListener("playing", () => (player.dataset.unlocked = "1"));

/** Call FIRST THING in every click handler that may lead to sound: unlocks playback while the tap counts. */
function unlockAudio() {
  setAudioSession("playback");
  if (player.dataset.unlocked) return;
  player.src = SILENT_URL;
  player.play().catch(() => {}); // calling play() inside the tap is what unlocks the element
}

/** Safari 17+ (navigator.audioSession): "playback" ignores the silent switch; "play-and-record" while listening. */
function setAudioSession(type) {
  try { if (navigator.audioSession && navigator.audioSession.type !== type) navigator.audioSession.type = type; } catch {}
}

/** Show a "tap to allow sound" banner; resolves after the user taps it (inside that tap, `onTap` runs). */
function askForTap(text, onTap = () => {}) {
  return new Promise(resolve => {
    $("sound-text").textContent = text;
    $("sound-banner").hidden = false;
    $("btn-sound").onclick = () => {
      $("sound-banner").hidden = true;
      onTap();
      resolve();
    };
  });
}
const ORDER = ["robust", "quiet", "party", "fast", "turbo", "ultra"];
const MODE_DESC = {
  robust: "Robust: slowest, most reliable. Echoey rooms and distance.",
  quiet: "Quiet: near-silent (17.6–19.8 kHz). Needs a good speaker.",
  party: "Party: above people's voices. For busy rooms.",
  fast: "Fast: the everyday default.",
  turbo: "Turbo: ~3× Fast, using the phase of 32 tones. Close range, quiet room.",
  ultra: "Ultra: ~9× Fast, with 128 tones at once. Phones side by side, quiet room.",
};
const mode = () => ($("auto").checked ? "auto" : ORDER[+$("mode-slider").value]);

// ---------- Auto mode: link adaptation ----------
// A simple version of what Wi-Fi does: climb to a faster mode after two clean first-try
// deliveries, drop to a sturdier one as soon as chunks go missing.
const LADDER = ["robust", "fast", "turbo", "ultra"];
const auto = {
  current: (() => { try { return localStorage.getItem("airgap-auto") || "fast"; } catch { return "fast"; } })(),
  streak: 0,
  update({ delivered, rounds }) {
    let i = LADDER.indexOf(this.current);
    if (delivered && rounds === 1) { if (++this.streak >= 2 && i < LADDER.length - 1) { i++; this.streak = 0; } }
    else { this.streak = 0; if (i > 0) i--; }
    this.current = LADDER[i];
    try { localStorage.setItem("airgap-auto", this.current); } catch {}
  },
};
const effectiveMode = () => (mode() === "auto" ? auto.current : mode());
const randomId = () => 1 + Math.floor(Math.random() * 254);

// ============================ tabs ============================
function selectTab(name) {
  for (const t of ["send", "receive", "forum"]) {
    $(`tab-${t}`).setAttribute("aria-selected", String(t === name));
    $(t).hidden = t !== name;
  }
}
$("tab-send").onclick = () => selectTab("send");
$("tab-receive").onclick = () => selectTab("receive");
$("tab-forum").onclick = () => selectTab("forum");
if (!matchMedia("(pointer: coarse)").matches) selectTab("receive"); // phones send, laptops receive

// ============================ microphone listener ============================
// One shared listener (Receive tab + the sender while it waits for a receipt), with a watchdog:
// if no audio arrives for 1.5 s it wakes the context; after 3 s it rebuilds the whole pipeline.
const listener = {
  active: false, users: new Set(), lastChunk: 0, starting: null, restarting: false,
  async start(user) {
    this.users.add(user);
    if (this.active) return;
    this.starting ??= this.build().finally(() => (this.starting = null));
    return this.starting;
  },
  async build() {
    setAudioSession("play-and-record");
    capCtx = new AudioContext();
    await wake(capCtx);
    // Turn OFF voice processing: echo cancellation and noise suppression would delete our tones.
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } });
    const src = capCtx.createMediaStreamSource(this.stream);
    await capCtx.audioWorklet.addModule(new URL("./capture-worklet.js", import.meta.url));
    this.node = new AudioWorkletNode(capCtx, "airgap-capture");
    this.worker = new Worker(new URL("./rx-worker.js", import.meta.url), { type: "module" });
    const profiles = Object.keys(PROFILES).filter(k => 2.1 * maxFreq(PROFILES[k]) < capCtx.sampleRate);
    this.worker.postMessage({ type: "init", sampleRate: capCtx.sampleRate, profiles });
    this.node.port.onmessage = ({ data }) => {
      this.lastChunk = performance.now();
      this.worker.postMessage({ type: "audio", samples: data }, [data.buffer]);
    };
    this.worker.onmessage = ({ data }) => (data.type === "frame" ? onFrame(data.frame) : data.type === "detect" ? onDetect(data) : null);
    const mute = capCtx.createGain();
    mute.gain.value = 0;
    src.connect(this.node).connect(mute).connect(capCtx.destination); // keeps the worklet running, silently
    this.analyser = capCtx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0;
    src.connect(this.analyser);
    capCtx.onstatechange = () => { if (this.active && capCtx.state !== "running") wake(capCtx); };
    for (const t of this.stream.getAudioTracks()) t.onended = () => this.active && this.restart("the microphone disconnected");
    this.lastChunk = performance.now();
    this.watchdog = setInterval(() => this.check(), 500);
    this.active = true;
  },
  check() {
    const idle = performance.now() - this.lastChunk;
    if (idle > 1500) wake(capCtx);
    if (idle > 3000 && !this.restarting) this.restart("no audio was arriving");
  },
  async restart(why) {
    this.restarting = true;
    this.teardown();
    try {
      this.starting = this.build();
      await this.starting;
      // Rebuilt without a tap: Safari may keep the new context paused until the user taps.
      if (capCtx.state !== "running") await askForTap("Your browser paused the microphone.", () => wake(capCtx));
      onListenerRestart(why);
    } catch (e) {
      onListenerRestart(why, e);
    } finally {
      this.starting = null;
      this.restarting = false;
    }
  },
  teardown() {
    clearInterval(this.watchdog);
    this.active = false;
    try { this.stream?.getTracks().forEach(t => { t.onended = null; t.stop(); }); } catch {}
    try { this.node?.disconnect(); } catch {}
    try { this.worker?.terminate(); } catch {}
    try { capCtx?.close(); } catch {}
  },
  stop(user) {
    this.users.delete(user);
    if (!this.active || this.users.size) return;
    this.teardown();
  },
};

// ============================ playback with pause / resume / stop ============================
class Transmission {
  constructor() {
    this.paused = false;
    this.stopped = false;
    this.resumeWaiters = [];
  }
  /**
   * Play samples; if paused part-way, wait and replay from the start (a half-played frame is
   * useless). A watchdog checks the playback position keeps moving; if it freezes, it retries,
   * and if the browser blocks sound it asks for a tap instead of failing silently.
   */
  async play(samples) {
    const url = URL.createObjectURL(new Blob([encodeWav(samples, SR)], { type: "audio/wav" }));
    try {
      let retries = 0;
      for (;;) {
        if (this.stopped) throw new Error("stopped");
        if (this.paused) await new Promise(r => this.resumeWaiters.push(r));
        if (this.stopped) throw new Error("stopped");
        setAudioSession("playback");
        player.onended = null;
        player.src = url;
        let finished = false;
        const done = new Promise(r => (player.onended = () => { finished = true; r(); }));
        try {
          await player.play();
        } catch (e) {
          if (e.name !== "NotAllowedError" && e.name !== "AbortError") throw e;
          await askForTap("Your browser paused the sound.", () => player.play().catch(() => {}));
          continue;
        }
        let last = player.currentTime, lastMove = performance.now(), stalled = false;
        while (!finished && !this.paused && !this.stopped) {
          await Promise.race([done, sleep(200)]);
          if (finished || this.paused || this.stopped) break;
          if (player.currentTime > last + 0.05) { last = player.currentTime; lastMove = performance.now(); }
          else if (performance.now() - lastMove > 800) { stalled = true; break; }
        }
        if (stalled) {
          player.pause();
          if (++retries > 2) throw new Error("audio output keeps stalling. Try reloading the page");
          continue;
        }
        if (finished && !this.paused && !this.stopped) return;
        player.pause(); // paused or stopped part-way: loop round (replays from the start, or throws)
      }
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  pause() { this.paused = true; player.pause(); }
  resume() { this.paused = false; this.resumeWaiters.splice(0).forEach(r => r()); }
  stop() { this.stopped = true; player.pause(); this.resume(); }
}

let tx = null;
const ownMsgIds = new Set();
const ackWaiters = new Map();
function setSending(on) {
  $("btn-send").hidden = on;
  $("btn-range").disabled = on;
  $("btn-pause").hidden = $("btn-stop").hidden = !on;
  $("btn-pause").textContent = "Pause ❚❚";
  $("send-progress").hidden = !on;
}
function sendStatus(text, cls = "") {
  $("send-status").textContent = text;
  $("send-status").className = `status ${cls}`;
}
$("btn-pause").onclick = () => {
  if (!tx) return;
  if (tx.paused) { tx.resume(); $("btn-pause").textContent = "Pause ❚❚"; sendStatus("Resumed: re-sending the interrupted chunk…", "busy"); }
  else { tx.pause(); $("btn-pause").textContent = "Resume ▶"; sendStatus("Paused. Resume re-sends the interrupted chunk from its start.", "busy"); }
};
$("btn-stop").onclick = () => {
  tx?.stop();
  for (const resolve of [...ackWaiters.values()]) resolve(null); // stop waiting for receipts too
};

// ============================ send ============================
let packed = null; // cache of the last pack() for the size display
let pairing = null; // { key, code } after a successful pairing
let photo = null; // bytes of an attached photo thumbnail (JPEG)
const sendOpts = () => ({ ...($("use-pair").checked && pairing ? { key: pairing.key } : { passphrase: $("pass-send").value }), ...(photo ? { image: photo } : {}) });

async function updateSize() {
  const text = $("message").value;
  if (!text && !photo) { $("size").textContent = ""; $("duration").textContent = ""; $("btn-send").disabled = $("btn-wav").disabled = true; return; }
  try {
    const p = await pack(text, sendOpts());
    packed = { text, pass: $("pass-send").value, ...p };
    const raw = photo ? photo.length : enc.encode(text).length, parts = chunk(p.bytes, chunkSize(effectiveMode()));
    const ms = parts.reduce((s, c) => s + frameSamples(PROFILES[effectiveMode()], 48000, c.length) / 48, 0) + 80 * parts.length;
    const notes = [photo ? `📷 photo, ${(photo.length / 1024).toFixed(1)} KB` : p.flags & FLAGS.COMPRESSED ? `${p.flags & FLAGS.ENCRYPTED ? `compressed from ${raw} bytes` : `compressed ${raw}→${p.bytes.length} bytes`}` : `${raw} bytes`, p.flags & FLAGS.ENCRYPTED ? (p.flags & FLAGS.PAIRED ? "🔑 encrypted to paired device" : "🔒 encrypted") : null, `${parts.length} chunk${parts.length > 1 ? "s" : ""}`];
    $("size").textContent = notes.filter(Boolean).join(" · ");
    $("duration").textContent = `≈ ${(ms / 1000).toFixed(1)} s of sound${mode() === "auto" ? ` (Auto: ${auto.current})` : ""}`;
    $("btn-send").disabled = $("btn-wav").disabled = false;
  } catch (e) {
    $("size").textContent = e.message;
    $("btn-send").disabled = $("btn-wav").disabled = true;
  }
}
for (const id of ["message", "pass-send"]) $(id).oninput = updateSize;
$("use-pair").onchange = updateSize;
let relabelPhotoQualities = () => {}; // set once the photo section below has loaded
function syncModeUI() {
  const isAuto = $("auto").checked;
  $("mode-slider").disabled = isAuto;
  if (isAuto) $("mode-slider").value = ORDER.indexOf(auto.current);
  const m = isAuto ? auto.current : ORDER[+$("mode-slider").value];
  $("mode-desc").textContent = isAuto ? `Auto is using ${MODE_DESC[m].split(":")[0]} right now (${MODE_DESC[m].split(": ")[1].replace(/\.$/, "").toLowerCase()}).` : MODE_DESC[m];
  relabelPhotoQualities();
  updateSize();
}
$("auto").onchange = syncModeUI;
$("mode-slider").oninput = syncModeUI;
syncModeUI();

// ---------- photos ----------
// Sound carries ~100–2000 bits/s, so a photo is re-encoded to fit a byte budget the user picks.
// WebP looks clearly better than JPEG at these tiny sizes; browsers that can't encode it
// (older Safari) fall back to JPEG. Receivers tell the two apart from the first bytes.
const PHOTO_QUALITY = {
  small:    { budget: 1200,  maxSide: 128 },
  standard: { budget: 2400,  maxSide: 192 },
  high:     { budget: 6000,  maxSide: 320 },
  best:     { budget: 12000, maxSide: 480 },
};
let photoFile = null;
const imageType = b => (b[0] === 0x52 && b[8] === 0x57 && b[9] === 0x45 ? "image/webp" : "image/jpeg");
async function encodeAt(c, type, q) {
  const blob = await new Promise(r => c.toBlob(r, type, q));
  return blob && blob.type === type ? blob : null;
}
async function makeThumbnail(file, { budget, maxSide }) {
  const bmp = await createImageBitmap(file);
  const c = document.createElement("canvas");
  const probe = Object.assign(document.createElement("canvas"), { width: 2, height: 2 });
  const types = (await encodeAt(probe, "image/webp", 0.5)) ? ["image/webp", "image/jpeg"] : ["image/jpeg"];
  let best = null;
  // Largest picture first; at each size try decreasing quality. Prefer a bigger image at moderate
  // quality over a tiny one at high quality, but don't go below q=0.35 (blocky) unless we must.
  for (let side = maxSide; side >= 48 && !best; side = Math.round(side * 0.85)) {
    const k = Math.min(1, side / Math.max(bmp.width, bmp.height));
    c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
    const g = c.getContext("2d"); g.imageSmoothingQuality = "high"; g.drawImage(bmp, 0, 0, c.width, c.height);
    for (const q of [0.85, 0.75, 0.65, 0.55, 0.45, 0.35]) {
      for (const type of types.slice(0, 1)) {
        const blob = await encodeAt(c, type, q);
        if (blob && blob.size <= budget) { best = { blob, w: c.width, h: c.height, type }; break; }
      }
      if (best) break;
    }
  }
  if (!best) throw new Error("couldn't shrink the photo enough");
  return { bytes: [...new Uint8Array(await best.blob.arrayBuffer())], w: best.w, h: best.h, type: best.type };
}
// "≈ 12 s" for each quality option in the current mode, so the trade-off is visible before choosing.
function labelQualities() {
  const prof = PROFILES[effectiveMode()], size = chunkSize(effectiveMode());
  for (const o of $("photo-quality").options) {
    const n = Math.ceil(PHOTO_QUALITY[o.value].budget / size);
    const sec = n * (frameSamples(prof, 48000, size) / 48000 + 0.16);
    o.textContent = `${o.value[0].toUpperCase() + o.value.slice(1)} · up to ${sec < 90 ? Math.round(sec) + " s" : (sec / 60).toFixed(1) + " min"}`;
  }
}
async function preparePhoto() {
  if (!photoFile) return;
  $("photo-info").textContent = "Shrinking…";
  try {
    const t = await makeThumbnail(photoFile, PHOTO_QUALITY[$("photo-quality").value]);
    photo = t.bytes;
    $("photo-preview").src = URL.createObjectURL(new Blob([new Uint8Array(photo)], { type: t.type }));
    $("photo-preview").hidden = $("photo-clear").hidden = $("photo-quality").hidden = false;
    $("photo-info").textContent = `${t.w}×${t.h} ${t.type === "image/webp" ? "WebP" : "JPEG"}. Sends instead of the text.`;
  } catch (err) {
    photo = null;
    $("photo-info").textContent = `Couldn't use that photo: ${err.message}`;
  }
  labelQualities();
  updateSize();
}
$("photo").onchange = e => {
  photoFile = e.target.files?.[0] || photoFile;
  e.target.value = "";
  preparePhoto();
};
$("photo-quality").onchange = preparePhoto;
relabelPhotoQualities = labelQualities;
$("photo-clear").onclick = () => {
  photo = photoFile = null;
  $("photo-preview").hidden = $("photo-clear").hidden = $("photo-quality").hidden = true;
  $("photo-info").textContent = "";
  updateSize();
};

$("btn-send").onclick = async () => {
  unlockAudio();
  const isAuto = mode() === "auto";
  const profile = effectiveMode(), confirm = isAuto || $("confirm").checked, volume = +$("volume").value;
  const { bytes, flags } = await pack($("message").value, sendOpts());
  const parts = chunk(bytes, chunkSize(profile)), msgId = randomId(), total = parts.length;
  if (total > 255) return sendStatus("Too long for one message in this mode: try a faster mode or a shorter message.", "bad");
  ownMsgIds.add(msgId);
  const frame = i => modulateFrame(parts[i], profile, SR, { flags, msgId, seq: i, total }, { volume, lead: 0.08 });
  tx = new Transmission();
  setSending(true);
  let sent = 0;
  const transmit = async indices => {
    for (const i of indices) {
      sendStatus(`Sending chunk ${i + 1} of ${total}…`, "busy");
      await tx.play(frame(i));
      $("send-progress").value = ++sent / (total * (confirm ? 1.3 : 1));
    }
  };
  try {
    if (!confirm) {
      await transmit([...Array(total).keys()]);
      sendStatus(`Sent ${total} chunk${total > 1 ? "s" : ""} (${profile} mode).`, "ok");
    } else {
      const ackMs = frameSamples(PROFILES[profile], 48000, 2 + Math.ceil(total / 8)) / 48 + 5000;
      const res = await deliver(total, {
        transmit,
        waitForAck: ms => waitForAck(msgId, ms),
        ackTimeoutMs: ackMs,
        onProgress: ({ round, sending }) => round > 1 && sendStatus(`Receipt says ${sending.length} chunk${sending.length > 1 ? "s" : ""} missing: re-sending (round ${round})…`, "busy"),
      });
      let note = "";
      if (isAuto) {
        const before = auto.current;
        auto.update(res);
        note = auto.current !== before ? ` Auto: switching to ${auto.current} for the next message.` : ` (${profile} mode)`;
        syncModeUI();
      }
      sendStatus((res.delivered ? `Delivered ✓ (${res.rounds === 1 ? "first try" : `${res.rounds} rounds`})` : `Not confirmed: no receipt after ${res.rounds} rounds. Is the other device listening with receipts on?`) + note, res.delivered ? "ok" : "bad");
    }
  } catch (e) {
    sendStatus(e.message === "stopped" ? "Stopped." : `Error: ${e.message}`, "bad");
  } finally {
    setSending(false);
    tx = null;
  }
};

/** Listen for a receipt for msgId. Starts the microphone if it isn't already on. */
async function waitForAck(msgId, timeoutMs) {
  sendStatus("Waiting for receipt…", "busy");
  try { await listener.start("sender"); } catch { sendStatus("Microphone unavailable, so receipts can't be heard.", "bad"); return null; }
  try {
    return await new Promise(resolve => {
      const t = setTimeout(() => { ackWaiters.delete(msgId); resolve(null); }, timeoutMs);
      ackWaiters.set(msgId, ack => { clearTimeout(t); ackWaiters.delete(msgId); resolve(ack); });
    });
  } finally {
    listener.stop("sender");
  }
}

$("btn-wav").onclick = async () => {
  const sr = 48000, profile = effectiveMode();
  const { bytes, flags } = await pack($("message").value, sendOpts());
  const parts = chunk(bytes, chunkSize(profile)), msgId = randomId();
  const frames = parts.map((c, i) => modulateFrame(c, profile, sr, { flags, msgId, seq: i, total: parts.length }, { volume: +$("volume").value }));
  const all = new Float32Array(frames.reduce((s, f) => s + f.length, 0));
  let o = 0;
  for (const f of frames) { all.set(f, o); o += f.length; }
  const url = URL.createObjectURL(new Blob([encodeWav(all, sr)], { type: "audio/wav" }));
  Object.assign(document.createElement("a"), { href: url, download: "airgap-message.wav" }).click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
};

// ============================ range test (sender) ============================
$("btn-range").onclick = async () => {
  unlockAudio();
  const profile = effectiveMode(), run = randomId(), volume = +$("volume").value;
  tx = new Transmission();
  setSending(true);
  try {
    for (let i = 0; i < RANGE_COUNT; i++) {
      sendStatus(`Range test (${profile}): message ${i + 1} of ${RANGE_COUNT}…`, "busy");
      await tx.play(modulateFrame([...enc.encode(testText(run, i))], profile, SR, { flags: FLAGS.TEST, msgId: run, seq: i, total: RANGE_COUNT }, { volume, lead: 0.1 }));
      $("send-progress").value = (i + 1) / RANGE_COUNT;
      await sleep(250);
    }
    sendStatus(`Range test sent (${RANGE_COUNT} messages). Results are on the receiving device.`, "ok");
  } catch (e) {
    sendStatus(e.message === "stopped" ? "Range test stopped." : `Error: ${e.message}`, "bad");
  } finally {
    setSending(false);
    tx = null;
  }
};

// ============================ receive ============================
let receiving = false;
const RECEIPT_DELAY_MS = 1500; // give the sender's microphone time to switch on
const receiptLog = [];
const reasm = new Reassembler();
const msgProfile = new Map(), ackTimers = new Map(), partialRows = new Map(), lockedRows = [];

$("btn-listen").onclick = async () => {
  const status = $("rx-status");
  if (receiving) {
    receiving = false;
    listener.stop("receive");
    $("btn-listen").textContent = "Start listening 🎙";
    status.textContent = "Not listening";
    status.className = "status";
    return;
  }
  unlockAudio(); // so this device can chirp receipts back later
  try {
    await listener.start("receive");
    receiving = true;
    idleStatus();
    $("btn-listen").textContent = "Stop listening";
    drawSpectrogram();
  } catch (e) {
    status.textContent = e.name === "NotAllowedError" ? "Microphone permission denied" : `Couldn't start: ${e.message}`;
  }
};

/** Called when the watchdog had to rebuild the microphone pipeline. */
function onListenerRestart(why, err) {
  if (!receiving) return;
  if (err) {
    $("rx-status").textContent = `Microphone lost (${why}) and couldn't restart: ${err.message}. Click Stop, then Start listening.`;
    $("rx-status").className = "status bad";
    return;
  }
  $("rx-status").textContent = `Microphone reconnected (${why})`;
  $("rx-status").className = "status busy";
  setTimeout(() => receiving && idleStatus(), 2500);
}

function idleStatus() {
  $("rx-status").textContent = `Listening · ${(capCtx.sampleRate / 1000).toFixed(1)} kHz`;
  $("rx-status").className = "status live";
}

function onDetect({ profile, header, etaMs }) {
  lastActivity = performance.now(); // someone is transmitting: the forum waits its turn
  if (header && ownMsgIds.has(header.msgId)) return;
  if (forumOn && header && header.flags & FLAGS.FORUM) return forumStatus(`Someone is posting (${profile})…`);
  if (!receiving) return;
  $("rx-status").textContent = header ? `Incoming (${profile}${header.total > 1 ? `, chunk ${header.seq + 1}/${header.total}` : ""})…` : `Incoming (${profile})…`;
  $("rx-status").className = "status busy";
  // Receipt timing: if this isn't the last chunk, plan a receipt for when the whole burst
  // should be over (in case the last chunk gets lost), unless the last chunk arrives first.
  if (header && !(header.flags & (FLAGS.ACK | FLAGS.TEST | FLAGS.FORUM)) && etaMs != null) {
    const rest = (header.total - 1 - header.seq) * (frameSamples(PROFILES[profile], 48000, chunkSize(profile)) / 48 + 120);
    scheduleReceipt(header.msgId, etaMs + rest + RECEIPT_DELAY_MS);
  }
}

let frameCount = 0;
function onFrame(f) {
  frameCount++;
  if (f.ok && f.header.flags & FLAGS.ACK) {
    const ack = parseAck(f.data);
    ackWaiters.get(ack.msgId)?.(ack);
    return;
  }
  lastActivity = performance.now();
  if (f.ok && ownMsgIds.has(f.header.msgId)) return; // hearing ourselves
  if (f.ok && f.header.flags & FLAGS.PAIR) return onPairFrame(f);
  if (f.ok && f.header.flags & FLAGS.FORUM) return forumOn && forumFrame(f);
  if (!receiving) return;
  idleStatus();
  if (f.ok && f.header.flags & FLAGS.TEST) return rangeAdd(f);
  if (!f.ok) {
    if (!(f.header && $("receipts").checked)) addFailure(f); // with receipts on, the sender will re-send it
    return;
  }
  const h = f.header;
  msgProfile.set(h.msgId, f.profile);
  const done = reasm.add(h, f.data);
  if (h.total > 1 && !done) showPartial(h.msgId);
  if (h.seq === h.total - 1 || done) scheduleReceipt(h.msgId, RECEIPT_DELAY_MS);
  if (done) {
    partialRows.get(h.msgId)?.remove();
    partialRows.delete(h.msgId);
    showMessage(done, f);
  }
}

function scheduleReceipt(msgId, delayMs) {
  if (!$("receipts").checked) return;
  clearTimeout(ackTimers.get(msgId));
  ackTimers.set(msgId, setTimeout(() => sendReceipt(msgId), delayMs));
}

async function sendReceipt(msgId) {
  const st = reasm.status(msgId), profile = msgProfile.get(msgId);
  if (!st || !profile) return;
  receiptLog.push({ msgId, have: st.have.slice() });
  const t = new Transmission();
  await t.play(modulateFrame(ackPayload(msgId, st.total, st.have), profile, SR, { flags: FLAGS.ACK, msgId, seq: 0, total: 1 }, { volume: 0.9, lead: 0.05 })).catch(() => {});
}

// ---------- inbox ----------
function inboxRow(cls) {
  const box = $("inbox");
  box.querySelector(".empty")?.remove();
  const li = document.createElement("li");
  li.className = cls;
  box.prepend(li);
  return li;
}
const now = () => new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

/** Put text into an element, turning http(s) links into clickable links (never as raw HTML). */
export function linkify(el, text) {
  const re = /\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    el.append(text.slice(last, m.index));
    const a = document.createElement("a");
    a.href = m[0];
    a.textContent = m[0];
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    el.append(a);
    last = m.index + m[0].length;
  }
  el.append(text.slice(last));
}

function showPartial(msgId) {
  const st = reasm.status(msgId);
  let li = partialRows.get(msgId);
  if (!li) { li = inboxRow("partial"); partialRows.set(msgId, li); }
  li.textContent = `Receiving a ${st.total}-chunk message… ${st.have.filter(Boolean).length}/${st.total}`;
}

async function showMessage(done, f) {
  const res = await unpack(done.bytes, done.flags, $("pass-recv").value, pairing?.key);
  const li = inboxRow(res.locked ? "locked" : "ok");
  if (res.locked) {
    li.innerHTML = `<div class="text"></div><div class="meta"><span>${now()}</span><span>${f.profile}</span><span class="badge">🔒 encrypted</span></div>`;
    li.querySelector(".text").textContent = res.paired ? "🔑 Message for a paired device: pair with the sender to read it." : res.wrongPassphrase ? "🔒 Encrypted message: wrong passphrase." : "🔒 Encrypted message: enter the passphrase above to read it.";
    lockedRows.push({ li, done, f });
    return;
  }
  renderMessage(li, res, done, f);
}

function renderMessage(li, res, done, f) {
  li.className = "ok";
  if (res.image) {
    const type = imageType(res.image);
    const url = URL.createObjectURL(new Blob([new Uint8Array(res.image)], { type }));
    li.innerHTML = `<img class="received-photo" alt="Photo received through sound" /><div class="meta"><span>${now()}</span><span>${f.profile}</span><span>📷 ${(res.image.length / 1024).toFixed(1)} KB · ${done.total} chunk${done.total > 1 ? "s" : ""}</span>${res.encrypted ? `<span class="badge">${res.paired ? "🔑 paired" : "🔒 decrypted"}</span>` : ""}${res.replay ? '<span class="badge warn">⚠ possible replay</span>' : ""}<a download="airgap-photo.${type === "image/webp" ? "webp" : "jpg"}">Save</a></div>`;
    li.querySelector("img").src = url;
    li.querySelector("a").href = url;
    return;
  }
  li.innerHTML = `<div class="text"></div><div class="meta"><span>${now()}</span><span>${f.profile}</span>${done.total > 1 ? `<span>${done.total} chunks</span>` : ""}${res.compressed ? '<span class="badge">compressed</span>' : ""}${res.encrypted ? `<span class="badge">${res.paired ? "🔑 paired" : "🔒 decrypted"}</span>` : ""}${res.replay ? `<span class="badge warn">⚠ possible replay: sent ${Math.round(Math.abs(res.ageSec) / 60)} min ${res.ageSec < 0 ? "in the future" : "ago"}</span>` : ""}<span>SNR ${f.snrDb.toFixed(0)} dB</span><span>${f.corrected} byte${f.corrected === 1 ? "" : "s"} repaired</span><button>Copy</button></div>`;
  linkify(li.querySelector(".text"), res.text);
  li.querySelector("button").onclick = () => navigator.clipboard?.writeText(res.text);
}

$("pass-recv").oninput = async () => {
  for (const row of lockedRows.slice()) {
    const res = await unpack(row.done.bytes, row.done.flags, $("pass-recv").value, pairing?.key);
    if (!res.locked) {
      renderMessage(row.li, res, row.done, row.f);
      lockedRows.splice(lockedRows.indexOf(row), 1);
    }
  }
};

function addFailure(f) {
  const li = inboxRow("fail");
  const tip = f.reason === "header" ? "heard a sync chirp but couldn't read the header" : "too noisy to repair";
  li.innerHTML = `<div class="text"></div><div class="meta"><span>${now()}</span><span>${f.profile}</span><span>Try moving closer, turning the volume up, Robust mode, or turning on delivery confirmation.</span></div>`;
  li.querySelector(".text").textContent = `Message lost: ${tip}.`;
}

// ---------- range test (receiver) ----------
const runs = new Map();
let currentRun = null;

function rangeAdd(f) {
  const { msgId: run, seq } = f.header;
  if (!runs.has(run)) runs.set(run, { run, profile: f.profile, got: new Map(), wrong: 0, label: $("range-label").value || "—", started: Date.now() });
  const r = runs.get(run);
  if (currentRun && currentRun !== r) archiveRun(currentRun);
  currentRun = r;
  const text = new TextDecoder().decode(new Uint8Array(f.data));
  if (text === testText(run, seq)) r.got.set(seq, { snr: f.snrDb, corrected: f.corrected });
  else r.wrong++;
  renderRange();
}

function rangeSummary(r) {
  const vals = [...r.got.values()];
  const mean = a => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN);
  const missing = [...Array(RANGE_COUNT).keys()].filter(i => !r.got.has(i));
  return {
    received: vals.length, missing, wrong: r.wrong,
    snr: mean(vals.map(v => v.snr)), corrected: mean(vals.map(v => v.corrected)),
  };
}

function renderRange() {
  $("range-panel").hidden = false;
  const r = currentRun, s = rangeSummary(r);
  r.label = $("range-label").value || r.label;
  const items = [
    ["Mode", r.profile],
    ["Received", `${s.received} / ${RANGE_COUNT}`],
    ["Success rate", `${Math.round((100 * s.received) / RANGE_COUNT)}%`],
    ["Wrong (shown)", s.wrong],
    ["Mean SNR", isNaN(s.snr) ? "—" : `${s.snr.toFixed(1)} dB`],
    ["Bytes repaired / msg", isNaN(s.corrected) ? "—" : s.corrected.toFixed(1)],
  ];
  $("range-stats").innerHTML = items.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("");
}

function archiveRun(r) {
  const s = rangeSummary(r);
  const tb = $("range-history").querySelector("tbody");
  const tr = document.createElement("tr");
  for (const v of [r.label, r.profile, `${s.received}/${RANGE_COUNT}`, isNaN(s.snr) ? "—" : `${s.snr.toFixed(1)} dB`, isNaN(s.corrected) ? "—" : s.corrected.toFixed(1)]) {
    const td = document.createElement("td");
    td.textContent = v;
    tr.append(td);
  }
  tb.prepend(tr);
  $("range-history").hidden = false;
}

$("range-label").oninput = () => currentRun && renderRange();
$("btn-range-copy").onclick = () => {
  const rows = [...runs.values()].map(r => {
    const s = rangeSummary(r);
    return `| ${r.label} | ${r.profile} | ${s.received}/${RANGE_COUNT} | ${isNaN(s.snr) ? "—" : s.snr.toFixed(1)} | ${isNaN(s.corrected) ? "—" : s.corrected.toFixed(1)} |`;
  });
  const md = ["| Setup | Mode | Received | Mean SNR (dB) | Bytes repaired / msg |", "|---|---|---|---|---|", ...rows].join("\n");
  navigator.clipboard?.writeText(md);
  $("range-copied").textContent = "Copied as a Markdown table";
};

// ============================ pairing ============================
// Initiator: play [1, public key], listen for [2, their public key]. Responder: on hearing a request,
// ask the user; on Accept, play [2, own public key]. Both then derive the same AES key (ECDH + HKDF)
// and show the same safety code; matching codes mean nobody swapped keys in mid-air.
let pendingPair = null, incomingPair = null;

function setPairStatus(text, cls = "hint") {
  for (const id of ["pair-status", "pair-status-rx"]) { $(id).textContent = text; $(id).className = cls; }
}
function showPaired() {
  setPairStatus(`Paired ✓ Check both screens show ${pairing.code}. If they don't match, someone interfered: pair again.`, "status ok");
  $("use-pair").disabled = false;
  $("use-pair").checked = true;
  updateSize();
  $("pass-recv").oninput(); // unlock any paired messages already received
}

$("btn-pair").onclick = async () => {
  unlockAudio();
  $("btn-pair").disabled = true;
  try {
    const { kp, pub } = await newKeyPair();
    const msgId = randomId();
    ownMsgIds.add(msgId);
    pendingPair = { kp, pub };
    setPairStatus("Sending a pairing request… the other device should be on Receive or Forum, listening.", "status busy");
    await new Transmission().play(modulateFrame([1, ...pub], "fast", SR, { flags: FLAGS.PAIR, msgId }, { volume: +$("volume").value, lead: 0.08 }));
    setPairStatus("Waiting for the other device to accept…", "status busy");
    await listener.start("pair");
    const peer = await new Promise(r => { pendingPair.resolve = r; setTimeout(() => r(null), 30000); });
    listener.stop("pair");
    if (!peer) return setPairStatus("No reply. Make sure the other device is listening, then try again.", "status bad");
    pairing = await pairKey(kp, pub, peer);
    showPaired();
  } catch (e) {
    setPairStatus(`Pairing failed: ${e.message}`, "status bad");
  } finally {
    pendingPair = null;
    $("btn-pair").disabled = false;
  }
};

function onPairFrame(f) {
  const [type, ...pub] = f.data;
  if (type === 2 && pendingPair?.resolve) return pendingPair.resolve(pub);
  if (type === 1 && (receiving || forumOn)) {
    incomingPair = pub;
    $("pair-banner").hidden = false;
  }
}

$("btn-pair-decline").onclick = () => { $("pair-banner").hidden = true; incomingPair = null; };
$("btn-pair-accept").onclick = async () => {
  unlockAudio();
  $("pair-banner").hidden = true;
  const peer = incomingPair;
  incomingPair = null;
  if (!peer) return;
  try {
    const { kp, pub } = await newKeyPair();
    const msgId = randomId();
    ownMsgIds.add(msgId);
    pairing = await pairKey(kp, pub, peer);
    setPairStatus("Replying to the pairing request…", "status busy");
    await new Transmission().play(modulateFrame([2, ...pub], "fast", SR, { flags: FLAGS.PAIR, msgId }, { volume: 0.9, lead: 0.08 }));
    showPaired();
  } catch (e) {
    setPairStatus(`Pairing failed: ${e.message}`, "status bad");
  }
};

// ---------- passphrase strength ----------
for (const [input, meter] of [["pass-send", "pass-send-meter"], ["forum-pass", "forum-pass-meter"]]) {
  const el = $(input), prev = el.oninput;
  el.addEventListener("input", () => {
    const s = passphraseStrength(el.value);
    $(meter).textContent = s ? `${s.label === "weak" ? "⚠ Weak" : s.label === "okay" ? "Okay" : "Strong"}: an attacker with one gaming GPU would need ~${s.crack} to guess it (~${s.bits} bits).${s.label !== "strong" ? " Four or more random words are much stronger." : ""}` : "";
    $(meter).className = `hint meter ${s?.label ?? ""}`;
  });
}

// ============================ forum ============================
// Broadcast chat: every post goes to everyone in earshot. No receipts (many listeners would all
// reply at once); instead each post is sent TWICE and duplicates are dropped, and a device waits
// for a quiet gap before posting ("listen before talk"), like early radio networks did.
let forumOn = false, lastActivity = 0, posting = false;
const forumSeen = new Set(), forumReasm = new Reassembler(), forumLocked = [];
const SEP = "\u001f"; // separates the nickname from the text inside a post

function forumStatus(text, cls = "busy") {
  $("forum-status").textContent = text;
  $("forum-status").className = `status ${cls}`;
}
const nick = () => ($("nick").value.trim() || "anon").slice(0, 16);
try { $("nick").value = localStorage.getItem("airgap-nick") || ""; } catch {}
$("nick").oninput = () => { try { localStorage.setItem("airgap-nick", $("nick").value); } catch {} };

$("btn-join").onclick = async () => {
  unlockAudio();
  if (forumOn) {
    forumOn = false;
    listener.stop("forum");
    $("btn-join").textContent = "Join 🎙";
    return forumStatus("Left the forum. You can still post; you just won't hear replies.", "");
  }
  try {
    await listener.start("forum");
    forumOn = true;
    $("btn-join").textContent = "Leave";
    forumStatus("Listening for posts from everyone nearby…", "live");
  } catch (e) {
    forumStatus(e.name === "NotAllowedError" ? "Microphone permission denied" : `Couldn't start: ${e.message}`, "bad");
  }
};

const hue = name => [...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);

function feedItem({ who, text, mine = false, meta = "", locked = false }) {
  const feed = $("feed");
  feed.querySelector(".empty")?.remove();
  const li = document.createElement("li");
  if (mine) li.className = "mine";
  li.innerHTML = `<div class="who"></div><div class="body"></div><div class="meta"></div>`;
  li.querySelector(".who").textContent = mine ? `${who} (you)` : who;
  li.querySelector(".who").style.color = `hsl(${hue(who)} 70% 65%)`;
  if (locked) li.querySelector(".body").textContent = "🔒 Encrypted post: enter the group passphrase in Forum options to read it.";
  else linkify(li.querySelector(".body"), text);
  li.querySelector(".meta").textContent = `${now()}${meta ? " · " + meta : ""}`;
  feed.append(li);
  feed.scrollTop = feed.scrollHeight;
  return li;
}

async function forumFrame(f) {
  const done = forumReasm.add(f.header, f.data);
  if (!done || forumSeen.has(done.msgId + ":" + done.bytes.length)) return;
  forumSeen.add(done.msgId + ":" + done.bytes.length); // the second copy of a post is ignored
  forumStatus("Listening for posts from everyone nearby…", "live");
  const res = await unpack(done.bytes, done.flags, $("forum-pass").value);
  if (res.locked) {
    const li = feedItem({ who: "someone", text: "", locked: true, meta: f.profile });
    forumLocked.push({ li, done, f });
    return;
  }
  const [who, ...rest] = res.text.split(SEP);
  feedItem({ who: who || "anon", text: rest.join(SEP), meta: `${f.profile}${res.encrypted ? " · 🔒" : ""}` });
}

$("forum-pass").oninput = async () => {
  for (const row of forumLocked.slice()) {
    const res = await unpack(row.done.bytes, row.done.flags, $("forum-pass").value);
    if (res.locked) continue;
    const [who, ...rest] = res.text.split(SEP);
    row.li.querySelector(".who").textContent = who;
    row.li.querySelector(".who").style.color = `hsl(${hue(who)} 70% 65%)`;
    row.li.querySelector(".body").textContent = "";
    linkify(row.li.querySelector(".body"), rest.join(SEP));
    forumLocked.splice(forumLocked.indexOf(row), 1);
  }
};

/** Wait until nobody has been transmitting for a moment (plus a random back-off), up to 20 s. */
async function waitForQuiet() {
  if (!forumOn) return;
  const until = performance.now() + 20000;
  for (;;) {
    const quietFor = performance.now() - lastActivity;
    if (quietFor > 1500 || performance.now() > until) break;
    forumStatus("Waiting for a gap in the conversation…");
    await sleep(300);
  }
  await sleep(Math.random() * 600); // random back-off, so two people waiting don't start together
}

async function post() {
  const text = $("post").value.trim();
  if (!text || posting) return;
  unlockAudio();
  posting = true;
  $("btn-post").disabled = true;
  const profile = $("forum-mode").value, who = nick();
  try {
    const { bytes, flags } = await pack(`${who}${SEP}${text}`, { passphrase: $("forum-pass").value });
    const parts = chunk(bytes, chunkSize(profile)), msgId = randomId(), total = parts.length;
    ownMsgIds.add(msgId);
    $("post").value = "";
    const li = feedItem({ who, text, mine: true, meta: "sending…" });
    await waitForQuiet();
    const t = new Transmission();
    for (let copy = 1; copy <= 2; copy++) {
      forumStatus(`Posting (${profile}${copy === 2 ? ", second copy" : ""})…`);
      for (let i = 0; i < total; i++) await t.play(modulateFrame(parts[i], profile, SR, { flags: flags | FLAGS.FORUM, msgId, seq: i, total }, { volume: 0.9, lead: 0.08 }));
      if (copy === 1) await sleep(900);
    }
    li.querySelector(".meta").textContent = `${now()} · ${profile} · sent ✓`;
    forumStatus(forumOn ? "Listening for posts from everyone nearby…" : "Posted. Join to hear replies.", forumOn ? "live" : "ok");
  } catch (e) {
    forumStatus(`Couldn't post: ${e.message}`, "bad");
  } finally {
    posting = false;
    $("btn-post").disabled = false;
  }
}
$("btn-post").onclick = post;
$("post").onkeydown = e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); post(); } };

// ============================ spectrogram ============================
function drawSpectrogram() {
  const c = $("spectrogram"), g = c.getContext("2d");
  const dpr = devicePixelRatio || 1;
  c.width = c.clientWidth * dpr;
  c.height = c.clientHeight * dpr;
  const an = listener.analyser;
  const bins = new Uint8Array(an.frequencyBinCount), wave = new Float32Array(an.fftSize);
  const nyq = capCtx.sampleRate / 2, maxF = Math.min(20000, nyq);
  $("scope-max").textContent = `${(maxF / 1000).toFixed(0)} kHz`;
  const row = g.createImageData(c.width, 1);
  const frame = () => {
    if (!receiving) return;
    listener.analyser.getByteFrequencyData(bins);
    listener.analyser.getFloatTimeDomainData(wave);
    g.drawImage(c, 0, 1); // scroll down one pixel
    for (let x = 0; x < c.width; x++) {
      const raw = bins[Math.min(bins.length - 1, Math.floor((((x / c.width) * maxF) / nyq) * bins.length))] / 255;
      const v = Math.max(0, (raw - 0.4) / 0.6); // noise floor: quiet background stays dark, signals stand out
      const i = 4 * x;
      row.data[i] = 5 + 250 * Math.max(0, v - 0.5) * 2;
      row.data[i + 1] = 8 + 230 * v ** 1.3;
      row.data[i + 2] = 11 + 140 * v;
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

// ============================ offline ============================
if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
  // When a newer version's service worker takes over, reload once so the new code actually runs
  // (otherwise a page can keep running an old copy after an update).
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (hadController && !reloaded && !tx && !receiving) { reloaded = true; location.reload(); }
  });
  navigator.serviceWorker.register("sw.js").then(r => r.update()).catch(() => {});
}
$("version").textContent = $("version-top").textContent = `v${VERSION}`;

window.__airgap = { state: { runs, reasm, ownMsgIds, receiptLog }, auto, forum: () => ({ forumOn, seen: forumSeen.size }), linkify, listener, contexts: () => ({ capCtx }), player, SILENT_URL, frames: () => frameCount };
