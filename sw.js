const CACHE_PREFIX = 'sekai-music-db-pwa-';
// Bump this version together with the ?v= asset URLs in index.html.
// Versioned asset URLs plus the network-first shell fetch below keep
// index.html and its CSS/JS from different releases from being mixed
// (which rendered the new markup with the previous release's CSS).
const CACHE_NAME = `${CACHE_PREFIX}v18`;
const APP_SHELL = [
  './',
  './index.html',
  './css/redesign.css?v=18',
  './js/app-core.js?v=18',
  './js/recommendations.js?v=18',
  './js/playback-engine.js?v=18',
  './js/lyrics.js?v=18',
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
  './css/redesign.css?v=18',
  './js/app-core.js?v=18',
  './js/recommendations.js?v=18',
  './js/playback-engine.js?v=18',
  './js/lyrics.js?v=18',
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
    // cache:'reload' bypasses the HTTP cache: cache.add() could otherwise
    // store the previous release's CSS/JS (GitHub Pages serves them with a
    // max-age) into the new cache, mixing releases on the next load.
    const results = await Promise.allSettled(
      APP_SHELL.map(async (url) => {
        const response = await fetch(url, { cache: 'reload' });
        if (!response || !response.ok) {
          throw new Error(`Failed to fetch ${url}: ${response && response.status}`);
        }
        await cache.put(url, response);
      })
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

async function fetchWithTimeout(request, timeoutMs, options) {
  if (typeof AbortController === 'undefined') return fetch(request, options);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(request, { ...(options || {}), signal: controller.signal });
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
          // A cache write failure (quota etc.) must not discard a
          // successful network response.
          await cache.put(indexKey, response.clone()).catch(() => {});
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
  // Match the exact URL including its ?v= version: stripping the query
  // would serve the previous release's file for a versioned request.
  const normalizedUrl = new URL(url.href);
  normalizedUrl.hash = '';
  const cacheKey = SHELL_CACHE_KEYS.get(normalizedUrl.href);
  if (!cacheKey) return;

  // Versioned assets (?v=N) are immutable for that version: the
  // network-first navigation above always brings the index.html that
  // references the current version, and a newer version's URL simply
  // does not match this worker's shell keys, so it goes to the network
  // until the new worker installs. Serving them cache-first therefore
  // cannot mix releases, and skips revalidating every CSS/JS file on
  // every load. Unversioned shell files (manifest, icons) stay
  // network-first with revalidation, falling back to the cache when
  // offline or slow.
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    if (cacheKey.includes('?v=')) {
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
    }
    try {
      const response = await fetchWithTimeout(request, NAVIGATION_TIMEOUT_MS, { cache: 'no-cache' });
      if (response && response.ok) {
        await cache.put(cacheKey, response.clone()).catch(() => {});
        return response;
      }
      throw new Error(`Shell fetch failed: ${response && response.status}`);
    } catch (e) {
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
      throw e;
    }
  })());
});
