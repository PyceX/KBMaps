import {
  haversineMeters,
  bearingDegrees,
  cardinalRu,
  distanceToPolylineMeters,
  remainingRouteMeters
} from './geo.js';

/**
 * Navigation thresholds for off-road transitions, turn chimes, rerouting, and arrival.
 */
export const NAV_THRESHOLDS = Object.freeze({
  START_OFFROAD_M: 70,
  ENTER_ROAD_M: 50,
  OFF_ROUTE_M: 70,
  REROUTE_COOLDOWN_MS: 10000,
  STEP_DONE_M: 35,
  CHIME_MIN_M: 80,
  CHIME_MAX_M: 120,
  FINAL_OFFROAD_M: 40,
  ARRIVE_M: 30
});

const OFF_ROUTE_CONFIRM_MS = 5000;

const MODIFIER_ICONS = {
  left: 'turn-left',
  right: 'turn-right',
  'slight left': 'turn-slight-left',
  'slight right': 'turn-slight-right',
  'sharp left': 'turn-sharp-left',
  'sharp right': 'turn-sharp-right',
  uturn: 'uturn',
  straight: 'straight'
};

const TURN_PHRASES = {
  left: 'Поверните налево',
  right: 'Поверните направо',
  'slight left': 'Возьмите левее',
  'slight right': 'Возьмите правее',
  'sharp left': 'Резко поверните налево',
  'sharp right': 'Резко поверните направо',
  uturn: 'Развернитесь',
  straight: 'Двигайтесь прямо'
};

const KEEP_PHRASES = {
  left: 'Держитесь левее',
  'slight left': 'Держитесь левее',
  'sharp left': 'Держитесь резко левее',
  right: 'Держитесь правее',
  'slight right': 'Держитесь правее',
  'sharp right': 'Держитесь резко правее',
  straight: 'Держитесь прямо',
  uturn: 'Развернитесь'
};

const MERGE_PHRASES = {
  left: 'Перестройтесь левее',
  'slight left': 'Перестройтесь левее',
  right: 'Перестройтесь правее',
  'slight right': 'Перестройтесь правее',
  straight: 'Выезд на дорогу'
};

const END_OF_ROAD_PHRASES = {
  left: 'В конце дороги поверните налево',
  right: 'В конце дороги поверните направо',
  'slight left': 'В конце дороги возьмите левее',
  'slight right': 'В конце дороги возьмите правее',
  'sharp left': 'В конце дороги резко налево',
  'sharp right': 'В конце дороги резко направо',
  uturn: 'В конце дороги развернитесь',
  straight: 'Конец дороги'
};

const DEPART_PHRASES = {
  left: 'Начните движение налево',
  right: 'Начните движение направо',
  'slight left': 'Начните движение левее',
  'slight right': 'Начните движение правее',
  uturn: 'Развернитесь в начале пути'
};

function fromLonLat([lon, lat]) {
  return { lat, lon };
}

function computeLineCumDist(line) {
  const cum = [0];
  for (let i = 0; i < line.length - 1; i += 1) {
    cum.push(cum[i] + haversineMeters(fromLonLat(line[i]), fromLonLat(line[i + 1])));
  }
  return cum;
}

function alongRouteDistance(pt, line, cumDist, segIndex) {
  if (!Array.isArray(line) || line.length <= 1 || segIndex < 0) {
    return 0;
  }
  const idx = Math.min(segIndex, line.length - 2);
  const a = fromLonLat(line[idx]);
  const b = fromLonLat(line[idx + 1]);
  const segLen = cumDist[idx + 1] - cumDist[idx];
  if (segLen <= 0) {
    return cumDist[idx];
  }
  const dA = haversineMeters(a, pt);
  const dB = haversineMeters(pt, b);
  const frac = Math.max(0, Math.min(1, (dA * dA - dB * dB + segLen * segLen) / (2 * segLen * segLen)));
  return cumDist[idx] + frac * segLen;
}

function advanceStepIndex(steps, startIndex, gps, gpsAlongM, allowAlong) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return 0;
  }
  let idx = Math.max(0, Math.min(startIndex, steps.length - 1));
  while (idx < steps.length - 1) {
    const step = steps[idx];
    const dStep = step?.location ? haversineMeters(gps, step.location) : Infinity;
    const passedAlong =
      allowAlong &&
      gpsAlongM != null &&
      step?.alongDistM != null &&
      gpsAlongM > step.alongDistM + NAV_THRESHOLDS.STEP_DONE_M;
    if (dStep < NAV_THRESHOLDS.STEP_DONE_M || passedAlong) {
      idx += 1;
    } else {
      break;
    }
  }
  return idx;
}

