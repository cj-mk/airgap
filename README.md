# AirGap 〰️

**Send text from your phone to your laptop using only sound: no Wi-Fi, no Bluetooth, no pairing.**

**Live demo:** https://cj-mk.github.io/airgap. Open it on two devices: choose **Send** on one and **Receive** on the other. After the first visit it works offline.

![Receiving two messages: the sync chirp, then the data tones](docs/demo.gif)

## Features
- **Forum tab:** a group chat through the air. Anyone in earshot can read and post under a nickname, with an optional group passphrase.
- **Auto mode** (the default): picks the fastest mode that's working, climbing Robust → Fast → Turbo → Ultra and dropping back when chunks go missing. You can also pick a mode yourself on a reliable-to-fast slider.
- **Five modes**, measured in the simulator (40-character message, all overheads included):

| Mode | How it encodes | Payload rate | Works down to (SNR) | Use it when |
|---|---|---|---|---|
| **Ultra** | phase of 128 tones at once, 1.8–5 kHz | ~1,800 bit/s (120 chars in 0.53 s) | close range only | phones side by side |
| **Turbo** | phase of 32 tones at once (DQPSK-OFDM) | ~405 bit/s | +2 dB | close range, quiet room |
| **Fast** | 4 tones at once, 16 pitches each (MFSK) | ~160 bit/s | −10 dB | everyday default |
| **Party** | like Fast, but at 8–15 kHz, above people's voices | ~160 bit/s | survives voices 18 dB louder than the signal | busy rooms |
| **Robust** | 2 tones, longer symbols | ~45 bit/s | −13 dB | echoey rooms, distance |
| **Quiet** | 2 tones at 17.6–19.8 kHz | ~59 bit/s | −13 dB | you don't want to hear it |

- **Long messages:** split into chunks and reassembled in any order.
- **Delivery confirmation:** the receiver chirps back a receipt listing the chunks that arrived, and the sender automatically re-sends only the missing ones.
- **Compression:** a built-in Huffman code with ~520 common English words as single symbols shrinks a typical sentence to 40–60% of its size.
- **Encryption, two ways:** a shared passphrase (AES-GCM, key from PBKDF2), or **pairing**: two devices create a private key over sound (elliptic-curve Diffie–Hellman), with no passphrase needed. Anyone nearby can *hear* a message, but only the intended reader can *read* it.
- **Security extras:** replay detection (timestamps inside the encryption), length hiding (padding), and a passphrase-strength meter with a rough time-to-crack estimate.
- **Never shows a wrong message:** a CRC over every frame means anything that can't be verified is reported as lost.
- **Range test:** sends 20 known messages and reports the success rate, signal quality and repairs. The results copy as a Markdown table.
- **Pause / resume / stop** while sending, clickable links in received text, and a live spectrogram.

## How it works

```
 text → Huffman → (AES-GCM) → 64-byte chunks → [header | data + CRC] → Reed–Solomon → digits → tones/phases → 🔊
 🎙 → high-pass → chirp matched filter → tone/phase detectors → erasure-aware RS → CRC → reassemble → decrypt → text
                                                                               ↳ receipt 🔊 (which chunks arrived)
```

### 1. Finding a message: chirp + matched filter
Every frame starts with a linear chirp, $s(t) = \sin\!\big(2\pi(f_0 t + \tfrac{k}{2}t^2)\big)$. The receiver computes the **normalised cross-correlation** of the microphone signal with it, using the FFT:
$$c[n] = \frac{\sum_k s[k]\,x[n+k]}{\lVert s\rVert\,\lVert x[n\,..\,n+L)\rVert} \in [-1,1]$$
This doesn't depend on volume. A chirp's sharp autocorrelation pins down the start of the frame to well under a millisecond, and noise and speech essentially never cross the 0.25 threshold.

