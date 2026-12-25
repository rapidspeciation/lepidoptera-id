/* Lepidoptera ID Service Worker
 * - Versioned shell cache (`lepidoptera-id-shell-__BUILD_HASH__`) precaches HTML, JS/CSS/worker chunks,
 *   core metadata in `data/`, and the Confirmar manifest, taxonomy index and bilingual guide text.
 *   `confirmar/thumbs/` previews are NOT part of the install: the guides pack saves them all, and
 *   without the pack each one is cached the first time it is viewed online.
 * - Protected pack cache (`lepidoptera-id-packs-v1`) stores downloaded AI model weights, ONNX Runtime
 *   files (`/ort/`), Confirmar step panels and previews (`/confirmar/panels/`, `/confirmar/thumbs/`),
 *   museum wing crops, and field thumbnails. Full-page Confirmar plates of older versions
 *   (`/confirmar/cards/`) are only read, until the app has replaced them. NEVER deleted on activate!
 */

const SHELL_PREFIX = 'lepidoptera-id-shell-';
const BUILD_HASH = '__BUILD_HASH__';
const SHELL_CACHE = `${SHELL_PREFIX}${BUILD_HASH}`;
const PACKS_CACHE = 'lepidoptera-id-packs-v1';
const NAV_TIMEOUT_MS = 3000;

/** Injected at Vite build time; excludes `ort/`, `confirmar/panels/`, and `data/museum_wings/*.webp`. */
const CRITICAL_SHELL_ASSETS = /*__CRITICAL_SHELL_ASSETS__*/[];
const OPTIONAL_SHELL_ASSETS = /*__OPTIONAL_SHELL_ASSETS__*/[];

const ASSET_INTEGRITY = /*__ASSET_INTEGRITY__*/{};

function validAsset(url, res) {
  if (res.status !== 200 || res.redirected || res.type === 'opaque') return false;
  const html = res.headers.get('content-type')?.includes('text/html');
  return !html || url === './' || url.endsWith('.html');
}

/** `./index.html` is never fetched: hosts such as Cloudflare Pages redirect it to `./`. */
function cacheKeys(url) {
  return url === './' ? ['./', './index.html'] : [url];
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      if (!CRITICAL_SHELL_ASSETS.length && !OPTIONAL_SHELL_ASSETS.length) return;
      // The cache name is this build's hash, so an existing one is either complete (repeat install or
      // rollback: nothing is written) or was cut short when the browser killed the worker: fetch only
      // what is missing. Other builds' shells are never touched here.
      const resuming = (await caches.keys()).includes(SHELL_CACHE);
      const cache = await caches.open(SHELL_CACHE);
      const missing = [];
      for (const url of CRITICAL_SHELL_ASSETS) {
        const hits = await Promise.all(cacheKeys(url).map((key) => cache.match(key)));
        if (!hits.every((hit) => hit && validAsset(url, hit))) missing.push(url);
      }
      if (!missing.length && (await cache.match('./__shell_meta.json'))) return;

      // 1. Critical shell assets MUST all succeed (non-opaque 2xx) or install rejects
      // so a broken update can NEVER activate and delete a working offline shell!
      try {
        const critBatch = 12;
        for (let i = 0; i < missing.length; i += critBatch) {
          const slice = missing.slice(i, i + critBatch);
          await Promise.all(
            slice.map(async (url) => {
              const req = new Request(url, { cache: 'reload', integrity: ASSET_INTEGRITY[url] });
              const res = await fetch(req);
              if (!validAsset(url, res)) {
                throw new Error(`Critical shell precache failed for ${url}: HTTP ${res.status}`);
              }
              for (const key of cacheKeys(url)) await cache.put(key, res.clone());
            }),
          );
        }
        // Record verified shell metadata inside the versioned shell cache for readiness checks
        await cache.put(
          './__shell_meta.json',
          new Response(
            JSON.stringify({
              buildHash: BUILD_HASH,
              cacheName: SHELL_CACHE,
              criticalAssets: CRITICAL_SHELL_ASSETS,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      } catch (err) {
        // Verified files from an earlier attempt stay for the next retry.
        if (!resuming) await caches.delete(SHELL_CACHE).catch(() => {});
        throw err;
      }

      // 2. Optional Confirmar preview thumbs are cached on demand (with SRI verification)
      // when browsed online — avoiding 91 unviewed thumbnail requests on initial mobile visit.
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.map((key) => {
          if (key === SHELL_CACHE || key === PACKS_CACHE) return Promise.resolve(false);
          if (key.startsWith(SHELL_PREFIX)) return caches.delete(key);
          return Promise.resolve(false);
        }),
      );
      await self.clients.claim();
    })(),
  );
});

