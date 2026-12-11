const V = 'kbmaps-v2';
const SHELL = [
  './',
  'index.html',
  'styles.css',
  'app.js',
  'src/geo.js',
  'src/search.js',
  'src/nav.js',
  'src/tiles.js',
  'wells.json',
  'manifest.webmanifest',
  'icon.svg',
  'fonts/Noto Sans Regular/0-255.pbf',
  'fonts/Noto Sans Regular/1024-1279.pbf'
];
const CDN = [
  'https://cdnjs.cloudflare.com/ajax/libs/maplibre-gl/4.7.1/maplibre-gl.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/maplibre-gl/4.7.1/maplibre-gl.min.css'
];
const TILE_CACHE_MAX = 5000;
const TILE_CACHE_TRIM_TO = 4200;
const SHELL_TIMEOUT_MS = 3000;

const isTile = (u) => /mt\d\.google\.com\/vt|tile\.openstreetmap\.org|arcgisonline\.com/.test(u);
const isCdn = (u) => CDN.includes(u);
const GOOGLE_MT_RE = /^(https:\/\/mt)([0-3])(\.google\.com\/vt.*)$/;

self.addEventListener('install', (e) => {
  e.waitUntil(
    (async () => {
      const c = await caches.open('shell-' + V);
      await c.addAll(SHELL);
      await Promise.all(
        CDN.map((u) =>
          fetch(u, { mode: 'no-cors' })
            .then((r) => c.put(u, r))
            .catch(() => {})
        )
      );
      self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    (async () => {
      for (const k of await caches.keys()) {
        if (k.startsWith('shell-') && k !== 'shell-' + V) {
          await caches.delete(k);
        }
      }
      await clients.claim();
    })()
  );
});

async function trimTiles(c) {
  const keys = await c.keys();
  if (keys.length > TILE_CACHE_MAX) {
    for (const key of keys.slice(0, keys.length - TILE_CACHE_TRIM_TO)) {
      await c.delete(key);
    }
  }
}

async function matchShellCache(c, req) {
  let hit = await c.match(req, { ignoreSearch: true });
  if (hit) return hit;
  try {
    const normalized = encodeURI(decodeURIComponent(req.url));
    if (normalized !== req.url) {
      hit = await c.match(normalized, { ignoreSearch: true });
    }
  } catch {
    // Ignore malformed URI sequences and treat as cache miss.
  }
  return hit;
}

async function matchTileCache(c, cacheKey) {
  const hit = await c.match(cacheKey);
  if (hit) return hit;
  const m = GOOGLE_MT_RE.exec(cacheKey);
  if (!m) return undefined;
  for (const sub of ['0', '1', '2', '3']) {
    if (sub === m[2]) continue;
    const altHit = await c.match(`${m[1]}${sub}${m[3]}`);
    if (altHit) return altHit;
  }
  return undefined;
}

async function cacheFirst(cacheName, req, cacheKey, onPut) {
  const c = await caches.open(cacheName);
  const hit = cacheName === 'tiles'
    ? await matchTileCache(c, cacheKey)
    : await c.match(cacheKey);
  if (hit) return hit;
  try {
    const res = await fetch(req);
    if (res && (res.ok || res.type === 'opaque')) {
      await c.put(cacheKey, res.clone());
      if (onPut) onPut(c);
    }
    return res;
  } catch {
    return Response.error();
  }
}

async function networkFirst(req) {
  const c = await caches.open('shell-' + V);
  const net = fetch(req).then(async (res) => {
    if (res && (res.ok || res.type === 'opaque')) {
      await c.put(req, res.clone());
    }
    return res;
  });

  let timer;
  try {
    const res = await Promise.race([
      net,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), SHELL_TIMEOUT_MS);
      })
    ]);
    clearTimeout(timer);
    if (res && (res.ok || res.type === 'opaque')) {
      return res;
    }
    return (await matchShellCache(c, req)) || res;
  } catch {
    clearTimeout(timer);
    net.catch(() => {});
    return (await matchShellCache(c, req)) || Response.error();
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const u = req.url;
  if (req.method !== 'GET' || u.includes('router.project-osrm.org')) return;

  if (isTile(u)) {
    e.respondWith(cacheFirst('tiles', req, u, trimTiles));
    return;
  }

  if (isCdn(u)) {
    e.respondWith(cacheFirst('shell-' + V, req, u));
    return;
  }

  if (new URL(u).origin !== self.location.origin) return;

  e.respondWith(networkFirst(req));
});