### 2a. Fast / Robust / Quiet: multi-band FSK with frequency hopping
Each 50 ms symbol plays one tone in each of 4 bands. Each band has 16 possible pitches, so it carries 4 bits. Tones a multiple of $1/T$ apart are **orthogonal** over a tone of length $T$: $\int_0^T \sin(2\pi f_1 t)\sin(2\pi f_2 t)\,dt \approx 0$, so each detector ignores its neighbours. The **Goertzel algorithm** measures each candidate pitch in $O(N)$, and the loudest wins.

Rooms keep a tone ringing for hundreds of milliseconds, so even and odd symbols use two **interleaved** pitch sets. The echo of one symbol is then orthogonal to every detector of the next. In the echo test below this is the difference between failing at a direct-to-reverb ratio of −2 dB and still delivering 92% there.

### 2b. Turbo: differential QPSK on OFDM
Turbo plays **32 tones at once**, spaced exactly $1/T$ apart ($T$ = 40 ms, 25 Hz spacing). The data is in how each tone's **phase** changes from one symbol to the next: $0, \tfrac{\pi}{2}, \pi, \tfrac{3\pi}{2}$, Gray-coded, 2 bits per tone. The receiver takes each tone's complex amplitude $X_k^{(s)}$ (a single-bin DFT) and reads the angle of $X_k^{(s)}\,\overline{X_k^{(s-1)}}$. Because it's *differential*, the receiver never needs the absolute phase, which the speaker, the air and the room all scramble. Each symbol is preceded by a 10 ms **cyclic prefix** (a copy of its own tail) that absorbs short echoes and timing error.

**Ultra** uses the same method over 4× the bandwidth: 128 tones from 1.8 to 5 kHz, a range ordinary phone speakers and laptop mics handle well. I simulated three designs: 96 tones at 25 Hz spacing, 64 tones with shorter 20 ms symbols, and 128 tones at 25 Hz. The 64-tone design was 8% faster but failed at low SNR, so Ultra uses 128 tones. That's ~2.7× Turbo's speed on a 120-character message. The next steps would be 8-phase encoding (+50% per tone, at the cost of a cleaner signal), pilot tones to undo room echo, and a shorter sync chirp, since fixed overhead dominates short messages.

The catch, and the reason several modes exist: Turbo spreads its power across 32 tones and needs to resolve 90° phase steps, so it needs roughly **12 dB more signal** than Fast. That's the classic power-vs-bandwidth efficiency trade-off.

### 3. Error correction: Reed–Solomon with erasures
Each frame is protected by a Reed–Solomon code over $\mathrm{GF}(2^8)$ with ~30% parity, implemented from scratch: syndromes, **Berlekamp–Massey**, **Chien search** and **Forney**. It repairs any damage with $2\cdot\text{errors} + \text{erasures} \le n_\text{sym}$. The demodulator knows which digits it was unsure about (a weak winning tone, or a phase near a decision boundary), so on a failed decode it marks the least-confident bytes as **erasures** and retries, which **doubles** what can be repaired. It never erases all the parity, and a result is accepted only if the CRC agrees.

### 4. Compression and encryption
- **Huffman coding** with a fixed English model, built into both ends, so short messages need no code table. Code lengths come from the classic merge-the-two-lightest construction. Canonical codes make them reproducible, and an end-of-message symbol marks where the bits stop. Compression is skipped when it wouldn't help (e.g. emoji).
- **AES-GCM**, with a key from PBKDF2-SHA256 (100,000 rounds) and an 8-byte random salt per message, so every message has a fresh key. A 64-bit authentication tag rejects tampering and wrong passphrases. Overhead is 16 bytes, which matters at 160 bit/s.

### 4b. Pairing: a shared key over an open channel (ECDH)
Each device generates an elliptic-curve key pair (P-256) and plays its 65-byte **public** key. Each combines its own private key with the other's public key and gets the same shared secret, $abG$. An eavesdropper who heard $aG$ and $bG$ can't compute it without solving the elliptic-curve discrete-log problem. HKDF-SHA256 turns the secret into an AES key.

