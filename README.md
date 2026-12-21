# AirGap 〰️

**Send text from your phone to your laptop using only sound: no Wi-Fi, no Bluetooth, no pairing.**

**Live demo:** https://cj-mk.github.io/airgap. Open it on two devices: choose **Send** on one and **Receive** on the other. After the first visit it works offline, and you can install it as an app. Only one device to hand? The **[Demo tab](https://cj-mk.github.io/airgap/#demo)** sends your message through a simulated noisy room.

![Receiving two messages: the sync chirp, then the data tones](docs/demo.gif)

## Features
- **Forum tab:** a group chat through the air. Anyone in earshot can read and post under a nickname, with an optional group passphrase.
- **Auto mode** (the default): picks the fastest mode that's working, climbing Robust → Fast → Turbo → Ultra and dropping back when chunks go missing. You can also pick a mode yourself on a reliable-to-fast slider.
- **Six modes**, measured in the simulator (40-character message, all overheads included). SNR is how loud the message is compared with all the noise the microphone hears, so −13 dB means the noise is 20× stronger:

| Mode | How it encodes | Payload rate | 90% get through at (SNR) | v2.9 needed | Use it when |
|---|---|---|---|---|---|
| **Ultra** | phase of 128 tones at once, 1.8–5 kHz | ~840 bit/s (~2,460 in long messages) | −0.4 dB | +6.7 dB | phones side by side |
| **Turbo** | phase of 32 tones at once (DQPSK-OFDM) | ~405 bit/s (~665 in long messages) | −4.4 dB | +1.3 dB | close range |
| **Fast** | 4 tones at once, 16 pitches each (MFSK) | ~160 bit/s | −13.3 dB | −7.2 dB | everyday default |
| **Party** | like Fast, but at 8–15 kHz, above people's voices | ~160 bit/s | −13.5 dB | −7.1 dB | busy rooms |
| **Robust** | 2 tones, longer symbols | ~45 bit/s | −20.4 dB | −14.1 dB | echoey rooms, distance |
| **Quiet** | 2 tones at 17.6–19.8 kHz | ~59 bit/s | −19.2 dB | −14.0 dB | you don't want to hear it |

- **Long messages:** split into chunks and reassembled in any order.
- **Delivery confirmation:** the receiver chirps back a receipt listing the chunks that arrived, and the sender automatically re-sends only the missing ones. A re-sent chunk is **combined** with the damaged copy, so two unreadable copies often add up to a readable one.
- **Compression:** a built-in Huffman code with ~520 common English words as single symbols shrinks a typical sentence to 40–60% of its size.
- **Encryption, two ways:** a shared passphrase (AES-GCM, key from PBKDF2), or **pairing**: two devices create a private key over sound (elliptic-curve Diffie–Hellman), with no passphrase needed. Anyone nearby can *hear* a message, but only the intended reader can *read* it.
- **Security extras:** replay detection (timestamps inside the encryption), length hiding (padding), and a passphrase-strength meter with a rough time-to-crack estimate.
- **Demo tab:** a simulated room with a noise slider, running the real decoder, for when you only have one device.
- **Installable**, with a QR code for opening the page on your phone.
- **Never shows a wrong message:** a 24-bit checksum over every frame means anything that can't be verified is reported as lost.
- **Range test:** sends 20 known messages and reports the success rate, signal quality and bits repaired. The results copy as a Markdown table.
- **Pause / resume / stop** while sending, clickable links in received text, and a live spectrogram.

## How it works

```
 text → Huffman → (AES-GCM) → chunks → [header | data + CRC] → LDPC → tones/phases → 🔊
 🎙 → high-pass → chirp matched filter → soft tone/phase detectors ⇄ LDPC decoder → CRC → reassemble → decrypt → text
                                                    ↑ earlier copies of the same chunk        ↳ receipt 🔊 (which chunks arrived)
```

### 1. Finding a message: chirp + matched filter
Every frame starts with a linear chirp, $s(t) = \sin\!\big(2\pi(f_0 t + \tfrac{k}{2}t^2)\big)$. The receiver computes the **normalised cross-correlation** of the microphone signal with it, using the FFT:
$$c[n] = \frac{\sum_k s[k]\,x[n+k]}{\lVert s\rVert\,\lVert x[n\,..\,n+L)\rVert} \in [-1,1]$$
This doesn't depend on volume. A chirp's sharp autocorrelation pins down the start of the frame to well under a millisecond, and noise, speech and music essentially never cross the 0.2 threshold (0 false alarms in a simulated minute of each).

