// Web Worker: runs the receiver (chirp search, demodulation, error correction) off the main
// thread so the spectrogram stays smooth.
import { Receiver } from "./modem.js";

let rx = null;
onmessage = ({ data }) => {
  if (data.type === "init") {
    rx = new Receiver(data.sampleRate, {
      profiles: data.profiles,
      onMessage: m => postMessage({ type: "message", message: { ok: m.ok, text: m.text, reason: m.reason, profile: m.profile, snrDb: m.snrDb, corrected: m.corrected, erasures: m.erasures, bytes: m.bytes } }),
      onDetect: d => postMessage({ type: "detect", ...d }),
    });
  } else if (data.type === "audio" && rx) {
    rx.push(data.samples);
  }
};
