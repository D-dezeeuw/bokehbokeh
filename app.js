import spektrum, {
  setValue, defineFn, watch, bindDOM, run, appState, computed, addAsync,
} from 'spektrum';
import {
  F_STOPS, ISOS, SHUTTERS, CONDITIONS,
  sunElevation, sceneEV, conditionFromWeather,
  shutterSeconds, snapShutter, pickIso, isoForShutter,
  bokehScore, bokehLabel, sunPhase,
  localParts, utcMsAt, fmtTime, parseQuery,
  LP_ZONES, LP_CLASSES, classifyLpPixel, trailLimit, astroIso,
  moonPhase, darknessWindow,
  analyzePixels, parseExif, exifEV, exposureOffset, SCENES, classifyScene,
  meterAngle, trackEV, streakAmount, motionLabel, fmtSeconds,
  dofCalc, fmtDist, coreWindow, compass,
  nextEclipses, eclipseAt, eclipsePhase, SOLAR_FILTERS, solarDiscEV,
  eclipseAmbientEV, sunFrameFraction, localClock, fmtCountdown, CORONA_EV,
  lightWarmth, measuredWarmth, warmthKelvinLabel,
  SENSOR_FORMATS, lensEnvelope, fastestApertureAt, lensLabel,
} from './lib.js';

// === External services ===

const geocode = async ({ name, country }) => {
  const url = new URL('https://geocoding-api.open-meteo.com/v1/search');
  url.searchParams.set('name', name);
  url.searchParams.set('count', '5');
  url.searchParams.set('language', 'en');
  url.searchParams.set('format', 'json');
  const res = await fetch(url);
  if (!res.ok) throw new Error('Geocoding failed');
  const { results } = await res.json();
  if (!results || results.length === 0) throw new Error(`No matches for "${name}"`);
  if (country) {
    const filtered = results.filter((r) => r.country_code === country);
    if (filtered.length) return filtered[0];
  }
  return results[0];
};

/** addAsync fn: reads `place` from state, returns 48h of sky data. */
const buildWeather = async () => {
  const p = appState.place;
  if (p?.lat == null) return null;
  const url = new URL('https://api.open-meteo.com/v1/forecast');
  url.searchParams.set('latitude', p.lat);
  url.searchParams.set('longitude', p.lon);
  url.searchParams.set('hourly', 'cloud_cover,weather_code,temperature_2m');
  url.searchParams.set('daily', 'sunrise,sunset');
  url.searchParams.set('timezone', 'auto');
  // Two weeks: the day-of question is "what will the light be doing
  // now", but an eclipse is a date you plan for.
  url.searchParams.set('forecast_days', '16');
  const res = await fetch(url);
  if (!res.ok) throw new Error('Weather fetch failed');
  const data = await res.json();
  return {
    offsetSec: data.utc_offset_seconds,
    cloud: data.hourly.cloud_cover,
    code: data.hourly.weather_code,
    temp: data.hourly.temperature_2m,
    sunrise: data.daily.sunrise,
    sunset: data.daily.sunset,
  };
};

/**
 * Zenith light pollution from David Lorenz's Light Pollution Atlas
 * (djlorenz.github.io), served from GitHub Pages with open CORS. The
 * atlas publishes 1024px tiles on the standard XYZ grid at z 0–6 (its
 * Leaflet overlays use tileSize 1024 with zoomOffset −2, so map zoom 8
 * maps to URL z 6). We read the single pixel under the location off a
 * canvas and classify its color into an atlas zone.
 */
const LP_TILE = (z, x, y) =>
  `https://djlorenz.github.io/astronomy/image_tiles/tiles2024/tile_${z}_${x}_${y}.png`;

const lpZoneAt = async (lat, lon, z) => {
  const n = 2 ** z;
  const xf = ((lon + 180) / 360) * n;
  const latR = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180;
  const yf = ((1 - Math.log(Math.tan(latR) + 1 / Math.cos(latR)) / Math.PI) / 2) * n;
  const x = Math.min(n - 1, Math.max(0, Math.floor(xf)));
  const y = Math.min(n - 1, Math.max(0, Math.floor(yf)));
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.src = LP_TILE(z, x, y);
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const px = Math.min(img.naturalWidth - 1, Math.floor((xf - x) * img.naturalWidth));
  const py = Math.min(img.naturalHeight - 1, Math.floor((yf - y) * img.naturalHeight));
  ctx.drawImage(img, px, py, 1, 1, 0, 0, 1, 1);
  const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
  return classifyLpPixel(r, g, b, a);
};

const fetchLpZone = async (lat, lon) => {
  try {
    return await lpZoneAt(lat, lon, 6);
  } catch {
    return await lpZoneAt(lat, lon, 4); // coarser fallback
  }
};

// === Place persistence ===

const PLACE_KEY = 'bokehbokeh:place';

const loadPlace = () => {
  try {
    const p = JSON.parse(localStorage.getItem(PLACE_KEY));
    return p?.lat != null ? p : null;
  } catch { return null; }
};

const savePlace = (p) => {
  if (p?.lat == null) return;
  try { localStorage.setItem(PLACE_KEY, JSON.stringify(p)); } catch {}
};

const UI_KEY = 'bokehbokeh:ui';
const SCENE_KEY = 'bokehbokeh:scene';

/** UI shape: {mode, lightTab, manualEV, manualCls, manualWarmth, ecFocal,
 *  ecFilter}. Tolerates the old tier integer this key used to hold —
 *  anything unreadable → defaults. */
const loadUi = () => {
  const def = {
    mode: 'day', lightTab: 'auto', manualEV: 12, manualCls: null,
    manualWarmth: null, ecFocal: 400, ecFilter: 0,
  };
  try {
    const v = JSON.parse(localStorage.getItem(UI_KEY));
    if (!v || typeof v !== 'object') return def;
    return {
      mode: ['day', 'night', 'eclipse', 'settings'].includes(v.mode) ? v.mode : 'day',
      lightTab: ['auto', 'photo', 'live', 'manual'].includes(v.lightTab) ? v.lightTab : 'auto',
      manualEV: typeof v.manualEV === 'number' ? v.manualEV : 12,
      manualCls: typeof v.manualCls === 'number' ? v.manualCls : null,
      manualWarmth: typeof v.manualWarmth === 'number' ? v.manualWarmth : null,
      ecFocal: typeof v.ecFocal === 'number' ? v.ecFocal : 400,
      ecFilter: SOLAR_FILTERS[v.ecFilter] ? v.ecFilter : 0,
    };
  } catch { return def; }
};

const saveUi = () => {
  try {
    localStorage.setItem(UI_KEY, JSON.stringify({
      mode: appState.mode,
      lightTab: appState.lightTab,
      manualEV: appState.manualEV,
      manualCls: appState.manualCls,
      manualWarmth: appState.manualWarmth,
      ecFocal: appState.ecFocal,
      ecFilter: appState.ecFilter,
    }));
  } catch {}
};

const PREFS_KEY = 'bokehbokeh:prefs';

/**
 * Gear & default-behavior preferences, set from the Settings tab.
 * openingMode/defaultLightTab are pins, not "remembers" — null means
 * "no pin, keep behaving like every other bit of UI state and just
 * pick up wherever the last visit left off" (loadUi already does that).
 */
const loadPrefs = () => {
  const def = {
    bodyBrand: '', bodyModel: '', sensorFormat: 'ff', lenses: [],
    defaultLightTab: null, openingMode: null, meterMode: 'integrated',
  };
  try {
    const v = JSON.parse(localStorage.getItem(PREFS_KEY));
    if (!v || typeof v !== 'object') return def;
    const lenses = Array.isArray(v.lenses)
      ? v.lenses.filter((l) => l && [l.minMm, l.maxMm, l.minN, l.maxN].every((n) => typeof n === 'number'))
      : [];
    return {
      bodyBrand: typeof v.bodyBrand === 'string' ? v.bodyBrand : '',
      bodyModel: typeof v.bodyModel === 'string' ? v.bodyModel : '',
      sensorFormat: SENSOR_FORMATS.some((f) => f.key === v.sensorFormat) ? v.sensorFormat : 'ff',
      lenses,
      defaultLightTab: ['auto', 'photo', 'live', 'manual'].includes(v.defaultLightTab) ? v.defaultLightTab : null,
      openingMode: ['day', 'night', 'eclipse'].includes(v.openingMode) ? v.openingMode : null,
      meterMode: v.meterMode === 'isolated' ? 'isolated' : 'integrated',
    };
  } catch { return def; }
};

const savePrefs = () => {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      bodyBrand: appState.prefBodyBrand,
      bodyModel: appState.prefBodyModel,
      sensorFormat: appState.prefSensorFormat,
      lenses: appState.prefLenses,
      defaultLightTab: appState.prefDefaultLightTab,
      openingMode: appState.prefOpeningMode,
      meterMode: appState.prefMeterMode,
    }));
  } catch {}
};

const loadScene = () => {
  try {
    const sc = JSON.parse(localStorage.getItem(SCENE_KEY));
    return sc?.markers && sc.ev != null ? sc : null;
  } catch { return null; }
};

const saveScene = (sc) => {
  try {
    if (sc) localStorage.setItem(SCENE_KEY, JSON.stringify(sc));
    else localStorage.removeItem(SCENE_KEY);
  } catch {}
};

/** Browser-timezone offset fallback until weather tells us the location's. */
const browserOffsetSec = () => -new Date().getTimezoneOffset() * 60;

const offsetSec = () => appState.wx?.data?.offsetSec ?? browserOffsetSec();

const nowMinutes = (off) => Math.min(1425, Math.round(localParts(Date.now(), off).minutes / 15) * 15);

// === Routing ===

/**
 * Deep links, one per position on the mode dial: #/day, #/night,
 * #/eclipse, #/settings. Enough to send someone straight to a screen —
 * link it, bookmark it, put it on a home screen — instead of landing
 * them on whatever tab the app happens to open on and asking them to
 * find it.
 *
 * The hash and not a real path, because Pages serves this app out of a
 * static directory: /eclipse is a file that isn't there, so the request
 * 404s before any of this runs, and the service worker would have to
 * learn to answer for URLs that aren't files. A hash never reaches a
 * server at all, which also means these links behave the same online,
 * offline and installed — no redirect rule to keep in sync.
 *
 * The segments are the mode values themselves rather than prettier
 * aliases, so there's no second list to drift out of step with the
 * first.
 */
