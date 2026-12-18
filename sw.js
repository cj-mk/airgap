// Service worker: makes the app work with no internet connection after the first visit.
// Network-first: when online you always get the latest version; the cache is the offline fallback.
const CACHE = "airgap-v11";
const FILES = ["./", "index.html", "style.css", "src/app.js", "src/modem.js", "src/rs.js", "src/dsp.js", "src/profiles.js", "src/message.js", "src/wav.js", "src/rx-worker.js", "src/capture-worklet.js"];
self.addEventListener("install", e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener("activate", e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  e.respondWith(
    fetch(e.request)
      .then(res => {
        if (res.ok && new URL(e.request.url).origin === location.origin) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true })),
  );
});
