/**
 * ST Turbo Lite — SillyTavern 1.19.1 Lightweight Performance Extension
 * - Static asset caching via companion Server Plugin Service Worker (/api/plugins/st-turbo-lite/sw.js)
 * - Lazy image decoding on #rm_print_characters_block .character_select .avatar img
 * - CSS content-visibility: auto on #chat .mes excluding the last 4 messages
 *
 * Strictly zero interception of /api/* requests, zero fetch overrides, zero global CSS overrides,
 * and zero DOM manipulation of SillyTavern navigation/header/chat structure.
 */

export const MODULE_NAME = 'st-turbo-lite';
export const LOCAL_STORAGE_KEY = 'st_turbo_lite_settings_v1';
export const SW_SCRIPT_URL = '/api/plugins/st-turbo-lite/sw.js';
export const SW_CACHE_PREFIX = 'st-turbo-lite-';
export const CHAT_CV_CLASS = 'st-turbo-cv';

export const DEFAULT_SETTINGS = Object.freeze({
  swEnabled: true,
  lazyAvatarEnabled: true,
  chatContentVisibilityEnabled: true,
  discoverDedupEnabled: true,
});

/**
 * Normalize settings object against defaults.
 */
export function normalizeSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    swEnabled: typeof source.swEnabled === 'boolean' ? source.swEnabled : DEFAULT_SETTINGS.swEnabled,
    lazyAvatarEnabled:
      typeof source.lazyAvatarEnabled === 'boolean'
        ? source.lazyAvatarEnabled
        : DEFAULT_SETTINGS.lazyAvatarEnabled,
    chatContentVisibilityEnabled:
      typeof source.chatContentVisibilityEnabled === 'boolean'
        ? source.chatContentVisibilityEnabled
        : DEFAULT_SETTINGS.chatContentVisibilityEnabled,
    discoverDedupEnabled:
      typeof source.discoverDedupEnabled === 'boolean'
        ? source.discoverDedupEnabled
        : DEFAULT_SETTINGS.discoverDedupEnabled,
  };
}

/**
 * Safely retrieve SillyTavern context without brittle relative imports.
 */
export function getSTContext(win = typeof window !== 'undefined' ? window : undefined) {
  try {
    if (win && win.SillyTavern && typeof win.SillyTavern.getContext === 'function') {
      return win.SillyTavern.getContext();
    }
  } catch {
    // Ignore context lookup errors during early boot
  }
  return null;
}

/**
 * Apply loading="lazy" and decoding="async" to a single <img> element
 * without altering width, height, aspect-ratio, style, or container DOM.
 */
export function applyLazyDecodingToImage(img) {
  if (!img || img.nodeType !== 1 || img.tagName !== 'IMG') {
    return false;
  }
  let changed = false;
  if (img.getAttribute('loading') !== 'lazy') {
    img.setAttribute('loading', 'lazy');
    changed = true;
  }
  if (img.getAttribute('decoding') !== 'async') {
    img.setAttribute('decoding', 'async');
    changed = true;
  }
  return changed;
}

/**
 * Find .character_select .avatar img elements under a root element
 * (or check if the element itself is such an img inside #rm_print_characters_block).
 */
export function applyLazyDecodingInContainer(rootEl) {
  if (!rootEl || rootEl.nodeType !== 1) {
    return 0;
  }
  let updatedCount = 0;

  if (
    rootEl.tagName === 'IMG' &&
    typeof rootEl.closest === 'function' &&
    rootEl.closest('#rm_print_characters_block .character_select .avatar')
  ) {
    if (applyLazyDecodingToImage(rootEl)) {
      updatedCount += 1;
    }
    return updatedCount;
  }

  if (typeof rootEl.querySelectorAll === 'function') {
    const imgs = rootEl.querySelectorAll('.character_select .avatar img');
    for (let i = 0; i < imgs.length; i += 1) {
      if (applyLazyDecodingToImage(imgs[i])) {
        updatedCount += 1;
      }
    }
  }
  return updatedCount;
}

/**
 * Toggle body.st-turbo-cv class for pure CSS content-visibility optimization.
 */