const ROUTES = ['day', 'night', 'eclipse', 'settings'];

/** The mode a URL is asking for, or null if it isn't asking for one.
 *  Tolerates a missing leading slash and anything trailing, so both
 *  #/eclipse and #eclipse land in the same place. */
const routeMode = () => {
  const seg = location.hash.replace(/^#\/?/, '').split(/[/?]/)[0].toLowerCase();
  return ROUTES.includes(seg) ? seg : null;
};

/**
 * Point the address bar at a mode. push for a move the reader made
 * (so Back undoes it, one dial turn at a time), replace for one they
 * didn't — the opening mode, or correcting a link that named something
 * this app has never had a screen for.
 */
const writeRoute = (mode, push) => {
  const url = `${location.pathname}${location.search}#/${mode}`;
  // Swallowed like the localStorage writes above, and for the same
  // reason. history refuses an opaque origin (the app inside a
  // sandboxed iframe) and some engines throw once a page writes to it
  // too often. Either one should cost you a linkable address and
  // nothing else — the boot sequence continues past this line.
  try {
    if (push) history.pushState(null, '', url);
    else history.replaceState(null, '', url);
  } catch {}
};

// === Initial state ===

const restored = loadPlace();
setValue('place', restored);
setValue('dayIndex', 0);
setValue('timeMinutes', nowMinutes(browserOffsetSec()));
setValue('apertureIdx', F_STOPS.indexOf(1.8));
setValue('isoIdx', 0);
setValue('shutterIdx', 39); // 1/250 — a reasonable general-purpose starting point
setValue('wxOverride', -1); // -1 = auto (from forecast)
setValue('preset', 'bokeh');
setValue('geoStatus', 'idle');
setValue('searchError', '');
setValue('lpZone', null); // atlas zone index once fetched
setValue('lpOverride', -1); // -1 = auto (from atlas)
setValue('focal', 20);
const restoredScene = loadScene();
const restoredUi = loadUi();
const restoredPrefs = loadPrefs();
// Settings' openingMode/defaultLightTab are pins that override whatever
// the last session left the UI on; unset (null), the app behaves exactly
// as before and just resumes where you left it. A mode in the URL beats
// both — following a link to one is the most explicit anybody can be
// about which screen they meant, and a pin that quietly overrode it
// would make shared links land somewhere else for every reader.
const initMode = routeMode() ?? restoredPrefs.openingMode ?? restoredUi.mode;
const initLightTab = restoredPrefs.defaultLightTab ?? restoredUi.lightTab;
setValue('scene', restoredScene); // photo light-check result survives refresh
setValue('sceneError', '');
setValue('live', null); // live viewfinder reading while the camera runs
setValue('ndStops', 0); // 0 / 3 / 6 / 10 = none / ND8 / ND64 / ND1000
setValue('timer', null); // running long-exposure countdown
setValue('sheetOpen', false); // answer-bar detail sheet
setValue('distV', 55); // subject-distance slider 0–100 (log 0.3–20 m) ≈ 3 m
setValue('mode', initMode); // day | night (astro) | eclipse | settings
setValue('lightTab', initLightTab); // auto | photo | live | manual
setValue('manualEV', restoredUi.manualEV);
setValue('manualCls', restoredUi.manualCls);
setValue('manualWarmth', restoredUi.manualWarmth); // 0–1, null until first dragged
setValue('moreOpen', false); // ND + depth-of-field expander
setValue('eclipses', null); // upcoming solar eclipses here — null until searched
setValue('ecIdx', 0); // which of them is on screen
setValue('ecPos', 500); // scrub position, permille of first → last contact
setValue('ecFollow', true); // pin the scrub to the clock while the eclipse runs
setValue('ecPlaying', false);
setValue('ecFocal', restoredUi.ecFocal); // the long lens you'd point at the sun
setValue('ecFilter', restoredUi.ecFilter); // index into SOLAR_FILTERS
setValue('ecNow', Date.now()); // ticks once a second while the eclipse tab is open
setValue('ecGearOpen', false); // the nice-to-haves under the must-haves
setValue('condOpen', false); // weather-override chips under the Conditions title
setValue('locEdit', false); // location pill expanded into the search row
// --- Settings: gear & default-behavior preferences ---
setValue('prefBodyBrand', restoredPrefs.bodyBrand);
setValue('prefBodyModel', restoredPrefs.bodyModel);
setValue('prefSensorFormat', restoredPrefs.sensorFormat);
setValue('prefLenses', restoredPrefs.lenses);
setValue('prefDefaultLightTab', restoredPrefs.defaultLightTab);
setValue('prefOpeningMode', restoredPrefs.openingMode);
setValue('prefMeterMode', restoredPrefs.meterMode); // isolated (new bar) | integrated (old dial)
// The metered override follows the restored light source: a photo's
// stored EV on the photo tab, the manual dial on manual, else the model.
setValue(
  'meteredEV',
  initLightTab === 'photo' && restoredScene
    ? restoredScene.ev
    : initLightTab === 'manual'
      ? restoredUi.manualEV
      : null,
);
spektrum.tick();

// addAsync owns `wx.{loading,data,error}` and auto-runs once on registration.
const refetchWx = addAsync('wx', buildWeather);
const wxKey = (p) => (p?.lat != null ? `${p.lat},${p.lon}` : '');
let lastWxKey = wxKey(restored);

// === Derived state ===

computed('wxLoading', ['wx.loading'], (s) => s.wx?.loading ?? false);
computed('wxError', ['wx.error'], (s) => s.wx?.error ?? null);

computed('cond', ['wx.data', 'dayIndex', 'timeMinutes', 'wxOverride'], (s) => {
  const ov = s.wxOverride ?? -1;
  if (ov >= 0) return { ...CONDITIONS[ov], auto: false, temp: null, cloud: null };
  const d = s.wx?.data;
  const i = (s.dayIndex ?? 0) * 24 + Math.floor((s.timeMinutes ?? 720) / 60);
  if (!d || d.code?.[i] == null) {
    return { ...CONDITIONS[0], auto: true, temp: null, cloud: null };
  }
  const ci = conditionFromWeather(d.code[i], d.cloud[i]);
  return {
    ...CONDITIONS[ci],
    auto: true,
    temp: Math.round(d.temp[i]),
    cloud: Math.round(d.cloud[i]),
  };
});

computed('sun', ['place', 'wx.data', 'dayIndex', 'timeMinutes'], (s) => {
  const p = s.place;
  if (p?.lat == null) return null;
  const off = s.wx?.data?.offsetSec ?? browserOffsetSec();
  const utc = utcMsAt(off, Date.now(), s.dayIndex ?? 0, s.timeMinutes ?? 720);
  const elev = sunElevation(utc, p.lat, p.lon);
  return { elev: Math.round(elev * 10) / 10, ...sunPhase(elev) };
});

computed('exposure', ['sun', 'cond', 'apertureIdx', 'isoIdx', 'meteredEV', 'ndStops'], (s) => {
  if (!s.sun) return null;
  const N = F_STOPS[s.apertureIdx ?? 3] ?? 1.8;
  const iso = ISOS[s.isoIdx ?? 0] ?? 100;
  const ev = s.meteredEV ?? Math.round(sceneEV(s.sun.elev, s.cond?.penalty ?? 0) * 10) / 10;
  const nd = s.ndStops ?? 0;
  const exact = shutterSeconds(ev - nd, N, iso);
  const snap = snapShutter(exact);
  const warnings = [];
  if (exact < 1 / 8000) warnings.push('Too bright for 1/8000 — stop down or add an ND filter.');
  if (snap.t >= 1) warnings.push('Tripod territory — handheld shots will blur.');
  else if (snap.t > 1 / 50) warnings.push('Slowish shutter — brace the camera or raise ISO.');
  if (iso >= 6400) warnings.push('High ISO — expect visible noise.');
  return {
    N, iso, ev, nd,
    shutter: snap.label,
    t: snap.t,
    motion: motionLabel(snap.t),
    warning: warnings.join(' '),
  };
});

computed('timerLabel', ['timer'], (s) =>
  (s.timer ? fmtSeconds(Math.ceil(s.timer.left)) : ''));

// Depth of field for the shared focal length + main aperture; the
// subject-distance slider is log-scaled 0.3–20 m.
const DIST_MIN = 0.3;
const DIST_RANGE = 20 / 0.3;
computed('dof', ['focal', 'apertureIdx', 'distV', 'cropFactor'], (s) => {
  const focal = s.focal ?? 20;
  const N = F_STOPS[s.apertureIdx ?? 3] ?? 1.8;
  const crop = s.cropFactor ?? 1;
  const dist = DIST_MIN * Math.pow(DIST_RANGE, (s.distV ?? 55) / 100);
  const d = dofCalc(focal, N, dist, 0.03 / crop, 24 / crop);
  const pct = (m) =>
    Math.max(0, Math.min(100, (Math.log(m / DIST_MIN) / Math.log(DIST_RANGE)) * 100));
  return {
    distLabel: fmtDist(dist),
    near: fmtDist(d.near),
    far: fmtDist(d.far),
    depth: d.far === Infinity ? '∞' : fmtDist(Math.max(0, d.far - d.near)),
    hyper: fmtDist(d.hyperfocal),
    nearPct: pct(d.near),
    farPct: d.far === Infinity ? 100 : pct(d.far),
    subjPct: pct(dist),
    hyperPct: pct(d.hyperfocal),
    infinite: d.far === Infinity,
  };
});

computed('bokeh', ['apertureIdx'], (s) => {
  const score = bokehScore(F_STOPS[s.apertureIdx ?? 3] ?? 1.8);
  return { score, label: bokehLabel(score) };
});

/** The slider's own reading — a direct index lookup, same as aperture
 *  (f/{{exposure.N}}) and ISO ({{exposure.iso}}) — so it updates every
 *  frame of the drag instead of lagging behind the solved ISO. */
computed('shutterLabel', ['shutterIdx'], (s) => SHUTTERS[s.shutterIdx ?? 0]?.label ?? '');

computed('timeLabel', ['timeMinutes'], (s) => fmtTime(s.timeMinutes ?? 720));

computed('dateLabel', ['wx.data', 'dayIndex'], (s) => {
  const off = s.wx?.data?.offsetSec ?? browserOffsetSec();
  const utc = utcMsAt(off, Date.now(), s.dayIndex ?? 0, 720);
  return new Date(utc + off * 1000).toLocaleDateString('en-GB', {
    weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC',
  });
});

computed('sunTimes', ['wx.data', 'dayIndex'], (s) => {
  const d = s.wx?.data;
  const i = s.dayIndex ?? 0;
  const rise = d?.sunrise?.[i]?.slice(11, 16) ?? '';
  const set = d?.sunset?.[i]?.slice(11, 16) ?? '';
  const toPct = (hm) =>
    hm ? `${(((+hm.slice(0, 2)) * 60 + (+hm.slice(3, 5))) / 1440 * 100).toFixed(1)}%` : null;
  return { rise, set, risePct: toPct(rise), setPct: toPct(set) };
});

computed('lp', ['lpZone', 'lpOverride'], (s) => {
  const ov = s.lpOverride ?? -1;
  if (ov >= 0) {
    const c = LP_CLASSES[ov];
    return { ...c, auto: false, known: true };
  }
  const zone = s.lpZone;
  if (zone == null) {
    // Auto not available (tile unreachable / no fix yet): assume suburban.
    return { ...LP_CLASSES[2], auto: true, known: false };
  }
  const zi = LP_ZONES[zone];
  const c = LP_CLASSES[zi.cls];
  return { ...c, sqm: zi.sqm, bortle: zi.bortle, auto: true, known: true };
});

computed('astro', ['lp', 'focal', 'place', 'wx.data', 'dayIndex', 'cropFactor'], (s) => {
  const p = s.place;
  if (p?.lat == null) return null;
  const off = s.wx?.data?.offsetSec ?? browserOffsetSec();
  const day = s.dayIndex ?? 0;
  const focal = s.focal ?? 20;
  const crop = s.cropFactor ?? 1;
  const N = 2.8;
  // The 500 rule is defined against a full-frame sensor; a smaller one
  // packs more pixels into the same angle of sky, so trails show sooner.
  const t = trailLimit(focal * crop);
  const sqm = s.lp?.sqm ?? 20.9;
  const { iso, clipped } = astroIso(sqm, N, t);
  const win = darknessWindow(off, Date.now(), day, p.lat, p.lon);
  // Moon checked at the midnight that follows the selected day.
  const moon = moonPhase(utcMsAt(off, Date.now(), day + 1, 0));
  const darkLine = win.astro
    ? `Dark sky ${win.from}–${win.to}`
    : `No full darkness — deepest ${win.deepest}° at ${win.deepestAt}`;
  // Where (and whether) the Milky Way core rides tonight.
  const core = coreWindow(off, Date.now(), day, p.lat, p.lon);
  let coreLine;
  let coreAz = null;
  if (core.visible) {
    coreLine = `Core up ${core.from}–${core.to} · peaks ${core.peakAlt}° ${compass(core.peakAz)} at ${core.peakAt}`;
    coreAz = core.peakAz;
  } else if (core.maxAlt > 0) {
    coreLine = `Core stays low tonight (max ${core.maxAlt}°) — needs a flat south horizon, or head south`;
  } else {
    coreLine = 'Core below the horizon tonight';
  }
  const notes = [];
  if (moon.illum >= 60) notes.push(`${moon.icon} Bright moon (${moon.illum}%) washes out faint stars.`);
  else if (core.visible && moon.illum >= 40) notes.push(`${moon.icon} Moon at ${moon.illum}% — the core will lose contrast.`);
  if (clipped) notes.push('Needs more than ISO 12800 — use a star tracker or stack frames.');
  if (sqm < 19.3) notes.push('Bright skyglow here — for the Milky Way, head somewhere darker.');
  return {
    shutter: t >= 10 ? `${Math.round(t)}s` : `${t}s`,
    N, iso, darkLine, coreLine, coreAz,
    moonIcon: moon.icon,
    moonIllum: moon.illum,
    note: notes.join(' '),
  };
});

// === Solar eclipse ===

/** Index into the hourly forecast arrays for any UTC instant, or -1. */
const hourIndex = (utcMs, off, len) => {
  const p = localParts(Date.now(), off);
  const start = Date.UTC(p.y, p.m, p.d, 0, 0) - off * 1000;
  const i = Math.floor((utcMs - start) / 3600000);
  return i >= 0 && i < (len ?? 0) ? i : -1;
};

const dayLabel = (utcMs, off) =>
  new Date(utcMs + off * 1000).toLocaleDateString('en-GB', {
    weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  });

/** The chosen eclipse, framed as times and words rather than timestamps. */
computed('ecEvent', ['eclipses', 'ecIdx', 'wx.data', 'ecNow'], (s) => {
  const ev = s.eclipses?.[s.ecIdx ?? 0];
  if (!ev) return null;
  const off = s.wx?.data?.offsetSec ?? browserOffsetSec();
  const now = s.ecNow ?? Date.now();
  const state = now < ev.c1 ? 'upcoming' : now > ev.c4 ? 'past' : 'running';
  const mins = Math.round((ev.c4 - ev.c1) / 60000);
  // What people quote as "a 90% eclipse" is the magnitude — the bite out
  // of the sun's diameter. The area actually covered is always less.
  return {
    kind: ev.kind,
    kindLabel: ev.kind === 'total' ? 'Total' : ev.kind === 'annular' ? 'Annular' : 'Partial',
    date: dayLabel(ev.peak, off),
    magPct: Math.round(ev.mag * 100),
    obscPct: Math.round(ev.obsc * 100),
    c1Label: localClock(ev.c1, off),
    peakLabel: localClock(ev.peak, off),
    c4Label: localClock(ev.c4, off),
    durLabel: `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, '0')}m`,
    state,
    countdown: fmtCountdown(state === 'upcoming' ? ev.c1 - now : ev.c4 - now),
    sunAlt: Math.round(ev.sunAlt),
    sunAz: Math.round(ev.sunAz),
    compass: compass(ev.sunAz),
    sunDiam: ev.sunDiam,
    // Sunset can cut the show short — then the deepest bite you'll
    // actually see is not the deepest bite there is.
    setsEarly: ev.vis && ev.vis.obsc < ev.obsc - 0.01,
    visLabel: ev.vis ? localClock(ev.vis.at, off) : '',
    visPct: ev.vis ? Math.round(ev.vis.obsc * 100) : 0,
    lowSun: ev.sunAlt < 12,
    more: (s.eclipses?.length ?? 0) > 1,
    idxLabel: `${(s.ecIdx ?? 0) + 1} of ${s.eclipses?.length ?? 1}`,
  };
});

/** Cloud cover forecast for the eclipse hour, when it is close enough to have one. */
computed('ecWx', ['eclipses', 'ecIdx', 'wx.data'], (s) => {
  const ev = s.eclipses?.[s.ecIdx ?? 0];
  const d = s.wx?.data;
  if (!ev || !d) return { known: false };
  const off = d.offsetSec ?? browserOffsetSec();
  const i = hourIndex(ev.peak, off, d.code?.length);
  if (i < 0 || d.code[i] == null) return { known: false };
  const c = CONDITIONS[conditionFromWeather(d.code[i], d.cloud[i])];
  return {
    known: true,
    ...c,
    cloud: Math.round(d.cloud[i]),
    temp: Math.round(d.temp[i]),
  };
});

const SOLAR_MIN_T = 1 / 250; // fast enough to freeze the air's shimmer

/**
 * Aperture and ISO for the whole eclipse, settled once on the deepest
 * moment you'll actually see — because the entire point of shooting the
 * sun is that only one dial has to move while it happens. f/8 is where
 * the lens is sharpest and the disc needs no depth of field; ISO climbs
 * only if the deepest phase would otherwise fall past the shimmer limit.
 */
computed('ecBase', ['eclipses', 'ecIdx', 'ecFilter'], (s) => {
  const ev = s.eclipses?.[s.ecIdx ?? 0];
  if (!ev) return { N: 8, iso: 100 };
  const deep = ev.sunAlt > 0 || !ev.vis ? ev : { sunAlt: ev.vis.sunAlt, obsc: ev.vis.obsc };
  const worst = solarDiscEV(SOLAR_FILTERS[s.ecFilter ?? 0].density, deep.sunAlt, deep.obsc);
  let N = 8;
  let iso = 100;
  if (shutterSeconds(worst, N, iso) < 1 / 8000) N = 11;
  while (shutterSeconds(worst, N, iso) > SOLAR_MIN_T && iso < 800) iso *= 2;
  return { N, iso };
});

/** The eclipse at the scrubbed instant: geometry, light and settings. */
computed('ecView', ['eclipses', 'ecIdx', 'ecPos', 'ecBase', 'ecFilter', 'ecFocal', 'ecWx', 'cond', 'wx.data', 'place', 'cropFactor'], (s) => {
  const ev = s.eclipses?.[s.ecIdx ?? 0];
  const p = s.place;
  if (!ev || p?.lat == null) return null;
  const off = s.wx?.data?.offsetSec ?? browserOffsetSec();
  const t = ev.c1 + ((ev.c4 - ev.c1) * (s.ecPos ?? 500)) / 1000;
  const at = eclipseAt(t, p.lat, p.lon);
  const filter = SOLAR_FILTERS[s.ecFilter ?? 0];
  const alt = at.sunAlt;
  // Totality is a different subject: the corona, not the photosphere,
  // and the only phase where the filter comes off.
  const totality = ev.kind === 'total' && at.obsc >= 0.999;
  const discEv = totality ? CORONA_EV : solarDiscEV(filter.density, alt, at.obsc);
  const base = totality ? { N: 8, iso: 400 } : s.ecBase ?? { N: 8, iso: 100 };
  const exact = shutterSeconds(discEv, base.N, base.iso);
  const snap = snapShutter(exact);
  const solved = { N: base.N, iso: base.iso, shutter: snap.label, t: snap.t };
  // Second camera, wide lens, no filter: the landscape itself.
  const ambient = eclipseAmbientEV(
    sceneEV(alt, s.ecWx?.known ? s.ecWx.penalty : (s.cond?.penalty ?? 0)),
    at.obsc,
  );
  const ambIso = pickIso(ambient, 5.6, 1 / 60);
  const ambSnap = snapShutter(shutterSeconds(ambient, 5.6, ambIso));
  const focal = s.ecFocal ?? 400;
  const crop = s.cropFactor ?? 1;
  const frame = sunFrameFraction(focal, at.sunRad * 2, 24 / crop);
  const phase = eclipsePhase(at.obsc, t, ev, ev.kind);
  const warnings = [];
  if (totality && filter.density > 0) {
    warnings.push('Totality — the filter comes off now, or you photograph nothing. Back on the instant the first bead of photosphere returns.');
  } else if (filter.density === 0 && !totality) {
    warnings.push('No filter: this only ever works during totality, inside the path. On a partial sun it wrecks the shutter, the sensor and your eye.');
  } else if (exact < 1 / 8000) {
    warnings.push('Too bright even at 1/8000 — stop down further or add density.');
  } else if (exact > 1 / 100) {
    warnings.push(`By now the sun is dim enough to need another stop or two of ISO — ${base.iso} won't hold a sharp frame here.`);
  }
  if (alt < 0) {
    warnings.push('The sun is below the horizon at this moment — nothing to see from here.');
  } else if (alt < 5) {
    warnings.push(`Sun only ${alt.toFixed(1)}° up: a flat horizon is not optional, and this close to it the haze decides the exposure, not the arithmetic. Take the shutter from the histogram.`);
  }
  return {
    timeLabel: localClock(t, off),
    obsc: at.obsc,
    obscPct: Math.round(at.obsc * 100),
    magPct: Math.round(at.mag * 100),
    phase: phase.label,
    icon: phase.icon,
    totality,
    sunAlt: Math.round(alt * 10) / 10,
    sunAz: Math.round(at.sunAz),
    compass: compass(at.sunAz),
    // Moon offset in sun radii — straight into the SVG.
    mx: at.dx / at.sunRad,
    my: -at.dy / at.sunRad,
    mr: at.moonRad / at.sunRad,
    filterLabel: totality ? 'filter off — corona' : filter.short,
    discLabel: totality ? '🌑 The corona, filter off' : '🛡️ The disc, through the filter',
    discSub: totality
      ? 'mid-corona — bracket 1/1000 to 1s, it spans ten stops'
      : `EV ${discEv} on the sun itself`,
    ev: discEv,
    ...solved,
    framePct: Math.round(frame * 1000) / 10,
    frameMm: Math.round(focal * Math.tan(at.sunRad * 2 * (Math.PI / 180)) * 100) / 100,
    crop,
    ambientEv: ambient,
    ambientShutter: ambSnap.label,
    ambientIso: ambIso,
    warning: warnings.join(' '),
  };
});

/** What to put in the bag, decided by the eclipse rather than by a listicle. */
const gearList = (s) => {
  const e = s.ecEvent;
  if (!e) return [];
  const focal = s.ecFocal ?? 400;
  const framePct = Math.round(sunFrameFraction(focal, e.sunDiam) * 1000) / 10;
  const filter = SOLAR_FILTERS[s.ecFilter ?? 0];
  const out = [
    {
      icon: '🛡️',
      tone: filter.density === 0 ? 'warn' : 'must',
      text: filter.density === 0
        ? 'A full-aperture solar filter. Nothing in this panel is safe without one outside totality.'
        : `A full-aperture ${filter.short} solar filter, mounted in front of the lens and taped so wind can't lift it. Never a filter that screws in behind the glass.`,
    },
    {
      icon: '👓',
      tone: 'must',
      text: 'Eclipse glasses (ISO 12312-2) for you and everyone standing next to you. Framing goes through live view — never the optical finder.',
    },
    {
      icon: '🔭',
      // Too short a lens is the one mistake you cannot fix on the day.
      tone: focal >= 300 ? 'good' : 'must',
      text: focal >= 300
        ? `Your long lens: at ${focal}mm the sun is ${framePct}% of the frame height — the bite of the moon reads clearly.`
        : `${focal}mm leaves the sun at ${framePct}% of the frame height — a dot. Bring 300mm or more if you want the crescent itself.`,
    },
    { icon: '🧱', tone: 'good', text: `A tripod, and a sturdy head: ${focal}mm magnifies every nudge as much as it magnifies the sun.` },
    { icon: '⏱️', tone: 'good', text: 'Remote release or the 2-second timer, and manual focus set on the sun\'s limb at maximum magnification — autofocus hunts on a low-contrast disc.' },
    { icon: '🔋', tone: 'good', text: 'Spare batteries and card space. Shoot bursts of 5–10 at each phase and keep the sharpest — the air, not the lens, sets the limit.' },
  ];
  if (e.kind === 'total' || e.kind === 'annular') {
    out.push({
      icon: e.kind === 'total' ? '🌑' : '💍',
      tone: 'must',
      text: e.kind === 'total'
        ? 'You are inside the path: the filter comes off for totality and goes straight back on at the first bead. Rehearse that move, set a phone alarm for it — and spend at least thirty seconds of it looking, not framing.'
        : 'You are inside the annular path: the ring never dims the way totality does. The filter stays on from first contact to last, no exceptions.',
    });
  }
  if (e.lowSun) {
    out.push({
      icon: '🧭',
      tone: 'must',
      text: `The sun sits ${e.sunAlt}° above the horizon in the ${e.compass} at maximum. Scout a spot with a clear low view that way — a dyke, a beach, a roof.`,
    });
    out.push({
      icon: '🌫️',
      tone: 'tip',
      text: 'That low, you shoot through a lot of air: expect softness and a reddening sun. Frames stacked from a burst beat any amount of fiddling with exposure.',
    });
  }
  if (e.setsEarly) {
    out.push({
      icon: '🌅',
      tone: 'tip',
      text: `The sun sets mid-eclipse — the deepest you'll see from here is about ${e.visPct}% covered around ${e.visLabel}. A foreground makes that a better photo than a bare disc anyway.`,
    });
  }
  if (s.ecWx?.known) {
    out.push({
      icon: s.ecWx.cloud >= 60 ? '☁️' : '🌤️',
      tone: s.ecWx.cloud >= 60 ? 'warn' : 'good',
      text: s.ecWx.cloud >= 60
        ? `Forecast for that hour: ${s.ecWx.cloud}% cloud. Have a plan B location, and check again closer to the day.`
        : `Forecast for that hour: ${s.ecWx.cloud}% cloud, ${s.ecWx.temp}°. Looking usable.`,
    });
  }
  out.push({ icon: '📷', tone: 'tip', text: 'A second body with a wide lens: the light goes flat and strange near maximum, and that\'s the picture nobody else brings home.' });
  out.push({ icon: '🕳️', tone: 'tip', text: 'A colander, or a card with a pinhole. Every gap projects a little crescent on the ground — the easiest photo of the day.' });
  return out;
};

// Split so the panel opens with the things you cannot improvise on the
// day, and the rest waits behind a tap.
computed('ecGear', ['ecEvent', 'ecWx', 'ecFocal', 'ecFilter'], (s) =>
  gearList(s).filter((g) => g.tone === 'must' || g.tone === 'warn'));

computed('ecGearMore', ['ecEvent', 'ecWx', 'ecFocal', 'ecFilter'], (s) =>
  gearList(s).filter((g) => g.tone !== 'must' && g.tone !== 'warn'));

computed('liveView', ['live'], (s) => {
  const lv = s.live;
  if (!lv) return null;
  return { ...SCENES[lv.cls], ev: lv.ev, measured: lv.measured };
});

computed('sceneView', ['scene'], (s) => {
  const sc = s.scene;
  if (!sc) return null;
  const c = SCENES[sc.cls];
  return {
    ...c,
    ev: sc.ev,
    exif: sc.exif,
    rawEv: sc.rawEv,
    renderLabel: sc.offset == null ? '' : `${sc.offset >= 0 ? '+' : ''}${sc.offset}`,
    mean: sc.markers.mean,
    contrast: sc.markers.contrast,
    warmth: sc.markers.warmth,
    clipHi: sc.markers.clipHi,
  };
});

// === Gear & settings ===

/** Nearest F_STOPS rung to a target aperture, by stop distance — same
 *  matching shape as isoForShutter/astroIso's ladder snaps. */
const nearestFStop = (target) =>
  F_STOPS.reduce((best, f) => (Math.abs(Math.log2(f / target)) < Math.abs(Math.log2(best / target)) ? f : best));

computed('cropFactor', ['prefSensorFormat'], (s) =>
  SENSOR_FORMATS.find((f) => f.key === (s.prefSensorFormat ?? 'ff'))?.crop ?? 1);

computed('sensorFormatLabel', ['prefSensorFormat'], (s) =>
  SENSOR_FORMATS.find((f) => f.key === (s.prefSensorFormat ?? 'ff'))?.label ?? 'Full-frame');

computed('cocLabel', ['cropFactor'], (s) => (Math.round((0.03 / (s.cropFactor ?? 1)) * 1000) / 1000).toString());

computed('lensEnv', ['prefLenses'], (s) => lensEnvelope(s.prefLenses));

computed('lensListView', ['prefLenses'], (s) =>
  (s.prefLenses ?? []).map((l) => ({ ...l, label: lensLabel(l) })));

/** The wide/normal slider (DOF + Night sky share `focal`): widened to the
 *  kit's own range only when that kit actually reaches into this end of
 *  the spectrum — an all-tele bag shouldn't collapse this slider's range
 *  to something you can never use it for. */
computed('wideFocalBounds', ['lensEnv'], (s) =>
  (s.lensEnv && s.lensEnv.min <= 85) ? s.lensEnv : { min: 14, max: 85 });

/** The eclipse lens slider, same idea from the tele end. */
computed('teleFocalBounds', ['lensEnv'], (s) =>
  (s.lensEnv && s.lensEnv.max >= 100) ? s.lensEnv : { min: 20, max: 800 });

/** The fastest aperture the owned kit can actually deliver at the DOF/
 *  night slider's current focal length — feeds the Max bokeh preset. */
computed('gearFastestN', ['prefLenses', 'focal'], (s) =>
  fastestApertureAt(s.prefLenses, s.focal ?? 20));

computed('bokehPresetDesc', ['gearFastestN'], (s) =>
  s.gearFastestN != null
    ? `f/${nearestFStop(s.gearFastestN)} wide open — your fastest, at this focal length`
    : 'f/1.8 wide open — melted background');

/**
 * The old integrated dial is the default: the analog needle and the
 * labelled light-source tabs say what they are on sight, where the
 * isolated bar asks you to already know what two unlabelled vertical
 * gradients mean. Anyone who has picked the bar in Settings keeps it —
 * only the never-chosen case moves.
 */
computed('isolatedMeter', ['prefMeterMode'], (s) => (s.prefMeterMode ?? 'integrated') === 'isolated');

/**
 * Where the isolated meter bar belongs: the modes whose settings the
 * ambient light actually drives. Settings has no scene at all, and
 * Eclipse shoots the sun's own disc through a solar filter — its
 * exposure comes from the filter and the air mass, not from how bright
 * the afternoon is, so a strip of ambient readings beside that panel is
 * one more column of numbers that changes nothing you'd do.
 */
computed('showMeterBar', ['isolatedMeter', 'mode'], (s) =>
  s.isolatedMeter && s.mode !== 'settings' && s.mode !== 'eclipse');

/** Whether the Photo/Live detail panels should be reachable right now:
 *  Daylight only in the old integrated layout (unchanged behavior),
 *  wherever the isolated bar is showing otherwise — those panels are
 *  driven from its source buttons, so they follow it exactly rather
 *  than outliving it on a tab that has no way to switch them off. */
computed('showPhotoPanel', ['mode', 'lightTab', 'isolatedMeter', 'showMeterBar'], (s) =>
  s.lightTab === 'photo' && (s.isolatedMeter ? s.showMeterBar : s.mode === 'day'));

computed('showLivePanel', ['mode', 'lightTab', 'isolatedMeter', 'showMeterBar'], (s) =>
  s.lightTab === 'live' && (s.isolatedMeter ? s.showMeterBar : s.mode === 'day'));

// === Light meter (isolated bar) ===

/**
 * "How much light is there right now", on the shared 0–16 scale, for
 * whichever mode is on screen. Eclipse mode reads the actual ambient —
 * the daylight the moon has left you — rather than the wildly different
 * filtered-disc scale; the other two modes already share one EV model
 * regardless of mode (Night just reads very low on it).
 */
computed('meterEV', ['exposure', 'ecView', 'mode'], (s) => {
  if (s.mode === 'eclipse' && s.ecView) return s.ecView.ambientEv;
  return s.exposure?.ev ?? null;
});

computed('meterBrightPct', ['meterEV'], (s) =>
  s.meterEV == null ? 0 : Math.max(0, Math.min(100, (s.meterEV / 16) * 100)));

/**
 * Warmth score (0–1) for whichever source is active: the manual dial
 * while dragging it yourself, a measured photo/live reading while one
 * is loaded on that tab, otherwise the sun-elevation model — same
 * priority order `exposure`/`meteredEV` already use for brightness.
 */
computed('meterWarmth', ['lightTab', 'manualWarmth', 'scene', 'live', 'sun', 'cond'], (s) => {
  if (s.lightTab === 'manual') return s.manualWarmth ?? 0.5;
  if (s.lightTab === 'photo' && s.scene?.markers) return measuredWarmth(s.scene.cls, s.scene.markers.warmth);
  if (s.lightTab === 'live' && s.live?.warmth != null) return measuredWarmth(s.live.cls, s.live.warmth);
  if (!s.sun) return 0.5;
  return lightWarmth(s.sun.elev, s.cond?.penalty ?? 0);
});

computed('meterWarmPct', ['meterWarmth'], (s) => (s.meterWarmth ?? 0.5) * 100);

computed('meterWarmLabel', ['meterWarmth'], (s) => warmthKelvinLabel(s.meterWarmth ?? 0.5));

// === Presets & auto-solve ===

const PRESET_APERTURE = { bokeh: 1.8, deep: 11 };

/** Scene EV read straight from state — `exposure` may not have
 *  re-derived yet when a watch fires in the same tick pass. A photo-
 *  metered EV overrides the sun/weather model until cleared. */
const currentEV = () =>
  appState.meteredEV ?? sceneEV(appState.sun?.elev ?? 30, appState.cond?.penalty ?? 0);

const applyPreset = (kind) => {
  let N = PRESET_APERTURE[kind];
  if (!N) return;
  // Max bokeh means "wide open" — with lenses on file, that's the
  // fastest your own kit can actually hit at the current focal length,
  // not a hardcoded f/1.8 that might be faster than anything you own.
  if (kind === 'bokeh' && appState.gearFastestN != null) {
    N = nearestFStop(appState.gearFastestN);
  }
  setValue('apertureIdx', F_STOPS.indexOf(N));
  setValue('isoIdx', ISOS.indexOf(pickIso(currentEV(), N)));
};

/**
 * Re-solve settings for the current light. In a preset, the preset
 * owns aperture + ISO; in custom mode the aperture is the user's
 * creative choice, so only ISO is solved (auto-ISO, like a camera).
 */
const autoSolve = () => {
  const kind = appState.preset;
  if (kind === 'bokeh' || kind === 'deep') {
    applyPreset(kind);
    return;
  }
  const N = F_STOPS[appState.apertureIdx ?? 3] ?? 1.8;
  setValue('isoIdx', ISOS.indexOf(pickIso(currentEV(), N)));
};

// === Actions ===

const tryGeolocate = () => {
  if (!navigator.geolocation) {
    setValue('geoStatus', 'denied');
    return;
  }
  setValue('geoStatus', 'asking');
  navigator.geolocation.getCurrentPosition(
    async ({ coords }) => {
      const lat = +coords.latitude.toFixed(4);
      const lon = +coords.longitude.toFixed(4);
      const label = `${Math.abs(lat)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lon)}°${lon >= 0 ? 'E' : 'W'}`;
      setValue('place', { name: label, country: '', lat, lon });
      setValue('geoStatus', 'ok');
      setValue('locEdit', false);
      // Best-effort reverse geocode for a friendly name; lat/lon are
      // unchanged so this never triggers a second weather fetch.
      try {
        const res = await fetch(
          `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=en`,
        );
        if (res.ok) {
          const d = await res.json();
          const name = d.city || d.locality || d.principalSubdivision;
          if (name) setValue('place', { name, country: d.countryCode || '', lat, lon });
        }
      } catch {}
    },
    () => {
      setValue('geoStatus', 'denied');
      if (appState.place?.lat == null) {
        setValue('place', { name: 'Rotterdam', country: 'NL', lat: 51.9244, lon: 4.4777 });
      }
    },
    { timeout: 8000, maximumAge: 600000 },
  );
};

defineFn('useMyLocation', tryGeolocate);

defineFn('searchCity', async () => {
  const input = spektrum.refs.searchInput;
  const raw = (input?.value || '').trim();
  if (!raw) return;
  setValue('searchError', '');
  try {
    const hit = await geocode(parseQuery(raw));
    setValue('place', {
      name: hit.name,
      country: hit.country_code || '',
      lat: hit.latitude,
      lon: hit.longitude,
    });
    setValue('geoStatus', 'ok');
    setValue('locEdit', false);
  } catch (err) {
    setValue('searchError', err.message || 'Search failed');
  }
});

defineFn('setNow', () => {
  setValue('dayIndex', 0);
  setValue('timeMinutes', nowMinutes(offsetSec()));
});

defineFn('setCond', (_el, _state, _delta, value) => {
  setValue('wxOverride', value);
  // Commit so cond (and sun) reflect the new pick, then re-solve the
  // settings for the light under these conditions.
  spektrum.tick();
  autoSolve();
});

defineFn('presetBokeh', () => { setValue('preset', 'bokeh'); applyPreset('bokeh'); });
defineFn('presetDeep', () => { setValue('preset', 'deep'); applyPreset('deep'); });

/** Any manual slider move drops out of preset mode. */
defineFn('unpreset', () => {
  if (appState.preset !== 'custom') setValue('preset', 'custom');
});

/**
 * Shutter is the third leg of the triangle: dragging it holds aperture
 * (the "look") fixed and solves ISO to hit the target time. One-way,
 * like aperture/ISO already are toward each other — aperture and ISO
 * drags never rewrite one another's slider position, so shutter
 * doesn't rewrite theirs (or its own) either. An earlier version tried
 * to also mirror shutterIdx to the achieved exposure whenever aperture/
 * ISO/light changed elsewhere, guarded by a flag to keep that from
 * fighting the user's own drag — two things writing the same value
 * with only event-ordering assumptions keeping them apart. Simpler and
 * more robust to just not do the mirroring: the footer/sheet always
 * show the real achieved shutter regardless of where this slider sits.
 * Reads the slider element directly — action listeners fire before the
 * data-model commit (see applyManualEV).
 */
defineFn('applyShutter', (el) => {
  const idx = parseInt(el?.value, 10);
  if (!Number.isFinite(idx) || !SHUTTERS[idx]) return;
  if (appState.preset !== 'custom') setValue('preset', 'custom');
  const N = F_STOPS[appState.apertureIdx ?? 3] ?? 1.8;
  const nd = appState.ndStops ?? 0;
  setValue('isoIdx', ISOS.indexOf(isoForShutter(currentEV() - nd, N, SHUTTERS[idx].t)));
});

defineFn('setLp', (_el, _state, _delta, value) => setValue('lpOverride', value));

defineFn('toggleCond', () => setValue('condOpen', !appState.condOpen));

// --- Photo light check ---

/** Paint a frame source (image or video), center-cropped square, onto the thumb canvas. */
const drawThumb = (src, sw, sh) => {
  const th = spektrum.refs.sceneThumb;
  if (!th || !src || !sw || !sh) return;
  const s = Math.min(sw, sh);
  th.getContext('2d').drawImage(src, (sw - s) / 2, (sh - s) / 2, s, s, 0, 0, th.width, th.height);
};

const drawHist = (hist) => {
  const hc = spektrum.refs.sceneHist;
  if (!hc || !hist) return;
  const ctx = hc.getContext('2d');
  ctx.clearRect(0, 0, hc.width, hc.height);
  const max = Math.max(...hist, 1);
  const bw = hc.width / hist.length;
  for (let i = 0; i < hist.length; i++) {
    const h = (hist[i] / max) * (hc.height - 3);
    const shade = 60 + Math.round((i / hist.length) * 180);
    ctx.fillStyle = `rgb(${shade + 15}, ${Math.round(shade * 0.75)}, ${Math.round(shade * 0.3)})`;
    ctx.fillRect(i * bw + 0.5, hc.height - h, bw - 1, h);
  }
};

/** Restore the thumb + histogram of a persisted scene after a refresh. */
const restoreScenePreview = (sc) => {
  if (!sc) return;
  drawHist(sc.markers?.hist);
  if (!sc.thumb) return;
  const img = new Image();
  img.src = sc.thumb;
  img.decode().then(() => drawThumb(img, img.naturalWidth, img.naturalHeight)).catch(() => {});
};

defineFn('analyzePhoto', async (el) => {
  const file = el?.files?.[0];
  if (!file) return;
  setValue('sceneError', '');
  try {
    // EXIF says which exposure the camera applied; only combined with
    // how bright the frame actually rendered do we know the scene light.
    let rawEv = null;
    try {
      const exif = parseExif(await file.arrayBuffer());
      if (exif) rawEv = exifEV(exif);
    } catch {}

    const url = URL.createObjectURL(file);
    const img = new Image();
    img.src = url;
    await img.decode();
    // Downscale for analysis — markers are resolution-independent.
    const scale = 96 / Math.max(img.naturalWidth, img.naturalHeight);
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    const markers = analyzePixels(ctx.getImageData(0, 0, w, h));

    // A dark render means less scene light than the settings imply; a
    // bright render (beach whites) means more. Correct the EXIF EV by
    // the rendered offset before classifying.
    let ev = null;
    let offset = null;
    if (rawEv != null) {
      offset = exposureOffset(markers.mean, markers.clipHi, markers.clipLo);
      ev = Math.round((rawEv + offset) * 10) / 10;
    }
    const cls = classifyScene(markers, ev);
    const scene = { cls, ev: ev ?? SCENES[cls].ev, exif: ev != null, rawEv, offset, markers };
    drawThumb(img, img.naturalWidth, img.naturalHeight);
    drawHist(markers.hist);
    URL.revokeObjectURL(url);
    // Persist the whole analysis (incl. the small thumb) so a refresh
    // brings the light check straight back.
    try { scene.thumb = spektrum.refs.sceneThumb?.toDataURL('image/jpeg', 0.72); } catch {}
    setValue('scene', scene);
    setValue('meteredEV', scene.ev);
    saveScene(scene);
    spektrum.tick();
    autoSolve();
  } catch {
    setValue('sceneError', 'Could not read that photo — try a JPG or PNG.');
  }
  el.value = ''; // same file can be re-picked later
});

/** Manual scene correction. A measured (EXIF) EV stays authoritative;
 *  pixel-estimated photos adopt the chosen class's representative EV. */
defineFn('setScene', (_el, _state, _delta, value) => {
  const sc = appState.scene;
  if (!sc) return;
  const next = { ...sc, cls: value, ev: sc.exif ? sc.ev : SCENES[value].ev };
  setValue('scene', next);
  setValue('meteredEV', next.ev);
  saveScene(next);
  spektrum.tick();
  autoSolve();
});

defineFn('clearScene', () => {
  setValue('scene', null);
  setValue('meteredEV', null);
  saveScene(null);
  spektrum.tick();
  autoSolve();
});

// --- Light source tabs / mode / layout ---

defineFn('setTab', (_el, _state, _delta, value) => {
  const prev = appState.lightTab;
  if (prev === value) return;
  if (prev === 'live') stopLive();
  setValue('lightTab', value);
  if (value === 'auto') setValue('meteredEV', null);
  else if (value === 'photo') setValue('meteredEV', appState.scene?.ev ?? null);
  else if (value === 'manual') {
    // Seed both dials from whatever's currently active, the first time
    // each is touched — after that a manual value is a deliberate choice
    // and switching tabs away and back shouldn't quietly overwrite it.
    if (appState.manualEV == null) setValue('manualEV', appState.exposure?.ev ?? 12);
    if (appState.manualWarmth == null) setValue('manualWarmth', appState.meterWarmth ?? 0.5);
    setValue('meteredEV', appState.manualEV ?? appState.exposure?.ev ?? 12);
  }
  spektrum.tick();
  autoSolve();
  saveUi();
});

/** Everything a mode switch does apart from the history entry, so the
 *  dial and an arriving URL (a link, the Back button) can share it.
 *  Reports whether anything actually moved. */
const enterMode = (value) => {
  if (appState.mode === value) return false;
  if (value !== 'day') stopLive();
  setValue('mode', value);
  setValue('sheetOpen', false);
  spektrum.tick();
  saveUi();
  return true;
};

defineFn('setMode', (_el, _state, _delta, value) => {
  if (!enterMode(value)) return;
  writeRoute(value, true);
});

defineFn('setManualScene', (_el, _state, _delta, value) => {
  setValue('manualCls', value);
  setValue('manualEV', SCENES[value].ev);
  setValue('meteredEV', SCENES[value].ev);
  spektrum.tick();
  autoSolve();
  saveUi();
});

/** Read the slider element directly: action listeners fire before the
 *  data-model listener commits, so appState.manualEV is one step stale. */
defineFn('applyManualEV', (el) => {
  const v = parseFloat(el?.value);
  if (!Number.isFinite(v)) return;
  setValue('manualCls', null);
  setValue('manualEV', v);
  setValue('meteredEV', v);
  spektrum.tick();
  autoSolve();
  saveUi();
});

/** The isolated meter bar's warmth thermometer, dragged directly —
 *  same read-the-element-directly reasoning as applyManualEV. Doesn't
 *  feed exposure math, just the readout and the Kelvin label. */
defineFn('applyManualWarmth', (el) => {
  const v = parseFloat(el?.value);
  if (!Number.isFinite(v)) return;
  setValue('manualWarmth', v);
  saveUi();
});

defineFn('toggleLocEdit', () => setValue('locEdit', !appState.locEdit));
defineFn('toggleMore', () => setValue('moreOpen', !appState.moreOpen));

defineFn('setNd', (_el, _state, _delta, value) => setValue('ndStops', value));

defineFn('toggleSheet', () => setValue('sheetOpen', !appState.sheetOpen));

// --- Long-exposure countdown timer ---

let timerInterval = 0;
let wakeLock = null;

const releaseWakeLock = () => {
  wakeLock?.release?.().catch(() => {});
  wakeLock = null;
};

const acquireWakeLock = async () => {
  try { wakeLock = await navigator.wakeLock?.request?.('screen'); } catch {}
};

const beep = () => {
  try {
    const ac = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.connect(gain);
    gain.connect(ac.destination);
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.25, ac.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + 0.7);
    osc.start();
    osc.stop(ac.currentTime + 0.7);
  } catch {}
};

