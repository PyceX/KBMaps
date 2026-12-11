import {
  haversineMeters,
  bearingDegrees,
  cardinalRu,
  smoothBearing,
  formatDistanceRu,
  formatDurationRu,
  formatEtaTime
} from './src/geo.js';
import { rankWells, wellsToGeoJson } from './src/search.js';
import {
  parseOsrmRoute,
  createNavState,
  switchToCompass,
  switchToRoad,
  reduceNavTick
} from './src/nav.js';
import {
  TILE_LIMIT,
  LAYERS,
  tileUrlsForBounds,
  filterUncachedUrls,
  estimateSizeMb,
  googleTileSiblings
} from './src/tiles.js';

export const DEFAULT_CENTER = [51.4182, 45.1289];
export const DEFAULT_ZOOM = 12;
export const OSRM_TIMEOUT_MS = 12000;
export const SAVE_BATCH_SIZE = 6;

const LAYER_KEYS = ['sat', 'hyb', 'osm', 'esri'];
const THEME_CYCLE = ['auto', 'day', 'night'];
const WELLS_BOUNDS = [
  [51.2507, 45.0965],
  [51.5857, 45.1612]
];
const EMPTY_FC = Object.freeze({ type: 'FeatureCollection', features: [] });
const LOW_SPEED_THRESHOLD_MS = 1.5;
const OFFROAD_PREVIEW_GAP_M = 15;
const GOOGLE_FALLBACK_ERROR_THRESHOLD = 6;

/**
 * Normalizes an angle in degrees to [0, 360).
 */
export function normalizeDeg(deg) {
  return ((deg % 360) + 360) % 360;
}

/**
 * Rounds an angle in degrees into [0, 359] so 359.7° becomes 0° instead of 360°.
 */
export function roundDeg(deg) {
  return Math.round(normalizeDeg(deg)) % 360;
}

/**
 * Expands a tile layer definition into concrete MapLibre tile URL templates.
 */
export function buildMapLibreTiles(layer) {
  if (!layer || typeof layer.template !== 'string') {
    return [];
  }
  if (Array.isArray(layer.subdomains) && layer.subdomains.length > 0) {
    return layer.subdomains.map((sub) => layer.template.replace('{s}', sub));
  }
  return [layer.template];
}

/**
 * Builds the MapLibre GL style with local SDF glyphs and all four raster base sources.
 */
export function buildMapStyle(activeLayer = 'hyb') {
  const safeLayer = LAYERS[activeLayer] ? activeLayer : 'hyb';
  const sources = {};
  const layers = [];

  for (const key of LAYER_KEYS) {
    const cfg = LAYERS[key];
    sources[key] = {
      type: 'raster',
      tiles: buildMapLibreTiles(cfg),
      tileSize: 256,
      maxzoom: cfg.maxZoom,
      attribution: cfg.attribution
    };
    layers.push({
      id: `base-${key}`,
      type: 'raster',
      source: key,
      layout: {
        visibility: key === safeLayer ? 'visible' : 'none'
      }
    });
  }

  return {
    version: 8,
    glyphs: './fonts/{fontstack}/{range}.pbf',
    sources,
    layers
  };
}

/**
 * Builds a closed GeoJSON Polygon approximating a GPS accuracy circle in meters.
 */
export function accuracyPolygon(lat, lon, radiusMeters, steps = 32) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(radiusMeters) || radiusMeters <= 0) {
    return EMPTY_FC;
  }
  const safeRadius = Math.max(4, Math.min(radiusMeters, 5000));
  const dLat = (safeRadius / 6371000) * (180 / Math.PI);
  const cosLat = Math.max(0.1, Math.cos((lat * Math.PI) / 180));
  const dLon = dLat / cosLat;
  const ring = [];

  for (let i = 0; i <= steps; i += 1) {
    const theta = (i / steps) * 2 * Math.PI;
    ring.push([lon + dLon * Math.cos(theta), lat + dLat * Math.sin(theta)]);
  }

  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: [ring] },
        properties: {}
      }
    ]
  };
}

/**
 * Resolves the active heading and relative arrow angle for OFFROAD guidance.
 */
export function resolveOffroadArrow(targetBearingDeg, { gpsHeading = null, gpsSpeedMs = null, compassHeading = null } = {}) {
  const target = Number.isFinite(targetBearingDeg) ? normalizeDeg(targetBearingDeg) : 0;
  const movingFast = gpsSpeedMs == null || (Number.isFinite(gpsSpeedMs) && gpsSpeedMs > LOW_SPEED_THRESHOLD_MS);

  let activeHeading = null;
  let headingSource = 'none';

  if (movingFast && Number.isFinite(gpsHeading)) {
    activeHeading = normalizeDeg(gpsHeading);
    headingSource = 'gps';
  } else if (Number.isFinite(compassHeading)) {
    activeHeading = normalizeDeg(compassHeading);
    headingSource = 'compass';
  }

  const arrowDeg = activeHeading != null ? normalizeDeg(target - activeHeading) : target;
  return { arrowDeg, activeHeading, headingSource };
}

/**
 * Computes the HUD icon, rotation, distances, and Russian labels for the active navigation state.
 */
export function resolveHudView(navState, headingCtx = {}) {
  if (!navState) {
    return null;
  }

  if (navState.mode === 'ARRIVED') {
    return {
      modeAttr: 'arrived',
      offRoute: false,
      icon: 'arrive',
      rotateDeg: null,
      distText: formatDistanceRu(navState.distToWellM),
      title: `Вы прибыли к скважине № ${navState.well.n}`,
      sub: `${navState.well.lat.toFixed(6)}, ${navState.well.lon.toFixed(6)}`
    };
  }

  if (navState.mode === 'OFFROAD') {
    const { arrowDeg, headingSource } = resolveOffroadArrow(navState.targetBearingDeg, headingCtx);
    const bearingLabel = `${navState.targetCardinal} ${roundDeg(navState.targetBearingDeg)}°`;
    const reason = navState.offroadReason;

    let title = `Компас · № ${navState.well.n}`;
    let baseSub = `Азимут ${bearingLabel}`;

    if (reason === 'approach') {
      title = 'Выезд на дорогу';
      baseSub = `К точке входа на трассу · ${bearingLabel}`;
    } else if (reason === 'final') {
      title = 'Последние метры до устья';
      baseSub = `Скважина № ${navState.well.n} · ${bearingLabel}`;
    } else if (reason === 'offline') {
      title = `Компас (без сети) · № ${navState.well.n}`;
    }

    const sub = headingSource === 'none'
      ? `${baseSub} · курс не определён (стрелка от севера)`
      : baseSub;

    return {
      modeAttr: 'offroad',
      offRoute: false,
      icon: 'compass-arrow',
      rotateDeg: roundDeg(arrowDeg),
      distText: formatDistanceRu(navState.distToTargetM),
      title,
      sub
    };
  }

  const stepTitle = navState.currentStep?.title ?? 'Двигайтесь по маршруту';
  return {
    modeAttr: null,
    offRoute: Boolean(navState.isOffRoute),
    icon: navState.currentStep?.icon ?? 'straight',
    rotateDeg: null,
    distText: formatDistanceRu(navState.nextStepDistM),
    title: navState.isOffRoute ? 'Вы съехали с маршрута' : stepTitle,
    sub: navState.isOffRoute
      ? 'Перестроение маршрута…'
      : `Скважина № ${navState.well.n} · ${formatDistanceRu(navState.distToWellM)}`
  };
}

/**
 * Formats the footer ETA line for #nav-eta.
 */
export function resolveNavEtaText(navState, nowMs = Date.now()) {
  if (!navState) {
    return '';
  }
  if (navState.mode === 'ARRIVED') {
    return `Прибытие к скважине № ${navState.well.n}`;
  }
  if (navState.remainingDurS != null) {
    return `${formatDistanceRu(navState.remainingDistM)} · ${formatDurationRu(navState.remainingDurS)} (прибытие ${formatEtaTime(navState.remainingDurS, nowMs)})`;
  }
  return `${formatDistanceRu(navState.remainingDistM)} по прямой · № ${navState.well.n}`;
}

function lineFeature(coords) {
  return {
    type: 'Feature',
    geometry: { type: 'LineString', coordinates: coords },
    properties: {}
  };
}

/**
 * Builds GeoJSON FeatureCollections for the road polyline and dashed off-road segments.
 */
