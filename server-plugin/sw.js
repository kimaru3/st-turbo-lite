/* global self, caches, fetch, URL, Headers, Response */
/**
 * ST Turbo Lite — Lightweight Service Worker
 * Strategy: Cooldown-gated Stale-While-Revalidate ONLY for same-origin static assets
 * (.js, .css, .woff2, .svg, images), /locales/*.json, /scripts/extensions/*.(html|json),
 * and GET /thumbnail avatar requests.
 *
 * Inside the cooldown window, cached assets return immediately with ZERO background
 * network requests so Termux / single-process Node.js and Chrome's 6 HTTP/1.1 sockets
 * stay 100% free for /api/settings/*, /api/characters/*, and /api/chats/*.
 *
 * Strictly bypasses ALL /api/* requests and ALL non-GET requests directly to network.
 */

const CACHE_NAME = 'st-turbo-lite-static-v1';
const CACHED_AT_HEADER = 'X-ST-Turbo-Cached-At';
const STATIC_ASSET_EXT_RE = /\.(?:js|mjs|css|woff2?|ttf|otf|eot|svg|png|jpe?g|webp|gif|avif|ico)$/i;
const IMMUTABLE_ASSET_EXT_RE = /\.(?:woff2?|ttf|otf|eot|svg|png|jpe?g|webp|gif|avif|ico)$/i;
const LOCALE_JSON_RE = /^\/locales\/[^/]+\.json$/i;
const EXTENSION_TEMPLATE_RE = /^\/scripts\/extensions\/.+\.(?:html|json)$/i;

const COOLDOWN_APP_CODE_MS = 10 * 60 * 1000; // 10 minutes for .js / .css / extension templates
const COOLDOWN_VENDOR_LIB_MS = 12 * 60 * 60 * 1000; // 12 hours for /lib/* and /locales/*.json
const COOLDOWN_IMMUTABLE_MS = 24 * 60 * 60 * 1000; // 24 hours for fonts, icons, thumbnails

let openCachePromise = null;

function getStaticCache() {
  if (!openCachePromise) {
    openCachePromise = caches.open(CACHE_NAME).catch((err) => {
      openCachePromise = null;
      throw err;
    });
  }
  return openCachePromise;
}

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

  // Static localization JSON & extension HTML/manifest templates
  if (LOCALE_JSON_RE.test(pathname) || EXTENSION_TEMPLATE_RE.test(pathname)) {
    return true;
  }

  // Static JS, CSS, fonts, icons, and images
  return STATIC_ASSET_EXT_RE.test(pathname);
}

function getRevalidateCooldownMs(pathname) {
  if (!pathname || typeof pathname !== 'string') {
    return COOLDOWN_APP_CODE_MS;
  }
  if (pathname === '/thumbnail' || IMMUTABLE_ASSET_EXT_RE.test(pathname)) {
    return COOLDOWN_IMMUTABLE_MS;
  }
  if (pathname.startsWith('/lib/') || LOCALE_JSON_RE.test(pathname)) {
    return COOLDOWN_VENDOR_LIB_MS;
  }
  return COOLDOWN_APP_CODE_MS;
}

function parseInterceptablePath(requestUrl, method, selfOrigin) {
  if (method !== 'GET') {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(requestUrl, selfOrigin);
  } catch {
    return null;
  }

  if (parsed.origin !== selfOrigin) {
    return null;
  }

  return isCacheableStaticPath(parsed.pathname) ? parsed.pathname : null;
}

async function storeWithTimestamp(cache, request, networkResponse) {
  const cloned = networkResponse.clone();
  if (typeof Headers === 'function' && typeof Response === 'function' && cloned.headers) {
    try {
      const headers = new Headers(cloned.headers);
      headers.set(CACHED_AT_HEADER, String(Date.now()));
      const taggedResponse = new Response(cloned.body, {
        status: cloned.status,
        statusText: cloned.statusText,
        headers,
      });
      await cache.put(request, taggedResponse);
      return;
    } catch {
      // Fallback to direct clone if Response wrapping is unsupported
    }
  }
  await cache.put(request, cloned);
}

function isWithinCooldown(cachedResponse, pathname, nowMs = Date.now()) {
  const rawTs = cachedResponse?.headers?.get?.(CACHED_AT_HEADER);
  if (!rawTs) {
    return false;
  }
  const cachedAt = Number(rawTs);
  if (!Number.isFinite(cachedAt) || cachedAt <= 0) {
    return false;
  }
  return nowMs - cachedAt < getRevalidateCooldownMs(pathname);
}

async function staleWhileRevalidate(request, event, pathname) {
  const cache = await getStaticCache();
  const cached = await cache.match(request);

  if (cached && isWithinCooldown(cached, pathname)) {
    return cached;
  }

  const revalidatePromise = fetch(request)
    .then(async (networkResponse) => {
      if (networkResponse && networkResponse.ok && networkResponse.type === 'basic') {
        await storeWithTimestamp(cache, request, networkResponse);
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

  const pathname = parseInterceptablePath(req.url, req.method, self.location.origin);
  if (!pathname) {
    return;
  }

  event.respondWith(staleWhileRevalidate(req, event, pathname));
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
