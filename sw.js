const CACHE_PREFIX = 'sekai-music-db-pwa-';
const CACHE_NAME = `${CACHE_PREFIX}v10`;
const APP_SHELL = [
  './',
  './index.html',
  './css/redesign.css',
  './js/app-core.js',
  './js/recommendations.js',
  './js/playback-engine.js',
  './js/lyrics.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png'
];
// Required for a working install; the icons are optional (one missing icon
// must not fail the whole install the way cache.addAll used to).
const REQUIRED_SHELL = new Set([
  './',
  './index.html',
  './css/redesign.css',
  './js/app-core.js',
  './js/recommendations.js',
  './js/playback-engine.js',
  './js/lyrics.js',
  './manifest.json'
]);
const NAVIGATION_TIMEOUT_MS = 3500;

function shellCacheKey(path) {
  return new URL(path, self.registration.scope).href;
}

const SHELL_CACHE_KEYS = new Map(
  APP_SHELL.map((path) => [shellCacheKey(path), shellCacheKey(path === './' ? './index.html' : path)])
);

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
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

async function fetchWithTimeout(request, timeoutMs) {
  if (typeof AbortController === 'undefined') return fetch(request);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(request, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Cross-origin DB JSON, audio and images are deliberately not handled:
  // intercepting media can break Range/CORS behavior, and playback must not
  // depend on the service worker.
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      const indexKey = shellCacheKey('./index.html');
      try {
        const response = await fetchWithTimeout(request, NAVIGATION_TIMEOUT_MS);
        if (response && response.ok) {
          const cache = await caches.open(CACHE_NAME);
          await cache.put(indexKey, response.clone());
        }
        return response;
      } catch (e) {
        const cached = await caches.match(indexKey);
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

  // Only the known same-origin app shell is cached. Other same-origin URLs
  // go straight to the network so the cache cannot grow without bound.
  const normalizedUrl = new URL(url.href);
  normalizedUrl.search = '';
  normalizedUrl.hash = '';
  const cacheKey = SHELL_CACHE_KEYS.get(normalizedUrl.href);
  if (!cacheKey) return;

  // Stale-while-revalidate for the static shell.
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(cacheKey);
    const networkUpdate = (async () => {
      const response = await fetch(request);
      if (response && response.ok) {
        await cache.put(cacheKey, response.clone());
      }
      return response;
    })();

    if (cached) {
      event.waitUntil(networkUpdate.catch(() => {}));
      return cached;
    }
    return networkUpdate;
  })());
});