export function buildRouteGeoJson(navState, gpsPos = null) {
  if (!navState) {
    return { road: EMPTY_FC, offroad: EMPTY_FC };
  }

  const route = navState.route;
  const pos = gpsPos ?? navState.lastPos ?? null;
  const hideRoad = navState.mode === 'OFFROAD' && (navState.offroadReason === 'manual' || navState.offroadReason === 'offline');

  const roadFeatures = !hideRoad && route && Array.isArray(route.line) && route.line.length >= 2
    ? [lineFeature(route.line)]
    : [];

  const offroadFeatures = [];
  if (navState.mode === 'PREVIEW' && route) {
    if (pos && route.startGapM > OFFROAD_PREVIEW_GAP_M) {
      offroadFeatures.push(lineFeature([[pos.lon, pos.lat], [route.snapStart.lon, route.snapStart.lat]]));
    }
    if (route.endGapM > OFFROAD_PREVIEW_GAP_M) {
      offroadFeatures.push(lineFeature([[route.snapEnd.lon, route.snapEnd.lat], [navState.well.lon, navState.well.lat]]));
    }
  } else if (navState.mode === 'NAVIGATING' && route) {
    if (route.endGapM > OFFROAD_PREVIEW_GAP_M) {
      offroadFeatures.push(lineFeature([[route.snapEnd.lon, route.snapEnd.lat], [navState.well.lon, navState.well.lat]]));
    }
  } else if (navState.mode === 'OFFROAD' && pos) {
    const target = navState.targetPoint ?? navState.well;
    offroadFeatures.push(lineFeature([[pos.lon, pos.lat], [target.lon, target.lat]]));
    if (navState.offroadReason === 'approach' && route && route.endGapM > OFFROAD_PREVIEW_GAP_M) {
      offroadFeatures.push(lineFeature([[route.snapEnd.lon, route.snapEnd.lat], [navState.well.lon, navState.well.lat]]));
    }
  }

  return {
    road: { type: 'FeatureCollection', features: roadFeatures },
    offroad: { type: 'FeatureCollection', features: offroadFeatures }
  };
}

function wellToGeoJson(well) {
  if (!well) {
    return EMPTY_FC;
  }
  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [well.lon, well.lat] },
        properties: { n: well.n, lat: well.lat, lon: well.lon }
      }
    ]
  };
}

function createStorage() {
  return {
    get(key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        if (raw == null) return fallback;
        const parsed = JSON.parse(raw);
        return parsed == null ? fallback : parsed;
      } catch {
        return fallback;
      }
    },
    set(key, val) {
      try {
        localStorage.setItem(key, JSON.stringify(val));
      } catch {
        // Ignore storage quota or private mode restrictions.
      }
    }
  };
}

function createGpsMarkerElement() {
  const el = document.createElement('div');
  el.className = 'gps-marker';
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML =
    '<svg width="36" height="36" viewBox="0 0 36 36" fill="none">' +
    '<circle cx="18" cy="18" r="10" fill="#00A3FF" stroke="#FFFFFF" stroke-width="3"/>' +
    '<path d="M18 3L24 14L18 11L12 14L18 3Z" fill="#00A3FF" stroke="#FFFFFF" stroke-width="1.5" stroke-linejoin="round"/>' +
    '</svg>';
  return el;
}

function setSvgUseHref(el, symbolId) {
  const useEl = el?.querySelector('use');
  if (useEl) {
    useEl.setAttribute('href', `#${symbolId}`);
  }
}

function extractCompassHeading(ev) {
  if (!ev) return null;
  if (Number.isFinite(ev.webkitCompassHeading)) {
    return normalizeDeg(ev.webkitCompassHeading);
  }
  if (ev.absolute === true && Number.isFinite(ev.alpha)) {
    const screenAngle = Number.isFinite(window.screen?.orientation?.angle)
      ? window.screen.orientation.angle
      : (Number.isFinite(window.orientation) ? window.orientation : 0);
    return normalizeDeg(360 - ev.alpha + screenAngle);
  }
  return null;
}

function adaptiveNavZoom(speedMs) {
  if (!Number.isFinite(speedMs)) return 16.8;
  if (speedMs < 6) return 17.2;
  if (speedMs > 16) return 16.4;
  return 16.8;
}

function smoothAngle(prevDeg, nextDeg, alpha = 0.3) {
  const next = normalizeDeg(nextDeg);
  if (prevDeg == null || !Number.isFinite(prevDeg)) {
    return next;
  }
  const diff = ((next - prevDeg + 540) % 360) - 180;
  return normalizeDeg(prevDeg + alpha * diff);
}

/**
 * Initializes the KBMaps browser application.
 */
