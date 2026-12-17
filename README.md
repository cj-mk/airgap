# AirGap 〰️

**Send text from your phone to your laptop using only sound: no Wi-Fi, no Bluetooth, no pairing.**

**Live demo:** https://cj-mk.github.io/airgap. Open it on two devices: choose **Send** on one and **Receive** on the other. After the first visit it works offline.

![Receiving: the spectrogram shows the sync chirp and the data tones hopping across four bands](docs/receive.png)

## What it does
- **Send:** type a message and press Send. The phone plays a short burst of chirps and tones (~1–3 s).
- **Receive:** the laptop listens through its microphone, finds the message, repairs any damage, and shows the text. A live spectrogram shows the sound arriving.
- **Three modes:**

| Mode | Speed | Use it when |
|---|---|---|
| **Fast** | ~18 characters/s | devices close together, normal room |
| **Robust** | ~6 characters/s | echoey room, more distance |
| **Quiet** | ~7 characters/s | you don't want to hear it (17.5–19.9 kHz; needs a decent speaker) |

- Handles any UTF-8 text (emoji, accents) up to 180 bytes, and **never shows a wrong message**: anything that can't be verified is reported as lost.

## How it works

```
 text → UTF-8 bytes → + CRC-16 → Reed–Solomon encode → 4-bit nibbles → multi-band FSK tones
 [ sync chirp ][ gap ][ header symbols ][ payload symbols ]                 ↓  sound
 mic → high-pass → chirp matched filter → Goertzel tone detectors → erasure-aware RS decode → CRC check → text
```

### 1. Finding the message: a chirp and a matched filter
Every transmission starts with a linear chirp, a tone sweeping from $f_0$ to $f_1$ over $T$ seconds:
$s(t) = \sin\!\big(2\pi (f_0 t + \tfrac{k}{2} t^2)\big)$ with $k = (f_1 - f_0)/T$. The receiver computes the **normalised cross-correlation** of the microphone signal $x$ with that template, using the FFT:

$$c[n] = \frac{\sum_k s[k]\,x[n+k]}{\lVert s\rVert \,\lVert x[n\,..\,n+L)\rVert} \in [-1, 1]$$

This is volume-independent. A chirp's sharp autocorrelation pins down the start of the message to within a fraction of a millisecond, and random noise almost never correlates above the 0.25 threshold (tested: no false messages from noise or speech-like babble).

### 2. Carrying bits: multi-band frequency-shift keying
Each 50 ms **symbol** plays one tone in each of 4 frequency bands simultaneously. Each band has 16 possible pitches, so it carries 4 bits (a hex digit), and a symbol carries 16 bits.
- **Orthogonal tones:** with a tone of length $T$, two frequencies a multiple of $1/T$ apart are orthogonal, $\int_0^T \sin(2\pi f_1 t)\sin(2\pi f_2 t)\,dt \approx 0$, so each detector ignores its neighbours. Tones sit $2/T$ apart (50 Hz for 40 ms tones).
- **Detection:** the **Goertzel algorithm** measures the power at each of the 16 candidate frequencies in $O(N)$ (cheaper than a full FFT when you only need 16 bins), and the loudest wins. Confidence is $1 - E_{2\text{nd}}/E_{1\text{st}}$.
- **Frequency hopping against echo:** in a room, each tone keeps ringing for hundreds of milliseconds. Even and odd symbols therefore use two *interleaved* tone sets, offset by one tone spacing ($2/T$, still orthogonal), so the echo of the previous symbol is orthogonal to every detector of the current one. In simulation this moved the failure point ~4 dB further into reverberation (chart below).

### 3. Surviving damage: Reed–Solomon codes with erasures
The payload is protected by a Reed–Solomon code over $\mathrm{GF}(2^8)$ (field polynomial $x^8+x^4+x^3+x^2+1$), with ~30% parity. A codeword is a polynomial divisible by $g(x) = \prod_{i=0}^{n_\text{sym}-1}(x - \alpha^i)$. Decoding computes syndromes, finds the error-locator polynomial with **Berlekamp–Massey**, finds its roots by **Chien search**, and finds error values with **Forney's algorithm**. All of it is implemented from scratch in `src/rs.js`.

It can repair any combination with $2\cdot\text{errors} + \text{erasures} \le n_\text{sym}$. An *erasure* is a byte whose position we already know is bad. The demodulator's confidence scores tell us which bytes are shaky, so on a failed decode the receiver marks the least-confident bytes as erasures and retries. That **doubles** the number of bytes it can fix. It never erases all the parity, because with no redundancy left anything would "decode".

### 4. Never showing a wrong message
A CRC-16 checksum is checked after every decode attempt. If error correction "repaired" the bytes into the wrong message, the checksum fails and the receiver keeps trying (or reports the message as lost). Across ~1,000 simulated transmissions, including deliberately hopeless ones, **zero wrong messages were accepted**.

## Testing without a room full of phones
`src/channel.js` simulates the acoustic path:
- **Room echo:** a synthetic impulse response with set RT60 and direct-to-reverberant ratio, applied by FFT convolution
- **Background noise:** white noise at a chosen SNR, plus speech-like babble
- **Hardware:** treble loss from small speakers, and clipping
- **Clocks:** sample-rate mismatch between devices (44.1 vs 48 kHz) and clock drift

![Benchmark: success rate vs noise for each mode, and the effect of frequency hopping under echo](docs/benchmark.svg)

The browser pipeline itself (microphone → AudioWorklet → Web Worker → decoder) was tested end to end in headless Chrome with a fake microphone playing a simulated room recording. All three modes decoded correctly.

## Honest limitations
- The benchmark is a **simulation**. Real phones and laptops vary (speaker frequency response, microphone filtering). Quiet mode in particular depends on hardware that can play and hear 17.5–20 kHz.
- 180 bytes per message, one message at a time, and only one direction per transmission.
- Data-over-sound is not new (e.g. the open-source ggwave library, and Chirp). This is my own implementation, built to learn and demonstrate the signal processing and coding theory.

## Project layout
```
index.html, style.css     UI (no framework, no build step)
src/app.js                send/receive UI, spectrogram, audio plumbing
src/modem.js              framing, modulation, demodulation, streaming Receiver
src/rs.js                 Reed–Solomon over GF(256): encode, Berlekamp–Massey, Chien, Forney, erasures
src/dsp.js                FFT, Goertzel, chirp, normalised correlation, CRC-16, high-pass filter
src/profiles.js           fast / robust / quiet parameters
src/channel.js            simulated room (echo, noise, clock mismatch) for tests and benchmarks
src/capture-worklet.js    AudioWorklet: raw microphone samples
src/rx-worker.js          Web Worker: decoding off the main thread
sw.js                     service worker for offline use
bench/                    benchmark + chart
tests/                    unit + simulated end-to-end tests (node --test)
```

## Run it locally
```bash
python3 -m http.server 8000     # http://localhost:8000 (the microphone needs localhost or HTTPS)
npm test                        # Node 18+, no dependencies
npm run bench                   # regenerate docs/benchmark.json and .svg (~7 min)
```

## Built with AI assistance
I built this with Claude Code. I chose the design (chirp sync, multi-band FSK, Reed–Solomon with erasures, frequency hopping after the echo tests failed) and directed and tested the build.
