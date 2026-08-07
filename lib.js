/*
  bokehbokeh — pure calculation library.

  Everything here is side-effect free: solar position, a clear-sky
  exposure-value model, weather → light-loss mapping, and standard
  camera math (f-stops, ISO, shutter snapping). app.js wires these
  into spektrum state; test/lib.test.js exercises them directly.
*/

const RAD = Math.PI / 180;

// === Camera scales ===

/** Aperture third-stops, wide → narrow. */
export const F_STOPS = [
  1.2, 1.4, 1.6, 1.8, 2, 2.2, 2.5, 2.8, 3.2, 3.5, 4, 4.5, 5,
  5.6, 6.3, 7.1, 8, 9, 10, 11, 13, 14, 16, 18, 20, 22,
];

/** ISO full stops. */
export const ISOS = [100, 200, 400, 800, 1600, 3200, 6400, 12800];

/** Standard shutter speeds (seconds), slow → fast, third-stop ladder. */
const SLOW = [30, 25, 20, 15, 13, 10, 8, 6, 5, 4, 3.2, 2.5, 2, 1.6, 1.3, 1, 0.8, 0.6, 0.5, 0.4, 0.3];
const DENOMS = [
  4, 5, 6, 8, 10, 13, 15, 20, 25, 30, 40, 50, 60, 80, 100, 125, 160, 200,
  250, 320, 400, 500, 640, 800, 1000, 1250, 1600, 2000, 2500, 3200, 4000,
  5000, 6400, 8000,
];
export const SHUTTERS = [
  ...SLOW.map((t) => ({ t, label: `${t}s` })),
  ...DENOMS.map((d) => ({ t: 1 / d, label: `1/${d}` })),
];

// === Solar position ===

/**
 * Sun elevation in degrees for a UTC timestamp (ms) at lat/lon.
 * Low-precision NOAA-style algorithm — accurate to well under a
 * degree, which is far tighter than any exposure decision needs.
 */