The one attack left is a **man-in-the-middle**: someone in the room plays their own keys to each side. So both screens show a short **safety code** derived from both public keys (e.g. 🌵 5165), the same idea as Signal's safety numbers. Matching codes mean nobody interfered.

### 4c. Replays, length and weak passphrases
- **Replays:** every encrypted message carries its send time *inside* the encryption, so it can't be altered. A message replayed from an old recording is flagged "⚠ possible replay".
- **Length:** encrypted contents are padded to 16-byte blocks, so small differences in length are hidden.
- **Weak passphrases:** a passphrase is only as strong as it is unguessable. Each guess costs an attacker 100,000 PBKDF2 rounds, roughly 100,000 guesses per second on one gaming GPU. At that rate "warwick" falls in seconds, while five random words would take longer than the age of the universe. The app shows this estimate as you type.

### 5. Busy rooms: what worked and what didn't
I simulated people talking nearby: speech-shaped noise in syllable-length bursts. I then tested three defences:
- **Party mode (worked best).** Speech energy sits mostly below ~4 kHz, so a mode at 8–15 kHz kept 100% delivery even with voices **18 dB louder** than the signal, where Fast and Robust failed completely.
- **Per-tone background comparison (kept).** Each pitch is judged against its own background level in that frame (its 10th-percentile energy), not just against the other pitches. A loud whistle sitting on a data tone went from **0% to 100%** delivery, with no cost elsewhere.
- **Flagging loud bursts as erasures (dropped).** It sounded right but measured worse (69% → 56%). Talking covers ~40% of symbols, so most flagged bytes were actually fine, and the decoder spent its repair budget on them. It's in the code behind a switch, off by default.

### 6. Auto mode: link adaptation
A small version of what Wi-Fi does. With delivery receipts on, after two clean first-try deliveries the sender steps up a mode (Robust → Fast → Turbo), and as soon as chunks go missing it steps down.

### 7. The forum: broadcast without receipts
With many listeners, receipts would collide, so forum posts are sent **twice**, a second apart, and duplicates are dropped by message ID. Before posting, a device waits for ~1.5 s of quiet plus a random back-off ("listen before talk", as in early radio networks), so posts rarely talk over each other.

### 8. Receipts: selective-repeat ARQ
Messages are split into 64-byte chunks, numbered in the header. The receiver replies with a bitmap of the chunks it holds, either when the last chunk arrives or when it *should* have arrived (it knows the chunk count from any header). The sender re-sends only the gaps, for up to 4 rounds. In a unit test with 25% of chunks lost and 15% of receipts lost, ≥95% of messages were delivered, in under 2.5 rounds on average.

## Benchmarks

![Success vs noise for each mode, the effect of frequency hopping on echo, and efficiency vs the Shannon limit](docs/benchmark.svg)

`src/channel.js` simulates the path from speaker to microphone:
- **Room:** a synthetic impulse response with set RT60 and direct-to-reverb ratio, applied by FFT convolution
- **Noise:** white noise, plus speech-like babble
- **Hardware and clocks:** treble loss, clipping, 44.1-vs-48 kHz sample rates and clock drift

**Against the Shannon limit.** The capacity of a channel of bandwidth $B$ at signal-to-noise ratio SNR is $C = B\log_2(1+\text{SNR})$; no scheme can do better. At the SNR where each mode still delivers 90% of messages, AirGap reaches **3–9% of that limit**. The gap is the price of simplicity and robustness: hard-decision demodulation, a short sync chirp per frame, 30% parity on short blocks, and guard time against echo. Closing it is what modern systems do with soft-decision LDPC/turbo codes, channel estimation and adaptive modulation.

The whole browser pipeline (microphone → AudioWorklet → Web Worker → decoder → reassembly → decryption → receipts) was tested end to end in headless Chrome, with a fake microphone playing simulated room recordings. That included a chunk deliberately cut out: the receipt reported it missing, the re-sent copy completed the message, and the right passphrase unlocked it.