export function syncChatContentVisibilityClass(enabled, doc = typeof document !== 'undefined' ? document : undefined) {
  if (!doc || !doc.body || !doc.body.classList) {
    return false;
  }
  doc.body.classList.toggle(CHAT_CV_CLASS, Boolean(enabled));
  return doc.body.classList.contains(CHAT_CV_CLASS);
}

/**
 * Read settings from SillyTavern extensionSettings first, falling back to localStorage.
 */
function loadSettings(context) {
  if (context && context.extensionSettings) {
    const existing = context.extensionSettings[MODULE_NAME];
    if (existing && typeof existing === 'object') {
      const normalized = normalizeSettings(existing);
      context.extensionSettings[MODULE_NAME] = normalized;
      return normalized;
    }
  }

  try {
    const saved = window.localStorage.getItem(LOCAL_STORAGE_KEY);
    if (saved) {
      const parsed = normalizeSettings(JSON.parse(saved));
      if (context && context.extensionSettings) {
        context.extensionSettings[MODULE_NAME] = parsed;
      }
      return parsed;
    }
  } catch {
    // Ignore storage read errors
  }

  const defaults = normalizeSettings(DEFAULT_SETTINGS);
  if (context && context.extensionSettings) {
    context.extensionSettings[MODULE_NAME] = defaults;
  }
  return defaults;
}

function persistSettings(settings, context) {
  const normalized = normalizeSettings(settings);
  try {
    window.localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage quota errors
  }

  const activeContext = context || getSTContext();
  if (activeContext && activeContext.extensionSettings) {
    activeContext.extensionSettings[MODULE_NAME] = normalized;
    if (typeof activeContext.saveSettingsDebounced === 'function') {
      activeContext.saveSettingsDebounced();
    }
  }
  return normalized;
}

function setStatusText(message) {
  const el = document.getElementById('st_turbo_status_text');
  if (el) {
    el.textContent = message;
  }
}

async function getPluginSwRegistrations() {
  if (!('serviceWorker' in navigator)) {
    return [];
  }
  const regs = await navigator.serviceWorker.getRegistrations();
  return regs.filter((reg) => {
    const urls = [reg.active?.scriptURL, reg.waiting?.scriptURL, reg.installing?.scriptURL].filter(Boolean);
    return urls.some((u) => u.includes(SW_SCRIPT_URL));
  });
}

async function clearPluginCaches() {
  let deletedCount = 0;
  if ('caches' in window) {
    const keys = await window.caches.keys();
    const targetKeys = keys.filter((k) => k.startsWith(SW_CACHE_PREFIX));
    await Promise.all(
      targetKeys.map(async (key) => {
        const deleted = await window.caches.delete(key);
        if (deleted) deletedCount += 1;
      })
    );
  }
  return deletedCount;
}

function postSwConfig(settings, registration = null) {
  if (!('serviceWorker' in navigator)) {
    return;
  }
  const payload = {
    type: 'SET_CONFIG',
    discoverDedupEnabled: Boolean(settings?.discoverDedupEnabled),
  };
  try {
    if (navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage(payload);
    }
    const targets = [registration?.active, registration?.waiting, registration?.installing].filter(Boolean);
    for (const worker of targets) {
      if (worker !== navigator.serviceWorker.controller) {
        worker.postMessage(payload);
      }
    }
  } catch {
    // Ignore postMessage failures during SW lifecycle transitions
  }
}

async function syncServiceWorker(enabled, settings = DEFAULT_SETTINGS) {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) {
    setStatusText('状态：非 HTTPS/localhost 环境，SW 未启用；头像懒解码与长对话优化正常生效。');
    return { supported: false, registered: false };
  }

  if (!enabled) {
    try {
      const regs = await getPluginSwRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
      await clearPluginCaches();
      setStatusText('状态：静态缓存 (SW) 已关闭并清理；纯前端优化按开关生效。');
    } catch (err) {
      setStatusText(`状态：关闭 SW 时出现异常 (${err?.message || '未知错误'})`);
    }
    return { supported: true, registered: false };
  }

  try {
    const existingControllerUrl = navigator.serviceWorker.controller?.scriptURL || '';
    const alreadyControlled = existingControllerUrl.includes(SW_SCRIPT_URL);
    const registration = await navigator.serviceWorker.register(SW_SCRIPT_URL, {
      scope: '/',
      updateViaCache: 'none',
    });
    postSwConfig(settings, registration);
    if (!alreadyControlled) {
      registration.update().catch(() => {});
    } else {
      setTimeout(() => {
        registration.update().catch(() => {});
      }, 4000);
    }
    setStatusText('状态：静态缓存 (SW) 已激活，核心数据接口保持直连透传。');
    return { supported: true, registered: true, registration };
  } catch {
    setStatusText('状态：未检测到后端插件 /api/plugins/st-turbo-lite/sw.js，SW 未启用（纯前端优化正常生效）。');
    return { supported: true, registered: false };
  }
}