const stopTimer = (finished) => {
  clearInterval(timerInterval);
  timerInterval = 0;
  releaseWakeLock();
  if (appState.timer) setValue('timer', null);
  if (finished) beep();
};

defineFn('startTimer', () => {
  const t = appState.exposure?.t;
  if (!t || t < 1 || timerInterval) return;
  const end = Date.now() + t * 1000;
  setValue('timer', { total: t, left: t });
  acquireWakeLock();
  timerInterval = setInterval(() => {
    const left = (end - Date.now()) / 1000;
    if (left <= 0) {
      stopTimer(true);
      return;
    }
    setValue('timer', { total: t, left });
  }, 100);
});

defineFn('cancelTimer', () => stopTimer(false));

// --- Live viewfinder meter ---

let liveStream = null;
let liveTimer = 0;
let lastLiveMarkers = null;
const liveCanvas = document.createElement('canvas');

const stopLive = () => {
  clearInterval(liveTimer);
  liveTimer = 0;
  liveStream?.getTracks().forEach((t) => t.stop());
  liveStream = null;
  lastLiveMarkers = null;
  const video = spektrum.refs.liveVideo;
  if (video) video.srcObject = null;
  if (appState.live) setValue('live', null);
};

/** Sample the viewfinder ~2×/s through the same pipeline as photos. */
const liveAnalyze = () => {
  const video = spektrum.refs.liveVideo;
  if (!video || !liveStream || video.readyState < 2 || !video.videoWidth) return;
  const scale = 96 / Math.max(video.videoWidth, video.videoHeight);
  const w = Math.max(1, Math.round(video.videoWidth * scale));
  const h = Math.max(1, Math.round(video.videoHeight * scale));
  liveCanvas.width = w;
  liveCanvas.height = h;
  const ctx = liveCanvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, w, h);
  const markers = analyzePixels(ctx.getImageData(0, 0, w, h));
  lastLiveMarkers = markers;
  // Android Chrome can report the sensor's actual exposure; combined with
  // the rendered brightness that's a real meter. Elsewhere: look-based.
  let ev = null;
  let measured = false;
  const raw = trackEV(liveStream.getVideoTracks()[0]?.getSettings?.() ?? {});
  if (raw != null) {
    ev = Math.round((raw + exposureOffset(markers.mean, markers.clipHi, markers.clipLo)) * 10) / 10;
    measured = true;
  }
  const cls = classifyScene(markers, ev);
  ev = ev ?? SCENES[cls].ev;
  const prev = appState.live;
  if (!prev || prev.ev !== ev || prev.cls !== cls) {
    setValue('live', { ev, cls, measured, warmth: markers.warmth });
  }
};