async function updateWhenIdle() {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const votes = await Promise.all(clients.filter((c) => c.url.startsWith(self.registration.scope))
    .map((client) => new Promise((resolve) => {
      const channel = new MessageChannel();
      const finish = (idle) => {
        clearTimeout(timer);
        channel.port1.close();
        resolve(idle);
      };
      const timer = setTimeout(() => finish(false), 1500);
      channel.port1.onmessage = (event) => finish(event.data === true);
      client.postMessage({ type: 'CAN_UPDATE' }, [channel.port2]);
    })));
  if (votes.every(Boolean)) await self.skipWaiting();
}

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    event.waitUntil(updateWhenIdle());
  } else if (event.data && event.data.type === 'GET_SHELL_META' && event.ports?.[0]) {
    event.ports[0].postMessage({
      buildHash: BUILD_HASH,
      cacheName: SHELL_CACHE,
      criticalAssets: CRITICAL_SHELL_ASSETS,
    });
  }
});

const BASE_PATH = new URL('./', self.location.href).pathname;
const isConfirmar = (url, folder) =>
  url.origin === self.location.origin && url.pathname.startsWith(`${BASE_PATH}confirmar/${folder}/`);

function isPackMediaRequest(url) {
  const sameOrigin = url.origin === self.location.origin;
  if (sameOrigin) {
    return (
      url.pathname.includes('/ort/') ||
      isConfirmar(url, 'panels') ||
      isConfirmar(url, 'thumbs') ||
      isConfirmar(url, 'cards') ||
      (url.pathname.includes('/data/museum_wings/') && url.pathname.endsWith('.webp')) ||
      url.pathname.includes('/models/')
    );
  }
  return url.hostname === 'inaturalist-open-data.s3.amazonaws.com';
}

async function matchPackFirst(request) {
  const packs = await caches.open(PACKS_CACHE);
  const direct = await packs.match(request);
  if (direct) return direct;
  const url = new URL(request.url);
  // The app asks for an old plate by name only. Panels and previews must match their exact version.
  if (isConfirmar(url, 'cards')) return (await packs.match(url.href, { ignoreSearch: true })) || null;
  if (url.search && url.origin === self.location.origin && !isConfirmar(url, 'panels') && !isConfirmar(url, 'thumbs')) {
    const clean = await packs.match(url.origin + url.pathname);
    if (clean) return clean;
  }
  return null;
}

/** A preview that is not in the pack: from this build's shell, else the network, and then kept in the shell. */
async function previewFromShell(request, url) {
  const relative = './' + url.pathname.slice(BASE_PATH.length);
  const shell = await caches.open(SHELL_CACHE);
  const hit = await shell.match(relative);
  if (hit) return hit;
  // A pack download (which bypasses the HTTP cache) saves its own copy.
  if (request.cache === 'no-cache' || request.cache === 'reload' || !OPTIONAL_SHELL_ASSETS.includes(relative)) {
    return fetch(request);
  }
  const res = await fetch(relative, { integrity: ASSET_INTEGRITY[relative] });
  if (validAsset(relative, res)) await shell.put(relative, res.clone()).catch(() => {});
  return res;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Never intercept Range requests (resumable model downloads handle caching directly).
  if (request.headers.has('range')) return;

  // Pack assets (ORT runtime, Confirmar images, museum wings, cached iNat field photos):
  // always check protected packs cache first so offline mode never fails.
  if (isPackMediaRequest(url)) {
    event.respondWith(
      (async () => {
        const hit = await matchPackFirst(request);
        if (hit) return hit;
        if (isConfirmar(url, 'thumbs')) return previewFromShell(request, url);
        const shell = await caches.open(SHELL_CACHE);
        const shellHit = await shell.match(request);
        if (shellHit) return shellHit;
        return fetch(request);
      })(),
    );
    return;
  }

  // Only handle same-origin GETs for the app shell.
  if (url.origin !== self.location.origin) return;

  // App entry navigations always boot this worker's own build, so new HTML is never mixed with old cached
  // data; a new release takes over only when its complete shell activates. Other pages (license texts)
  // go to the network first, with a 3000 ms timeout, then to their cached copy.
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const shell = await caches.open(SHELL_CACHE);
        const index = (await shell.match('./index.html')) || (await shell.match('./'));
        const base = new URL('./', self.location.href).pathname;
        if (index && (url.pathname === base || url.pathname === `${base}index.html`)) return index;
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), NAV_TIMEOUT_MS);
        try {
          const res = await fetch(request, { signal: ac.signal });
          clearTimeout(timer);
          if (!res.ok || res.type === 'opaque') {
            throw new Error(`Navigation HTTP ${res.status}`);
          }
          return res;
        } catch (_err) {
          clearTimeout(timer);
          const fallback = (await shell.match(request)) || index;
          if (fallback) return fallback;
          throw _err;
        }
      })(),
    );
    return;
  }

  // Shell static assets: cache-first from shell cache, then packs cache, then network.
  event.respondWith(
    (async () => {
      const shell = await caches.open(SHELL_CACHE);
      const hit = await shell.match(request);
      if (hit) return hit;
      const packs = await caches.open(PACKS_CACHE);
      const packHit = await packs.match(request);
      if (packHit) return packHit;
      return fetch(request);
    })(),
  );
});