export const sunElevation = (utcMs, lat, lon) => {
  const n = utcMs / 86400000 - 10957.5; // days since J2000.0
  const L = (280.46 + 0.9856474 * n) % 360; // mean longitude
  const g = ((357.528 + 0.9856003 * n) % 360) * RAD; // mean anomaly
  const lambda = (L + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * RAD;
  const eps = (23.439 - 0.0000004 * n) * RAD; // obliquity
  const sinDec = Math.sin(eps) * Math.sin(lambda);
  const dec = Math.asin(sinDec);
  const ra = Math.atan2(Math.cos(eps) * Math.sin(lambda), Math.cos(lambda));
  const gmst = (280.46061837 + 360.98564736629 * n) % 360;
  const ha = (gmst + lon) * RAD - ra; // hour angle
  const latR = lat * RAD;
  const sinAlt = Math.sin(latR) * sinDec + Math.cos(latR) * Math.cos(dec) * Math.cos(ha);
  return Math.asin(sinAlt) / RAD;
};

// === Light model ===

/**
 * Clear-sky scene EV at ISO 100 as a function of sun elevation.
 * Anchors: sunny-16 midday (EV 15), golden hour ~11, sunset ambient
 * ~9, blue hour 5–9, astronomical night ~-6. Piecewise-linear.
 */
const EV_CURVE = [
  [-90, -6], [-18, -5], [-12, -3], [-6, 1], [-3, 5], [0, 9],
  [5, 11.5], [10, 12.5], [20, 14], [35, 15], [90, 15.3],
];

export const clearSkyEV = (elev) => {
  if (elev <= EV_CURVE[0][0]) return EV_CURVE[0][1];
  for (let i = 1; i < EV_CURVE.length; i++) {
    const [x1, y1] = EV_CURVE[i - 1];
    const [x2, y2] = EV_CURVE[i];
    if (elev <= x2) return y1 + ((elev - x1) / (x2 - x1)) * (y2 - y1);
  }
  return EV_CURVE.at(-1)[1];
};

/** Manual/auto weather conditions with light loss in stops. */
export const CONDITIONS = [
  { key: 'clear', label: 'Clear', icon: '☀️', penalty: 0 },
  { key: 'partly', label: 'Partly', icon: '🌤️', penalty: 0.7 },
  { key: 'mostly', label: 'Cloudy', icon: '⛅', penalty: 1.3 },
  { key: 'overcast', label: 'Overcast', icon: '☁️', penalty: 2 },
  { key: 'rain', label: 'Rain', icon: '🌧️', penalty: 3 },
  { key: 'fog', label: 'Fog', icon: '🌫️', penalty: 2.5 },
];

/** Map an Open-Meteo WMO weather code + cloud cover % to a CONDITIONS index. */
export const conditionFromWeather = (code, cloud) => {
  if (code >= 45 && code <= 48) return 5; // fog
  if (code >= 51) return 4; // drizzle, rain, snow, showers, thunder
  if (cloud == null) return 0;
  if (cloud < 25) return 0;
  if (cloud < 50) return 1;
  if (cloud < 85) return 2;
  return 3;
};

/**
 * Clouds only steal light while the sun contributes any — fade the
 * penalty in across the twilight band so night EV isn't punished.
 */
export const daylightFactor = (elev) => Math.min(1, Math.max(0, (elev + 6) / 12));

/** Scene EV at ISO 100 for a sun elevation + condition penalty (stops). */
export const sceneEV = (elev, penalty) => clearSkyEV(elev) - penalty * daylightFactor(elev);

// === Exposure math ===

/** Required shutter time (s) for scene EV100, aperture N, ISO. */
export const shutterSeconds = (ev100, N, iso) =>
  (N * N) / Math.pow(2, ev100 + Math.log2(iso / 100));

/** Nearest standard shutter speed (by stop distance), clamped to the ladder. */
export const snapShutter = (t) => {
  let best = SHUTTERS[0];
  let bestD = Infinity;
  for (const s of SHUTTERS) {
    const d = Math.abs(Math.log2(s.t / t));
    if (d < bestD) { bestD = d; best = s; }
  }
  return best;
};

/**
 * Lowest ISO that keeps the shutter at or faster than maxT
 * (default 1/60 — the classic handheld threshold). Falls back to the
 * highest ISO when even that can't get there.
 */
export const pickIso = (ev100, N, maxT = 1 / 60) => {
  for (const iso of ISOS) {
    if (shutterSeconds(ev100, N, iso) <= maxT) return iso;
  }
  return ISOS.at(-1);
};

/**
 * Nearest standard ISO (by stop distance) that hits a target shutter
 * time at aperture N and scene EV100 — the inverse of shutterSeconds,
 * for when the shutter speed itself is the dial being turned.
 */
export const isoForShutter = (ev100, N, t) => {
  const target = (N * N * 100) / (Math.pow(2, ev100) * t);
  let best = ISOS[0];
  let bestD = Infinity;
  for (const iso of ISOS) {
    const d = Math.abs(Math.log2(iso / target));
    if (d < bestD) { bestD = d; best = iso; }
  }
  return best;
};

/** 0 (everything sharp, f/22) → 100 (max background blur, f/1.2). */
export const bokehScore = (N) =>
  Math.round((100 * Math.log2(F_STOPS.at(-1) / N)) / Math.log2(F_STOPS.at(-1) / F_STOPS[0]));

export const bokehLabel = (score) => {
  if (score >= 80) return 'Creamy';
  if (score >= 60) return 'Strong';
  if (score >= 40) return 'Moderate';
  if (score >= 20) return 'Subtle';
  return 'Deep focus';
};

export const sunPhase = (elev) => {
  if (elev >= 6) return { phase: 'Daylight', phaseIcon: '🌞' };
  if (elev >= -4) return { phase: 'Golden hour', phaseIcon: '🌅' };
  if (elev >= -6) return { phase: 'Blue hour', phaseIcon: '🌆' };
  if (elev >= -12) return { phase: 'Twilight', phaseIcon: '🌇' };
  if (elev >= -18) return { phase: 'Astro twilight', phaseIcon: '🌌' };
  return { phase: 'Night', phaseIcon: '🌙' };
};

// === Light warmth ===

/**
 * Rough color-warmth score from sun elevation alone: 0 (no natural
 * light left to speak of — whatever's lighting the scene is almost
 * certainly artificial) through 0.33 (the floor of natural light, cool
 * open shade or overcast) up to 1 (the orange hour either side of
 * sunrise/sunset). Same anchor-and-interpolate shape as clearSkyEV, just
 * tuned to how photographers talk about light rather than to exposure.
 * There's no sensor behind this — it's what you'd guess from the clock.
 */
const WARMTH_CURVE = [
  [-90, 0], [-8, 0], [-3, 0.5], [0, 0.82], [4, 0.95], [9, 0.68],
  [20, 0.56], [40, 0.5], [90, 0.48],
];

export const lightWarmth = (elev, penalty = 0) => {
  let base = WARMTH_CURVE.at(-1)[1];
  if (elev <= WARMTH_CURVE[0][0]) {
    base = WARMTH_CURVE[0][1];
  } else {
    for (let i = 1; i < WARMTH_CURVE.length; i++) {
      const [x1, y1] = WARMTH_CURVE[i - 1];
      const [x2, y2] = WARMTH_CURVE[i];
      if (elev <= x2) { base = y1 + ((elev - x1) / (x2 - x1)) * (y2 - y1); break; }
    }
  }
  // Cloud scatters and cools direct sun; fades out with the same window
  // sceneEV uses, so it never tugs the already-artificial night floor.
  const cooled = base - 0.15 * Math.min(1, penalty / 2.5) * daylightFactor(elev);
  return Math.max(0, Math.min(1, Math.round(cooled * 100) / 100));
};

/**
 * Map a measured R/B pixel ratio (the `warmth` marker from
 * analyzePixels) onto the natural cool→warm two-thirds of the warmth
 * scale (0.33–1). Anchors: neutral daylight (ratio ≈1.0) sits mid-band;
 * open shade/overcast (≈0.85, bluer) bottoms it out; a golden-hour or
 * tungsten cast (≈1.55+) tops it out.
 */
export const warmthFromRatio = (ratio) => {
  const t = Math.max(0, Math.min(1, (ratio - 0.82) / (1.55 - 0.82)));
  return Math.round((0.33 + t * 0.67) * 100) / 100;
};

/**
 * Combined warmth score for a photo/live reading: the SCENES index
 * decides whether this is artificial light at all. Indoor/dim scenes
 * are artificial by definition and placed within the bottom third by
 * the same ratio — a warmer/oranger cast (tungsten) sits higher in that
 * band than a cooler one (LED, fluorescent). Everything else uses the
 * natural cool→warm mapping directly.
 */
export const measuredWarmth = (sceneCls, ratio) => {
  if (sceneCls === 3 || sceneCls === 4) {
    const t = Math.max(0, Math.min(1, (ratio - 0.75) / (1.6 - 0.75)));
    return Math.round(t * 0.33 * 100) / 100;
  }
  return warmthFromRatio(ratio);
};

/**
 * A friendly, approximate white-balance figure for a warmth score — for
 * the readout only, never fed back into exposure math. Below the
 * artificial band there's no honest single Kelvin figure (could be a
 * warm bulb or a cool LED), so that band gets a word instead of a
 * number.
 */
export const warmthKelvinLabel = (score) => {
  if (score < 0.33) return 'mixed / artificial';
  const t = (score - 0.33) / 0.67; // 0 cool → 1 warm
  const k = Math.round((7500 - t * (7500 - 2800)) / 100) * 100;
  return `≈${k}K`;
};

// === Night sky / light pollution ===

/**
 * Light Pollution Atlas zones (David Lorenz, djlorenz.github.io).
 * Zone N+1 is 3× brighter than zone N; artificial = natural sky (LPI 1)
 * at the zone 3/4 (green→yellow) boundary. `sqm` is total zenith sky
 * brightness (mag/arcsec², natural sky 22.0) at each zone's geometric
 * midpoint LPI.
 */
export const LP_ZONES = [
  { hue: 'black', sqm: 21.94, bortle: '1–2', cls: 0 },
  { hue: 'blue', sqm: 21.81, bortle: '3', cls: 1 },
  { hue: 'green', sqm: 21.5, bortle: '4', cls: 1 },
  { hue: 'yellow', sqm: 20.91, bortle: '5', cls: 2 },
  { hue: 'orange', sqm: 20.02, bortle: '6', cls: 3 },
  { hue: 'red', sqm: 18.95, bortle: '7', cls: 3 },
  { hue: 'magenta', sqm: 17.8, bortle: '8', cls: 4 },
  { hue: 'white', sqm: 16.6, bortle: '9', cls: 4 },
];

/** Coarse display classes — also the manual override choices. */
export const LP_CLASSES = [
  { key: 'pristine', label: 'Pristine', icon: '🌌', sqm: 21.95, bortle: '1–2' },
  { key: 'rural', label: 'Rural', icon: '🏞️', sqm: 21.6, bortle: '3–4' },
  { key: 'suburban', label: 'Suburban', icon: '🏘️', sqm: 20.9, bortle: '5' },
  { key: 'city', label: 'City', icon: '🌆', sqm: 19.5, bortle: '6–7' },
  { key: 'metro', label: 'Metro', icon: '🏙️', sqm: 17.5, bortle: '8–9' },
];

/**
 * Map an atlas overlay pixel to an LP_ZONES index. Classified by hue —
 * robust to the a/b lightness sub-shades and edge anti-aliasing.
 * Transparent or near-black pixels mean no measurable light pollution.
 */
export const classifyLpPixel = (r, g, b, a = 255) => {
  if (a < 40) return 0;
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const light = (mx + mn) / 2;
  const sat = mx === mn ? 0 : (mx - mn) / (255 - Math.abs(2 * light - 255));
  if (sat < 0.15) {
    if (light < 64) return 0; // black
    if (light > 200) return 7; // white core
    return 1; // gray-ish → dark rural
  }
  const d = mx - mn;
  let hue;
  if (mx === r) hue = ((g - b) / d + 6) % 6;
  else if (mx === g) hue = (b - r) / d + 2;
  else hue = (r - g) / d + 4;
  hue *= 60;
  if (hue >= 340 || hue < 20) return 5; // red
  if (hue < 52) return 4; // orange
  if (hue < 70) return 3; // yellow
  if (hue < 195) return 2; // green
  if (hue < 280) return 1; // blue
  return 6; // magenta / pink
};

/** Longest trail-free shutter (s) for a full-frame focal length — 500 rule. */
export const trailLimit = (focal) => Math.min(30, Math.round((500 / focal) * 10) / 10);

/**
 * ISO that renders the sky ~3 stops under mid-gray (the classic astro
 * exposure) for a given zenith brightness, aperture and shutter.
 * SQM → luminance: L = 10.8e4 × 10^(-0.4·sqm) cd/m²; EV100 = log2(8L).
 */
export const astroIso = (sqm, N, t) => {
  const L = 108000 * Math.pow(10, -0.4 * sqm);
  const ev = Math.log2(8 * L) + 3;
  const exact = (100 * N * N) / (t * Math.pow(2, ev));
  let best = ISOS[0];
  let bestD = Infinity;
  for (const iso of ISOS) {
    const dist = Math.abs(Math.log2(iso / exact));
    if (dist < bestD) { bestD = dist; best = iso; }
  }
  return { iso: best, clipped: exact > ISOS.at(-1) * 1.4 };
};

/** Moon age (days) and illuminated fraction (%) — anchor: new moon 2000-01-06 18:14 UTC. */
export const moonPhase = (utcMs) => {
  const synodic = 29.530588853;
  const days = (utcMs - Date.UTC(2000, 0, 6, 18, 14)) / 86400000;
  const age = ((days % synodic) + synodic) % synodic;
  const illum = Math.round(((1 - Math.cos((2 * Math.PI * age) / synodic)) / 2) * 100);
  const icons = ['🌑', '🌒', '🌓', '🌔', '🌕', '🌖', '🌗', '🌘'];
  const icon = icons[Math.round((age / synodic) * 8) % 8];
  return { age, illum, icon };
};

/**
 * Horizontal coordinates (degrees) for a fixed equatorial position.
 * Same sidereal-time core as sunElevation; azimuth is from North,
 * clockwise (N 0° → E 90° → S 180° → W 270°).
 */
export const altAz = (utcMs, lat, lon, raDeg, decDeg) => {
  const n = utcMs / 86400000 - 10957.5;
  const gmst = (280.46061837 + 360.98564736629 * n) % 360;
  const ha = (gmst + lon - raDeg) * RAD;
  const dec = decDeg * RAD;
  const latR = lat * RAD;
  const sinAlt = Math.sin(latR) * Math.sin(dec) + Math.cos(latR) * Math.cos(dec) * Math.cos(ha);
  const alt = Math.asin(Math.max(-1, Math.min(1, sinAlt)));
  const cosAz = (Math.sin(dec) - Math.sin(latR) * sinAlt) / (Math.cos(latR) * Math.cos(alt) || 1e-9);
  let az = Math.acos(Math.max(-1, Math.min(1, cosAz))) / RAD;
  if (Math.sin(ha) > 0) az = 360 - az;
  return { alt: alt / RAD, az };
};

/** The Milky Way's galactic core: RA 17h45m40s, Dec −29.01°. */
export const galacticCore = (utcMs, lat, lon) => altAz(utcMs, lat, lon, 266.417, -29.008);

export const compass = (az) =>
  ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'][
    Math.round(az / 22.5) % 16
  ];