function buildOffroadView(baseState, pos, reason) {
  const { well, route } = baseState;
  const distToWellM = haversineMeters(pos, well);
  const isApproach = reason === 'approach' && route != null;
  const targetPoint = isApproach ? route.snapStart : well;
  const distToTargetM = isApproach ? haversineMeters(pos, targetPoint) : distToWellM;
  const targetBearingDeg = bearingDegrees(pos, targetPoint);

  return {
    ...baseState,
    mode: 'OFFROAD',
    offroadReason: reason,
    lastPos: pos,
    currentStep: null,
    nextStepDistM: distToTargetM,
    targetPoint,
    distToTargetM,
    targetBearingDeg,
    targetCardinal: cardinalRu(targetBearingDeg),
    distToWellM,
    remainingDistM: isApproach ? distToTargetM + route.distanceM + route.endGapM : distToWellM,
    remainingDurS: isApproach ? route.durationS : null,
    offRouteSinceMs: null,
    offRouteCount: 0,
    isOffRoute: false,
    offRouteConfirmed: false
  };
}

function buildArrivedView(baseState, pos, distToWellM) {
  const targetBearingDeg = bearingDegrees(pos, baseState.well);
  return {
    ...baseState,
    mode: 'ARRIVED',
    offroadReason: null,
    lastPos: pos,
    currentStep: null,
    nextStepDistM: 0,
    targetPoint: baseState.well,
    distToTargetM: distToWellM,
    targetBearingDeg,
    targetCardinal: cardinalRu(targetBearingDeg),
    distToWellM,
    remainingDistM: distToWellM,
    remainingDurS: 0,
    offRouteSinceMs: null,
    offRouteCount: 0,
    isOffRoute: false,
    offRouteConfirmed: false
  };
}

function buildNavigatingView(baseState, pos, tracking, polyHint = null) {
  const { route, well } = baseState;
  const poly = polyHint ?? distanceToPolylineMeters(pos, route.line);
  const cumDist = route.cumDist ?? computeLineCumDist(route.line);
  const gpsAlongM = alongRouteDistance(pos, route.line, cumDist, poly.index);
  const stepIndex = advanceStepIndex(route.steps, baseState.stepIndex ?? 0, pos, gpsAlongM, !tracking.isOffRoute);
  const currentStep = route.steps[stepIndex] ?? null;
  const targetPoint = currentStep?.location ?? route.snapEnd;
  const nextStepDistM = haversineMeters(pos, targetPoint);
  const targetBearingDeg = bearingDegrees(pos, targetPoint);
  const remRoadM = remainingRouteMeters(pos, route.line, poly.index);
  const remainingDurS = route.distanceM > 0 ? Math.round(route.durationS * (remRoadM / route.distanceM)) : 0;

  return {
    ...baseState,
    mode: tracking.mode ?? 'NAVIGATING',
    offroadReason: null,
    lastPos: pos,
    stepIndex,
    currentStep,
    nextStepDistM,
    targetPoint,
    distToTargetM: nextStepDistM,
    targetBearingDeg,
    targetCardinal: cardinalRu(targetBearingDeg),
    distToWellM: haversineMeters(pos, well),
    remainingDistM: remRoadM + route.endGapM,
    remainingDurS,
    chimeTurnStepIndex: tracking.chimeTurnStepIndex,
    offRouteSinceMs: tracking.offRouteSinceMs,
    offRouteCount: tracking.offRouteCount,
    lastRerouteAt: tracking.lastRerouteAt,
    isOffRoute: tracking.isOffRoute,
    offRouteConfirmed: tracking.offRouteConfirmed
  };
}

/**
 * Formats an OSRM step into a Russian maneuver instruction and SVG icon key.
 */
export function formatManeuverRu(step) {
  const type = typeof step?.maneuver?.type === 'string' ? step.maneuver.type.toLowerCase() : '';
  const modifier = typeof step?.maneuver?.modifier === 'string' ? step.maneuver.modifier.toLowerCase() : '';
  const roadName = typeof step?.name === 'string' ? step.name.trim() : '';

  let icon = MODIFIER_ICONS[modifier] ?? 'straight';
  let baseTitle;

  if (type === 'arrive') {
    icon = 'arrive';
    baseTitle = 'Прибытие';
  } else if (type === 'roundabout' || type === 'rotary' || type === 'roundabout turn') {
    icon = 'roundabout';
    baseTitle = 'Круговое движение';
  } else if (type === 'exit roundabout' || type === 'exit rotary') {
    icon = MODIFIER_ICONS[modifier] ?? 'turn-right';
    baseTitle = 'Съезд с кольца';
  } else if (type === 'depart') {
    baseTitle = DEPART_PHRASES[modifier] ?? 'Начните движение';
  } else if (type === 'fork') {
    baseTitle = KEEP_PHRASES[modifier] ?? 'Держитесь выбранного направления';
  } else if (type === 'merge') {
    baseTitle = MERGE_PHRASES[modifier] ?? 'Перестройтесь';
  } else if (type === 'end of road') {
    baseTitle = END_OF_ROAD_PHRASES[modifier] ?? 'Конец дороги';
  } else if (type === 'continue' || type === 'new name') {
    baseTitle = (modifier && modifier !== 'straight' ? TURN_PHRASES[modifier] : null) ?? 'Двигайтесь прямо';
  } else if (type === 'turn' || type === 'on ramp' || type === 'off ramp') {
    baseTitle = TURN_PHRASES[modifier] ?? 'Поверните';
  } else {
    baseTitle = TURN_PHRASES[modifier] ?? 'Двигайтесь прямо';
  }

  const title = roadName && type !== 'arrive' ? `${baseTitle} — ${roadName}` : baseTitle;
  return { title, icon };
}

