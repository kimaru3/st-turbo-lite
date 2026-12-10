/* global self, caches, fetch, URL, Response, Headers */
/**
 * ST Turbo Lite — Lightweight Service Worker
 * Strategy: Cooldown-gated Stale-While-Revalidate ONLY for same-origin static assets
 * (.js, .css, .woff2, .svg, audio, images), /locales/*.json, /scripts/extensions/*.(html|json),
 * and GET /thumbnail avatar requests.
 *
 * Stores untouched 200 OK networkResponse.clone() directly in CacheStorage so Chromium preserves
 * response.url and V8 bytecode code cache (side_data) across page loads.
 * Cooldown timestamps are persisted in a separate metadata cache so they never strip V8 code cache.
 * Supports single-byte Range requests (e.g. <audio preload> for /sounds/message.mp3) by caching
 * the canonical 200 OK asset and slicing 206 Partial Content locally without hitting network.
 *
 * Strictly bypasses ALL /api/* requests and ALL non-GET requests directly to network.
 */

const CACHE_NAME = 'st-turbo-lite-static-v1';
const META_CACHE_NAME = 'st-turbo-lite-meta-v1';
const META_CACHE_KEY = '/__st_turbo_cooldown_v1__';
const CONFIG_CACHE_KEY = '/__st_turbo_config_v1__';
const DISCOVER_PATH = '/api/extensions/discover';
const DISCOVER_DEDUP_TTL_MS = 5000;
const STATIC_ASSET_EXT_RE = /\.(?:js|mjs|css|woff2?|ttf|otf|eot|svg|png|jpe?g|webp|gif|avif|ico|mp3|wav|ogg|m4a|wasm)$/i;
const IMMUTABLE_ASSET_EXT_RE = /\.(?:woff2?|ttf|otf|eot|svg|png|jpe?g|webp|gif|avif|ico|mp3|wav|ogg|m4a|wasm)$/i;
const LOCALE_JSON_RE = /^\/locales\/[^/]+\.json$/i;
const EXTENSION_TEMPLATE_RE = /^\/scripts\/extensions\/.+\.(?:html|json)$/i;

const COOLDOWN_APP_CODE_MS = 10 * 60 * 1000; // 10 minutes for .js / .css / extension templates
const COOLDOWN_VERSION_MS = 60 * 60 * 1000; // 1 hour for /version & /manifest.json
const COOLDOWN_VENDOR_LIB_MS = 12 * 60 * 60 * 1000; // 12 hours for /lib/* and /locales/*.json
const COOLDOWN_IMMUTABLE_MS = 24 * 60 * 60 * 1000; // 24 hours for fonts, icons, thumbnails

let openCachePromise = null;
let cooldownMapPromise = null;
let configLoadedPromise = null;
let saveTimer = null;
let discoverInFlight = null;
let discoverMemo = null;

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

async function buildRangeResponse(fullResponse, rangeHeader) {
  const match = /^bytes=(\d+)-(\d*)$/i.exec(String(rangeHeader || '').trim());
  if (!match || !fullResponse || typeof fullResponse.arrayBuffer !== 'function') {
    return null;
  }

  const buffer = await fullResponse.arrayBuffer();
  const total = buffer.byteLength;
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;

  if (!Number.isFinite(start) || start >= total || end < start) {
    return new Response(null, {
      status: 416,
      statusText: 'Range Not Satisfiable',
      headers: { 'Content-Range': `bytes */${total}` },
    });
  }

  const chunk = buffer.slice(start, end + 1);
  const headers = new Headers();
  if (fullResponse.headers && typeof fullResponse.headers.get === 'function') {
    const ct = fullResponse.headers.get('Content-Type');
    const etag = fullResponse.headers.get('ETag');
    const lm = fullResponse.headers.get('Last-Modified');
    if (ct) headers.set('Content-Type', ct);
    if (etag) headers.set('ETag', etag);
    if (lm) headers.set('Last-Modified', lm);
  }
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
  headers.set('Content-Length', String(chunk.byteLength));

  return new Response(chunk, {
    status: 206,
    statusText: 'Partial Content',
    headers,
  });
}

async function fetchAndStoreFull(fetchTarget, cacheKey, cache, recordUrl) {
  return fetch(fetchTarget)
    .then(async (networkResponse) => {
      if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
        await cache.put(cacheKey, networkResponse.clone());
        await recordValidated(recordUrl);
      }
      return networkResponse;
    })
    .catch(() => null);
}