/**
 * Scan the night after the selected day for when the galactic core is
 * photographable: core ≥ 5° up while the sun is ≤ −15°. Also reports
 * the core's best altitude during any sort of darkness (sun ≤ −6°) so
 * high latitudes get an honest "stays too low here" instead of nothing.
 */
export const coreWindow = (offsetSec, baseUtcMs, dayOffset, lat, lon) => {
  let from = null;
  let to = null;
  let peak = -90;
  let peakAt = 720;
  let peakAz = 180;
  let maxAlt = -90;
  for (let m = 720; m < 2160; m += 10) {
    const utc = utcMsAt(offsetSec, baseUtcMs, dayOffset, m);
    const sunE = sunElevation(utc, lat, lon);
    if (sunE > -6) continue;
    const core = galacticCore(utc, lat, lon);
    if (core.alt > maxAlt) maxAlt = core.alt;
    if (core.alt >= 5 && sunE <= -15) {
      if (from === null) from = m;
      to = m;
      if (core.alt > peak) {
        peak = core.alt;
        peakAt = m;
        peakAz = core.az;
      }
    }
  }
  const fmt = (m) => fmtTime(((m % 1440) + 1440) % 1440);
  if (from !== null) {
    return {
      visible: true,
      from: fmt(from),
      to: fmt(to),
      peakAlt: Math.round(peak),
      peakAz: Math.round(peakAz),
      peakAt: fmt(peakAt),
      maxAlt: Math.round(maxAlt),
    };
  }
  return { visible: false, maxAlt: Math.round(maxAlt) };
};

/**
 * Scan the night following the selected day (local noon → next noon)
 * for astronomical darkness (sun ≤ -18°). Falls back to reporting the
 * deepest twilight when the sun never gets that low (midsummer at
 * high latitudes).
 */
export const darknessWindow = (offsetSec, baseUtcMs, dayOffset, lat, lon) => {
  let from = null;
  let to = null;
  let deepest = 90;
  let deepestAt = 720;
  for (let m = 720; m < 2160; m += 10) {
    const e = sunElevation(utcMsAt(offsetSec, baseUtcMs, dayOffset, m), lat, lon);
    if (e < deepest) { deepest = e; deepestAt = m; }
    if (e <= -18) {
      if (from === null) from = m;
      to = m;
    }
  }
  const fmt = (m) => fmtTime(((m % 1440) + 1440) % 1440);
  return {
    astro: from !== null,
    from: from !== null ? fmt(from) : null,
    to: from !== null ? fmt(to) : null,
    deepest: Math.round(deepest * 10) / 10,
    deepestAt: fmt(deepestAt),
  };
};

// === Photo light check ===

/**
 * Pixel statistics for a (downscaled) ImageData-shaped object.
 * All markers are resolution-independent:
 *  - mean:     average luma 0–255
 *  - contrast: luma standard deviation / 128
 *  - warmth:   mean R / mean B (tungsten light ≫ 1, daylight ≈ 1)
 *  - sat:      average HSV-style saturation 0–1
 *  - clipHi/clipLo: % of pixels at the histogram ends
 *  - topRatio: top-30%-of-frame luma vs whole frame (open sky ≫ 1)
 *  - hist:     32-bin luma histogram
 */
export const analyzePixels = ({ data, width, height }) => {
  const n = width * height;
  const topRows = Math.max(1, Math.floor(height * 0.3));
  let sumY = 0;
  let sumY2 = 0;
  let sumR = 0;
  let sumB = 0;
  let sumSat = 0;
  let topSum = 0;
  let topN = 0;
  let hi = 0;
  let lo = 0;
  const hist = new Array(32).fill(0);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = data[o];
    const g = data[o + 1];
    const b = data[o + 2];
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sumY += y;
    sumY2 += y * y;
    sumR += r;
    sumB += b;
    const mx = Math.max(r, g, b);
    sumSat += mx === 0 ? 0 : (mx - Math.min(r, g, b)) / mx;
    if (y > 248) hi++;
    if (y < 8) lo++;
    hist[Math.min(31, y >> 3)]++;
    if (i < topRows * width) {
      topSum += y;
      topN++;
    }
  }
  const mean = sumY / n;
  const std = Math.sqrt(Math.max(0, sumY2 / n - mean * mean));
  const r2 = (x) => Math.round(x * 100) / 100;
  return {
    mean: Math.round(mean),
    contrast: r2(std / 128),
    warmth: r2((sumR + 1) / (sumB + 1)),
    sat: r2(sumSat / n),
    clipHi: Math.round((hi / n) * 1000) / 10,
    clipLo: Math.round((lo / n) * 1000) / 10,
    topRatio: r2(topSum / Math.max(1, topN) / Math.max(1, mean)),
    hist,
  };
};

/**
 * Minimal JPEG EXIF reader for the three exposure tags. Returns
 * {t, N, iso} (missing tags null) or null when there is no parsable
 * EXIF (PNG, HEIC, stripped files).
 */
export const parseExif = (buffer) => {
  try {
    const v = new DataView(buffer);
    if (v.byteLength < 12 || v.getUint16(0) !== 0xffd8) return null;
    let off = 2;
    while (off + 10 < v.byteLength) {
      const marker = v.getUint16(off);
      if ((marker & 0xff00) !== 0xff00) return null;
      const size = v.getUint16(off + 2);
      if (marker === 0xffe1 && v.getUint32(off + 4) === 0x45786966) {
        return parseTiff(v, off + 10);
      }
      if (marker === 0xffda) return null; // start of scan — no EXIF ahead
      off += 2 + size;
    }
  } catch {}
  return null;
};