defineFn('startLive', async () => {
  setValue('sceneError', '');
  stopLive();
  try {
    liveStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment' },
      audio: false,
    });
    const video = spektrum.refs.liveVideo;
    video.srcObject = liveStream;
    await video.play();
    liveAnalyze();
    if (!appState.live) setValue('live', { ev: appState.exposure?.ev ?? 12, cls: 1, measured: false });
    liveTimer = setInterval(liveAnalyze, 500);
  } catch {
    stopLive();
    setValue('sceneError', 'Camera unavailable — allow access, or use a photo instead.');
  }
});

defineFn('stopLive', stopLive);

/** Freeze the current viewfinder reading into the scene pipeline. */
defineFn('useLiveReading', () => {
  const lv = appState.live;
  const video = spektrum.refs.liveVideo;
  if (!lv || !lastLiveMarkers || !video) return;
  const scene = {
    cls: lv.cls,
    ev: lv.ev,
    exif: lv.measured,
    rawEv: null,
    offset: null,
    markers: lastLiveMarkers,
    live: true,
  };
  drawThumb(video, video.videoWidth, video.videoHeight);
  drawHist(scene.markers.hist);
  try { scene.thumb = spektrum.refs.sceneThumb?.toDataURL('image/jpeg', 0.72); } catch {}
  stopLive();
  setValue('scene', scene);
  setValue('meteredEV', scene.ev);
  setValue('lightTab', 'photo'); // the frozen reading lives on the Photo tab
  saveScene(scene);
  spektrum.tick();
  autoSolve();
});

