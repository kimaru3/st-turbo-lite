import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SW_FILE_PATH = path.join(__dirname, 'sw.js');

export const info = {
  id: 'st-turbo-lite',
  name: 'ST Turbo Lite',
  description:
    'Lightweight Service Worker host and static Cache-Control helper for SillyTavern 1.19.1.',
};

const FONT_EXT_RE = /\.(?:woff2?|ttf|otf|eot)$/i;
const IMAGE_ICON_EXT_RE = /\.(?:svg|png|jpe?g|webp|gif|avif|ico)$/i;
const CODE_STYLE_EXT_RE = /\.(?:js|mjs|css)$/i;

/**
 * Determine a safe Cache-Control header value for static asset paths.
 * Never applies caching to sw.js or non-static /api/ JSON endpoints.
 */
export function getCacheControlForPath(pathname) {
  if (!pathname || typeof pathname !== 'string') {
    return null;
  }

  const cleanPath = pathname.split('?')[0];

  if (cleanPath.endsWith('/sw.js') || cleanPath === 'sw.js') {
    return 'no-cache, no-store, must-revalidate';
  }

  if (FONT_EXT_RE.test(cleanPath)) {
    return 'public, max-age=2592000, stale-while-revalidate=86400';
  }

  if (IMAGE_ICON_EXT_RE.test(cleanPath)) {
    return 'public, max-age=86400, stale-while-revalidate=604800';
  }

  if (CODE_STYLE_EXT_RE.test(cleanPath)) {
    return 'public, max-age=3600, stale-while-revalidate=86400';
  }

  return null;
}

/**
 * Express middleware that sets Cache-Control headers on static asset responses
 * (.js, .css, .woff2, .svg, etc.) without touching dynamic API payloads.
 */
export function staticCacheControlMiddleware(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD') {
    const cacheControl = getCacheControlForPath(req.path || req.url);
    if (cacheControl && !res.headersSent) {
      res.setHeader('Cache-Control', cacheControl);
    }
  }
  next();
}

/**
 * SillyTavern Server Plugin entry point.
 * Mounted by SillyTavern at /api/plugins/st-turbo-lite/
 */
export async function init(router) {
  router.use(staticCacheControlMiddleware);

  const serveServiceWorker = (_req, res) => {
    try {
      const swSource = fs.readFileSync(SW_FILE_PATH, 'utf8');
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Service-Worker-Allowed', '/');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.status(200).send(swSource);
    } catch (error) {
      res.status(500).json({
        error: 'Failed to load st-turbo-lite sw.js',
        detail: error?.message || 'Unknown error',
      });
    }
  };

  router.get('/sw.js', serveServiceWorker);
  router.get('/api/plugins/st-turbo-lite/sw.js', serveServiceWorker);

  router.get('/status', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      ok: true,
      id: info.id,
      name: info.name,
      swRoute: '/api/plugins/st-turbo-lite/sw.js',
    });
  });

  // Non-blocking OS page-cache warm-up for first page load after Termux server boot
  const warmTimer = setTimeout(() => {
    const cwd = process.cwd();
    const coreTargets = [
      path.join(cwd, 'public', 'index.html'),
      path.join(cwd, 'public', 'script.js'),
      path.join(cwd, 'public', 'lib.js'),
      path.join(cwd, 'public', 'css', 'style.css'),
      path.join(cwd, 'public', 'locales', 'zh-cn.json'),
      path.join(cwd, 'data', 'default-user', 'settings.json'),
    ];
    for (const target of coreTargets) {
      fs.promises.readFile(target).catch(() => {});
    }
  }, 150);
  if (typeof warmTimer.unref === 'function') {
    warmTimer.unref();
  }
}
