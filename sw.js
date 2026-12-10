// Offline cache – aplikácia funguje aj bez internetu po prvom otvorení.
const VERSION = 'skener-v1';
const ASSETS = [
  './', 'index.html', 'css/app.css',
  'js/app.js', 'js/scan.js', 'js/db.js', 'js/export.js',
  'vendor/opencv.js', 'vendor/pdf-lib.min.js',
  'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  // aplikačné súbory: najprv sieť (aby sa prejavili aktualizácie), pri výpadku cache;
  // veľké knižnice: najprv cache
  const heavy = url.pathname.includes('/vendor/');
  if (heavy) {
    e.respondWith(caches.match(e.request).then((r) => r || fetch(e.request)));
    return;
  }
  e.respondWith(
    fetch(e.request)
      .then((resp) => {
        if (resp.ok) { const copy = resp.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); }
        return resp;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true })),
  );
});
