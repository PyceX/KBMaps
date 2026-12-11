const EARTH_RADIUS_M = 6371000;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const CARDINALS_RU = ['С', 'СВ', 'В', 'ЮВ', 'Ю', 'ЮЗ', 'З', 'СЗ'];
const MIN_COURSE_SPEED_MS = 1.5;

function toRad(deg) {
  return deg * DEG_TO_RAD;
}

function normalizeDeg(deg) {
  return ((deg % 360) + 360) % 360;
}

function fromLonLat([lon, lat]) {
  return { lat, lon };
}

/**
 * Great-circle distance in meters between two {lat, lon} points.
 */
export function haversineMeters(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const sinDLat = Math.sin(dLat / 2);
  const sinDLon = Math.sin(dLon / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLon * sinDLon;
  const clamped = Math.min(1, Math.max(0, h));
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(clamped), Math.sqrt(1 - clamped));
}

/**
 * Initial forward azimuth in degrees [0, 360) from point a to point b.
 */
export function bearingDegrees(a, b) {
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const dLon = toRad(b.lon - a.lon);
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return normalizeDeg(Math.atan2(y, x) * RAD_TO_DEG);
}

/**
 * Russian 8-point cardinal direction for a bearing in degrees.
 */
export function cardinalRu(deg) {
  const idx = Math.round(normalizeDeg(deg) / 45) % 8;
  return CARDINALS_RU[idx];
}

/**
 * Smooths heading across the 0/360 wraparound, ignoring invalid headings or low speed <= 1.5 m/s.
 */
export function smoothBearing(prevDeg, nextDeg, speedMs, alpha = 0.25) {
  const hasPrev = prevDeg != null && Number.isFinite(prevDeg);
  const safePrev = hasPrev ? normalizeDeg(prevDeg) : null;

  if (nextDeg == null || !Number.isFinite(nextDeg)) {
    return safePrev;
  }
  if (speedMs != null && (!Number.isFinite(speedMs) || speedMs <= MIN_COURSE_SPEED_MS)) {
    return safePrev;
  }

  const safeNext = normalizeDeg(nextDeg);
  if (safePrev === null) {
    return safeNext;
  }

  const diff = ((safeNext - safePrev + 540) % 360) - 180;
  return normalizeDeg(safePrev + alpha * diff);
}

/**
 * Shortest distance in meters from point pt to segment [a, b] using equirectangular projection.
 */
export function pointToSegmentMeters(pt, a, b) {
  const cosLat = Math.cos(toRad((a.lat + b.lat) / 2));
  const bx = toRad(b.lon - a.lon) * EARTH_RADIUS_M * cosLat;
  const by = toRad(b.lat - a.lat) * EARTH_RADIUS_M;
  const px = toRad(pt.lon - a.lon) * EARTH_RADIUS_M * cosLat;
  const py = toRad(pt.lat - a.lat) * EARTH_RADIUS_M;

  const lenSq = bx * bx + by * by;
  if (lenSq === 0) {
    return Math.hypot(px, py);
  }

  const t = Math.max(0, Math.min(1, (px * bx + py * by) / lenSq));
  return Math.hypot(px - t * bx, py - t * by);
}

/**
 * Minimum distance in meters from pt to a GeoJSON [lon, lat] polyline and its closest segment index.
 */
export function distanceToPolylineMeters(pt, line) {
  if (!Array.isArray(line) || line.length === 0) {
    return { dist: Infinity, index: -1 };
  }
  if (line.length === 1) {
    return { dist: haversineMeters(pt, fromLonLat(line[0])), index: 0 };
  }

  let bestDist = Infinity;
  let bestIndex = 0;

  for (let i = 0; i < line.length - 1; i += 1) {
    const d = pointToSegmentMeters(pt, fromLonLat(line[i]), fromLonLat(line[i + 1]));
    if (d < bestDist) {
      bestDist = d;
      bestIndex = i;
    }
  }

  return { dist: bestDist, index: bestIndex };
}

/**
 * Remaining route distance in meters from pt along line starting at segment segIndex.
 */
export function remainingRouteMeters(pt, line, segIndex) {
  if (!Array.isArray(line) || line.length === 0) {
    return 0;
  }
  if (line.length === 1) {
    return haversineMeters(pt, fromLonLat(line[0]));
  }
  if (segIndex >= line.length - 1) {
    return haversineMeters(pt, fromLonLat(line[line.length - 1]));
  }

  const startIdx = Math.max(0, segIndex);
  let total = haversineMeters(pt, fromLonLat(line[startIdx + 1]));

  for (let i = startIdx + 1; i < line.length - 1; i += 1) {
    total += haversineMeters(fromLonLat(line[i]), fromLonLat(line[i + 1]));
  }

  return total;
}

/**
 * Formats distance in Russian: rounded to 10 m below 1000 m, or 1 decimal km with comma above.
 */
export function formatDistanceRu(meters) {
  const safe = Number.isFinite(meters) ? Math.max(0, meters) : 0;
  const roundedMeters = Math.round(safe / 10) * 10;
  if (roundedMeters < 1000) {
    return `${roundedMeters} м`;
  }
  return `${(safe / 1000).toFixed(1).replace('.', ',')} км`;
}

/**
 * Formats duration in Russian minutes and hours ('11 мин', '1 ч 15 мин').
 */
export function formatDurationRu(seconds) {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const totalMin = Math.round(safe / 60);
  if (totalMin < 60) {
    return `${totalMin} мин`;
  }
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins === 0 ? `${hours} ч` : `${hours} ч ${mins} мин`;
}

/**
 * Formats local arrival time 'HH:MM' after the given duration in seconds.
 */
export function formatEtaTime(seconds, nowMs = Date.now()) {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const eta = new Date(nowMs + safe * 1000);
  const hh = String(eta.getHours()).padStart(2, '0');
  const mm = String(eta.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}
