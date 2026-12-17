// Web Worker: runs the receiver (chirp search, demodulation, error correction) off the main
// thread so the page stays smooth. Reports decoded frames and "incoming" detections.
import { Receiver } from "./modem.js";

let rx = null;
onmessage = ({ data }) => {
  if (data.type === "init") {
    rx = new Receiver(data.sampleRate, {
      profiles: data.profiles,
      onFrame: f => postMessage({ type: "frame", frame: { ok: f.ok, data: f.data, header: f.header, reason: f.reason, profile: f.profile, snrDb: f.snrDb, corrected: f.corrected, erasures: f.erasures } }),
      onDetect: d => postMessage({ type: "detect", profile: d.profile, header: d.header, etaMs: d.expectedEnd ? ((d.expectedEnd - rx.end) / data.sampleRate) * 1000 : null }),
    });
  } else if (data.type === "audio" && rx) {
    rx.push(data.samples);
  }
};
