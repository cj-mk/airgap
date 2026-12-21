// Web Worker: runs the receiver (chirp search, demodulation, error correction) off the main
// thread so the page stays smooth. Reports decoded frames and "incoming" detections.
// If anything throws, the receiver is rebuilt rather than left in a broken state.
import { Receiver } from "./modem.js";

let rx = null, config = null;

function build() {
  rx = new Receiver(config.sampleRate, {
    profiles: config.profiles,
    onFrame: f => postMessage({ type: "frame", frame: { ok: f.ok, data: f.data, header: f.header, reason: f.reason, profile: f.profile, snrDb: f.snrDb, corrected: f.corrected, copies: f.copies, score: f.score } }),
    onDetect: d => postMessage({ type: "detect", profile: d.profile, score: d.score, header: d.header, etaMs: d.expectedEnd ? ((d.expectedEnd - rx.end) / config.sampleRate) * 1000 : null }),
  });
}

onmessage = ({ data }) => {
  if (data.type === "init") {
    config = data;
    build();
  } else if (data.type === "audio" && rx) {
    try {
      rx.push(data.samples);
    } catch (e) {
      postMessage({ type: "error", message: String(e?.message ?? e) });
      build(); // start fresh instead of getting stuck
    }
  }
};