The energy $\lVert x\rVert$ only counts sound inside the chirp's own band, so noise elsewhere can't hide it. That matters for Robust and Party: in v2.9 the chirp itself was missed in distant rooms and under loud voices. A weak match also waits for a moment before it's accepted, because half of a Turbo chirp looks faintly like a Robust one.

### 2a. Fast / Robust / Quiet: multi-band FSK with frequency hopping
Each 50 ms symbol plays one tone in each of 4 bands. Each band has 16 possible pitches, so it carries 4 bits. Tones a multiple of $1/T$ apart are **orthogonal** over a tone of length $T$: $\int_0^T \sin(2\pi f_1 t)\sin(2\pi f_2 t)\,dt \approx 0$, so each detector ignores its neighbours. The **Goertzel algorithm** measures each candidate pitch in $O(N)$. The detector's window has exactly the shape of the tone that was sent, which makes it a matched filter.

Rooms keep a tone ringing for hundreds of milliseconds, so even and odd symbols use two **interleaved** pitch sets. The echo of one symbol is then orthogonal to every detector of the next. 
### 2b. Turbo: differential QPSK on OFDM
Turbo plays **32 tones at once**, spaced exactly $1/T$ apart ($T$ = 40 ms, 25 Hz spacing). The data is in how each tone's **phase** changes from one symbol to the next: $0, \tfrac{\pi}{2}, \pi, \tfrac{3\pi}{2}$, Gray-coded, 2 bits per tone. The receiver takes each tone's complex amplitude $X_k^{(s)}$ (a single-bin DFT) and looks at how it turned from $X_k^{(s-1)}$ to $X_k^{(s)}$. Because it's *differential*, the receiver never needs the absolute phase, which the speaker, the air and the room all scramble. Each symbol is preceded by a 10 ms **cyclic prefix** (a copy of its own tail) that absorbs short echoes and timing error.

**Ultra** uses the same method over 4× the bandwidth: 128 tones from 1.8 to 5 kHz, a range ordinary phone speakers and laptop mics handle well. I simulated three designs: 96 tones at 25 Hz spacing, 64 tones with shorter 20 ms symbols, and 128 tones at 25 Hz. The 64-tone design was 8% faster but failed at low SNR, so Ultra uses 128 tones. That's ~2.7× Turbo's speed on a 120-character message. The next steps would be 8-phase encoding (+50% per tone, at the cost of a cleaner signal) and a shorter sync chirp, since fixed overhead dominates short messages.

The catch, and the reason several modes exist: Turbo spreads its power across 32 tones and needs to resolve 90° phase steps, so it needs roughly **9 dB more signal** than Fast. That's the classic power-vs-bandwidth efficiency trade-off.

### 3. Error correction: soft decisions and LDPC
Up to v2.9 the receiver picked the loudest tone or nearest phase, and Reed–Solomon repaired the wrong ones. That throws away something useful: *how sure* it was. Now nothing is decided until the end. For every bit the receiver works out a log-likelihood ratio, $L = \ln\frac{P(0)}{P(1)}$, and an **LDPC code** (a low-density parity-check code, the family used in Wi-Fi and 5G) finds the message that fits all the evidence. The message is no longer in the air than before: ~23% of the bits are still parity, and space that v2.9 left empty in the last symbol now holds extra parity.

- **The code** is built on the fly for any length, with the parity bits chained into an accumulator so that encoding is one pass. Both ends grow the same random graph from the same seed.
- **The decoder** is belief propagation. Each parity check tells each of its bits what the others imply, $L = 2\tanh^{-1}\prod_j \tanh(L_j/2)$, and each bit adds up what it hears.
- **Iterative demapping.** A Fast tone carries 4 bits. Once the decoder is fairly sure of three, only two pitches are left to compare for the fourth. So the decoder and the tone detectors pass their beliefs back and forth.
- **Soft FSK.** Each pitch gets a likelihood from the Bessel function $I_0$ (tone of unknown phase in noise). Its expected noise is the pitch's own background, times how noisy that moment is, plus the echo still ringing from tones played there before.
- **Soft DPSK.** Comparing each symbol only with the one before wastes signal, because "the one before" is noisy too. Turbo and Ultra instead track each carrier's phase over the *whole* frame as a hidden Markov model (32 possible phases, solved with the forward–backward algorithm). The decoded header doubles as pilot tones, which also measure any clock difference between the devices.

