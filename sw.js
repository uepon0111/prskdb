const CACHE_NAME = 'sekai-music-db-pwa-v2';
const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png'
];
// Required for a working install; the icons are optional (one missing icon
// must not fail the whole install the way cache.addAll used to).
const REQUIRED_SHELL = new Set(['./', './index.html', './manifest.json']);

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const results = await Promise.allSettled(
      APP_SHELL.map((url) => cache.add(url))
    );
    const failedRequired = APP_SHELL.filter(
      (url, i) => REQUIRED_SHELL.has(url) && results[i].status === 'rejected'
    );
    if (failedRequired.length > 0) {
      throw new Error(`Service worker install failed for required files: ${failedRequired.join(', ')}`);
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response && response.ok) {
          const cache = await caches.open(CACHE_NAME);
          cache.put(request, response.clone());
        }
        return response;
      } catch (e) {
        const cached = await caches.match('./index.html');
        if (cached) return cached;
        // Never respondWith(undefined): a real offline page as last resort.
        return new Response(
          '<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>オフライン</title></head>' +
          '<body><h1>オフラインです</h1><p>ネットワークに接続してから再度お試しください。</p></body></html>',
          { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        );
      }
    })());
    return;
  }

  // Same-origin static assets: cache-first, network fallback, and cache
  // successful network responses so the shell works offline.
  event.respondWith((async () => {
    const cached = await caches.match(request);
    if (cached) return cached;
    const response = await fetch(request);
    if (response && response.ok) {
      const cache = await caches.open(CACHE_NAME);
      cache.put(request, response.clone());
    }
    return response;
  })());
});