// The camera has no business running while hidden; the wake lock is
// auto-released on hide, so re-acquire it if a countdown is still going.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopLive();
    clearInterval(ecTimer);
    ecTimer = 0;
  } else {
    syncEcTimer();
    if (timerInterval && !wakeLock) acquireWakeLock();
    // Chrome otherwise only re-checks sw.js on a navigation, or roughly
    // once a day in the background — a tab left open across a deploy
    // could sit on stale assets indefinitely. Reopening it is the
    // natural moment to prompt the check that lets the reload below
    // actually happen before the user starts tapping stale buttons.
    navigator.serviceWorker?.getRegistration().then((reg) => reg?.update()).catch(() => {});
  }
});

// --- Eclipse scrubbing ---

/** Where in the run-up we are, as a scrub position. */
const posOfTime = (ev, t) =>
  Math.max(0, Math.min(1000, Math.round(((t - ev.c1) / (ev.c4 - ev.c1)) * 1000)));

let ecPlayTimer = 0;

const stopEcPlay = () => {
  clearInterval(ecPlayTimer);
  ecPlayTimer = 0;
  if (appState.ecPlaying) setValue('ecPlaying', false);
};

/** Park the scrub where it says the most: on the clock if the eclipse is
 *  running, on maximum otherwise. */