**Never a wrong message.** A soft decoder always finds *some* plausible message, so the checksum matters more. It grew from 16 to 24 bits: a damaged message slips through about once in 17 million.

### 3b. Combining re-sent chunks
When a chunk fails, the receiver keeps its soft information. The re-send uses a **different set of parity bits** for the same data, and both copies are decoded together as one bigger code, with twice the energy and twice the parity. In Turbo at −7 dB, one copy almost never gets through, and two together almost always do. The forum benefits as well, since every post is sent twice.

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

### 5. Busy rooms, hums and echo: what worked and what didn't
Simulated conditions, 40 messages per point:

| Condition | v2.9 | v3.0 |
|---|---|---|
| Fast, voices 12 dB louder than the signal | 63% | 80% |
| Party, voices 24 dB louder | 20% | 100% |
| Fast, two loud hums, SNR −4 dB | 0% | 100% |
| Fast, strong echo (direct-to-reverb −6 dB) | 0% | 98% |
| Robust, extreme echo (−12 dB) | 43% | 100% |
| Fast across a room (RT60 0.5 s, direct-to-reverb 2 dB): SNR for 90% | −2.6 dB | −11.3 dB |
| Ultra, clocks 300 ppm apart: SNR for 90% | above 13 dB (30% there) | +0.6 dB |
| Turbo, distant echoey room (direct-to-reverb 2 dB) | 0% | 3–5%: **still fails**, use Fast or Robust |

- **Flagging loud bursts as erasures (dropped).** In v2.9 this made things worse (69% → 56%): talking covers ~40% of symbols, and most flagged bytes were fine. Soft decisions do it properly: a noisy moment counts for *less* instead of being thrown away.
- **Assuming a steady signal (nearly dropped).** The first soft decoder was excellent in plain noise but made Robust *worse* than v2.9 in heavy echo (90% → 43%). It took ringing from earlier tones for strong evidence. Modelling the ring, and allowing for pitches that the room cancels out, fixed it.
- **A more careful LDPC graph (dropped).** Avoiding longer loops as well as the shortest ones was 10× slower to build and no better.

### 6. Auto mode: link adaptation
A small version of what Wi-Fi does. With delivery receipts on, after two clean first-try deliveries the sender steps up a mode (Robust → Fast → Turbo), and as soon as chunks go missing it steps down.

### 7. The forum: broadcast without receipts
With many listeners, receipts would collide, so forum posts are sent **twice**, a second apart, and duplicates are dropped by message ID. Before posting, a device waits for ~1.5 s of quiet plus a random back-off ("listen before talk", as in early radio networks), so posts rarely talk over each other.

### 8. Receipts: selective-repeat ARQ
Messages are split into chunks, numbered in the header. The receiver replies with a bitmap of the chunks it holds, either when the last chunk arrives or when it *should* have arrived (it knows the chunk count from any header). The sender re-sends only the gaps, for up to 4 rounds, each with new parity (see 3b). In a unit test with 25% of chunks lost and 15% of receipts lost, ≥95% of messages were delivered, in under 2.5 rounds on average.

## Benchmarks

![Success vs noise for each mode compared with v2.9, success vs echo, one copy vs two combined, and efficiency vs the Shannon limit](docs/benchmark.svg)

40 messages per point (20 for combining), 2,600 in all, with 0 wrong messages accepted. The v2.9 figures come from the same simulator and noise. With 40 trials, treat each threshold as good to about ±0.3 dB.

`src/channel.js` simulates the path from speaker to microphone:
- **Room:** a synthetic impulse response with set RT60 and direct-to-reverb ratio, applied by FFT convolution
- **Noise:** white noise, plus speech-like babble
- **Hardware and clocks:** treble loss, clipping, 44.1-vs-48 kHz sample rates and clock drift

**Against the Shannon limit.** The capacity of a channel of bandwidth $B$ at signal-to-noise ratio SNR is $C = B\log_2(1+\text{SNR})$; no scheme can do better. At the SNR where each mode still delivers 90% of messages, AirGap reaches **9–15% of that limit**. Most of the remaining gap is overhead that keeps it simple and robust: a sync chirp and header on every frame, guard time against echo, and FSK tones that leave most of their band empty.

The whole browser pipeline (microphone → AudioWorklet → Web Worker → decoder → reassembly → decryption → receipts) was tested end to end in headless Chrome, with a fake microphone playing simulated room recordings. That included a chunk deliberately cut out: the receipt reported it missing and the re-sent copy completed the message. Two damaged copies combining, passphrases, photos, the forum, pairing, the range test, Auto mode and pause/resume/stop were checked the same way.