const parseTiff = (v, base) => {
  const le = v.getUint16(base) === 0x4949; // "II" little-endian
  const u16 = (o) => v.getUint16(base + o, le);
  const u32 = (o) => v.getUint32(base + o, le);
  const rational = (o) => {
    const num = u32(o);
    const den = u32(o + 4);
    return den ? num / den : null;
  };
  const out = {};
  const readIfd = (ifd) => {
    const count = u16(ifd);
    for (let i = 0; i < count; i++) {
      const e = ifd + 2 + i * 12;
      const tag = u16(e);
      const type = u16(e + 2);
      if (tag === 0x8769) out.exifIfd = u32(e + 8); // ExifIFD pointer
      else if (tag === 0x829a && type === 5) out.t = rational(u32(e + 8));
      else if (tag === 0x829d && type === 5) out.N = rational(u32(e + 8));
      else if (tag === 0x8827) out.iso = type === 3 ? u16(e + 8) : u32(e + 8);
    }
  };
  readIfd(u32(4));
  if (out.exifIfd) readIfd(out.exifIfd);
  return out.t || out.N || out.iso
    ? { t: out.t ?? null, N: out.N ?? null, iso: out.iso ?? null }
    : null;
};

/** Scene EV at ISO 100 implied by EXIF exposure values — what the camera
 *  ASSUMED, i.e. only correct if the photo rendered at mid-gray. */
export const exifEV = ({ N, t, iso }) => {
  if (!N || !t || !iso) return null;
  return Math.round(Math.log2((N * N) / (t * (iso / 100))) * 10) / 10;
};

/**
 * How far the photo actually rendered from mid-gray, in stops. The EXIF
 * EV assumes the exposure landed on 18% gray (sRGB luma ≈ 118); a photo
 * that came out darker means the scene had LESS light than the settings
 * imply (dim room the camera couldn't lift), brighter means MORE (beach
 * whites pushing the frame up). Clipped ends hide additional range, so
 * heavy clipping nudges the estimate further. Clamped to ±3 stops so
 * silhouettes and other artistic exposures can't run away.
 */
export const exposureOffset = (mean, clipHi = 0, clipLo = 0) => {
  const lin = Math.pow(Math.max(1, mean) / 255, 2.2); // sRGB → linear (γ2.2)
  let off = Math.log2(lin / 0.18);
  if (clipHi > 8) off += 0.5;
  if (clipLo > 8) off -= 0.5;
  return Math.max(-3, Math.min(3, Math.round(off * 10) / 10));
};

/** Scene classes for the photo light check, with representative EVs. */
export const SCENES = [
  { key: 'sun', icon: '☀️', short: 'Sun', label: 'Outdoors · bright sun', ev: 14.5, tip: 'Hard light and deep shadows — watch for blown highlights.' },
  { key: 'overcast', icon: '⛅', short: 'Overcast', label: 'Outdoors · overcast', ev: 12, tip: 'Soft, even light — flattering for portraits.' },
  { key: 'shade', icon: '🌳', short: 'Shade', label: 'Outdoors · shade / dusk', ev: 9, tip: 'Gentle light that fades fast — keep an eye on your shutter.' },
  { key: 'indoor', icon: '💡', short: 'Indoors', label: 'Indoors · well lit', ev: 6, tip: 'Move close to window light; expect a warm cast from bulbs.' },
  { key: 'dim', icon: '🕯️', short: 'Dim', label: 'Indoors · dim / night', ev: 3, tip: 'Open wide, raise ISO, brace the camera or use a tripod.' },
];

/**
 * Classify a photo into a SCENES index. With an EXIF EV the light level
 * is measured (bands, with color warmth splitting indoor/outdoor at the
 * boundaries). Without EXIF the camera has already normalized exposure,
 * so we judge by look: sky-bright top, cool colors, saturation and
 * clipped highlights vote "outdoors"; a strong warm cast votes indoors.
 */
export const classifyScene = (m, ev = null) => {
  if (ev != null) {
    if (ev >= 13.5) return 0;
    if (ev >= 10.5) return 1;
    if (ev >= 7.5) return (m?.warmth ?? 1) > 1.28 ? 3 : 2;
    if (ev >= 4.5) return (m?.warmth ?? 1.2) < 1.05 ? 2 : 3;
    return 4;
  }
  if (m.mean < 60) return 4;
  let outdoor = 0;
  if (m.topRatio > 1.12) outdoor++;
  if (m.warmth < 1.12) outdoor++;
  if (m.sat > 0.3) outdoor++;
  if (m.clipHi > 1.5) outdoor++;
  if (m.warmth > 1.3) outdoor -= 2;
  if (outdoor >= 2) {
    if (m.contrast >= 0.34 || m.clipHi > 3) return 0;
    if (m.mean >= 115) return 1;
    return 2;
  }
  return m.mean < 95 ? 4 : 3;
};

/**
 * Scene EV implied by a live camera track's reported exposure settings
 * (MediaStreamTrack.getSettings() on supporting devices — mostly Android
 * Chrome). The spec puts exposureTime in 100 µs units, but some
 * implementations report seconds; values ≤ 1 are treated as seconds.
 * Phone apertures aren't exposed, so assume a typical f/1.8 main camera.
 */
export const trackEV = ({ exposureTime, iso } = {}, N = 1.8) => {
  if (!exposureTime || !iso) return null;
  const t = exposureTime > 1 ? exposureTime / 10000 : exposureTime;
  return Math.round(Math.log2((N * N) / (t * (iso / 100))) * 10) / 10;
};

// === Depth of field ===

/**
 * Depth of field, full-frame by default (circle of confusion 0.03 mm,
 * frame height 24 mm). focal in mm, N aperture, subject distance in
 * meters. Returns meters: near/far sharp limits (far may be Infinity
 * beyond the hyperfocal point), the hyperfocal distance, and how large
 * a point light at infinity blurs on the sensor, as % of frame height.
 * A smaller sensor gets a proportionally smaller coc/frameMm from the
 * caller (see SENSOR_FORMATS) — the acceptable blur circle shrinks with
 * the format exactly as the frame it has to look sharp across does.
 */
export const dofCalc = (focal, N, subjectM, coc = 0.03, frameMm = 24) => {
  const f = focal;
  const s = subjectM * 1000;
  const H = (f * f) / (N * coc) + f;
  const near = (s * (H - f)) / (H + s - 2 * f);
  const far = s >= H ? Infinity : (s * (H - f)) / (H - s);
  const disc = (f * f) / (N * (s - f));
  return {
    near: near / 1000,
    far: far === Infinity ? Infinity : far / 1000,
    hyperfocal: H / 1000,
    blurPct: Math.round((disc / frameMm) * 1000) / 10,
  };
};

export const fmtDist = (m) => {
  if (m === Infinity) return '∞';
  if (m < 1) return `${Math.round(m * 100)}cm`;
  if (m < 10) return `${Math.round(m * 10) / 10}m`;
  return `${Math.round(m)}m`;
};

// === Gear: sensor formats & lenses ===

/** Sensor formats and their full-frame-equivalent crop factor. */
export const SENSOR_FORMATS = [
  { key: 'ff', label: 'Full-frame', crop: 1 },
  { key: 'aps-c', label: 'APS-C', crop: 1.5 },
  { key: 'aps-c-canon', label: 'APS-C (Canon)', crop: 1.6 },
  { key: 'mft', label: 'Micro Four Thirds', crop: 2 },
  { key: 'medium', label: 'Medium format', crop: 0.79 },
  { key: '1inch', label: '1-inch', crop: 2.7 },
];

