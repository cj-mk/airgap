// Service worker: caches the app so it works with no internet connection after the first visit.
const CACHE = "airgap-v2";
const FILES = ["./", "index.html", "style.css", "src/app.js", "src/modem.js", "src/rs.js", "src/dsp.js", "src/profiles.js", "src/message.js", "src/wav.js", "src/rx-worker.js", "src/capture-worklet.js"];
self.addEventListener("install", e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener("activate", e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener("fetch", e => e.respondWith(caches.match(e.request).then(r => r || fetch(e.request))));
