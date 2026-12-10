/* global self, caches, fetch, URL */
/**
 * ST Turbo Lite — Lightweight Service Worker
 * Strategy: Stale-While-Revalidate ONLY for same-origin static assets
 * (.js, .css, .woff2, .svg, images) and GET /thumbnail avatar requests.
 *
 * Strictly bypasses ALL /api/* requests and ALL non-GET requests directly to network.
 */

const CACHE_NAME = 'st-turbo-lite-static-v1';
const STATIC_ASSET_EXT_RE = /\.(?:js|mjs|css|woff2?|ttf|otf|eot|svg|png|jpe?g|webp|gif|avif|ico)$/i;

function isCacheableStaticPath(pathname) {
  if (!pathname || typeof pathname !== 'string') {
    return false;
  }

  // Strictly never cache or intercept any /api/ route
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    return false;
  }

  // Avatar & character thumbnail GET endpoint in SillyTavern
  if (pathname === '/thumbnail') {
    return true;
  }

  // Static JS, CSS, fonts, icons, and images
  return STATIC_ASSET_EXT_RE.test(pathname);
}

function shouldInterceptRequest(requestUrl, method, selfOrigin) {
  if (method !== 'GET') {
    return false;
  }

  let parsed;
  try {
    parsed = new URL(requestUrl, selfOrigin);
  } catch {
    return false;
  }

  if (parsed.origin !== selfOrigin) {
    return false;
  }

  return isCacheableStaticPath(parsed.pathname);
}

async function staleWhileRevalidate(request, event) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);

  const revalidatePromise = fetch(request)
    .then((networkResponse) => {
      if (networkResponse && networkResponse.ok && networkResponse.type === 'basic') {
        return cache.put(request, networkResponse.clone()).then(() => networkResponse);
      }
      return networkResponse;
    })
    .catch(() => null);

  if (cached) {
    if (event && typeof event.waitUntil === 'function') {
      event.waitUntil(revalidatePromise);
    }
    return cached;
  }

  const fresh = await revalidatePromise;
  if (fresh) {
    return fresh;
  }

  return fetch(request);
}

self.addEventListener('install', (event) => {
  if (typeof self.skipWaiting === 'function') {
    event.waitUntil(self.skipWaiting());
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith('st-turbo-lite-') && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      );
      if (self.clients && typeof self.clients.claim === 'function') {
        await self.clients.claim();
      }
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (!req) {
    return;
  }

  if (!shouldInterceptRequest(req.url, req.method, self.location.origin)) {
    return;
  }

  event.respondWith(staleWhileRevalidate(req, event));
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') {
    return;
  }

  if (data.type === 'SKIP_WAITING' && typeof self.skipWaiting === 'function') {
    self.skipWaiting();
    return;
  }

  if (data.type === 'CLEAR_CACHE') {
    const clearTask = caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((key) => key.startsWith('st-turbo-lite-')).map((key) => caches.delete(key))
        )
      )
      .then(() => {
        if (event.ports && event.ports[0]) {
          event.ports[0].postMessage({ ok: true });
        }
      });

    if (typeof event.waitUntil === 'function') {
      event.waitUntil(clearTask);
    }
  }
});