export const CAMERA_BRANDS = [
  'Sony', 'Canon', 'Nikon', 'Fujifilm', 'Panasonic / Lumix',
  'OM System / Olympus', 'Leica', 'Pentax', 'Other',
];

/** The union focal-length range covered by a lens collection, or null. */
export const lensEnvelope = (lenses) => {
  if (!lenses || !lenses.length) return null;
  return {
    min: Math.min(...lenses.map((l) => l.minMm)),
    max: Math.max(...lenses.map((l) => l.maxMm)),
  };
};

/**
 * The widest (numerically smallest) aperture any lens in the collection
 * can actually deliver at a given focal length — a variable-aperture
 * zoom is interpolated linearly between its two ends, which is what
 * every spec sheet implies even though the real curve bends a little.
 * Lenses that don't reach that focal length are skipped; null means
 * "nothing in the bag covers this."
 */
export const fastestApertureAt = (lenses, focalMm) => {
  if (!lenses || !lenses.length) return null;
  let best = null;
  for (const l of lenses) {
    if (focalMm < l.minMm - 0.5 || focalMm > l.maxMm + 0.5) continue;
    const span = l.maxMm - l.minMm;
    const t = span > 0 ? Math.max(0, Math.min(1, (focalMm - l.minMm) / span)) : 0;
    const n = l.minN + t * (l.maxN - l.minN);
    if (best == null || n < best) best = n;
  }
  return best == null ? null : Math.round(best * 10) / 10;
};

/** "24-70mm f/2.8" for a zoom, "50mm f/1.8" for a prime. */
export const lensLabel = ({ minMm, maxMm, minN, maxN }) => {
  const mm = minMm === maxMm ? `${minMm}mm` : `${minMm}-${maxMm}mm`;
  const f = minN === maxN ? `f/${minN}` : `f/${minN}-${maxN}`;
  return `${mm} ${f}`;
};

/**
 * How pronounced moving lights streak at a given shutter time, 0–1:
 * frozen at 1/1000 and faster, fully drawn-out streaks at 1/15 and
 * slower. Log-scaled like everything exposure.
 */
export const streakAmount = (t) => {
  const f = (Math.log2(t) - Math.log2(1 / 1000)) / (Math.log2(1 / 15) - Math.log2(1 / 1000));
  return Math.max(0, Math.min(1, Math.round(f * 100) / 100));
};

export const motionLabel = (t) => {
  if (t >= 1 / 15) return 'motion streaks';
  if (t >= 1 / 60) return 'visible motion blur';
  if (t >= 1 / 250) return 'slight motion blur';
  return 'motion frozen';
};

/**
 * Needle angle (degrees, 0 = straight up) for the analog light meter:
 * EV −2 (candle) at −80° through EV 18 (blazing sun) at +80°.
 */
export const meterAngle = (ev) => Math.max(-80, Math.min(80, -80 + (ev + 2) * 8));

// === Sun & moon geometry (solar eclipses) ===

const AU_KM = 149597870.7;
const EARTH_R = 6378.14; // equatorial radius, km
const SUN_R = 696000; // photosphere radius, km
const MOON_R = 1737.4; // mean radius, km
const JD_UNIX = 2440587.5; // JD at the Unix epoch
const SYNODIC = 29.530588861; // mean lunation, days

const norm360 = (d) => ((d % 360) + 360) % 360;
const norm180 = (d) => norm360(d + 180) - 180;

/**
 * TT − UTC in seconds. Espenak & Meeus's polynomial for 2005–2050,
 * held flat outside it — a few seconds of error there only shifts
 * eclipse contact times by a few seconds.
 */
export const deltaT = (utcMs) => {
  const y = 2000 + (utcMs / 86400000 - 10957.5) / 365.25;
  const t = Math.max(5, Math.min(50, y - 2000));
  return 62.92 + 0.32217 * t + 0.005589 * t * t;
};

/** Terrestrial Time as a Unix-epoch millisecond count. */
export const ttMs = (utcMs) => utcMs + deltaT(utcMs) * 1000;

/** Julian centuries from J2000.0 for a TT timestamp. */
const jc = (tt) => (tt / 86400000 - 10957.5) / 36525;

/** Greenwich mean sidereal time in degrees — from UT, never TT. */
const gmst = (utcMs) => norm360(280.46061837 + 360.98564736629 * (utcMs / 86400000 - 10957.5));

/** Mean obliquity of the ecliptic (degrees) plus the dominant nutation term. */
const obliquity = (T) =>
  23.4392911 - 0.0130042 * T - 1.64e-7 * T * T + 5.04e-7 * T ** 3
  + 0.00256 * Math.cos((125.04 - 1934.136 * T) * RAD);

/** Nutation in longitude, dominant term only (degrees). */
const nutation = (T) => -0.00478 * Math.sin((125.04 - 1934.136 * T) * RAD);

/**
 * Apparent geocentric position of the sun (Meeus ch. 25, low accuracy —
 * about 0.01°). Ecliptic longitude in degrees, distance in km.
 */
export const sunPosition = (tt) => {
  const T = jc(tt);
  const L0 = 280.46646 + 36000.76983 * T + 0.0003032 * T * T;
  const M = (357.52911 + 35999.05029 * T - 0.0001537 * T * T) * RAD;
  const e = 0.016708634 - 0.000042037 * T - 0.0000001267 * T * T;
  const C = (1.914602 - 0.004817 * T - 0.000014 * T * T) * Math.sin(M)
    + (0.019993 - 0.000101 * T) * Math.sin(2 * M)
    + 0.000289 * Math.sin(3 * M);
  const v = M + C * RAD;
  const R = (1.000001018 * (1 - e * e)) / (1 + e * Math.cos(v));
  // −0.00569° is the aberration of light; nutation is shared with the
  // moon below so it cancels out of the sun–moon separation.
  return {
    lon: norm360(L0 + C - 0.00569 + nutation(T)),
    lat: 0,
    dist: R * AU_KM,
  };
};

