/* global self, caches, fetch, URL, Response */
/**
 * ST Turbo Lite — Lightweight Service Worker
 * Strategy: Cooldown-gated Stale-While-Revalidate ONLY for same-origin static assets
 * (.js, .css, .woff2, .svg, images), /locales/*.json, /scripts/extensions/*.(html|json),
 * and GET /thumbnail avatar requests.
 *
 * Stores untouched networkResponse.clone() directly in CacheStorage so Chromium preserves
 * response.url and V8 bytecode code cache (side_data) across page loads.
 * Cooldown timestamps are persisted in a separate metadata cache so they never strip V8 code cache.
 *
 * Strictly bypasses ALL /api/* requests and ALL non-GET requests directly to network.
 */

const CACHE_NAME = 'st-turbo-lite-static-v1';
const META_CACHE_NAME = 'st-turbo-lite-meta-v1';
const META_CACHE_KEY = '/__st_turbo_cooldown_v1__';
const STATIC_ASSET_EXT_RE = /\.(?:js|mjs|css|woff2?|ttf|otf|eot|svg|png|jpe?g|webp|gif|avif|ico)$/i;
const IMMUTABLE_ASSET_EXT_RE = /\.(?:woff2?|ttf|otf|eot|svg|png|jpe?g|webp|gif|avif|ico)$/i;
const LOCALE_JSON_RE = /^\/locales\/[^/]+\.json$/i;
const EXTENSION_TEMPLATE_RE = /^\/scripts\/extensions\/.+\.(?:html|json)$/i;

const COOLDOWN_APP_CODE_MS = 10 * 60 * 1000; // 10 minutes for .js / .css / extension templates
const COOLDOWN_VERSION_MS = 60 * 60 * 1000; // 1 hour for /version & /manifest.json
const COOLDOWN_VENDOR_LIB_MS = 12 * 60 * 60 * 1000; // 12 hours for /lib/* and /locales/*.json
const COOLDOWN_IMMUTABLE_MS = 24 * 60 * 60 * 1000; // 24 hours for fonts, icons, thumbnails

let openCachePromise = null;
let cooldownMapPromise = null;
let saveTimer = null;

function getStaticCache() {
  if (!openCachePromise) {
    openCachePromise = caches.open(CACHE_NAME).catch((err) => {
      openCachePromise = null;
      throw err;
    });
  }
  return openCachePromise;
}

function getCooldownMap() {
  if (!cooldownMapPromise) {
    cooldownMapPromise = (async () => {
      const map = new Map();
      try {
        const metaCache = await caches.open(META_CACHE_NAME);
        const res = await metaCache.match(META_CACHE_KEY);
        if (res) {
          const data = await res.json();
          if (data && typeof data === 'object') {
            for (const [k, v] of Object.entries(data)) {
              if (typeof v === 'number' && Number.isFinite(v)) {
                map.set(k, v);
              }
            }
          }
        }
      } catch {
        // Ignore meta cache read failures
      }
      return map;
    })();
  }
  return cooldownMapPromise;
}

function scheduleMetaPersist() {
  if (saveTimer) {
    return;
  }
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    try {
      const map = await getCooldownMap();
      const metaCache = await caches.open(META_CACHE_NAME);
      const payload = JSON.stringify(Object.fromEntries(map.entries()));
      if (typeof Response === 'function') {
        await metaCache.put(
          META_CACHE_KEY,
          new Response(payload, { headers: { 'Content-Type': 'application/json' } })
        );
      }
    } catch {
      // Ignore meta cache write errors
    }
  }, 400);
}

async function recordValidated(requestUrl) {
  try {
    const map = await getCooldownMap();
    map.set(requestUrl, Date.now());
    scheduleMetaPersist();
  } catch {
    // Ignore
  }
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

  // SillyTavern /version (spawns git subprocess) & root PWA manifest
  if (pathname === '/version' || pathname === '/manifest.json') {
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
  if (pathname === '/version' || pathname === '/manifest.json') {
    return COOLDOWN_VERSION_MS;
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

async function isWithinCooldown(requestUrl, pathname, nowMs = Date.now()) {
  const map = await getCooldownMap();
  const cachedAt = map.get(requestUrl);
  if (!cachedAt || !Number.isFinite(cachedAt) || cachedAt <= 0) {
    return false;
  }
  return nowMs - cachedAt < getRevalidateCooldownMs(pathname);
}

async function staleWhileRevalidate(request, event, pathname) {
  const cache = await getStaticCache();
  const cached = await cache.match(request);

  if (cached && (await isWithinCooldown(request.url, pathname))) {
    return cached;
  }

  const revalidatePromise = fetch(request)
    .then(async (networkResponse) => {
      if (networkResponse && networkResponse.ok && networkResponse.type === 'basic') {
        await cache.put(request, networkResponse.clone());
        await recordValidated(request.url);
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
          .filter(
            (key) =>
              key.startsWith('st-turbo-lite-') && key !== CACHE_NAME && key !== META_CACHE_NAME
          )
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
    cooldownMapPromise = Promise.resolve(new Map());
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