const resetScrub = () => {
  const ev = appState.eclipses?.[appState.ecIdx ?? 0];
  stopEcPlay();
  if (!ev) return;
  const now = Date.now();
  const live = now >= ev.c1 && now <= ev.c4;
  setValue('ecFollow', live);
  // Park on maximum — or, if the sun has set by then, on the deepest
  // moment that is actually still in the sky.
  const deepest = ev.sunAlt > 0 ? ev.peak : ev.vis?.at ?? ev.peak;
  setValue('ecPos', posOfTime(ev, live ? now : deepest));
};

defineFn('ecScrub', () => {
  setValue('ecFollow', false);
  stopEcPlay();
});

defineFn('ecPlay', () => {
  if (ecPlayTimer) {
    stopEcPlay();
    return;
  }
  setValue('ecFollow', false);
  setValue('ecPlaying', true);
  if ((appState.ecPos ?? 0) >= 995) setValue('ecPos', 0);
  ecPlayTimer = setInterval(() => {
    const next = (appState.ecPos ?? 0) + 5;
    setValue('ecPos', Math.min(1000, next));
    if (next >= 1000) stopEcPlay();
  }, 40);
});

defineFn('ecLive', resetScrub);

defineFn('ecNext', () => {
  const list = appState.eclipses ?? [];
  if (list.length < 2) return;
  setValue('ecIdx', ((appState.ecIdx ?? 0) + 1) % list.length);
  spektrum.tick();
  resetScrub();
});