/**
 * Parses an OSRM driving route response into geometry, formatted steps, and off-road gap metrics.
 */
export function parseOsrmRoute(json, origin, well) {
  const rawRoute = json?.code === 'Ok' && Array.isArray(json.routes) ? json.routes[0] : null;
  const line = rawRoute?.geometry?.coordinates;
  if (!rawRoute || !Array.isArray(line) || line.length === 0) {
    throw new Error('Invalid OSRM route response');
  }

  const snapStart = fromLonLat(line[0]);
  const snapEnd = fromLonLat(line[line.length - 1]);
  const startGapM = origin ? haversineMeters(origin, snapStart) : 0;
  const endGapM = well ? haversineMeters(snapEnd, well) : 0;
  const cumDist = computeLineCumDist(line);
  const distanceM = Number.isFinite(rawRoute.distance) ? rawRoute.distance : cumDist[cumDist.length - 1];
  const durationS = Number.isFinite(rawRoute.duration) ? rawRoute.duration : 0;

  const rawSteps = Array.isArray(rawRoute.legs)
    ? rawRoute.legs.flatMap((leg) => (Array.isArray(leg?.steps) ? leg.steps : []))
    : [];

  const steps = rawSteps.map((rawStep) => {
    const { title, icon } = formatManeuverRu(rawStep);
    const loc = Array.isArray(rawStep?.maneuver?.location) ? fromLonLat(rawStep.maneuver.location) : null;
    const proj = loc ? distanceToPolylineMeters(loc, line) : { index: 0 };
    const alongDistM = loc ? alongRouteDistance(loc, line, cumDist, proj.index) : null;
    return {
      name: typeof rawStep?.name === 'string' ? rawStep.name : '',
      distanceM: Number.isFinite(rawStep?.distance) ? rawStep.distance : 0,
      durationS: Number.isFinite(rawStep?.duration) ? rawStep.duration : 0,
      maneuver: rawStep?.maneuver ?? {},
      location: loc,
      alongDistM,
      title,
      icon
    };
  });

  return {
    well,
    line,
    cumDist,
    steps,
    snapStart,
    snapEnd,
    startGapM,
    endGapM,
    distanceM,
    durationS
  };
}

function initialTracking(mode = 'NAVIGATING', lastRerouteAt = null, chimeTurnStepIndex = -1) {
  return {
    mode,
    chimeTurnStepIndex,
    offRouteSinceMs: null,
    offRouteCount: 0,
    lastRerouteAt,
    isOffRoute: false,
    offRouteConfirmed: false
  };
}

/**
 * Creates the initial immutable navigation state for PREVIEW, OFFROAD, or NAVIGATING.
 */
export function createNavState({ well, route = null, origin, mode = 'NAVIGATING', offroadReason = null }) {
  const base = {
    well,
    route: route ?? null,
    mode,
    offroadReason: null,
    stepIndex: 0,
    ...initialTracking(mode),
    lastPos: origin
  };

  if (mode === 'PREVIEW') {
    if (route) {
      return buildNavigatingView(base, origin, initialTracking('PREVIEW'));
    }
    return { ...buildOffroadView(base, origin, 'offline'), mode: 'PREVIEW', offroadReason: null };
  }

  if (mode === 'OFFROAD' || !route) {
    const reason = offroadReason ?? (route ? 'manual' : 'offline');
    return buildOffroadView(base, origin, reason);
  }

  if (route.startGapM > NAV_THRESHOLDS.START_OFFROAD_M) {
    return buildOffroadView(base, origin, 'approach');
  }

  return buildNavigatingView(base, origin, initialTracking('NAVIGATING'));
}

/**
 * Switches navigation manually to direct compass OFFROAD(manual), suppressing auto-reroutes.
 */
export function switchToCompass(state) {
  const pos = state.lastPos ?? state.well;
  return buildOffroadView(state, pos, 'manual');
}

/**
 * Switches navigation back to road guidance with the supplied OSRM route and current GPS fix.
 */