/*
  Lunar theory (Meeus ch. 47 / ELP-2000-82 abridged): the periodic terms
  in longitude Σl (1e-6 deg) and distance Σr (1e-3 km) share arguments
  [D, M, M', F]; latitude Σb (1e-6 deg) has its own. Good to roughly
  10 arcseconds — a fortieth of the sun's diameter.
*/
const MOON_LR = [
  [0, 0, 1, 0, 6288774, -20905355], [2, 0, -1, 0, 1274027, -3699111],
  [2, 0, 0, 0, 658314, -2955968], [0, 0, 2, 0, 213618, -569925],
  [0, 1, 0, 0, -185116, 48888], [0, 0, 0, 2, -114332, -3149],
  [2, 0, -2, 0, 58793, 246158], [2, -1, -1, 0, 57066, -152138],
  [2, 0, 1, 0, 53322, -170733], [2, -1, 0, 0, 45758, -204586],
  [0, 1, -1, 0, -40923, -129620], [1, 0, 0, 0, -34720, 108743],
  [0, 1, 1, 0, -30383, 104755], [2, 0, 0, -2, 15327, 10321],
  [0, 0, 1, 2, -12528, 0], [0, 0, 1, -2, 10980, 79661],
  [4, 0, -1, 0, 10675, -34782], [0, 0, 3, 0, 10034, -23210],
  [4, 0, -2, 0, 8548, -21636], [2, 1, -1, 0, -7888, 24208],
  [2, 1, 0, 0, -6766, 30824], [1, 0, -1, 0, -5163, -8379],
  [1, 1, 0, 0, 4987, -16675], [2, -1, 1, 0, 4036, -12831],
  [2, 0, 2, 0, 3994, -10445], [4, 0, 0, 0, 3861, -11650],
  [2, 0, -3, 0, 3665, 14403], [0, 1, -2, 0, -2689, -7003],
  [2, 0, -1, 2, -2602, 0], [2, -1, -2, 0, 2390, 10056],
  [1, 0, 1, 0, -2348, 6322], [2, -2, 0, 0, 2236, -9884],
  [0, 1, 2, 0, -2120, 5751], [0, 2, 0, 0, -2069, 0],
  [2, -2, -1, 0, 2048, -4950], [2, 0, 1, -2, -1773, 4130],
  [2, 0, 0, 2, -1595, 0], [4, -1, -1, 0, 1215, -3958],
  [0, 0, 2, 2, -1110, 0], [3, 0, -1, 0, -892, 3258],
  [2, 1, 1, 0, -810, 2616], [4, -1, -2, 0, 759, -1897],
  [0, 2, -1, 0, -713, -2117], [2, 2, -1, 0, -700, 2354],
  [2, 1, -2, 0, 691, 0], [2, -1, 0, -2, 596, 0],
  [4, 0, 1, 0, 549, -1423], [0, 0, 4, 0, 537, -1117],
  [4, -1, 0, 0, 520, -1571], [1, 0, -2, 0, -487, -1739],
  [2, 1, 0, -2, -399, 0], [0, 0, 2, -2, -381, -4421],
  [1, 1, 1, 0, 351, 0], [3, 0, -2, 0, -340, 0],
  [4, 0, -3, 0, 330, 0], [2, -1, 2, 0, 327, 0],
  [0, 2, 1, 0, -323, 1165], [1, 1, -1, 0, 299, 0],
  [2, 0, 3, 0, 294, 0], [2, 0, -1, -2, 0, 8752],
];

const MOON_B = [
  [0, 0, 0, 1, 5128122], [0, 0, 1, 1, 280602], [0, 0, 1, -1, 277693],
  [2, 0, 0, -1, 173237], [2, 0, -1, 1, 55413], [2, 0, -1, -1, 46271],
  [2, 0, 0, 1, 32573], [0, 0, 2, 1, 17198], [2, 0, 1, -1, 9266],
  [0, 0, 2, -1, 8822], [2, -1, 0, -1, 8216], [2, 0, -2, -1, 4324],
  [2, 0, 1, 1, 4200], [2, 1, 0, -1, -3359], [2, -1, -1, 1, 2463],
  [2, -1, 0, 1, 2211], [2, -1, -1, -1, 2065], [0, 1, -1, -1, -1870],
  [4, 0, -1, -1, 1828], [0, 1, 0, 1, -1794], [0, 0, 0, 3, -1749],
  [0, 1, -1, 1, -1565], [1, 0, 0, 1, -1491], [0, 1, 1, 1, -1475],
  [0, 1, 1, -1, -1410], [0, 1, 0, -1, -1344], [1, 0, 0, -1, -1335],
  [0, 0, 3, 1, 1107], [4, 0, 0, -1, 1021], [4, 0, -1, 1, 833],
  [0, 0, 1, -3, 777], [4, 0, -2, 1, 671], [2, 0, 0, -3, 607],
  [2, 0, 2, -1, 596], [2, -1, 1, -1, 491], [2, 0, -2, 1, -451],
  [0, 0, 3, -1, 439], [2, 0, 2, 1, 422], [2, 0, -3, -1, 421],
  [2, 1, -1, 1, -366], [2, 1, 0, 1, -351], [4, 0, 0, 1, 331],
  [2, -1, 1, 1, 315], [2, -2, 0, -1, 302], [0, 0, 1, 3, -283],
  [2, 1, 1, -1, -229], [1, 1, 0, -1, 223], [1, 1, 0, 1, 223],
  [0, 1, -2, -1, -220], [2, 1, -1, -1, -220], [1, 0, 1, 1, -185],
  [2, -1, -2, -1, 181], [0, 1, 2, 1, -177], [4, 0, -2, -1, 176],
  [4, -1, -1, -1, 166], [1, 0, 1, -1, -164], [4, 0, 1, -1, 132],
  [1, 0, -1, -1, -119], [4, -1, 0, -1, 115], [2, -2, 0, 1, 107],
];

/** Apparent geocentric moon: ecliptic longitude/latitude in degrees, distance in km. */
export const moonPosition = (tt) => {
  const T = jc(tt);
  const Lp = 218.3164477 + 481267.88123421 * T - 0.0015786 * T * T
    + T ** 3 / 538841 - T ** 4 / 65194000;
  const D = 297.8501921 + 445267.1114034 * T - 0.0018819 * T * T
    + T ** 3 / 545868 - T ** 4 / 113065000;
  const M = 357.5291092 + 35999.0502909 * T - 0.0001536 * T * T + T ** 3 / 24490000;
  const Mp = 134.9633964 + 477198.8675055 * T + 0.0087414 * T * T
    + T ** 3 / 69699 - T ** 4 / 14712000;
  const F = 93.272095 + 483202.0175233 * T - 0.0036539 * T * T
    - T ** 3 / 3526000 + T ** 4 / 863310000;
  const A1 = 119.75 + 131.849 * T;
  const A2 = 53.09 + 479264.29 * T;
  const A3 = 313.45 + 481266.484 * T;
  // Terms with M in them scale with the Earth's slowly changing eccentricity.
  const E = 1 - 0.002516 * T - 0.0000074 * T * T;
  const ecc = (m) => (m === 0 ? 1 : Math.abs(m) === 1 ? E : E * E);
  let sl = 0;
  let sr = 0;
  let sb = 0;
  for (const [d, m, mp, f, cl, cr] of MOON_LR) {
    const arg = (d * D + m * M + mp * Mp + f * F) * RAD;
    const e = ecc(m);
    sl += cl * e * Math.sin(arg);
    sr += cr * e * Math.cos(arg);
  }
  for (const [d, m, mp, f, cb] of MOON_B) {
    sb += cb * ecc(m) * Math.sin((d * D + m * M + mp * Mp + f * F) * RAD);
  }
  // Additive corrections for Venus, Jupiter and the Earth's flattening.
  sl += 3958 * Math.sin(A1 * RAD) + 1962 * Math.sin((Lp - F) * RAD) + 318 * Math.sin(A2 * RAD);
  sb += -2235 * Math.sin(Lp * RAD) + 382 * Math.sin(A3 * RAD)
    + 175 * Math.sin((A1 - F) * RAD) + 175 * Math.sin((A1 + F) * RAD)
    + 127 * Math.sin((Lp - Mp) * RAD) - 115 * Math.sin((Lp + Mp) * RAD);
  return {
    lon: norm360(Lp + sl / 1e6 + nutation(T)),
    lat: sb / 1e6,
    dist: 385000.56 + sr / 1000,
  };
};

/** Ecliptic (degrees) → equatorial right ascension/declination (degrees). */
export const eclipticToEquatorial = (lon, lat, T) => {
  const e = obliquity(T) * RAD;
  const l = lon * RAD;
  const b = lat * RAD;
  const ra = Math.atan2(
    Math.sin(l) * Math.cos(e) - Math.tan(b) * Math.sin(e),
    Math.cos(l),
  );
  const dec = Math.asin(Math.sin(b) * Math.cos(e) + Math.cos(b) * Math.sin(e) * Math.sin(l));
  return { ra: norm360(ra / RAD), dec: dec / RAD };
};