defineFn('toggleEcGear', () => setValue('ecGearOpen', !appState.ecGearOpen));

defineFn('setEcFilter', (_el, _state, _delta, value) => {
  setValue('ecFilter', value);
  saveUi();
});

// The eclipse tab is the one place where the clock itself is the point,
// so it gets a heartbeat — but only while it is on screen.
let ecTimer = 0;

const ecTick = () => {
  setValue('ecNow', Date.now());
  const ev = appState.eclipses?.[appState.ecIdx ?? 0];
  if (!ev || !appState.ecFollow) return;
  const now = Date.now();
  if (now >= ev.c1 && now <= ev.c4) setValue('ecPos', posOfTime(ev, now));
};

const syncEcTimer = () => {
  clearInterval(ecTimer);
  ecTimer = 0;
  if (appState.mode !== 'eclipse') {
    stopEcPlay();
    return;
  }
  ecTick();
  ecTimer = setInterval(ecTick, 1000);
};

watch(['mode'], syncEcTimer);

// --- Settings: gear & defaults ---

defineFn('setSensorFormat', (_el, _state, _delta, value) => setValue('prefSensorFormat', value));

defineFn('addLens', () => {
  const r = spektrum.refs;
  const minMm = Math.round(parseFloat(r.lensMinMm?.value));
  const maxMmRaw = parseFloat(r.lensMaxMm?.value);
  const maxMm = Number.isFinite(maxMmRaw) ? Math.round(maxMmRaw) : minMm;
  const minN = parseFloat(r.lensMinN?.value);
  const maxNRaw = parseFloat(r.lensMaxN?.value);
  const maxN = Number.isFinite(maxNRaw) ? maxNRaw : minN;
  if (![minMm, maxMm, minN, maxN].every(Number.isFinite)) return;
  if (minMm <= 0 || maxMm < minMm || minN <= 0 || maxN < minN) return;
  const lens = {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    minMm, maxMm, minN: Math.round(minN * 10) / 10, maxN: Math.round(maxN * 10) / 10,
  };
  setValue('prefLenses', [...(appState.prefLenses ?? []), lens]);
  ['lensMinMm', 'lensMaxMm', 'lensMinN', 'lensMaxN'].forEach((k) => { if (r[k]) r[k].value = ''; });
  spektrum.tick();
});

/** A data-each clone's data-value is rewritten to a dotted state path
 *  (e.g. "lensListView.2.id"), not resolved to the value it points at —
 *  resolve it the same way the template engine's own path lookups do. */
const resolvePath = (path) => path.split('.').reduce((o, k) => (o == null ? o : o[k]), appState);

defineFn('removeLens', (_el, _state, _delta, value) => {
  const id = typeof value === 'string' ? resolvePath(value) : value;
  setValue('prefLenses', (appState.prefLenses ?? []).filter((l) => l.id !== id));
});

defineFn('setPrefLightTab', (_el, _state, _delta, value) =>
  setValue('prefDefaultLightTab', value === 'none' ? null : value));

defineFn('setPrefMode', (_el, _state, _delta, value) =>
  setValue('prefOpeningMode', value === 'none' ? null : value));

defineFn('setMeterMode', (_el, _state, _delta, value) => setValue('prefMeterMode', value));

// Every settings field persists the same way, whether it changed via a
// two-way data-model (brand/model text, sensor-format select) or one of
// the defineFns above (lenses, defaults, meter style).
watch(
  ['prefBodyBrand', 'prefBodyModel', 'prefSensorFormat', 'prefLenses',
    'prefDefaultLightTab', 'prefOpeningMode', 'prefMeterMode'],
  savePrefs,
);

// Gear changing the usable focal range shouldn't strand a slider outside
// it — clamp back in, same spirit as any other derived-bounds update.
watch(['wideFocalBounds'], () => {
  const b = appState.wideFocalBounds;
  const f = appState.focal ?? 20;
  if (!b) return;
  if (f < b.min) setValue('focal', b.min);
  else if (f > b.max) setValue('focal', b.max);
});
watch(['teleFocalBounds'], () => {
  const b = appState.teleFocalBounds;
  const f = appState.ecFocal ?? 400;
  if (!b) return;
  if (f < b.min) setValue('ecFocal', b.min);
  else if (f > b.max) setValue('ecFocal', b.max);
});

defineFn('retryWx', () => refetchWx?.());

// === Watches ===

watch(['place'], () => {
  const p = appState.place;
  savePlace(p);
  const k = wxKey(p);
  if (k && k !== lastWxKey) {
    lastWxKey = k;
    refetchWx();
  }
});

// Light pollution lookup per unique lat/lon. Failure (offline, tile
// missing) leaves lpZone null → the lp computed reports auto-unavailable
// and the manual chips take over.
let lastLpKey = '';
const refreshLp = () => {
  const p = appState.place;
  const k = wxKey(p);
  if (!k || k === lastLpKey) return;
  lastLpKey = k;
  fetchLpZone(p.lat, p.lon)
    .then((zone) => setValue('lpZone', zone))
    .catch(() => setValue('lpZone', null));
};
watch(['place'], refreshLp);

// Upcoming eclipses for this exact spot. Five years of new moons is a
// tenth of a second of arithmetic — off the critical path all the same,
// since nothing on screen is waiting for it.
let lastEcKey = '';
const refreshEclipses = () => {
  const p = appState.place;
  const k = wxKey(p);
  if (!k || k === lastEcKey) return;
  lastEcKey = k;
  setTimeout(() => {
    let found = [];
    try {
      found = nextEclipses(Date.now(), p.lat, p.lon, { years: 5, limit: 3 });
    } catch {}
    setValue('eclipses', found);
    setValue('ecIdx', 0);
    spektrum.tick();
    resetScrub();
  }, 0);
};
watch(['place'], refreshEclipses);