## Real-world results
*Run **Range test** at a few distances and paste the copied table here.*

| Setup | Mode | Received | Mean SNR (dB) | Bytes repaired / msg |
|---|---|---|---|---|
| | | | | |

## Honest limitations
- Pairing is one pair of devices at a time, and the key lasts only until the page is closed.
- The forum has no identity checks: anyone can post under any nickname. The group passphrase controls who can *read* posts, not who wrote them.
- The benchmarks are **simulations**. Real speakers and microphones vary, especially for Quiet (17.6–19.8 kHz) and Turbo (sensitive to echo).
- It's half-duplex and one conversation at a time. Receipts need both devices' microphones.
- Data-over-sound isn't new (e.g. the open-source ggwave library, and Chirp). This is my own implementation, built to learn and demonstrate the signal processing, coding theory and networking.

## Project layout
```
index.html, style.css      UI (no framework, no build step)
src/app.js                 send/receive UI, pause/resume, receipts, range test, spectrogram
src/modem.js               frames, FSK + DPSK-OFDM modulation/demodulation, streaming Receiver
src/message.js             Huffman, AES-GCM, chunking, reassembly, receipts, delivery (ARQ)
src/rs.js                  Reed–Solomon over GF(256), with erasures
src/dsp.js                 FFT, Goertzel, chirp, normalised correlation, CRC-16, high-pass
src/profiles.js            fast / turbo / robust / quiet
src/channel.js             simulated room for tests and benchmarks
src/capture-worklet.js     AudioWorklet (raw microphone samples)
src/rx-worker.js           Web Worker (decoding off the main thread)
sw.js                      service worker (offline)
bench/                     benchmark + chart
tests/                     unit and simulated end-to-end tests (node --test)
```

## Run it locally
```bash
python3 -m http.server 8000     # http://localhost:8000 (the microphone needs localhost or HTTPS)
npm test                        # Node 20+, no dependencies
npm run bench                   # regenerate docs/benchmark.json and .svg (~10 min)
```

## Built with AI assistance
I built this with Claude Code. I directed the design (chirp sync, MFSK with frequency hopping, DQPSK-OFDM, Reed–Solomon with erasures, Huffman, AES-GCM, selective-repeat receipts), reviewed the results, and test it on my own phone and laptop.

## Photos 📷

Pick a photo on the Send tab, then choose a quality. Each option is labelled with how long it takes in the current mode:

| Quality | Budget | Typical result | Ultra | Fast |
|---|---|---|---|---|
| Small | 1.2 KB | 93×62 | ~5 s | ~55 s |
| Standard | 2.4 KB | 192×128 | ~10 s | ~2 min |
| High | 6 KB | 320×213 | ~23 s | ~4.5 min |
| Best | 12 KB | 451×300 | ~48 s | ~9 min |

The app tries the largest size first and lowers the quality step by step (0.85 down to 0.35) before it shrinks the picture, because a bigger image at moderate quality looks better than a tiny sharp one. It encodes WebP where the browser can, because WebP looks clearly better than JPEG at these sizes. Browsers that can't encode WebP fall back to JPEG. The receiver tells the two formats apart from the file's first bytes. Photos are sent like text: chunked, repaired, re-sent if pieces are lost, and optionally encrypted.

## Chunk size per mode

Every chunk pays a fixed cost: a sync chirp and a 12-byte protected header. In fast modes that cost dominates, so each mode gets its own chunk size: Robust/Quiet 48 B, Fast/Party 64 B, Turbo 128 B, Ultra 180 B. 180 B is close to the 255-byte limit of a single Reed–Solomon codeword once parity is added. Slow modes keep small chunks so that a lost chunk is cheap to re-send.

| 2.4 KB in… | 64-byte chunks | per-mode chunks |
|---|---|---|
| Turbo | 43 s | 32 s |
| Ultra | 22 s | 11.5 s |