/**
 * Shift a geocentric equatorial position to the observer's own place on
 * the spinning, flattened Earth. The moon sits about a degree off its
 * geocentric direction — twice the sun's diameter, so an eclipse simply
 * cannot be computed without this.
 */
export const topocentric = (ra, dec, distKm, latDeg, lstDeg) => {
  const flat = 0.99664719; // polar / equatorial radius
  const u = Math.atan(flat * Math.tan(latDeg * RAD));
  const rSin = flat * Math.sin(u);
  const rCos = Math.cos(u);
  const lst = lstDeg * RAD;
  const ox = rCos * EARTH_R * Math.cos(lst);
  const oy = rCos * EARTH_R * Math.sin(lst);
  const oz = rSin * EARTH_R;
  const x = distKm * Math.cos(dec * RAD) * Math.cos(ra * RAD) - ox;
  const y = distKm * Math.cos(dec * RAD) * Math.sin(ra * RAD) - oy;
  const z = distKm * Math.sin(dec * RAD) - oz;
  const dist = Math.sqrt(x * x + y * y + z * z);
  return {
    ra: norm360(Math.atan2(y, x) / RAD),
    dec: Math.asin(z / dist) / RAD,
    dist,
  };
};

/** Equatorial → horizontal for an observer at latDeg with local sidereal time lstDeg. */
export const horizontal = (ra, dec, latDeg, lstDeg) => {
  const ha = (lstDeg - ra) * RAD;
  const d = dec * RAD;
  const p = latDeg * RAD;
  const alt = Math.asin(Math.sin(p) * Math.sin(d) + Math.cos(p) * Math.cos(d) * Math.cos(ha));
  let az = Math.atan2(Math.sin(ha), Math.cos(ha) * Math.sin(p) - Math.tan(d) * Math.cos(p));
  az = norm360(az / RAD + 180);
  return { alt: alt / RAD, az };
};

/** Atmospheric refraction in degrees at a true altitude (Bennett). */
export const refract = (altDeg) => {
  if (altDeg < -1.5) return 0;
  return 1.02 / (60 * Math.tan((altDeg + 10.3 / (altDeg + 5.11)) * RAD));
};

/** Angular separation of two equatorial positions, in degrees. */
export const angularSep = (ra1, dec1, ra2, dec2) => {
  const d1 = dec1 * RAD;
  const d2 = dec2 * RAD;
  const c = Math.sin(d1) * Math.sin(d2)
    + Math.cos(d1) * Math.cos(d2) * Math.cos((ra1 - ra2) * RAD);
  return Math.acos(Math.max(-1, Math.min(1, c))) / RAD;
};

/**
 * Fraction of a disc of radius R hidden by a disc of radius r whose
 * centre is d away — the eclipse's obscuration. Plain circle-circle
 * intersection: the lens-shaped overlap over the sun's area.
 */
export const circleOverlap = (R, r, d) => {
  if (d >= R + r) return 0;
  if (d <= Math.abs(R - r)) return r >= R ? 1 : (r * r) / (R * R);
  const a1 = r * r * Math.acos((d * d + r * r - R * R) / (2 * d * r));
  const a2 = R * R * Math.acos((d * d + R * R - r * r) / (2 * d * R));
  const a3 = 0.5 * Math.sqrt((-d + r + R) * (d + r - R) * (d - r + R) * (d + r + R));
  return Math.max(0, Math.min(1, (a1 + a2 - a3) / (Math.PI * R * R)));
};

/**
 * The eclipse as seen from one spot on Earth at one instant.
 * `dx`/`dy` are the moon's offset from the sun's centre in degrees,
 * right and up as you face the sun — which is how it looks through a
 * level camera, so the UI can draw it directly.
 */
export const eclipseAt = (utcMs, lat, lon) => {
  const tt = ttMs(utcMs);
  const T = jc(tt);
  const s = sunPosition(tt);
  const m = moonPosition(tt);
  const lst = gmst(utcMs) + lon;
  const se = eclipticToEquatorial(s.lon, s.lat, T);
  const me = eclipticToEquatorial(m.lon, m.lat, T);
  const st = topocentric(se.ra, se.dec, s.dist, lat, lst);
  const mt = topocentric(me.ra, me.dec, m.dist, lat, lst);
  const sunRad = Math.asin(SUN_R / st.dist) / RAD;
  const moonRad = Math.asin(MOON_R / mt.dist) / RAD;
  const sep = angularSep(st.ra, st.dec, mt.ra, mt.dec);
  const sunH = horizontal(st.ra, st.dec, lat, lst);
  const moonH = horizontal(mt.ra, mt.dec, lat, lst);
  const obsc = circleOverlap(sunRad, moonRad, sep);
  return {
    sep,
    sunRad,
    moonRad,
    obsc,
    mag: sep >= sunRad + moonRad ? 0 : Math.min((sunRad + moonRad - sep) / (2 * sunRad), moonRad / sunRad),
    dx: norm180(moonH.az - sunH.az) * Math.cos(sunH.alt * RAD),
    dy: moonH.alt - sunH.alt,
    sunAlt: sunH.alt + refract(sunH.alt),
    sunAz: sunH.az,
  };
};

/** Approximate UTC ms of the k-th mean new moon after 2000-01-06. */
const meanNewMoonMs = (k) => (2451550.09766 + SYNODIC * k - JD_UNIX) * 86400000;

/**
 * The true (geocentric) conjunction near a mean new moon. The sun–moon
 * longitude gap closes at a steady 12.19°/day, so a few Newton steps
 * land within a second of it.
 */
const trueNewMoonMs = (approxMs) => {
  let t = approxMs;
  for (let i = 0; i < 5; i++) {
    const tt = ttMs(t);
    t -= (norm180(moonPosition(tt).lon - sunPosition(tt).lon) / 12.190749) * 86400000;
  }
  return t;
};

/** Instant of closest approach in [a, b] — ternary search on a convex separation. */
const minSepMs = (a, b, lat, lon) => {
  let lo = a;
  let hi = b;
  for (let i = 0; i < 45; i++) {
    const m1 = lo + (hi - lo) / 3;
    const m2 = hi - (hi - lo) / 3;
    if (eclipseAt(m1, lat, lon).sep < eclipseAt(m2, lat, lon).sep) hi = m2;
    else lo = m1;
  }
  return (lo + hi) / 2;
};

/** Bisect for the instant the discs touch between an outside and an inside time. */
const contactMs = (outside, inside, lat, lon) => {
  let a = outside;
  let b = inside;
  for (let i = 0; i < 34; i++) {
    const mid = (a + b) / 2;
    const e = eclipseAt(mid, lat, lon);
    if (e.sep >= e.sunRad + e.moonRad) a = mid;
    else b = mid;
  }
  return (a + b) / 2;
};

const WINDOW_MS = 3.5 * 3600000; // a partial eclipse never runs longer than this either side

/**
 * The local circumstances of the eclipse around one new moon, or null
 * when the discs never touch here. Times are UTC ms.
 */