// Keep the search box mirroring the resolved place (unless the user is typing).
watch(['place'], () => {
  const input = spektrum.refs.searchInput;
  const p = appState.place;
  if (!input || !p?.name || document.activeElement === input) return;
  input.value = p.country ? `${p.name}, ${p.country}` : p.name;
});

// While a preset is active, light changes (time scrub, weather, day flip)
// re-solve ISO so the look survives the new EV.
watch(['sun', 'cond'], () => {
  const p = appState.preset;
  if (p === 'bokeh' || p === 'deep') applyPreset(p);
});

// Fresh forecast in (page load with a known location, geolocation
// resolving, or a new city searched) → solve settings for that light.
watch(['wx.data'], () => {
  if (appState.wx?.data) autoSolve();
});

// Aperture drives the bokeh blur everywhere (preview strip + page backdrop).
const paintBokeh = () => {
  document.documentElement.style.setProperty('--bk', String((appState.bokeh?.score ?? 60) / 100));
};
watch(['bokeh'], paintBokeh);

// ISO drives the preview's exposure look: higher ISO lifts brightness
// and fades in sensor grain.
const paintIso = () => {
  const el = spektrum.refs.stage;
  if (!el) return;
  const t = (appState.isoIdx ?? 0) / (ISOS.length - 1);
  el.style.setProperty('--bright', (1 + t * 0.5).toFixed(3));
  el.style.setProperty('--noise', (t * t * 0.55).toFixed(3));
};
watch(['isoIdx'], paintIso);

// The camera only runs while its tab is on screen in day mode.
watch(['lightTab', 'mode'], () => {
  if (appState.mode !== 'day' || appState.lightTab !== 'live') stopLive();
});

// The analog meter needle follows the active scene EV — the sun/weather
// model normally, the photo measurement while one is loaded.
const paintMeter = () => {
  const el = spektrum.refs.meterNeedle;
  if (!el) return;
  const ev = appState.live?.ev ?? appState.exposure?.ev;
  el.style.transform = `rotate(${meterAngle(ev ?? -2)}deg)`;
};
watch(['exposure', 'live'], paintMeter);

// The isolated meter bar's two thermometers fill by one CSS custom
// property each: --p, the reading as a plain 0–1 fraction. Unitless
// rather than a percentage because the CSS has to scale it — on the
// Manual tab the mask has to travel the grab handle's shorter run, not
// the tube's full height, or the two drift apart at the ends.
const paintMeterBar = () => {
  const bright = spektrum.refs.meterBrightFill;
  const warm = spektrum.refs.meterWarmFill;
  if (bright) bright.style.setProperty('--p', ((appState.meterBrightPct ?? 0) / 100).toFixed(4));
  if (warm) warm.style.setProperty('--p', ((appState.meterWarmPct ?? 50) / 100).toFixed(4));
};
watch(['meterBrightPct', 'meterWarmPct'], paintMeterBar);

// The mode dial's needle: rim position per mode, but always turning the
// shortest way round from wherever it currently sits — a naive "jump to
// this mode's fixed angle" would have CSS interpolate the long way
// through 270° switching e.g. Settings → Daylight (270° → 0°) instead
// of the 90° turn it visually should be.
const DIAL_ANGLE = { day: 0, night: 90, eclipse: 180, settings: 270 };
let dialDeg = 0;
const paintModeDial = () => {
  const el = spektrum.refs.dialIndicator;
  if (!el) return;
  const target = DIAL_ANGLE[appState.mode] ?? 0;
  const delta = (((target - dialDeg + 180) % 360 + 360) % 360) - 180;
  dialDeg += delta;
  el.style.transform = `rotate(${dialDeg}deg)`;
};
watch(['mode'], paintModeDial);

// Shutter speed draws the preview's moving lights out into streaks —
// the third leg of the exposure triangle next to blur (--bk) and grain.
const paintStreak = () => {
  const el = spektrum.refs.stage;
  if (!el) return;
  el.style.setProperty('--mb', String(streakAmount(appState.exposure?.t ?? 1 / 250)));
};
watch(['exposure'], paintStreak);

// Compass arrow for the Milky Way core's peak azimuth (up = north).
const paintCore = () => {
  const el = spektrum.refs.coreArrow;
  if (!el) return;
  const az = appState.astro?.coreAz;
  el.style.display = az == null ? 'none' : '';
  // ➤ points east at rest; az is from north, so offset −90°.
  if (az != null) el.style.transform = `rotate(${az - 90}deg)`;
};
watch(['astro'], paintCore);

// The eclipse view: the moon rides across the sun, the sky dims with the
// obscuration, and the compass arrow points where to stand looking.
const paintEclipse = () => {
  const v = appState.ecView;
  const { ecMoon, ecSky, ecArrow, ecFrameSun, ecFrameCrop } = spektrum.refs;
  if (!v) return;
  if (ecMoon) {
    ecMoon.setAttribute('cx', v.mx.toFixed(4));
    ecMoon.setAttribute('cy', v.my.toFixed(4));
    ecMoon.setAttribute('r', v.mr.toFixed(4));
  }
  if (ecSky) {
    // Daylight falls with the uncovered fraction, and the last few
    // percent are what everyone remembers.
    ecSky.style.setProperty('--lit', (1 - v.obsc).toFixed(3));
    ecSky.style.setProperty('--obsc', v.obsc.toFixed(3));
  }
  if (ecArrow) ecArrow.style.transform = `rotate(${v.sunAz - 90}deg)`;
  // Sun disc drawn to scale inside a 36 × 24 mm full-frame reference box.
  if (ecFrameSun) ecFrameSun.setAttribute('r', Math.max(0.06, v.frameMm / 2).toFixed(3));
  // A smaller sensor sees less of that same box — draw its actual crop
  // as an inner rectangle so "more of the frame" reads as a picture, not
  // just a percentage. Hidden at full-frame, where it'd exactly overlap.
  if (ecFrameCrop) {
    const crop = v.crop ?? 1;
    if (crop <= 1.001) {
      ecFrameCrop.style.display = 'none';
    } else {
      const w = 36 / crop;
      const h = 24 / crop;
      ecFrameCrop.style.display = '';
      ecFrameCrop.setAttribute('x', ((36 - w) / 2).toFixed(2));
      ecFrameCrop.setAttribute('y', ((24 - h) / 2).toFixed(2));
      ecFrameCrop.setAttribute('width', w.toFixed(2));
      ecFrameCrop.setAttribute('height', h.toFixed(2));
    }
  }
};
watch(['ecView'], paintEclipse);

// Position the depth-of-field diagram markers along the log track.
const paintDof = () => {
  const el = spektrum.refs.dofTrack;
  const d = appState.dof;
  if (!el || !d) return;
  el.style.setProperty('--near', `${d.nearPct}%`);
  el.style.setProperty('--far', `${d.farPct}%`);
  el.style.setProperty('--subj', `${d.subjPct}%`);
  el.style.setProperty('--hyper', `${d.hyperPct}%`);
};
watch(['dof'], paintDof);

// Countdown progress bar drains with the running exposure.
const paintTimer = () => {
  const el = spektrum.refs.timerFill;
  const t = appState.timer;
  if (el && t?.total) el.style.width = `${Math.max(0, (t.left / t.total) * 100)}%`;
};
watch(['timer'], paintTimer);

// Sunrise/sunset shift the day-gradient on the time slider track.
const paintSunTrack = () => {
  const el = spektrum.refs.timeCtl;
  const st = appState.sunTimes;
  if (!el || !st?.risePct) return;
  el.style.setProperty('--rise', st.risePct);
  el.style.setProperty('--set', st.setPct);
};
watch(['sunTimes'], paintSunTrack);

/**
 * The address bar changed without us: Back, Forward, or someone typing
 * over the hash. popstate covers the history buttons; hashchange covers
 * a hand-edited hash, which not every engine reports as a popstate.
 * Both land here, and re-entering the mode already on screen is a
 * no-op, so the overlap costs nothing.
 */
const applyRoute = () => {
  const mode = routeMode();
  // Hash emptied or pointing at a screen this app doesn't have: put the
  // one actually on screen back in the bar rather than leave a URL that
  // would reload as something else.
  if (!mode) writeRoute(appState.mode, false);
  else enterMode(mode);
};

// === Boot ===

bindDOM();
run();
paintBokeh();
paintSunTrack();
paintIso();
paintMeter();
paintStreak();
paintDof();
paintCore();
paintEclipse();
paintMeterBar();
paintModeDial();
syncEcTimer();
// Whatever the opening mode turned out to be, say so in the address
// bar: a bare URL becomes a linkable one, and Back has somewhere to
// land other than an entry that would resolve differently.
writeRoute(appState.mode, false);
window.addEventListener('popstate', applyRoute);
window.addEventListener('hashchange', applyRoute);
// Persist layout choices whenever they change (also covers boot defaults).
watch(['mode', 'lightTab', 'manualEV', 'manualCls', 'manualWarmth', 'ecFocal', 'ecFilter'], saveUi);
restoreScenePreview(restoredScene);
refreshLp(); // restored place doesn't fire the place watch
refreshEclipses();

// First visit: ask the browser for a location. Return visits reuse the
// saved place (the 📍 button re-asks at any time).
if (!restored) tryGeolocate();

// Installable offline field mode. The static-asset cache is cache-first
// (see sw.js), so a tab left open across a deploy can end up running an
// old app.js served by the outgoing service worker while it fetches a
// fresh index.html — new markup, stale handlers, "unknown data-fn" in
// the console. Once a *new* worker actually takes over (it always will:
// sw.js calls skipWaiting/clients.claim), reload the one time needed to
// pick up the assets that go with it. Skipped on a page's first-ever
// load, where a controller change just means install completed, not a
// stale/fresh mismatch.
if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('./sw.js').catch(() => {});
  if (hadController) {
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloaded) return;
      reloaded = true;
      location.reload();
    });
  }
}