async function rebuildServiceWorkerAndClearCache(swEnabled) {
  setStatusText('状态：正在清理静态缓存并重建 SW…');

  try {
    if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        const channel = new MessageChannel();
        const timer = setTimeout(resolve, 800);
        channel.port1.onmessage = () => {
          clearTimeout(timer);
          resolve();
        };
        try {
          navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_CACHE' }, [channel.port2]);
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }

    const deletedCount = await clearPluginCaches();
    const regs = await getPluginSwRegistrations();
    await Promise.all(regs.map((r) => r.unregister()));

    if (!swEnabled) {
      setStatusText(`状态：已清理 ${deletedCount} 组静态缓存（当前 SW 开关为关闭状态）。`);
      return;
    }

    if (!('serviceWorker' in navigator) || !window.isSecureContext) {
      setStatusText(`状态：已清理 ${deletedCount} 组缓存（非安全上下文无法注册 SW）。`);
      return;
    }

    const reg = await navigator.serviceWorker.register(SW_SCRIPT_URL, {
      scope: '/',
      updateViaCache: 'none',
    });
    await reg.update().catch(() => {});
    postSwConfig(loadSettings(getSTContext()), reg);
    const timeLabel = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    setStatusText(`状态：已清理 ${deletedCount} 组缓存并重建 SW（${timeLabel}）。`);
  } catch (err) {
    setStatusText(`状态：重建 SW 失败 — ${err?.message || '请检查后端插件是否已启用'}`);
  }
}

/**
 * Observe #rm_print_characters_block only, tagging newly inserted avatar images.
 */
function createAvatarObserverController(getEnabled) {
  let blockObserver = null;
  let bodyObserver = null;
  let attachedBlock = null;

  function scanCurrentBlock() {
    if (!getEnabled()) return;
    const block = document.getElementById('rm_print_characters_block');
    if (block) {
      applyLazyDecodingInContainer(block);
    }
  }

  function attachToBlock(block) {
    if (!block || attachedBlock === block) {
      return;
    }
    if (blockObserver) {
      blockObserver.disconnect();
    }
    attachedBlock = block;
    if (getEnabled()) {
      applyLazyDecodingInContainer(block);
    }

    blockObserver = new MutationObserver((mutations) => {
      if (!getEnabled()) {
        return;
      }
      for (let i = 0; i < mutations.length; i += 1) {
        const added = mutations[i].addedNodes;
        for (let j = 0; j < added.length; j += 1) {
          const node = added[j];
          if (node.nodeType === 1) {
            applyLazyDecodingInContainer(node);
          }
        }
      }
    });

    blockObserver.observe(block, { childList: true, subtree: true });
  }

  function start() {
    const existing = document.getElementById('rm_print_characters_block');
    if (existing) {
      attachToBlock(existing);
      return;
    }

    if (bodyObserver || !document.body) {
      return;
    }

    bodyObserver = new MutationObserver(() => {
      const target = document.getElementById('rm_print_characters_block');
      if (target) {
        bodyObserver.disconnect();
        bodyObserver = null;
        attachToBlock(target);
      }
    });
    bodyObserver.observe(document.body, { childList: true, subtree: true });
  }

  return {
    start,
    scanCurrentBlock,
  };
}