async function staleWhileRevalidate(request, event, pathname) {
  const cache = await getStaticCache();
  const rangeHeader =
    request.headers && typeof request.headers.get === 'function'
      ? request.headers.get('range')
      : null;

  if (rangeHeader) {
    const singleRangeMatch = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
    if (!singleRangeMatch) {
      return fetch(request);
    }

    const cachedFull = await cache.match(request.url);
    if (cachedFull) {
      if (!(await isWithinCooldown(request.url, pathname))) {
        const bgFetch = fetchAndStoreFull(request.url, request.url, cache, request.url);
        if (event && typeof event.waitUntil === 'function') {
          event.waitUntil(bgFetch);
        }
      }
      const ranged = await buildRangeResponse(cachedFull.clone(), rangeHeader);
      if (ranged) {
        return ranged;
      }
    }

    const freshFull = await fetchAndStoreFull(request.url, request.url, cache, request.url);
    if (freshFull && freshFull.status === 200) {
      const ranged = await buildRangeResponse(freshFull.clone(), rangeHeader);
      if (ranged) {
        return ranged;
      }
    }

    return fetch(request);
  }

  const cached = await cache.match(request);

  if (cached && (await isWithinCooldown(request.url, pathname))) {
    return cached;
  }

  const revalidatePromise = fetchAndStoreFull(request, request, cache, request.url);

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

async function ensureConfigLoaded() {
  if (!configLoadedPromise) {
    configLoadedPromise = (async () => {
      const defaults = { discoverDedupEnabled: true };
      try {
        const metaCache = await caches.open(META_CACHE_NAME);
        const res = await metaCache.match(CONFIG_CACHE_KEY);
        if (res) {
          const data = await res.json();
          if (data && typeof data.discoverDedupEnabled === 'boolean') {
            return { discoverDedupEnabled: data.discoverDedupEnabled };
          }
        }
      } catch {
        // Ignore config cache read failures
      }
      return defaults;
    })();
  }
  return configLoadedPromise;
}

async function handleDiscoverRequest(request) {
  const config = await ensureConfigLoaded();
  if (!config.discoverDedupEnabled) {
    return fetch(request);
  }

  const now = Date.now();
  if (
    discoverMemo &&
    discoverMemo.url === request.url &&
    now - discoverMemo.fetchedAt < DISCOVER_DEDUP_TTL_MS
  ) {
    return discoverMemo.response.clone();
  }

  if (discoverInFlight && discoverInFlight.url === request.url) {
    const shared = await discoverInFlight.promise;
    return shared ? shared.clone() : fetch(request);
  }

  const p = fetch(request)
    .then((networkResponse) => {
      if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
        discoverMemo = {
          url: request.url,
          response: networkResponse.clone(),
          fetchedAt: Date.now(),
        };
      }
      return networkResponse;
    })
    .catch(() => null)
    .finally(() => {
      if (discoverInFlight && discoverInFlight.promise === p) {
        discoverInFlight = null;
      }
    });

  discoverInFlight = { url: request.url, promise: p };
  const result = await p;
  return result ? result.clone() : fetch(request);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (!req) {
    return;
  }

  let parsed = null;
  try {
    parsed = new URL(req.url, self.location.origin);
  } catch {
    return;
  }

  if (parsed.origin !== self.location.origin) {
    return;
  }

  if (req.method !== 'GET') {
    if (parsed.pathname.startsWith('/api/extensions/')) {
      discoverInFlight = null;
      discoverMemo = null;
    }
    return;
  }

  if (parsed.pathname === DISCOVER_PATH) {
    event.respondWith(handleDiscoverRequest(req));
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

  if (data.type === 'SET_CONFIG') {
    const enabled = typeof data.discoverDedupEnabled === 'boolean' ? data.discoverDedupEnabled : true;
    const nextConfig = { discoverDedupEnabled: enabled };
    configLoadedPromise = Promise.resolve(nextConfig);
    if (!enabled) {
      discoverInFlight = null;
      discoverMemo = null;
    }
    const persistTask = caches
      .open(META_CACHE_NAME)
      .then((metaCache) => {
        if (typeof Response === 'function') {
          return metaCache.put(
            CONFIG_CACHE_KEY,
            new Response(JSON.stringify(nextConfig), {
              headers: { 'Content-Type': 'application/json' },
            })
          );
        }
      })
      .catch(() => {});

    if (typeof event.waitUntil === 'function') {
      event.waitUntil(persistTask);
    }
    return;
  }

  if (data.type === 'CLEAR_CACHE') {
    cooldownMapPromise = Promise.resolve(new Map());
    discoverInFlight = null;
    discoverMemo = null;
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