export function initApp() {
  const LS = createStorage();
  const $ = (id) => document.getElementById(id);

  const els = {
    searchWrap: document.querySelector('.search-wrap'),
    q: $('q'),
    qClear: $('q-clear'),
    res: $('res'),
    hud: $('hud'),
    hudIcon: $('hud-icon'),
    hudDist: $('hud-dist'),
    hudText: $('hud-text'),
    hudSub: $('hud-sub'),
    toast: $('toast'),
    layerPop: $('layer-pop'),
    btnLayer: $('btn-layer'),
    btnSave: $('btn-save'),
    btnTheme: $('btn-theme'),
    btnLoc: $('btn-loc'),
    btnRecenter: $('btn-recenter'),
    sheetWell: $('sheet-well'),
    wellTitle: $('well-title'),
    btnWellClose: $('btn-well-close'),
    wellCoords: $('well-coords'),
    wellDist: $('well-dist'),
    btnRoute: $('btn-route'),
    btnCompass: $('btn-compass'),
    btnFav: $('btn-fav'),
    btnShare: $('btn-share'),
    sheetPreview: $('sheet-preview'),
    prevTitle: $('prev-title'),
    prevMeta: $('prev-meta'),
    prevOffroad: $('prev-offroad'),
    btnGo: $('btn-go'),
    btnPrevCompass: $('btn-prev-compass'),
    btnPrevCancel: $('btn-prev-cancel'),
    sheetNav: $('sheet-nav'),
    navEta: $('nav-eta'),
    btnOverview: $('btn-overview'),
    btnMode: $('btn-mode'),
    btnSound: $('btn-sound'),
    btnStop: $('btn-stop'),
    sheetSave: $('sheet-save'),
    saveInfo: $('save-info'),
    saveProgress: $('save-progress'),
    btnSaveStart: $('btn-save-start'),
    btnSaveCancel: $('btn-save-cancel')
  };

  let activeLayer = LAYERS[LS.get('base', 'hyb')] ? LS.get('base', 'hyb') : 'hyb';
  let activeTheme = THEME_CYCLE.includes(LS.get('theme', 'auto')) ? LS.get('theme', 'auto') : 'auto';
  let soundEnabled = LS.get('sound', true) !== false;
  let fav = Array.isArray(LS.get('fav', [])) ? LS.get('fav', []).filter((x) => typeof x === 'string') : [];
  let rec = Array.isArray(LS.get('rec', [])) ? LS.get('rec', []).filter((x) => typeof x === 'string') : [];

  let wells = [];
  let wellsByName = new Map();
  let selectedWell = null;
  let navState = null;
  let map = null;
  let mapLoaded = false;

  let me = null;
  let gpsAccuracy = null;
  let gpsSpeedMs = null;
  let gpsHeadingRaw = null;
  let smoothedHeading = null;
  let compassHeading = null;
  let hasAbsoluteOrientation = false;
  let orientationPermRequested = false;
  let orientationPermPromise = null;
  let lastCompassCamMs = 0;
  let lastCompassCamDeg = null;
  let lastCompassHudMs = 0;
  let lastCompassHudDeg = null;

  let trackMode = 'off'; // 'off' | 'follow' | 'heading'
  let followPaused = false;
  let overviewMode = false;
  let gpsMarker = null;
  let watchId = null;
  let staleWatchId = null;

  let toastTimer = null;
  let routeReqSeq = 0;
  let isFetchingRoute = false;
  let isRerouting = false;
  let googleErrorCount = 0;
  let autoFallbackDone = false;

  let wakeLockSentinel = null;
  let wakeLockEpoch = 0;
  let wakeLockPending = false;
  let audioCtx = null;

  let osrmAbortCtrl = null;
  let pendingGpsPromise = null;
  let isStartingOffroad = false;

  let saveSheetOpen = false;
  let saveMissingUrls = [];
  let saveAbortCtrl = null;
  let saveAnalysisSeq = 0;
  let initialFitDone = false;
  let pendingFlyToWell = false;

  // --- Audio & Haptics ---

  function ensureAudioCtx() {
    if (audioCtx) return audioCtx;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    try {
      audioCtx = new Ctx();
    } catch {
      audioCtx = null;
    }
    return audioCtx;
  }

  function unlockAudio() {
    if (!soundEnabled) return;
    const ctx = ensureAudioCtx();
    if (ctx && ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
  }

  function playToneSequence(notes) {
    if (!soundEnabled) return;
    try {
      const ctx = ensureAudioCtx();
      if (!ctx) return;
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      const start = ctx.currentTime + 0.02;
      for (const { freq, offset, dur, gain = 0.16 } of notes) {
        const osc = ctx.createOscillator();
        const amp = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, start + offset);
        amp.gain.setValueAtTime(0.001, start + offset);
        amp.gain.exponentialRampToValueAtTime(gain, start + offset + 0.02);
        amp.gain.exponentialRampToValueAtTime(0.001, start + offset + dur);
        osc.connect(amp);
        amp.connect(ctx.destination);
        osc.start(start + offset);
        osc.stop(start + offset + dur + 0.02);
      }
    } catch {
      // Ignore Web Audio errors on restricted devices.
    }
  }

  function playTurnChime() {
    playToneSequence([
      { freq: 659.25, offset: 0, dur: 0.11 },
      { freq: 880, offset: 0.12, dur: 0.14 }
    ]);
    try {
      navigator.vibrate?.(120);
    } catch {}
  }

  function playArriveChime() {
    playToneSequence([
      { freq: 523.25, offset: 0, dur: 0.12 },
      { freq: 659.25, offset: 0.13, dur: 0.12 },
      { freq: 783.99, offset: 0.26, dur: 0.22 }
    ]);
    try {
      navigator.vibrate?.([200, 90, 200]);
    } catch {}
  }

  // --- Wake Lock ---

  async function acquireWakeLock() {
    if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') {
      return;
    }
    if (!navState || (navState.mode !== 'NAVIGATING' && navState.mode !== 'OFFROAD')) {
      return;
    }
    if (wakeLockSentinel || wakeLockPending) {
      return;
    }

    const epoch = wakeLockEpoch;
    wakeLockPending = true;
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      const stillActive =
        epoch === wakeLockEpoch &&
        document.visibilityState === 'visible' &&
        navState &&
        (navState.mode === 'NAVIGATING' || navState.mode === 'OFFROAD');

      if (!stillActive) {
        try {
          await sentinel.release();
        } catch {}
        return;
      }

      wakeLockSentinel = sentinel;
      sentinel.addEventListener('release', () => {
        if (wakeLockSentinel === sentinel) {
          wakeLockSentinel = null;
        }
      });
    } catch {
      // Ignore Wake Lock errors on unsupported or backgrounded contexts.
    } finally {
      wakeLockPending = false;
      if (
        epoch !== wakeLockEpoch &&
        !wakeLockSentinel &&
        document.visibilityState === 'visible' &&
        navState &&
        (navState.mode === 'NAVIGATING' || navState.mode === 'OFFROAD')
      ) {
        acquireWakeLock();
      }
    }
  }

  async function releaseWakeLock() {
    wakeLockEpoch += 1;
    const sentinel = wakeLockSentinel;
    wakeLockSentinel = null;
    if (!sentinel) return;
    try {
      await sentinel.release();
    } catch {}
  }

  // --- Toast Notifications ---

  function hideToast() {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    els.toast.hidden = true;
    els.toast.replaceChildren();
  }

  function showToast(message, { durationMs = 2800, actionLabel = null, onAction = null } = {}) {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    if (!message) {
      hideToast();
      return;
    }
    els.toast.replaceChildren();
    const span = document.createElement('span');
    span.textContent = message;
    els.toast.appendChild(span);

    if (actionLabel && typeof onAction === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = actionLabel;
      btn.addEventListener('click', () => {
        hideToast();
        onAction();
      });
      els.toast.appendChild(btn);
    }

    els.toast.hidden = false;
    if (durationMs > 0) {
      toastTimer = setTimeout(() => hideToast(), durationMs);
    }
  }

  // --- Theme & Map Layer Styling ---

  function applyTheme(theme) {
    activeTheme = THEME_CYCLE.includes(theme) ? theme : 'auto';
    if (activeTheme === 'auto') {
      delete document.documentElement.dataset.theme;
      setSvgUseHref(els.btnTheme, 'ico-theme-auto');
      els.btnTheme.title = 'Тема: авто';
    } else if (activeTheme === 'day') {
      document.documentElement.dataset.theme = 'day';
      setSvgUseHref(els.btnTheme, 'ico-theme-day');
      els.btnTheme.title = 'Тема: день';
    } else {
      document.documentElement.dataset.theme = 'night';
      setSvgUseHref(els.btnTheme, 'ico-theme-night');
      els.btnTheme.title = 'Тема: ночь';
    }
    LS.set('theme', activeTheme);
    updateMapLayerColors();
  }

  function updateMapLayerColors() {
    if (!map || !mapLoaded) return;
    const isLightBase = activeLayer === 'osm';
    if (map.getLayer('wells-labels')) {
      map.setPaintProperty('wells-labels', 'text-color', isLightBase ? '#101820' : '#F8FAFC');
      map.setPaintProperty('wells-labels', 'text-halo-color', isLightBase ? '#FFFFFF' : '#0F1419');
    }
    if (map.getLayer('wells-points')) {
      map.setPaintProperty('wells-points', 'circle-stroke-color', isLightBase ? '#FFFFFF' : '#0F1419');
    }
    if (map.getLayer('route-road-casing')) {
      map.setPaintProperty('route-road-casing', 'line-color', isLightBase ? '#FFFFFF' : '#0F1419');
    }
    if (map.getLayer('selected-well-label')) {
      map.setPaintProperty('selected-well-label', 'text-halo-color', isLightBase ? '#FFFFFF' : '#0F1419');
    }
  }

  function setLayer(nextLayer) {
    if (!LAYERS[nextLayer]) return;
    activeLayer = nextLayer;
    LS.set('base', activeLayer);
    googleErrorCount = 0;

    if (map && mapLoaded) {
      for (const key of LAYER_KEYS) {
        const layerId = `base-${key}`;
        if (map.getLayer(layerId)) {
          map.setLayoutProperty(layerId, 'visibility', key === activeLayer ? 'visible' : 'none');
        }
      }
      updateMapLayerColors();
    }

    for (const btn of els.layerPop.querySelectorAll('.layer-opt')) {
      btn.setAttribute('aria-pressed', btn.dataset.layer === activeLayer ? 'true' : 'false');
    }
  }

  function closeLayerPopover() {
    els.layerPop.hidden = true;
    els.btnLayer.setAttribute('aria-expanded', 'false');
  }

  // --- MapLibre Setup & GeoJSON Sync ---

  function setGeoJsonSource(id, data) {
    if (!map || !mapLoaded) return;
    const src = map.getSource(id);
    if (src) {
      src.setData(data);
    }
  }

  function syncAllMapSources() {
    if (!map || !mapLoaded) return;
    if (wells.length > 0) {
      setGeoJsonSource('wells', wellsToGeoJson(wells));
    }
    setGeoJsonSource('selected-well', wellToGeoJson(selectedWell));
    const routeData = buildRouteGeoJson(navState, me);
    setGeoJsonSource('route-road', routeData.road);
    setGeoJsonSource('route-offroad', routeData.offroad);
    if (me) {
      setGeoJsonSource('gps-accuracy', accuracyPolygon(me.lat, me.lon, gpsAccuracy ?? 0));
    }
    updateMapLayerColors();
  }

  function syncGpsVisuals() {
    if (!me) return;
    if (map && mapLoaded) {
      setGeoJsonSource('gps-accuracy', accuracyPolygon(me.lat, me.lon, gpsAccuracy ?? 0));
    }
    if (!map || typeof maplibregl === 'undefined') return;
    if (!gpsMarker) {
      gpsMarker = new maplibregl.Marker({
        element: createGpsMarkerElement(),
        rotationAlignment: 'map',
        pitchAlignment: 'map'
      })
        .setLngLat([me.lon, me.lat])
        .addTo(map);
    } else {
      gpsMarker.setLngLat([me.lon, me.lat]);
    }
    const headingForMarker = getEffectiveHeading();
    if (headingForMarker != null) {
      gpsMarker.setRotation(headingForMarker);
    }
  }

  function getEffectiveHeading() {
    return resolveOffroadArrow(0, {
      gpsHeading: smoothedHeading ?? gpsHeadingRaw,
      gpsSpeedMs,
      compassHeading
    }).activeHeading;
  }

  function setTrackMode(nextMode) {
    trackMode = nextMode;
    if (trackMode === 'off') {
      delete els.btnLoc.dataset.track;
    } else {
      els.btnLoc.dataset.track = trackMode;
    }
  }

  function updateCameraForTracking() {
    if (!map || !mapLoaded || !me) return;
    const activeTrip = navState && (navState.mode === 'NAVIGATING' || navState.mode === 'OFFROAD');

    if (activeTrip) {
      if (overviewMode || followPaused || trackMode === 'off') return;
      const heading = navState.mode === 'OFFROAD'
        ? (getEffectiveHeading() ?? map.getBearing())
        : (smoothedHeading ?? map.getBearing());
      map.easeTo({
        center: [me.lon, me.lat],
        zoom: navState.mode === 'OFFROAD' ? 16.5 : adaptiveNavZoom(gpsSpeedMs),
        pitch: 45,
        bearing: trackMode === 'heading' ? heading : 0,
        duration: 450,
        easing: (t) => t
      });
      return;
    }

    if (trackMode === 'off') return;
    if (trackMode === 'heading') {
      const heading = getEffectiveHeading() ?? map.getBearing();
      map.easeTo({
        center: [me.lon, me.lat],
        zoom: Math.max(map.getZoom(), 16.2),
        pitch: 45,
        bearing: heading,
        duration: 450
      });
    } else {
      map.easeTo({
        center: [me.lon, me.lat],
        zoom: Math.max(map.getZoom(), 15.5),
        pitch: 0,
        bearing: 0,
        duration: 450
      });
    }
  }

  function fitPoints(points, padding = { top: 80, bottom: 210, left: 40, right: 40 }) {
    if (!map || !mapLoaded || points.length === 0) return;
    const bounds = new maplibregl.LngLatBounds();
    let count = 0;
    for (const pt of points) {
      if (pt && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
        bounds.extend(pt);
        count += 1;
      }
    }
    if (count === 0) return;
    map.fitBounds(bounds, {
      padding,
      maxZoom: 17,
      pitch: 0,
      bearing: 0,
      duration: 600
    });
  }

  function fitRouteOverview(state) {
    if (!state) return;
    const pts = [];
    if (me) pts.push([me.lon, me.lat]);
    if (state.well) pts.push([state.well.lon, state.well.lat]);
    if (state.route?.line) {
      for (const coord of state.route.line) {
        pts.push(coord);
      }
    }
    const padding = state.mode === 'PREVIEW'
      ? { top: 64, bottom: 220, left: 36, right: 36 }
      : { top: 120, bottom: 170, left: 36, right: 36 };
    fitPoints(pts, padding);
  }

  function initMap() {
    if (typeof maplibregl === 'undefined') {
      showToast('Не удалось загрузить карту MapLibre', { durationMs: 0 });
      return;
    }

    map = new maplibregl.Map({
      container: 'map',
      style: buildMapStyle(activeLayer),
      center: DEFAULT_CENTER,
      zoom: DEFAULT_ZOOM,
      maxZoom: 20,
      pitchWithRotate: true,
      attributionControl: false
    });

    map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-left');

    map.on('load', () => {
      mapLoaded = true;

      map.addSource('gps-accuracy', { type: 'geojson', data: EMPTY_FC });
      map.addLayer({
        id: 'gps-accuracy-fill',
        type: 'fill',
        source: 'gps-accuracy',
        paint: { 'fill-color': '#00A3FF', 'fill-opacity': 0.14 }
      });
      map.addLayer({
        id: 'gps-accuracy-line',
        type: 'line',
        source: 'gps-accuracy',
        paint: { 'line-color': '#00A3FF', 'line-width': 1.5, 'line-opacity': 0.45 }
      });

      map.addSource('route-road', { type: 'geojson', data: EMPTY_FC });
      map.addLayer({
        id: 'route-road-casing',
        type: 'line',
        source: 'route-road',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#0F1419', 'line-width': 10, 'line-opacity': 0.9 }
      });
      map.addLayer({
        id: 'route-road-line',
        type: 'line',
        source: 'route-road',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#FF6B00', 'line-width': 6, 'line-opacity': 0.95 }
      });

      map.addSource('route-offroad', { type: 'geojson', data: EMPTY_FC });
      map.addLayer({
        id: 'route-offroad-line',
        type: 'line',
        source: 'route-offroad',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#00A3FF',
          'line-width': 4,
          'line-dasharray': [2, 2],
          'line-opacity': 0.95
        }
      });

      map.addSource('wells', {
        type: 'geojson',
        data: EMPTY_FC,
        cluster: true,
        clusterMaxZoom: 13,
        clusterRadius: 42
      });

      map.addLayer({
        id: 'wells-clusters',
        type: 'circle',
        source: 'wells',
        filter: ['has', 'point_count'],
        paint: {
          'circle-color': ['step', ['get', 'point_count'], '#14B8A6', 30, '#0D9488', 120, '#0F766E'],
          'circle-radius': ['step', ['get', 'point_count'], 16, 30, 21, 120, 26],
          'circle-stroke-width': 2,
          'circle-stroke-color': '#FFFFFF'
        }
      });

      map.addLayer({
        id: 'wells-cluster-count',
        type: 'symbol',
        source: 'wells',
        filter: ['has', 'point_count'],
        layout: {
          'text-field': ['get', 'point_count_abbreviated'],
          'text-font': ['Noto Sans Regular'],
          'text-size': 12,
          'text-allow-overlap': true
        },
        paint: { 'text-color': '#FFFFFF' }
      });

      map.addLayer({
        id: 'wells-points',
        type: 'circle',
        source: 'wells',
        filter: ['!', ['has', 'point_count']],
        paint: {
          'circle-color': '#14B8A6',
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 3.5, 13, 5, 15, 6.5, 18, 9],
          'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 12, 1, 16, 1.8],
          'circle-stroke-color': '#0F1419'
        }
      });

      map.addLayer({
        id: 'wells-labels',
        type: 'symbol',
        source: 'wells',
        filter: ['!', ['has', 'point_count']],
        minzoom: 15.5,
        layout: {
          'text-field': ['get', 'n'],
          'text-font': ['Noto Sans Regular'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 15.5, 11, 18, 13],
          'text-offset': [0, 1.15],
          'text-anchor': 'top',
          'text-allow-overlap': false,
          'text-ignore-placement': false
        },
        paint: {
          'text-color': '#F8FAFC',
          'text-halo-color': '#0F1419',
          'text-halo-width': 1.5
        }
      });

      map.addSource('selected-well', { type: 'geojson', data: EMPTY_FC });
      map.addLayer({
        id: 'selected-well-outer',
        type: 'circle',
        source: 'selected-well',
        paint: {
          'circle-radius': 17,
          'circle-color': 'rgba(255, 107, 0, 0.14)',
          'circle-stroke-width': 3,
          'circle-stroke-color': '#FF6B00'
        }
      });
      map.addLayer({
        id: 'selected-well-inner',
        type: 'circle',
        source: 'selected-well',
        paint: {
          'circle-radius': 9,
          'circle-color': '#FF6B00',
          'circle-stroke-width': 2.5,
          'circle-stroke-color': '#FFFFFF'
        }
      });
      map.addLayer({
        id: 'selected-well-label',
        type: 'symbol',
        source: 'selected-well',
        layout: {
          'text-field': ['get', 'n'],
          'text-font': ['Noto Sans Regular'],
          'text-size': 13,
          'text-offset': [0, -1.7],
          'text-anchor': 'bottom',
          'text-allow-overlap': true
        },
        paint: {
          'text-color': '#FF6B00',
          'text-halo-color': '#0F1419',
          'text-halo-width': 2
        }
      });

      syncAllMapSources();
      syncGpsVisuals();

      if (selectedWell && pendingFlyToWell && !navState) {
        pendingFlyToWell = false;
        initialFitDone = true;
        map.jumpTo({
          center: [selectedWell.lon, selectedWell.lat],
          zoom: Math.max(map.getZoom(), 16)
        });
      } else if (!initialFitDone && !selectedWell && wells.length > 0 && !navState) {
        initialFitDone = true;
        map.fitBounds(WELLS_BOUNDS, { padding: 30, duration: 0 });
      }
    });

    map.on('click', 'wells-clusters', (e) => {
      const feature = e.features?.[0];
      if (!feature) return;
      const clusterId = feature.properties?.cluster_id;
      const src = map.getSource('wells');
      if (!src || clusterId == null) return;
      src.getClusterExpansionZoom(clusterId, (err, zoom) => {
        if (err) return;
        map.easeTo({ center: feature.geometry.coordinates, zoom, duration: 400 });
      });
    });

    map.on('click', 'wells-points', (e) => {
      if (navState || saveSheetOpen) return;
      const props = e.features?.[0]?.properties;
      if (!props?.n) return;
      const well = wellsByName.get(String(props.n));
      if (well) {
        selectWell(well, true);
      }
    });

    map.on('click', (e) => {
      closeSearchList();
      closeLayerPopover();
      const hits = mapLoaded
        ? map.queryRenderedFeatures(e.point, { layers: ['wells-clusters', 'wells-points'] })
        : [];
      if (hits.length === 0 && !navState && !saveSheetOpen && selectedWell) {
        // Keep well card open unless user taps close; just close dropdowns above.
      }
    });

    for (const layerId of ['wells-clusters', 'wells-points']) {
      map.on('mouseenter', layerId, () => {
        map.getCanvas().style.cursor = 'pointer';
      });
      map.on('mouseleave', layerId, () => {
        map.getCanvas().style.cursor = '';
      });
    }

    map.on('dragstart', (e) => {
      if (!e?.originalEvent) return;
      if (navState && (navState.mode === 'NAVIGATING' || navState.mode === 'OFFROAD')) {
        followPaused = true;
        overviewMode = false;
        renderNavUi();
      } else if (trackMode !== 'off') {
        setTrackMode('off');
      }
    });

    map.on('sourcedata', (e) => {
      if (e.isSourceLoaded && (e.sourceId === 'sat' || e.sourceId === 'hyb')) {
        googleErrorCount = 0;
      }
    });

    map.on('error', (e) => {
      const sid = e?.sourceId;
      if (
        !autoFallbackDone &&
        (sid === 'sat' || sid === 'hyb') &&
        sid === activeLayer &&
        navigator.onLine !== false
      ) {
        googleErrorCount += 1;
        if (googleErrorCount >= GOOGLE_FALLBACK_ERROR_THRESHOLD) {
          autoFallbackDone = true;
          setLayer('esri');
          showToast('Проблема загрузки Google-тайлов — включён резервный слой');
        }
      }
    });
  }

  // --- UI Rendering ---

  function renderWellCard() {
    if (!selectedWell || navState || saveSheetOpen) {
      els.sheetWell.hidden = true;
      return;
    }
    els.sheetWell.hidden = false;
    els.wellTitle.textContent = `Скважина № ${selectedWell.n}`;
    els.wellCoords.textContent = `${selectedWell.lat.toFixed(6)}, ${selectedWell.lon.toFixed(6)}`;

    if (me) {
      const dist = haversineMeters(me, selectedWell);
      const brg = bearingDegrees(me, selectedWell);
      els.wellDist.textContent = `${formatDistanceRu(dist)} · ${cardinalRu(brg)} ${roundDeg(brg)}°`;
    } else {
      els.wellDist.textContent = '';
    }

    els.btnFav.setAttribute('aria-pressed', fav.includes(selectedWell.n) ? 'true' : 'false');
    els.btnRoute.disabled = isFetchingRoute;
    els.btnCompass.disabled = isStartingOffroad;
  }

  function renderPreviewSheet() {
    if (!navState || navState.mode !== 'PREVIEW' || saveSheetOpen) {
      els.sheetPreview.hidden = true;
      return;
    }
    const route = navState.route;
    els.sheetPreview.hidden = false;
    els.prevTitle.textContent = `Скважина № ${navState.well.n}`;
    els.prevMeta.textContent = route
      ? `${formatDistanceRu(route.distanceM)} · ${formatDurationRu(route.durationS)}`
      : `${formatDistanceRu(navState.distToWellM)} по прямой`;

    const startGap = route && route.startGapM > OFFROAD_PREVIEW_GAP_M ? route.startGapM : 0;
    const endGap = route && route.endGapM > OFFROAD_PREVIEW_GAP_M ? route.endGapM : 0;
    const totalGap = startGap + endGap;

    if (totalGap > OFFROAD_PREVIEW_GAP_M) {
      els.prevOffroad.hidden = false;
      els.prevOffroad.textContent = `+ ${formatDistanceRu(totalGap)} вне дорог`;
    } else {
      els.prevOffroad.hidden = true;
      els.prevOffroad.textContent = '';
    }
  }

  function renderNavUi() {
    const active = navState && navState.mode !== 'PREVIEW';
    if (!active) {
      els.hud.hidden = true;
      els.sheetNav.hidden = true;
      els.btnRecenter.hidden = true;
      delete els.hud.dataset.mode;
      delete els.hud.dataset.offroute;
      return;
    }

    const hudView = resolveHudView(navState, {
      gpsHeading: smoothedHeading ?? gpsHeadingRaw,
      gpsSpeedMs,
      compassHeading
    });

    els.hud.hidden = false;
    if (hudView.modeAttr) {
      els.hud.dataset.mode = hudView.modeAttr;
    } else {
      delete els.hud.dataset.mode;
    }
    if (hudView.offRoute) {
      els.hud.dataset.offroute = 'true';
    } else {
      delete els.hud.dataset.offroute;
    }

    setSvgUseHref(els.hudIcon, `ico-${hudView.icon}`);
    const hudSvg = els.hudIcon.querySelector('svg');
    if (hudSvg) {
      hudSvg.style.transform = hudView.rotateDeg != null ? `rotate(${hudView.rotateDeg}deg)` : '';
    }
    els.hudDist.textContent = hudView.distText;
    els.hudText.textContent = hudView.title;
    els.hudSub.textContent = hudView.sub;

    els.sheetNav.hidden = saveSheetOpen;
    els.navEta.textContent = resolveNavEtaText(navState);

    els.btnOverview.setAttribute('aria-pressed', overviewMode ? 'true' : 'false');
    els.btnOverview.disabled = navState.mode === 'ARRIVED';

    if (navState.mode === 'OFFROAD') {
      els.btnMode.dataset.mode = 'compass';
      setSvgUseHref(els.btnMode, 'ico-route');
      const lbl = els.btnMode.querySelector('span');
      if (lbl) lbl.textContent = 'Трасса';
    } else {
      delete els.btnMode.dataset.mode;
      setSvgUseHref(els.btnMode, 'ico-compass');
      const lbl = els.btnMode.querySelector('span');
      if (lbl) lbl.textContent = 'Компас';
    }
    els.btnMode.disabled = isFetchingRoute || navState.mode === 'ARRIVED';

    els.btnSound.setAttribute('aria-pressed', soundEnabled ? 'true' : 'false');
    setSvgUseHref(els.btnSound, soundEnabled ? 'ico-sound' : 'ico-sound-off');

    const showRecenter = (navState.mode === 'NAVIGATING' || navState.mode === 'OFFROAD') && followPaused;
    els.btnRecenter.hidden = !showRecenter;
  }

  function renderChrome() {
    const inExplore = !navState;
    const isDriving = Boolean(navState && navState.mode !== 'PREVIEW');

    els.searchWrap.hidden = !inExplore;
    els.btnSave.hidden = isDriving;
    if (!inExplore) {
      closeSearchList();
    }

    renderWellCard();
    renderPreviewSheet();
    renderNavUi();
    els.sheetSave.hidden = !saveSheetOpen;
  }

  // --- Search & Well Selection ---

  function closeSearchList() {
    els.res.hidden = true;
    els.res.replaceChildren();
  }

  function appendResHeader(text) {
    const li = document.createElement('li');
    li.className = 'res-head';
    li.textContent = text;
    els.res.appendChild(li);
  }

  function appendResWell(well, distMeters) {
    const li = document.createElement('li');
    li.setAttribute('role', 'option');
    li.dataset.n = well.n;

    const nameEl = document.createElement('span');
    nameEl.className = 'res-name';
    nameEl.textContent = `№ ${well.n}`;

    const metaEl = document.createElement('span');
    metaEl.className = 'res-meta';
    const distPart = distMeters != null ? `${formatDistanceRu(distMeters)} · ` : '';
    metaEl.textContent = `${distPart}${well.lat.toFixed(4)}, ${well.lon.toFixed(4)}`;

    li.append(nameEl, metaEl);
    li.addEventListener('click', () => selectWell(well, true));
    els.res.appendChild(li);
  }

  function renderSearchList() {
    const query = els.q.value.trim();
    els.qClear.hidden = els.q.value.length === 0;
    els.res.replaceChildren();

    if (!query) {
      const favWells = fav.map((n) => wellsByName.get(n)).filter(Boolean).slice(0, 8);
      const recWells = rec.map((n) => wellsByName.get(n)).filter(Boolean).slice(0, 8);

      if (favWells.length === 0 && recWells.length === 0) {
        closeSearchList();
        return;
      }

      if (favWells.length > 0) {
        appendResHeader('Избранные');
        for (const w of favWells) {
          appendResWell(w, me ? haversineMeters(me, w) : null);
        }
      }

      if (recWells.length > 0) {
        appendResHeader('Недавние');
        for (const w of recWells) {
          appendResWell(w, me ? haversineMeters(me, w) : null);
        }
      }

      els.res.hidden = false;
      return;
    }

    const matches = rankWells(wells, query, me, 30);
    if (matches.length === 0) {
      appendResHeader('Ничего не найдено');
    } else {
      for (const { well, distMeters } of matches) {
        appendResWell(well, distMeters);
      }
    }
    els.res.hidden = false;
  }

  function selectWell(well, fly = true) {
    if (!well) return;
    if (selectedWell?.n !== well.n) {
      cancelPendingOsrmRequests();
    }
    selectedWell = well;
    rec = [well.n, ...rec.filter((n) => n !== well.n)].slice(0, 8);
    LS.set('rec', rec);
    history.replaceState(null, '', `#w=${encodeURIComponent(well.n)}`);
    closeSearchList();
    els.q.blur();

    if (map && mapLoaded) {
      pendingFlyToWell = false;
      setGeoJsonSource('selected-well', wellToGeoJson(well));
      if (fly) {
        initialFitDone = true;
        map.easeTo({
          center: [well.lon, well.lat],
          zoom: Math.max(map.getZoom(), 16),
          pitch: 0,
          bearing: 0,
          duration: 600
        });
      }
    } else if (fly) {
      pendingFlyToWell = true;
    }
    renderChrome();
  }

  function deselectWell() {
    cancelPendingOsrmRequests();
    selectedWell = null;
    pendingFlyToWell = false;
    hideToast();
    history.replaceState(null, '', location.pathname + location.search);
    setGeoJsonSource('selected-well', EMPTY_FC);
    renderChrome();
  }

  // --- Geolocation & Compass ---

  function updateGpsFix(pos) {
    const c = pos?.coords;
    if (!c || !Number.isFinite(c.latitude) || !Number.isFinite(c.longitude)) {
      return;
    }
    me = { lat: c.latitude, lon: c.longitude };
    gpsAccuracy = Number.isFinite(c.accuracy) ? c.accuracy : null;
    gpsSpeedMs = Number.isFinite(c.speed) ? c.speed : null;
    gpsHeadingRaw = Number.isFinite(c.heading) ? c.heading : null;
    smoothedHeading = smoothBearing(smoothedHeading, gpsHeadingRaw, gpsSpeedMs);

    syncGpsVisuals();

    if (navState) {
      const prevMode = navState.mode;
      const { state: nextState, events } = reduceNavTick(
        navState,
        { lat: me.lat, lon: me.lon, heading: gpsHeadingRaw, speed: gpsSpeedMs },
        Date.now()
      );
      navState = nextState;

      if (navState.mode === 'PREVIEW') {
        const routeData = buildRouteGeoJson(navState, me);
        setGeoJsonSource('route-road', routeData.road);
        setGeoJsonSource('route-offroad', routeData.offroad);
        renderPreviewSheet();
        return;
      }

      if (prevMode !== navState.mode && navState.mode === 'OFFROAD') {
        requestOrientationPermissionIfNeeded();
      }

      const routeData = buildRouteGeoJson(navState, me);
      setGeoJsonSource('route-road', routeData.road);
      setGeoJsonSource('route-offroad', routeData.offroad);

      for (const ev of events) {
        if (ev === 'chime_turn') playTurnChime();
        if (ev === 'chime_arrive') playArriveChime();
        if (ev === 'reroute') triggerAutoReroute();
      }

      renderNavUi();
      updateCameraForTracking();
    } else {
      if (selectedWell && !navState) {
        renderWellCard();
      }
      if (!els.res.hidden) {
        renderSearchList();
      }
      updateCameraForTracking();
    }
  }

  function startWatchPosition() {
    if (!navigator.geolocation || watchId != null) return;
    if (staleWatchId != null) {
      navigator.geolocation.clearWatch?.(staleWatchId);
      staleWatchId = null;
    }
    let erroredSync = false;
    let currentId = null;
    currentId = navigator.geolocation.watchPosition(
      (pos) => {
        if (currentId != null && staleWatchId === currentId) {
          watchId = currentId;
          staleWatchId = null;
        }
        updateGpsFix(pos);
      },
      (err) => {
        if (currentId == null) {
          erroredSync = true;
          return;
        }
        if (watchId === currentId) {
          watchId = null;
          if (err?.code === 1) {
            navigator.geolocation.clearWatch?.(currentId);
            staleWatchId = null;
          } else {
            staleWatchId = currentId;
          }
        }
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
    );
    if (erroredSync) {
      navigator.geolocation.clearWatch?.(currentId);
      watchId = null;
      staleWatchId = null;
    } else {
      watchId = currentId;
    }
  }

  function requestCurrentLocation() {
    startWatchPosition();
    if (pendingGpsPromise) return pendingGpsPromise;
    pendingGpsPromise = new Promise((resolve, reject) => {
      if (!navigator.geolocation) {
        reject(new Error('Geolocation unavailable'));
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          updateGpsFix(pos);
          resolve(me);
        },
        (err) => reject(err),
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 10000 }
      );
    }).finally(() => {
      pendingGpsPromise = null;
    });
    return pendingGpsPromise;
  }

  async function ensureGpsFix(isStillActive = () => true) {
    if (me) {
      startWatchPosition();
      return me;
    }
    showToast('Определяем местоположение GPS…', { durationMs: 3000 });
    try {
      const pt = await requestCurrentLocation();
      if (isStillActive()) {
        hideToast();
      }
      return pt;
    } catch {
      if (isStillActive()) {
        showToast('Нет доступа к геолокации. Разрешите её в настройках браузера', { durationMs: 4000 });
      }
      return null;
    }
  }

  function requestOrientationPermissionIfNeeded() {
    if (orientationPermRequested) return Promise.resolve();
    if (orientationPermPromise) return orientationPermPromise;
    const DOE = window.DeviceOrientationEvent;
    if (!DOE || typeof DOE.requestPermission !== 'function') {
      orientationPermRequested = true;
      return Promise.resolve();
    }
    try {
      orientationPermPromise = Promise.resolve(DOE.requestPermission())
        .then((res) => {
          if (res === 'granted' || res === 'denied') {
            orientationPermRequested = true;
          }
        })
        .catch(() => {})
        .finally(() => {
          orientationPermPromise = null;
        });
      return orientationPermPromise;
    } catch {
      orientationPermPromise = null;
      return Promise.resolve();
    }
  }

  function handleDeviceOrientation(ev, isAbsoluteListener) {
    if (!isAbsoluteListener && hasAbsoluteOrientation) return;
    const h = extractCompassHeading(ev);
    if (h == null) return;
    if (isAbsoluteListener) {
      hasAbsoluteOrientation = true;
    }
    compassHeading = smoothAngle(compassHeading, h, 0.3);

    const effective = getEffectiveHeading();
    if (gpsMarker && effective != null) {
      gpsMarker.setRotation(effective);
    }

    if (navState && navState.mode === 'OFFROAD') {
      const now = Date.now();
      const hudChanged =
        lastCompassHudDeg == null || Math.abs(((compassHeading - lastCompassHudDeg + 540) % 360) - 180) >= 1;
      if (hudChanged && now - lastCompassHudMs >= 50) {
        lastCompassHudMs = now;
        lastCompassHudDeg = compassHeading;
        renderNavUi();
      }

      const camChanged =
        lastCompassCamDeg == null || Math.abs(((compassHeading - lastCompassCamDeg + 540) % 360) - 180) >= 3;
      if (!overviewMode && !followPaused && trackMode === 'heading' && me && camChanged && now - lastCompassCamMs >= 250) {
        lastCompassCamMs = now;
        lastCompassCamDeg = compassHeading;
        updateCameraForTracking();
      }
    }
  }

  // --- OSRM & Navigation Flow ---

  function cancelPendingOsrmRequests() {
    routeReqSeq += 1;
    if (osrmAbortCtrl) {
      osrmAbortCtrl.abort();
      osrmAbortCtrl = null;
    }
    isFetchingRoute = false;
    isRerouting = false;
    isStartingOffroad = false;
    return routeReqSeq;
  }

  async function fetchOsrmRoute(origin, well, seq) {
    const url =
      `https://router.project-osrm.org/route/v1/driving/` +
      `${origin.lon},${origin.lat};${well.lon},${well.lat}` +
      `?overview=full&geometries=geojson&steps=true`;

    if (osrmAbortCtrl) {
      osrmAbortCtrl.abort();
    }
    const ctrl = new AbortController();
    osrmAbortCtrl = ctrl;
    const timer = setTimeout(() => ctrl.abort(), OSRM_TIMEOUT_MS);

    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) {
        throw new Error(`OSRM HTTP ${res.status}`);
      }
      const json = await res.json();
      if (ctrl.signal.aborted || seq !== routeReqSeq) {
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const route = parseOsrmRoute(json, origin, well);
      if (ctrl.signal.aborted || seq !== routeReqSeq) {
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      LS.set('kbmaps.route', { wellN: well.n, savedAt: Date.now(), osrm: json });
      return route;
    } finally {
      clearTimeout(timer);
      if (osrmAbortCtrl === ctrl) {
        osrmAbortCtrl = null;
      }
    }
  }

  function enterPreview(well, route, origin) {
    cancelSaveSheet();
    navState = createNavState({ well, route, origin, mode: 'PREVIEW' });
    overviewMode = false;
    followPaused = false;
    closeLayerPopover();
    hideToast();

    const routeData = buildRouteGeoJson(navState, origin);
    setGeoJsonSource('route-road', routeData.road);
    setGeoJsonSource('route-offroad', routeData.offroad);
    renderChrome();
    fitRouteOverview(navState);
  }

  function startActiveNavigation(nextNavState) {
    cancelSaveSheet();
    navState = nextNavState;
    overviewMode = false;
    followPaused = false;
    closeLayerPopover();
    hideToast();
    unlockAudio();
    requestOrientationPermissionIfNeeded();
    setTrackMode('heading');

    const routeData = buildRouteGeoJson(navState, me);
    setGeoJsonSource('route-road', routeData.road);
    setGeoJsonSource('route-offroad', routeData.offroad);

    acquireWakeLock();
    renderChrome();
    updateCameraForTracking();
  }

  async function handleBuildRoute() {
    if (!selectedWell || isFetchingRoute) return;
    unlockAudio();
    requestOrientationPermissionIfNeeded();

    const targetWell = selectedWell;
    const seq = cancelPendingOsrmRequests();
    isFetchingRoute = true;
    renderWellCard();

    try {
      const origin = await ensureGpsFix(() => seq === routeReqSeq && selectedWell?.n === targetWell.n && !navState);
      if (!origin || seq !== routeReqSeq || selectedWell?.n !== targetWell.n || navState) return;

      const route = await fetchOsrmRoute(origin, targetWell, seq);
      if (seq !== routeReqSeq || selectedWell?.n !== targetWell.n || navState) return;
      enterPreview(targetWell, route, me ?? origin);
    } catch {
      if (seq !== routeReqSeq || selectedWell?.n !== targetWell.n || navState) return;
      showToast('Нет ответа от дорожного сервера — можно ехать по компасу', {
        durationMs: 12000,
        actionLabel: 'Компас',
        onAction: () => {
          startOffroadDirect(targetWell, 'offline');
        }
      });
    } finally {
      if (seq === routeReqSeq) {
        isFetchingRoute = false;
      }
      renderWellCard();
    }
  }

  async function startOffroadDirect(well, reason = 'manual') {
    if (!well || isStartingOffroad) return;
    const targetWell = well;
    const seq = cancelPendingOsrmRequests();
    isStartingOffroad = true;
    renderWellCard();
    unlockAudio();
    requestOrientationPermissionIfNeeded();

    try {
      const origin = await ensureGpsFix(() => seq === routeReqSeq && selectedWell?.n === targetWell.n && !navState);
      if (!origin || seq !== routeReqSeq || selectedWell?.n !== targetWell.n || navState) return;

      selectedWell = targetWell;
      setGeoJsonSource('selected-well', wellToGeoJson(targetWell));
      const state = createNavState({
        well: targetWell,
        route: null,
        origin,
        mode: 'OFFROAD',
        offroadReason: reason
      });
      startActiveNavigation(state);
    } finally {
      if (seq === routeReqSeq) {
        isStartingOffroad = false;
      }
      renderWellCard();
    }
  }

  async function handleSwitchMode() {
    if (!navState || navState.mode === 'ARRIVED' || isFetchingRoute) return;
    unlockAudio();
    requestOrientationPermissionIfNeeded();

    if (navState.mode === 'OFFROAD') {
      const tripWell = navState.well;
      const seq = cancelPendingOsrmRequests();
      isFetchingRoute = true;
      renderNavUi();

      try {
        const origin = await ensureGpsFix(
          () => seq === routeReqSeq && Boolean(navState) && navState.mode === 'OFFROAD' && navState.well.n === tripWell.n
        );
        if (!origin || seq !== routeReqSeq || !navState || navState.mode !== 'OFFROAD' || navState.well.n !== tripWell.n) {
          return;
        }

        const route = await fetchOsrmRoute(origin, tripWell, seq);
        if (seq !== routeReqSeq || !navState || navState.mode !== 'OFFROAD' || navState.well.n !== tripWell.n) return;
        navState = switchToRoad(navState, route, me ?? origin);
        overviewMode = false;
        followPaused = false;
        const routeData = buildRouteGeoJson(navState, me ?? origin);
        setGeoJsonSource('route-road', routeData.road);
        setGeoJsonSource('route-offroad', routeData.offroad);
        renderNavUi();
        updateCameraForTracking();
      } catch {
        if (seq !== routeReqSeq || !navState || navState.mode !== 'OFFROAD' || navState.well.n !== tripWell.n) return;
        showToast('Нет ответа от дорожного сервера — продолжаем по компасу', { durationMs: 4000 });
      } finally {
        if (seq === routeReqSeq) {
          isFetchingRoute = false;
        }
        renderNavUi();
      }
    } else {
      cancelPendingOsrmRequests();
      navState = switchToCompass(navState);
      const routeData = buildRouteGeoJson(navState, me);
      setGeoJsonSource('route-road', routeData.road);
      setGeoJsonSource('route-offroad', routeData.offroad);
      renderNavUi();
      updateCameraForTracking();
    }
  }

  async function triggerAutoReroute() {
    if (isRerouting || isFetchingRoute || !navState || navState.mode !== 'NAVIGATING' || !me) return;
    const tripWell = navState.well;
    const seq = cancelPendingOsrmRequests();
    isRerouting = true;

    try {
      const route = await fetchOsrmRoute(me, tripWell, seq);
      if (seq !== routeReqSeq || !navState || navState.mode !== 'NAVIGATING' || navState.well.n !== tripWell.n) {
        return;
      }
      navState = switchToRoad(navState, route, me);
      const routeData = buildRouteGeoJson(navState, me);
      setGeoJsonSource('route-road', routeData.road);
      setGeoJsonSource('route-offroad', routeData.offroad);
      renderNavUi();
    } catch {
      if (seq !== routeReqSeq || !navState || navState.mode !== 'NAVIGATING' || navState.well.n !== tripWell.n) {
        return;
      }
      showToast('Не удалось перестроить маршрут — нет связи', {
        durationMs: 9000,
        actionLabel: 'Компас',
        onAction: () => {
          if (navState && navState.mode === 'NAVIGATING') {
            cancelPendingOsrmRequests();
            navState = switchToCompass(navState);
            const routeData = buildRouteGeoJson(navState, me);
            setGeoJsonSource('route-road', routeData.road);
            setGeoJsonSource('route-offroad', routeData.offroad);
            renderNavUi();
          }
        }
      });
    } finally {
      if (seq === routeReqSeq) {
        isRerouting = false;
      }
    }
  }

  function stopNavigation() {
    cancelPendingOsrmRequests();
    navState = null;
    overviewMode = false;
    followPaused = false;
    hideToast();
    releaseWakeLock();
    setTrackMode('off');

    setGeoJsonSource('route-road', EMPTY_FC);
    setGeoJsonSource('route-offroad', EMPTY_FC);

    if (map && mapLoaded) {
      map.easeTo({ pitch: 0, bearing: 0, duration: 400 });
    }
    renderChrome();
  }

  // --- Offline Area Saver ---

  async function hasCachedTile(url) {
    if (typeof caches === 'undefined') return false;
    try {
      if (await caches.match(url)) return true;
      const siblings = googleTileSiblings(url);
      if (siblings.length === 0) return false;
      const hits = await Promise.all(siblings.map((altUrl) => caches.match(altUrl)));
      return hits.some(Boolean);
    } catch {
      return false;
    }
  }

  async function openSaveSheet() {
    if (!map || !mapLoaded || saveAbortCtrl || (navState && navState.mode !== 'PREVIEW')) return;
    closeLayerPopover();
    closeSearchList();

    saveSheetOpen = true;
    saveMissingUrls = [];
    els.saveProgress.hidden = true;
    els.saveProgress.replaceChildren();
    els.btnSaveStart.disabled = true;
    renderChrome();

    const b = map.getBounds();
    const bounds = {
      west: b.getWest(),
      south: b.getSouth(),
      east: b.getEast(),
      north: b.getNorth()
    };
    const res = tileUrlsForBounds(bounds, map.getZoom(), activeLayer, TILE_LIMIT);
    const layerName = LAYERS[activeLayer]?.name ?? activeLayer;

    if (res.overLimit) {
      els.saveInfo.textContent =
        `Слой «${layerName}» (z${res.zMin}–${res.zMax}): выбрано ${res.totalCount} тайлов ` +
        `(лимит ${TILE_LIMIT}). Приблизьте карту, чтобы уменьшить область.`;
      return;
    }

    const seq = ++saveAnalysisSeq;
    els.saveInfo.textContent = `Слой «${layerName}» (z${res.zMin}–${res.zMax}): проверка кэша…`;

    const missing = await filterUncachedUrls(res.urls, hasCachedTile);
    if (seq !== saveAnalysisSeq || !saveSheetOpen) return;

    saveMissingUrls = missing;
    if (missing.length === 0) {
      els.saveInfo.textContent =
        `Слой «${layerName}» (z${res.zMin}–${res.zMax}): все ${res.totalCount} тайлов этой области уже в кэше.`;
      els.btnSaveStart.disabled = true;
      return;
    }

    const mb = estimateSizeMb(missing.length, activeLayer);
    els.saveInfo.textContent =
      `Слой «${layerName}» (z${res.zMin}–${res.zMax}): новых тайлов ${missing.length} из ${res.totalCount} (~${mb} МБ).`;
    els.btnSaveStart.disabled = false;
  }

  async function downloadBatchItem(url, signal) {
    const res = await fetch(url, { mode: 'no-cors', signal });
    if (!navigator.serviceWorker?.controller && typeof caches !== 'undefined' && res && (res.ok || res.type === 'opaque')) {
      const cache = await caches.open('tiles');
      await cache.put(url, res.clone());
    }
  }

  async function startSaveTiles() {
    if (saveMissingUrls.length === 0 || saveAbortCtrl) return;
    const total = saveMissingUrls.length;
    const ctrl = new AbortController();
    saveAbortCtrl = ctrl;

    els.btnSaveStart.disabled = true;
    els.saveProgress.hidden = false;

    const statusLine = document.createElement('div');
    const bar = document.createElement('progress');
    bar.max = total;
    bar.value = 0;
    els.saveProgress.replaceChildren(statusLine, bar);

    let done = 0;
    let okCount = 0;
    let failCount = 0;

    try {
      for (let i = 0; i < total; i += SAVE_BATCH_SIZE) {
        if (ctrl.signal.aborted) break;
        const batch = saveMissingUrls.slice(i, i + SAVE_BATCH_SIZE);
        const results = await Promise.allSettled(batch.map((url) => downloadBatchItem(url, ctrl.signal)));
        if (ctrl.signal.aborted) break;

        for (const r of results) {
          done += 1;
          if (r.status === 'fulfilled') okCount += 1;
          else failCount += 1;
        }
        bar.value = done;
        statusLine.textContent = `Загрузка: ${done} / ${total}`;
      }

      if (!ctrl.signal.aborted) {
        saveSheetOpen = false;
        saveAbortCtrl = null;
        renderChrome();
        showToast(
          failCount > 0
            ? `Сохранено ${okCount} из ${total} тайлов (ошибок: ${failCount})`
            : `Сохранено тайлов: ${okCount}`
        );
      }
    } finally {
      if (saveAbortCtrl === ctrl) {
        saveAbortCtrl = null;
      }
    }
  }

  function cancelSaveSheet() {
    saveAnalysisSeq += 1;
    if (saveAbortCtrl) {
      saveAbortCtrl.abort();
      saveAbortCtrl = null;
      showToast('Сохранение области отменено');
    }
    saveSheetOpen = false;
    renderChrome();
  }

  // --- Event Listeners ---

  function bindEvents() {
    els.q.addEventListener('focus', renderSearchList);
    els.q.addEventListener('input', renderSearchList);
    els.q.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const matches = rankWells(wells, els.q.value.trim(), me, 1);
        if (matches.length > 0) {
          e.preventDefault();
          selectWell(matches[0].well, true);
        }
      } else if (e.key === 'Escape') {
        closeSearchList();
        els.q.blur();
      }
    });

    els.qClear.addEventListener('click', () => {
      els.q.value = '';
      els.q.focus();
      renderSearchList();
    });

    document.addEventListener('click', (e) => {
      if (!els.searchWrap.contains(e.target)) {
        closeSearchList();
      }
      if (!els.layerPop.contains(e.target) && !els.btnLayer.contains(e.target)) {
        closeLayerPopover();
      }
    });

    els.btnLayer.addEventListener('click', () => {
      const willOpen = els.layerPop.hidden;
      els.layerPop.hidden = !willOpen;
      els.btnLayer.setAttribute('aria-expanded', String(willOpen));
    });

    els.layerPop.addEventListener('click', (e) => {
      const btn = e.target.closest('.layer-opt');
      if (!btn?.dataset?.layer) return;
      setLayer(btn.dataset.layer);
      closeLayerPopover();
    });

    els.btnTheme.addEventListener('click', () => {
      const idx = (THEME_CYCLE.indexOf(activeTheme) + 1) % THEME_CYCLE.length;
      applyTheme(THEME_CYCLE[idx]);
    });

    els.btnLoc.addEventListener('click', async () => {
      unlockAudio();
      requestOrientationPermissionIfNeeded();
      const pt = await ensureGpsFix();
      if (!pt) return;

      if (navState && (navState.mode === 'NAVIGATING' || navState.mode === 'OFFROAD')) {
        followPaused = false;
        overviewMode = false;
        setTrackMode(trackMode === 'heading' ? 'follow' : 'heading');
        renderNavUi();
        updateCameraForTracking();
        return;
      }

      if (trackMode === 'off') {
        setTrackMode('follow');
      } else if (trackMode === 'follow') {
        setTrackMode('heading');
      } else {
        setTrackMode('off');
        if (map && mapLoaded) {
          map.easeTo({ pitch: 0, bearing: 0, duration: 400 });
        }
      }
      updateCameraForTracking();
    });

    els.btnRecenter.addEventListener('click', () => {
      followPaused = false;
      overviewMode = false;
      if (trackMode === 'off') {
        setTrackMode('heading');
      }
      renderNavUi();
      updateCameraForTracking();
    });

    els.btnWellClose.addEventListener('click', deselectWell);

    els.wellCoords.addEventListener('click', async () => {
      if (!selectedWell) return;
      const text = `${selectedWell.lat.toFixed(6)}, ${selectedWell.lon.toFixed(6)}`;
      try {
        await navigator.clipboard.writeText(text);
        showToast('Координаты скопированы');
      } catch {
        showToast(text);
      }
    });

    els.btnFav.addEventListener('click', () => {
      if (!selectedWell) return;
      const n = selectedWell.n;
      fav = fav.includes(n) ? fav.filter((x) => x !== n) : [n, ...fav];
      LS.set('fav', fav);
      renderWellCard();
    });

    els.btnShare.addEventListener('click', async () => {
      if (!selectedWell) return;
      const url = `${location.origin}${location.pathname}#w=${encodeURIComponent(selectedWell.n)}`;
      const payload = { title: `Скважина № ${selectedWell.n}`, text: `Скважина № ${selectedWell.n}`, url };
      if (navigator.share) {
        try {
          await navigator.share(payload);
          return;
        } catch (err) {
          if (err?.name === 'AbortError') return;
        }
      }
      try {
        await navigator.clipboard.writeText(url);
        showToast('Ссылка скопирована');
      } catch {
        showToast(url);
      }
    });

    els.btnRoute.addEventListener('click', handleBuildRoute);
    els.btnCompass.addEventListener('click', () => {
      if (selectedWell) {
        startOffroadDirect(selectedWell, 'manual');
      }
    });

    els.btnGo.addEventListener('click', () => {
      if (!navState || navState.mode !== 'PREVIEW') return;
      const state = createNavState({
        well: navState.well,
        route: navState.route,
        origin: me ?? navState.lastPos,
        mode: 'NAVIGATING'
      });
      startActiveNavigation(state);
    });

    els.btnPrevCompass.addEventListener('click', () => {
      if (!navState || navState.mode !== 'PREVIEW') return;
      const state = switchToCompass(navState);
      startActiveNavigation(state);
    });

    els.btnPrevCancel.addEventListener('click', () => {
      cancelPendingOsrmRequests();
      navState = null;
      setGeoJsonSource('route-road', EMPTY_FC);
      setGeoJsonSource('route-offroad', EMPTY_FC);
      if (map && mapLoaded) {
        map.easeTo({ pitch: 0, bearing: 0, duration: 400 });
      }
      renderChrome();
    });

    els.btnOverview.addEventListener('click', () => {
      if (!navState || navState.mode === 'ARRIVED') return;
      overviewMode = !overviewMode;
      followPaused = false;
      renderNavUi();
      if (overviewMode) {
        fitRouteOverview(navState);
      } else {
        updateCameraForTracking();
      }
    });

    els.btnMode.addEventListener('click', handleSwitchMode);

    els.btnSound.addEventListener('click', () => {
      soundEnabled = !soundEnabled;
      LS.set('sound', soundEnabled);
      if (soundEnabled) unlockAudio();
      renderNavUi();
    });

    els.btnStop.addEventListener('click', stopNavigation);

    els.btnSave.addEventListener('click', openSaveSheet);
    els.btnSaveStart.addEventListener('click', startSaveTiles);
    els.btnSaveCancel.addEventListener('click', cancelSaveSheet);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        acquireWakeLock();
      }
    });

    window.addEventListener('deviceorientationabsolute', (e) => handleDeviceOrientation(e, true));
    window.addEventListener('deviceorientation', (e) => handleDeviceOrientation(e, false));
  }

  // --- Bootstrap ---

  applyTheme(activeTheme);
  setLayer(activeLayer);
  bindEvents();
  initMap();
  startWatchPosition();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  fetch('./wells.json')
    .then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    })
    .then((list) => {
      wells = Array.isArray(list) ? list : [];
      wellsByName = new Map(wells.map((w) => [w.n, w]));

      if (map && mapLoaded) {
        setGeoJsonSource('wells', wellsToGeoJson(wells));
      }

      const rawHash = (location.hash.match(/w=([^&]*)/) || [])[1] || '';
      let targetName = '';
      if (rawHash) {
        try {
          targetName = decodeURIComponent(rawHash);
        } catch {
          targetName = '';
        }
      }
      const hashWell = targetName
        ? (wellsByName.get(targetName) ?? rankWells(wells, targetName, null, 1)[0]?.well ?? null)
        : null;

      if (hashWell) {
        selectWell(hashWell, true);
      } else if (map && mapLoaded && !initialFitDone && wells.length > 0) {
        initialFitDone = true;
        map.fitBounds(WELLS_BOUNDS, { padding: 30, duration: 0 });
      }
    })
    .catch(() => {
      showToast('Не удалось загрузить список скважин', { durationMs: 0 });
    });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  initApp();
}