async function mountSettingsUi(settings, onSettingsChanged) {
  if (document.getElementById('st_turbo_lite_settings')) {
    return;
  }

  const mountTarget = document.getElementById('extensions_settings');
  if (!mountTarget) {
    return;
  }

  let html = '';
  try {
    const templateUrl = new URL('./settings.html', import.meta.url).href;
    const response = await fetch(templateUrl);
    if (!response.ok) {
      return;
    }
    html = await response.text();
  } catch {
    return;
  }

  if (document.getElementById('st_turbo_lite_settings')) {
    return;
  }

  const wrapper = document.createElement('div');
  wrapper.innerHTML = html.trim();
  const rootNode = wrapper.firstElementChild;
  if (!rootNode) {
    return;
  }
  mountTarget.appendChild(rootNode);

  const swCheckbox = document.getElementById('st_turbo_sw_enabled');
  const lazyCheckbox = document.getElementById('st_turbo_lazy_avatar');
  const cvCheckbox = document.getElementById('st_turbo_chat_cv');
  const discoverDedupCheckbox = document.getElementById('st_turbo_discover_dedup');
  const clearBtn = document.getElementById('st_turbo_clear_cache_btn');

  if (swCheckbox) {
    swCheckbox.checked = settings.swEnabled;
    swCheckbox.addEventListener('change', () => {
      settings.swEnabled = Boolean(swCheckbox.checked);
      onSettingsChanged('swEnabled');
    });
  }

  if (lazyCheckbox) {
    lazyCheckbox.checked = settings.lazyAvatarEnabled;
    lazyCheckbox.addEventListener('change', () => {
      settings.lazyAvatarEnabled = Boolean(lazyCheckbox.checked);
      onSettingsChanged('lazyAvatarEnabled');
    });
  }

  if (cvCheckbox) {
    cvCheckbox.checked = settings.chatContentVisibilityEnabled;
    cvCheckbox.addEventListener('change', () => {
      settings.chatContentVisibilityEnabled = Boolean(cvCheckbox.checked);
      onSettingsChanged('chatContentVisibilityEnabled');
    });
  }

  if (discoverDedupCheckbox) {
    discoverDedupCheckbox.checked = settings.discoverDedupEnabled;
    discoverDedupCheckbox.addEventListener('change', () => {
      settings.discoverDedupEnabled = Boolean(discoverDedupCheckbox.checked);
      onSettingsChanged('discoverDedupEnabled');
    });
  }

  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      rebuildServiceWorkerAndClearCache(settings.swEnabled);
    });
  }

  const diagBtn = document.getElementById('st_turbo_diag_btn');
  if (diagBtn) {
    diagBtn.addEventListener('click', () => {
      renderBootDiagnostics();
    });
  }
}

/**
 * Pure read-only boot performance summary using browser PerformanceResourceTiming entries.
 * Helps pinpoint whether startup time is spent in JS module parsing, SW misses, or /api/ payloads.
 * @param {any} navEntry
 * @param {any[]} resourceEntries
 * @param {string} [origin]
 * @param {number | null} [appReadyAtMs=null]
 */
export function buildBootTimingSummary(navEntry, resourceEntries, origin, appReadyAtMs = null) {
  const domReadyMs =
    navEntry && Number.isFinite(navEntry.domContentLoadedEventEnd)
      ? Math.round(navEntry.domContentLoadedEventEnd)
      : null;

  const sameOrigin = Array.isArray(resourceEntries)
    ? resourceEntries.filter((entry) => {
        if (!entry || typeof entry.name !== 'string') return false;
        return !origin || entry.name.startsWith(origin);
      })
    : [];

  let staticTotal = 0;
  let staticCacheHits = 0;
  let apiCount = 0;
  let apiTotalMs = 0;
  const slowest = [];
  const apiEntries = [];

  for (let i = 0; i < sameOrigin.length; i += 1) {
    const item = sameOrigin[i];
    const duration = Math.round(item.duration || 0);
    const startMs = Number.isFinite(item.startTime) ? Math.round(item.startTime) : null;
    let pathname = item.name;
    try {
      pathname = new URL(item.name).pathname + (new URL(item.name).search ? '?...' : '');
    } catch {
      // Keep raw string
    }

    const isApi = pathname === '/api' || pathname.startsWith('/api/');
    if (isApi) {
      apiCount += 1;
      apiTotalMs += duration;
      apiEntries.push({ pathname, duration, startMs });
    } else {
      staticTotal += 1;
      if (item.transferSize === 0 && (item.decodedBodySize > 0 || duration < 40)) {
        staticCacheHits += 1;
      }
    }

    slowest.push({ pathname, duration, transferSize: item.transferSize || 0, isApi });
  }

  slowest.sort((a, b) => b.duration - a.duration);
  apiEntries.sort((a, b) => b.duration - a.duration);
  const top3 = slowest.slice(0, 3);

  const lines = [];
  const totalPart =
    appReadyAtMs !== null && Number.isFinite(appReadyAtMs) ? `开屏完成: ${Math.round(appReadyAtMs)}ms | ` : '';
  lines.push(
    `${totalPart}DOM就绪: ${domReadyMs !== null ? `${domReadyMs}ms` : 'N/A'} | 静态缓存: ${staticCacheHits}/${staticTotal} | API(${apiCount}): ${apiTotalMs}ms`
  );
  if (top3.length > 0) {
    lines.push('最慢前 3 项:');
    for (let i = 0; i < top3.length; i += 1) {
      const row = top3[i];
      const tag = row.isApi ? '[API]' : row.transferSize === 0 ? '[Cache]' : '[Net]';
      lines.push(`  ${i + 1}. ${tag} ${row.pathname} (${row.duration}ms)`);
    }
  }
  if (apiEntries.length > 0) {
    lines.push(`API 明细 (${apiEntries.length}):`);
    for (let i = 0; i < apiEntries.length; i += 1) {
      const apiRow = apiEntries[i];
      const startPart = apiRow.startMs !== null ? ` @${apiRow.startMs}ms` : '';
      lines.push(`  ${i + 1}. ${apiRow.pathname} (${apiRow.duration}ms${startPart})`);
    }
  }
  return lines.join('\n');
}

