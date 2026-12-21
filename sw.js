// Service worker: makes the app work with no internet connection after the first visit.
// Network-first: when online you always get the latest version; the cache is the offline fallback.
const CACHE = "airgap-v12";
const FILES = [
  "./", "index.html", "style.css", "manifest.webmanifest",
  "icons/icon.svg", "icons/icon-192.png", "icons/icon-512.png", "icons/maskable-512.png", "icons/apple-touch-icon.png",
  "src/app.js", "src/modem.js", "src/demap.js", "src/ldpc.js", "src/dsp.js", "src/profiles.js", "src/message.js", "src/channel.js",
  "src/wav.js", "src/rx-worker.js", "src/capture-worklet.js", "src/demo.js", "src/demo-worker.js", "src/qr.js", "src/share.js",
];
// Files are saved one by one: if one is missing, say so but keep the rest (addAll would drop everything).
// "reload" / "no-cache" go past the browser's own cache, so old and new files never get mixed.
const save = async () => {
  const cache = await caches.open(CACHE);
  await Promise.all(FILES.map(f => cache.add(new Request(f, { cache: "reload" })).catch(e => console.warn(`AirGap: couldn't save ${f} for offline use`, e))));
};
self.addEventListener("install", e => e.waitUntil(save().then(() => self.skipWaiting())));
self.addEventListener("activate", e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET" || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(
    fetch(e.request, { cache: "no-cache" })
      .then(res => {
        if (res.ok) {
          const copy = res.clone();
          e.waitUntil(caches.open(CACHE).then(c => c.put(e.request, copy)));
        }
        return res;
      })
      .catch(async () => (await caches.match(e.request, { ignoreSearch: true })) ?? Response.error()),
  );
});