export function switchToRoad(state, route, gps) {
  const pos = gps ?? state.lastPos ?? state.well;
  const tracking = initialTracking('NAVIGATING', state.lastRerouteAt ?? null);
  const resetBase = {
    ...state,
    route: route ?? null,
    stepIndex: 0,
    ...tracking
  };

  if (!route) {
    return buildOffroadView(resetBase, pos, 'offline');
  }

  const distToLine = distanceToPolylineMeters(pos, route.line).dist;
  const distToStart = haversineMeters(pos, route.snapStart);
  if (distToLine > NAV_THRESHOLDS.ENTER_ROAD_M && distToStart > NAV_THRESHOLDS.START_OFFROAD_M) {
    return buildOffroadView(resetBase, pos, 'approach');
  }

  return buildNavigatingView(resetBase, pos, tracking);
}

/**
 * Advances navigation state purely on a GPS tick and emits audio/reroute trigger events.
 */
export function reduceNavTick(state, gps, nowMs = Date.now()) {
  if (!gps || !Number.isFinite(gps.lat) || !Number.isFinite(gps.lon)) {
    return { state, events: [] };
  }
  const pos = { lat: gps.lat, lon: gps.lon };
  const distToWellM = haversineMeters(pos, state.well);
  const events = [];

  if (state.mode === 'PREVIEW') {
    return {
      state: { ...state, lastPos: pos, distToWellM },
      events
    };
  }

  if (state.mode === 'ARRIVED') {
    return {
      state: buildArrivedView(state, pos, distToWellM),
      events
    };
  }

  if (distToWellM <= NAV_THRESHOLDS.ARRIVE_M) {
    events.push('chime_arrive');
    return {
      state: buildArrivedView(state, pos, distToWellM),
      events
    };
  }

  let activeState = state;
  if (state.mode === 'OFFROAD') {
    if (state.offroadReason === 'approach' && state.route) {
      const enterPoly = distanceToPolylineMeters(pos, state.route.line);
      if (enterPoly.dist > NAV_THRESHOLDS.ENTER_ROAD_M) {
        return { state: buildOffroadView(state, pos, 'approach'), events };
      }
      // Entered road corridor: continue into NAVIGATING calculations on this tick
      activeState = {
        ...state,
        offroadReason: null,
        ...initialTracking('NAVIGATING', state.lastRerouteAt ?? null, state.chimeTurnStepIndex ?? -1)
      };
    } else {
      return {
        state: buildOffroadView(state, pos, state.offroadReason ?? 'manual'),
        events
      };
    }
  }

  const route = activeState.route;
  if (!route) {
    return { state: buildOffroadView(activeState, pos, 'offline'), events };
  }

  const distToSnapEnd = haversineMeters(pos, route.snapEnd);
  if (distToSnapEnd <= NAV_THRESHOLDS.FINAL_OFFROAD_M) {
    return { state: buildOffroadView(activeState, pos, 'final'), events };
  }

  const poly = distanceToPolylineMeters(pos, route.line);
  const isOffRoute = poly.dist > NAV_THRESHOLDS.OFF_ROUTE_M;
  let offRouteSinceMs = null;
  let offRouteCount = 0;
  let offRouteConfirmed = false;
  let lastRerouteAt = activeState.lastRerouteAt ?? null;

  if (isOffRoute) {
    offRouteSinceMs = activeState.offRouteSinceMs ?? nowMs;
    offRouteCount = (activeState.offRouteCount ?? 0) + 1;
    offRouteConfirmed = offRouteCount >= 2 || nowMs - offRouteSinceMs > OFF_ROUTE_CONFIRM_MS;
    const cooldownOk = lastRerouteAt == null || nowMs - lastRerouteAt >= NAV_THRESHOLDS.REROUTE_COOLDOWN_MS;
    if (offRouteConfirmed && cooldownOk) {
      events.push('reroute');
      lastRerouteAt = nowMs;
    }
  }

  let nextState = buildNavigatingView(
    activeState,
    pos,
    {
      mode: 'NAVIGATING',
      chimeTurnStepIndex: activeState.chimeTurnStepIndex ?? -1,
      offRouteSinceMs,
      offRouteCount,
      lastRerouteAt,
      isOffRoute,
      offRouteConfirmed
    },
    poly
  );

  const stepType = nextState.currentStep?.maneuver?.type;
  if (
    !isOffRoute &&
    nextState.currentStep &&
    stepType !== 'arrive' &&
    stepType !== 'depart' &&
    nextState.nextStepDistM >= NAV_THRESHOLDS.CHIME_MIN_M &&
    nextState.nextStepDistM <= NAV_THRESHOLDS.CHIME_MAX_M &&
    nextState.chimeTurnStepIndex !== nextState.stepIndex
  ) {
    events.push('chime_turn');
    nextState = { ...nextState, chimeTurnStepIndex: nextState.stepIndex };
  }

  return { state: nextState, events };
}