let bootAppReadyAtMs = null;

function renderBootDiagnostics() {
  const diagEl = document.getElementById('st_turbo_diag_text');
  if (!diagEl || typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') {
    return;
  }
  const navEntries = performance.getEntriesByType('navigation');
  const resEntries = performance.getEntriesByType('resource');
  diagEl.textContent = buildBootTimingSummary(
    navEntries?.[0],
    resEntries,
    window.location.origin,
    bootAppReadyAtMs
  );
}

export async function initExtension() {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }
  if (window.__stTurboLiteInitialized) {
    return;
  }
  window.__stTurboLiteInitialized = true;

  if (typeof performance !== 'undefined' && typeof performance.setResourceTimingBufferSize === 'function') {
    performance.setResourceTimingBufferSize(500);
  }

  const context = getSTContext();
  let settings = loadSettings(context);

  // Apply pure CSS chat optimization immediately
  syncChatContentVisibilityClass(settings.chatContentVisibilityEnabled);

  const avatarController = createAvatarObserverController(() => settings.lazyAvatarEnabled);
  avatarController.start();

  const handleSettingChange = async (changedKey) => {
    settings = persistSettings(settings, getSTContext());

    if (changedKey === 'chatContentVisibilityEnabled') {
      syncChatContentVisibilityClass(settings.chatContentVisibilityEnabled);
    } else if (changedKey === 'lazyAvatarEnabled') {
      avatarController.scanCurrentBlock();
    } else if (changedKey === 'swEnabled') {
      await syncServiceWorker(settings.swEnabled, settings);
    } else if (changedKey === 'discoverDedupEnabled') {
      postSwConfig(settings);
    }
  };

  const bootstrapAfterDom = async () => {
    const freshContext = getSTContext();
    settings = loadSettings(freshContext);
    syncChatContentVisibilityClass(settings.chatContentVisibilityEnabled);
    avatarController.start();
    avatarController.scanCurrentBlock();
    await mountSettingsUi(settings, handleSettingChange);
    renderBootDiagnostics();
    await syncServiceWorker(settings.swEnabled, settings);
  };

  if (context && context.eventSource && context.event_types?.APP_READY) {
    context.eventSource.on(context.event_types.APP_READY, () => {
      if (bootAppReadyAtMs === null && typeof performance !== 'undefined') {
        bootAppReadyAtMs = Math.round(performance.now());
      }
      bootstrapAfterDom();
      setTimeout(renderBootDiagnostics, 300);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      bootstrapAfterDom();
    });
  } else {
    bootstrapAfterDom();
  }
}

// Auto-initialize only inside an actual SillyTavern browser document (never in Node test runner)
if (typeof window !== 'undefined' && typeof document !== 'undefined' && !window.__ST_TURBO_LITE_NO_AUTO_INIT__) {
  initExtension();
}
