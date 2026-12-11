export const TILE_LIMIT = 800;

const MAX_OFFLINE_ZOOM = 18;
const MAX_MERCATOR_LAT = 85.05112878;
const SUBDOMAINS = ['0', '1', '2', '3'];
const CACHE_CHECK_BATCH = 32;
const GOOGLE_MT_RE = /^(https:\/\/mt)([0-3])(\.google\.com\/vt.*)$/;

export const LAYERS = {
  sat: {
    name: 'Спутник',
    template: 'https://mt{s}.google.com/vt/lyrs=s&x={x}&y={y}&z={z}',
    subdomains: SUBDOMAINS,
    maxZoom: 20,
    attribution: '© Google',
    avgKb: 40
  },
  hyb: {
    name: 'Гибрид',
    template: 'https://mt{s}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}',
    subdomains: SUBDOMAINS,
    maxZoom: 20,
    attribution: '© Google',
    avgKb: 44
  },
  osm: {
    name: 'Схема',
    template: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    subdomains: [],
    maxZoom: 19,
    attribution: '© OpenStreetMap',
    avgKb: 18
  },
  esri: {
    name: 'Резерв',
    template: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    subdomains: [],
    maxZoom: 19,
    attribution: '© Esri',
    avgKb: 36
  }
};

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function lonToTileX(lon, z) {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  return clamp(x, 0, n - 1);
}

function latToTileY(lat, z) {
  const n = 2 ** z;
  const safeLat = clamp(lat, -MAX_MERCATOR_LAT, MAX_MERCATOR_LAT);
  const rad = (safeLat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n);
  return clamp(y, 0, n - 1);
}

/**
 * Replaces the `{s}` subdomain placeholder using round-robin `0..3` rotation.
 */
export function rotateUrl(template, index = 0) {
  if (!template.includes('{s}')) {
    return template;
  }
  const len = SUBDOMAINS.length;
  const sub = SUBDOMAINS[((index % len) + len) % len];
  return template.replace('{s}', sub);
}

function buildTileUrl(template, z, x, y, index) {
  const withCoords = template
    .replace('{z}', String(z))
    .replace('{x}', String(x))
    .replace('{y}', String(y));
  return rotateUrl(withCoords, index);
}

/**
 * Builds XYZ tile URLs covering `bounds` across `zoom..min(zoom+2, 18)` up to `limit` tiles.
 */
export function tileUrlsForBounds(bounds, zoom, layerKey = 'sat', limit = TILE_LIMIT) {
  const layer = LAYERS[layerKey];
  if (!layer) {
    throw new Error(`Unknown tile layer: ${layerKey}`);
  }
  if (
    !bounds ||
    !Number.isFinite(bounds.west) ||
    !Number.isFinite(bounds.south) ||
    !Number.isFinite(bounds.east) ||
    !Number.isFinite(bounds.north)
  ) {
    return { urls: [], totalCount: 0, zMin: 0, zMax: 0, overLimit: false };
  }

  const safeZoom = Number.isFinite(zoom) ? Math.floor(zoom) : 0;
  const zMin = clamp(safeZoom, 0, MAX_OFFLINE_ZOOM);
  const zMax = Math.min(zMin + 2, MAX_OFFLINE_ZOOM);

  const west = Math.min(bounds.west, bounds.east);
  const east = Math.max(bounds.west, bounds.east);
  const south = Math.min(bounds.south, bounds.north);
  const north = Math.max(bounds.south, bounds.north);

  const ranges = [];
  let totalCount = 0;

  for (let z = zMin; z <= zMax; z++) {
    const xMin = lonToTileX(west, z);
    const xMax = lonToTileX(east, z);
    const yMin = latToTileY(north, z);
    const yMax = latToTileY(south, z);
    totalCount += (xMax - xMin + 1) * (yMax - yMin + 1);
    ranges.push({ z, xMin, xMax, yMin, yMax });
  }

  if (totalCount > limit) {
    return { urls: [], totalCount, zMin, zMax, overLimit: true };
  }

  const urls = [];
  let idx = 0;
  for (const { z, xMin, xMax, yMin, yMax } of ranges) {
    for (let x = xMin; x <= xMax; x++) {
      for (let y = yMin; y <= yMax; y++) {
        urls.push(buildTileUrl(layer.template, z, x, y, idx++));
      }
    }
  }

  return { urls, totalCount, zMin, zMax, overLimit: false };
}

/**
 * Filters out tile URLs that already exist in cache using an async predicate.
 */
export async function filterUncachedUrls(urls, hasCachedFn) {
  if (!Array.isArray(urls) || urls.length === 0) {
    return [];
  }

  const missing = [];
  for (let i = 0; i < urls.length; i += CACHE_CHECK_BATCH) {
    const batch = urls.slice(i, i + CACHE_CHECK_BATCH);
    const hits = await Promise.all(batch.map((url) => hasCachedFn(url)));
    for (let j = 0; j < batch.length; j++) {
      if (!hits[j]) {
        missing.push(batch[j]);
      }
    }
  }
  return missing;
}

/**
 * Estimates download size in megabytes for a tile count and layer key.
 */
export function estimateSizeMb(count, layerKey = 'sat') {
  if (!Number.isFinite(count) || count <= 0) {
    return 0;
  }
  const avgKb = LAYERS[layerKey]?.avgKb ?? LAYERS.sat.avgKb;
  return Number(((count * avgKb) / 1024).toFixed(2));
}

/**
 * Returns the 3 sibling Google `mt0..mt3` URLs for a Google Maps tile URL.
 */
export function googleTileSiblings(url) {
  const m = typeof url === 'string' ? GOOGLE_MT_RE.exec(url) : null;
  if (!m) {
    return [];
  }
  const siblings = [];
  for (const sub of SUBDOMAINS) {
    if (sub !== m[2]) {
      siblings.push(`${m[1]}${sub}${m[3]}`);
    }
  }
  return siblings;
}
