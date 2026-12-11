import { haversineMeters } from './geo.js';

const LATIN_TO_CYRILLIC = {
  a: 'а',
  c: 'с',
  e: 'е',
  k: 'к',
  o: 'о',
  p: 'р',
  x: 'х'
};

/**
 * Normalizes a well query or identifier: lowercases, trims, and maps Latin lookalikes to Cyrillic.
 */
export function normalizeQuery(input) {
  return String(input ?? '')
    .toLowerCase()
    .trim()
    .replace(/[acekopx]/g, (ch) => LATIN_TO_CYRILLIC[ch]);
}

/**
 * Ranks wells by exact, prefix, and substring match, computing straight-line distance when me is given.
 */
export function rankWells(wells, query, me = null, limit = 30) {
  if (!Array.isArray(wells) || wells.length === 0 || limit <= 0) {
    return [];
  }

  const q = normalizeQuery(query);
  if (!q) {
    return [];
  }

  const exact = [];
  const prefix = [];
  const contains = [];

  for (const well of wells) {
    const name = normalizeQuery(well?.n);
    if (name === q) {
      exact.push(well);
    } else if (name.startsWith(q)) {
      prefix.push(well);
    } else if (name.includes(q)) {
      contains.push(well);
    }
  }

  const hasMe = me != null && Number.isFinite(me.lat) && Number.isFinite(me.lon);
  const ranked = [...exact, ...prefix, ...contains].slice(0, limit);

  return ranked.map((well) => ({
    well,
    distMeters: hasMe ? haversineMeters(me, well) : null
  }));
}

/**
 * Converts an array of {n, lat, lon} wells into a GeoJSON FeatureCollection of Point features.
 */
export function wellsToGeoJson(wells) {
  const list = Array.isArray(wells) ? wells : [];
  return {
    type: 'FeatureCollection',
    features: list.map((well) => ({
      type: 'Feature',
      geometry: {
        type: 'Point',
        coordinates: [well.lon, well.lat]
      },
      properties: { ...well }
    }))
  };
}