## Real-world results
*Run **Range test** at a few distances and paste the copied table here.*

| Setup | Mode | Received | Mean SNR (dB) | Bits repaired / msg |
|---|---|---|---|---|
| | | | | |

## Honest limitations
- Pairing is one pair of devices at a time, and the key lasts only until the page is closed.
- The forum has no identity checks: anyone can post under any nickname. The group passphrase controls who can *read* posts, not who wrote them.
- v3.0 can't talk to v2.9 or older: the sound format changed, so both devices need the current page. (Old versions reject the new format cleanly.)
- The benchmarks are **simulations**. Real speakers and microphones vary, especially for Quiet (17.6–19.8 kHz) and Turbo/Ultra (sensitive to echo).
- It's half-duplex and one conversation at a time. Receipts need both devices' microphones.
- Data-over-sound isn't new (e.g. the open-source ggwave library, and Chirp). This is my own implementation, built to learn and demonstrate the signal processing, coding theory and networking.

## Project layout
```
index.html, style.css      UI (no framework, no build step)
src/app.js                 send/receive UI, pause/resume, receipts, range test, forum, spectrogram
src/demo.js, demo-worker.js  the Demo tab (simulated room + the real decoder)
src/share.js, qr.js        "Open on your phone" QR code (own encoder), install button
src/modem.js               frames, modulation, combining copies, streaming Receiver
src/demap.js               soft demodulation of FSK and DPSK-OFDM
src/ldpc.js                LDPC codes: construction, encoder, belief-propagation decoder
src/message.js             Huffman, AES-GCM, chunking, reassembly, receipts, delivery (ARQ)
src/dsp.js                 FFT, Goertzel, chirp finder, checksums, high-pass
src/profiles.js            the six modes
src/channel.js             simulated room for the demo, tests and benchmarks
src/capture-worklet.js     AudioWorklet (raw microphone samples)
src/rx-worker.js           Web Worker (decoding off the main thread)
sw.js                      service worker (offline)
manifest.webmanifest, icons/  installing as an app
bench/                     benchmark + chart
tests/                     unit and simulated end-to-end tests (node --test)
```

## Run it locally
```bash
python3 -m http.server 8000     # http://localhost:8000 (the microphone needs localhost or HTTPS)
npm test                        # Node 20+, no dependencies
npm run bench                   # regenerate docs/benchmark.json and .svg (~7 min on 2 cores)
```

## Built with AI assistance
I built this with Claude Code. I directed the design (chirp sync, MFSK with frequency hopping, DQPSK-OFDM, soft-decision LDPC, Huffman, AES-GCM, selective-repeat receipts), reviewed the results, and test it on my own phone and laptop.

## Photos 📷

Pick a photo on the Send tab, then choose a quality. Each option is labelled with how long it takes in the current mode:

| Quality | Budget | Typical result | Ultra | Fast |
|---|---|---|---|---|
| Small | 1.2 KB | 93×62 | ~5 s | ~55 s |
| Standard | 2.4 KB | 192×128 | ~9 s | ~2 min |
| High | 6 KB | 320×213 | ~24 s | ~4.5 min |
| Best | 12 KB | 451×300 | ~47 s | ~9 min |

The app tries the largest size first and lowers the quality step by step (0.85 down to 0.35) before it shrinks the picture, because a bigger image at moderate quality looks better than a tiny sharp one. It encodes WebP where the browser can, because WebP looks clearly better than JPEG at these sizes. Browsers that can't encode WebP fall back to JPEG. The receiver tells the two formats apart from the file's first bytes. Photos are sent like text: chunked, repaired, re-sent if pieces are lost, and optionally encrypted.

## Chunk size per mode

Every chunk pays a fixed cost: a sync chirp and a 12-byte protected header. In fast modes that cost dominates, so each mode gets its own chunk size: Robust/Quiet 48 B, Fast/Party 64 B, Turbo 128 B, Ultra 240 B (180 B before v3.0; Reed–Solomon's 255-byte codewords no longer set the limit). Slow modes keep small chunks so that a lost chunk is cheap to re-send.

| 2.4 KB in… | 64-byte chunks | per-mode chunks |
|---|---|---|
| Turbo | 43 s | 32 s |
| Ultra | 22 s | 9.4 s |
