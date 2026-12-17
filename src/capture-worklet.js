// AudioWorklet: runs on the audio thread and forwards raw microphone samples (128 per call)
// to the page, batched into ~85 ms chunks to keep message overhead low.
class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(4096);
    this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (ch) {
      this.buf.set(ch, this.n);
      this.n += ch.length;
      if (this.n >= this.buf.length) {
        this.port.postMessage(this.buf.slice(0, this.n));
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor("airgap-capture", Capture);