const localEclipse = (newMoonMs, lat, lon) => {
  let coarse = newMoonMs;
  let best = Infinity;
  for (let t = newMoonMs - WINDOW_MS; t <= newMoonMs + WINDOW_MS; t += 120000) {
    const { sep } = eclipseAt(t, lat, lon);
    if (sep < best) { best = sep; coarse = t; }
  }
  const peak = minSepMs(coarse - 180000, coarse + 180000, lat, lon);
  const at = eclipseAt(peak, lat, lon);
  if (at.obsc <= 0) return null;
  const c1 = contactMs(newMoonMs - WINDOW_MS, peak, lat, lon);
  const c4 = contactMs(newMoonMs + WINDOW_MS, peak, lat, lon);
  // The sun may rise or set mid-eclipse: find the best moment it is
  // actually in the sky, which is what you can photograph.
  let vis = null;
  for (let i = 0; i <= 120; i++) {
    const t = c1 + ((c4 - c1) * i) / 120;
    const e = eclipseAt(t, lat, lon);
    if (e.sunAlt < -0.25) continue;
    if (!vis || e.obsc > vis.obsc) vis = { at: t, obsc: e.obsc, sunAlt: e.sunAlt, sunAz: e.sunAz };
  }
  const kind = at.moonRad >= at.sunRad && at.sep <= at.moonRad - at.sunRad
    ? 'total'
    : at.sunRad > at.moonRad && at.sep <= at.sunRad - at.moonRad
      ? 'annular'
      : 'partial';
  return {
    kind,
    c1,
    peak,
    c4,
    obsc: at.obsc,
    mag: at.mag,
    sunDiam: at.sunRad * 2,
    sunAlt: at.sunAlt,
    sunAz: at.sunAz,
    vis,
  };
};

/**
 * Upcoming solar eclipses visible from lat/lon. Every new moon is a
 * candidate; one where the moon rides more than 1.6° off the ecliptic
 * casts its shadow clear of the Earth entirely, so those are dropped
 * before the expensive local pass.
 */
export const nextEclipses = (fromUtcMs, lat, lon, { years = 5, limit = 3 } = {}) => {
  const out = [];
  const k0 = Math.floor((fromUtcMs / 86400000 + JD_UNIX - 2451550.09766) / SYNODIC) - 1;
  const kEnd = k0 + Math.ceil(years * 12.3685) + 1;
  for (let k = k0; k <= kEnd && out.length < limit; k++) {
    const nm = trueNewMoonMs(meanNewMoonMs(k));
    if (nm + WINDOW_MS < fromUtcMs) continue;
    if (Math.abs(moonPosition(ttMs(nm)).lat) > 1.6) continue;
    const ev = localEclipse(nm, lat, lon);
    if (ev && ev.c4 > fromUtcMs && ev.vis) out.push(ev);
  }
  return out;
};

// === Shooting the sun ===

/** Full-aperture solar filters, by optical density. */
export const SOLAR_FILTERS = [
  {
    key: 'nd5',
    label: 'ND 5.0',
    short: 'ND 5.0 film/glass',
    density: 5,
    desc: 'white-light solar film or glass — the standard, safe for the eye',
  },
  {
    key: 'nd38',
    label: 'ND 3.8',
    short: 'ND 3.8 photo film',
    density: 3.8,
    desc: 'photographic solar film — brighter image, for the camera only',
  },
  {
    key: 'none',
    label: 'None',
    short: 'no filter',
    density: 0,
    desc: 'only ever during totality, and only inside the path',
  },
];

/** Relative air mass at a true altitude (Kasten & Young). */
export const airmass = (altDeg) => {
  const h = Math.max(-1, altDeg);
  return 1 / (Math.sin(h * RAD) + 0.50572 * Math.pow(h + 6.07995, -1.6364));
};

/**
 * Light the atmosphere steals compared with a high sun, in stops. The
 * usual visual extinction coefficient is ~0.25 mag per air mass; one
 * stop is 0.7526 mag. Capped at five stops: the straight-line law runs
 * away in the last couple of degrees, and down there it is the haze of
 * the day — which no model here can see — that decides anyway.
 */
export const EXTINCTION_CAP = 5;

export const extinctionStops = (altDeg, k = 0.25) =>
  Math.min(EXTINCTION_CAP, Math.max(0, (k * (airmass(altDeg) - 1)) / 0.7526));

/**
 * Scene EV at ISO 100 for the sun's own disc. The anchor is the
 * classic starting point — ISO 100, f/8, 1/1000 behind an ND 5.0
 * filter, i.e. EV 16 — which puts the unfiltered photosphere at EV
 * 32.6. Then subtract what the low-sun air mass eats, plus a little
 * for the limb: at deep partial phases only the darker rim of the
 * photosphere is still showing.
 */
export const SOLAR_DISC_EV = 32.6;

/**
 * Scene EV at ISO 100 for the corona during totality, with no filter —
 * a different subject entirely from the photosphere. This anchors the
 * middle of it; the inner corona is some four stops brighter and the
 * outer streamers six darker, which is why the only real answer is to
 * bracket across the whole run.
 */
export const CORONA_EV = 11.5;

export const solarDiscEV = (density, altDeg, obsc = 0) =>
  Math.round((SOLAR_DISC_EV - 3.3219 * density - extinctionStops(altDeg) - 0.6 * obsc) * 10) / 10;

/**
 * Ambient EV for the landscape during an eclipse: the daylight model,
 * dimmed by the fraction of the sun that is still uncovered. Floored
 * at 99.5% because at that point the corona and horizon glow, not the
 * photosphere, are lighting the scene.
 */
export const eclipseAmbientEV = (baseEv, obsc) =>
  Math.round((baseEv + Math.log2(Math.max(0.005, 1 - obsc))) * 10) / 10;

/** How much of the frame height the sun's disc fills, 0–1 (full frame). */
export const sunFrameFraction = (focalMm, sunDiamDeg = 0.533, frameMm = 24) =>
  (focalMm * Math.tan(sunDiamDeg * RAD)) / frameMm;

/** Where we are in the eclipse, for a headline. */
export const eclipsePhase = (obsc, t, { c1, peak, c4 }, kind) => {
  if (t < c1) return { label: 'Before first contact', icon: '☀️' };
  if (t > c4) return { label: 'Eclipse over', icon: '☀️' };
  if (kind === 'total' && obsc >= 1) return { label: 'Totality', icon: '🌑' };
  if (kind === 'annular' && obsc >= 0.85) return { label: 'Ring of fire', icon: '💍' };
  if (Math.abs(t - peak) < (c4 - c1) / 40) return { label: 'Maximum eclipse', icon: '🌘' };
  return t < peak
    ? { label: 'Partial — deepening', icon: '🌒' }
    : { label: 'Partial — receding', icon: '🌔' };
};

// === Time helpers ===

/** Break a UTC timestamp into wall-clock parts at a UTC offset (seconds). */
export const localParts = (utcMs, offsetSec) => {
  const d = new Date(utcMs + offsetSec * 1000);
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth(),
    d: d.getUTCDate(),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
};

/**
 * UTC timestamp for "day of baseUtcMs at the location, plus dayOffset
 * days, at `minutes` past local midnight".
 */
export const utcMsAt = (offsetSec, baseUtcMs, dayOffset, minutes) => {
  const p = localParts(baseUtcMs, offsetSec);
  return Date.UTC(p.y, p.m, p.d + dayOffset, 0, minutes) - offsetSec * 1000;
};

export const fmtTime = (minutes) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/** "8s" under a minute, "2:05" above — for the long-exposure countdown. */
export const fmtSeconds = (s) => {
  const v = Math.max(0, Math.round(s));
  if (v < 60) return `${v}s`;
  return `${Math.floor(v / 60)}:${String(v % 60).padStart(2, '0')}`;
};

/** "20:31" at the location's own UTC offset. */
export const localClock = (utcMs, offsetSec) => {
  const d = new Date(utcMs + offsetSec * 1000);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
};

/** "5d 3h" far out, "3h 12m" closer, "9m 40s" in the last hour. */
export const fmtCountdown = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${String(s % 60).padStart(2, '0')}s`;
};

/** "Amsterdam, NL" → {name, country}; bare "Amsterdam" → country ''. */
export const parseQuery = (raw) => {
  const [name, country = ''] = raw.split(',').map((s) => s.trim());
  return { name, country: country.toUpperCase() };
};
