import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  F_STOPS, ISOS, SHUTTERS,
  sunElevation, clearSkyEV, sceneEV, daylightFactor,
  conditionFromWeather, shutterSeconds, snapShutter, pickIso, isoForShutter,
  bokehScore, bokehLabel, sunPhase,
  localParts, utcMsAt, fmtTime, parseQuery,
  LP_ZONES, LP_CLASSES, classifyLpPixel, trailLimit, astroIso,
  moonPhase, darknessWindow,
  analyzePixels, parseExif, exifEV, exposureOffset, SCENES, classifyScene,
  meterAngle, trackEV, streakAmount, motionLabel, fmtSeconds,
  dofCalc, fmtDist,
  altAz, galacticCore, compass, coreWindow,
  sunPosition, moonPosition, ttMs, deltaT, circleOverlap, eclipseAt, nextEclipses,
  airmass, extinctionStops, solarDiscEV, eclipseAmbientEV, sunFrameFraction,
  eclipsePhase, SOLAR_FILTERS, localClock, fmtCountdown,
  lightWarmth, warmthFromRatio, measuredWarmth, warmthKelvinLabel,
  SENSOR_FORMATS, CAMERA_BRANDS, lensEnvelope, fastestApertureAt, lensLabel,
} from '../lib.js';

/** Build a solid-color ImageData-shaped object. */
const flatImage = (w, h, [r, g, b]) => {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = r; data[i * 4 + 1] = g; data[i * 4 + 2] = b; data[i * 4 + 3] = 255;
  }
  return { data, width: w, height: h };
};

/** Minimal little-endian JPEG with EXIF ExposureTime/FNumber/ISO. */
const exifJpeg = (tNum, tDen, nNum, nDen, iso) => {
  const tiffLen = 84;
  const buf = new ArrayBuffer(2 + 4 + 6 + tiffLen + 2);
  const v = new DataView(buf);
  let o = 0;
  v.setUint16(o, 0xffd8); o += 2; // SOI
  v.setUint16(o, 0xffe1); o += 2; // APP1
  v.setUint16(o, 2 + 6 + tiffLen); o += 2;
  [0x45, 0x78, 0x69, 0x66, 0, 0].forEach((c) => { v.setUint8(o++, c); }); // "Exif\0\0"
  const base = o;
  v.setUint16(base, 0x4949, true); // "II"
  v.setUint16(base + 2, 0x2a, true);
  v.setUint32(base + 4, 8, true); // IFD0 offset
  // IFD0: one entry — ExifIFD pointer → 26
  v.setUint16(base + 8, 1, true);
  v.setUint16(base + 10, 0x8769, true);
  v.setUint16(base + 12, 4, true);
  v.setUint32(base + 14, 1, true);
  v.setUint32(base + 18, 26, true);
  v.setUint32(base + 22, 0, true); // next IFD
  // ExifIFD @26: three entries; rational values at 68 and 76
  v.setUint16(base + 26, 3, true);
  const entry = (i, tag, type, val) => {
    const e = base + 28 + i * 12;
    v.setUint16(e, tag, true);
    v.setUint16(e + 2, type, true);
    v.setUint32(e + 4, 1, true);
    v.setUint32(e + 8, val, true);
  };
  entry(0, 0x829a, 5, 68); // ExposureTime → rational @68
  entry(1, 0x829d, 5, 76); // FNumber → rational @76
  entry(2, 0x8827, 3, iso); // ISO inline
  v.setUint32(base + 64, 0, true); // next IFD
  v.setUint32(base + 68, tNum, true);
  v.setUint32(base + 72, tDen, true);
  v.setUint32(base + 76, nNum, true);
  v.setUint32(base + 80, nDen, true);
  v.setUint16(2 + 4 + 6 + tiffLen, 0xffd9); // EOI
  return buf;
};

test('sunElevation: high at summer noon, below horizon at midnight (Rotterdam)', () => {
  const noon = Date.UTC(2026, 5, 21, 11, 42); // ~solar noon at 4.5°E
  const midnight = Date.UTC(2026, 5, 21, 23, 42);
  const elevNoon = sunElevation(noon, 51.92, 4.48);
  const elevMidnight = sunElevation(midnight, 51.92, 4.48);
  assert.ok(elevNoon > 58 && elevNoon < 63, `noon elevation ${elevNoon}`);
  assert.ok(elevMidnight < -10, `midnight elevation ${elevMidnight}`);
});

test('sunElevation: near-zenith at equinox noon on the equator', () => {
  const elev = sunElevation(Date.UTC(2026, 2, 20, 12, 8), 0, 0);
  assert.ok(elev > 86, `equinox equator elevation ${elev}`);
});

test('clearSkyEV: hits sunny-16 anchors and is monotonic in elevation', () => {
  assert.equal(clearSkyEV(35), 15);
  assert.equal(clearSkyEV(90), 15.3);
  assert.equal(clearSkyEV(-90), -6);
  let prev = -Infinity;
  for (let e = -90; e <= 90; e += 1) {
    const v = clearSkyEV(e);
    assert.ok(v >= prev, `EV curve dipped at ${e}°`);
    prev = v;
  }
});

test('daylightFactor fades cloud penalty out at night', () => {
  assert.equal(daylightFactor(20), 1);
  assert.equal(daylightFactor(-6), 0);
  assert.equal(sceneEV(-20, 3), clearSkyEV(-20)); // clouds ignored at night
  assert.equal(sceneEV(35, 2), 13); // overcast midday: EV 15 - 2
});

test('sunny 16: EV 15 at f/16 ISO 100 snaps to 1/125', () => {
  const t = shutterSeconds(15, 16, 100);
  assert.ok(Math.abs(t - 1 / 128) < 1e-9);
  assert.equal(snapShutter(t).label, '1/125');
});

test('shutterSeconds: one stop of ISO halves the time', () => {
  const a = shutterSeconds(12, 2.8, 100);
  const b = shutterSeconds(12, 2.8, 200);
  assert.ok(Math.abs(a / b - 2) < 1e-9);
});

test('snapShutter clamps to the ladder ends', () => {
  assert.equal(snapShutter(120).label, '30s');
  assert.equal(snapShutter(1 / 20000).label, '1/8000');
});

test('pickIso keeps shutter handheld-fast, falls back to max ISO', () => {
  assert.equal(pickIso(9, 1.8), 100); // sunset, wide open: base ISO fine
  assert.equal(pickIso(9, 11), 1600); // sunset, stopped down: needs ISO 1600
  assert.equal(pickIso(-5, 2.8), ISOS.at(-1)); // night: even max ISO too slow
});

test('isoForShutter is the inverse of shutterSeconds', () => {
  assert.equal(isoForShutter(15, 16, shutterSeconds(15, 16, 400)), 400);
  assert.equal(isoForShutter(9, 2.8, shutterSeconds(9, 2.8, 1600)), 1600);
});

test('isoForShutter clamps to the ISO range ends', () => {
  assert.equal(isoForShutter(15, 1.8, 1 / 8000), ISOS[0]); // plenty of light: base ISO
  assert.equal(isoForShutter(-5, 2.8, 1 / 60), ISOS.at(-1)); // night, fast shutter: maxes out
});

test('bokehScore spans 100 → 0 across the aperture range', () => {
  assert.equal(bokehScore(F_STOPS[0]), 100);
  assert.equal(bokehScore(F_STOPS.at(-1)), 0);
  assert.equal(bokehScore(2.8), 71);
  assert.equal(bokehLabel(bokehScore(1.4)), 'Creamy');
  assert.equal(bokehLabel(bokehScore(16)), 'Deep focus');
});

test('conditionFromWeather maps WMO codes and cloud cover', () => {
  assert.equal(conditionFromWeather(0, 10), 0); // clear
  assert.equal(conditionFromWeather(2, 40), 1); // partly
  assert.equal(conditionFromWeather(3, 70), 2); // cloudy
  assert.equal(conditionFromWeather(3, 95), 3); // overcast
  assert.equal(conditionFromWeather(61, 100), 4); // rain
  assert.equal(conditionFromWeather(45, 50), 5); // fog
});

test('sunPhase bands', () => {
  assert.equal(sunPhase(30).phase, 'Daylight');
  assert.equal(sunPhase(2).phase, 'Golden hour');
  assert.equal(sunPhase(-5).phase, 'Blue hour');
  assert.equal(sunPhase(-25).phase, 'Night');
});

test('time helpers respect the UTC offset', () => {
  const base = Date.UTC(2026, 6, 19, 22, 30); // 22:30 UTC = 00:30 CEST next day
  const p = localParts(base, 7200);
  assert.equal(p.d, 20);
  assert.equal(p.minutes, 30);
  // 10:00 local on that same local day → 08:00 UTC
  const utc = utcMsAt(7200, base, 0, 600);
  assert.equal(new Date(utc).getUTCHours(), 8);
  assert.equal(new Date(utc).getUTCDate(), 20);
  assert.equal(fmtTime(75), '01:15');
});

test('parseQuery splits city and country', () => {
  assert.deepEqual(parseQuery('Amsterdam, nl'), { name: 'Amsterdam', country: 'NL' });
  assert.deepEqual(parseQuery('Tokyo'), { name: 'Tokyo', country: '' });
});

test('classifyLpPixel maps atlas hues to zones', () => {
  assert.equal(classifyLpPixel(0, 0, 0, 0), 0); // transparent = pristine
  assert.equal(classifyLpPixel(10, 10, 10), 0); // black
  assert.equal(classifyLpPixel(40, 70, 200), 1); // blue
  assert.equal(classifyLpPixel(40, 160, 60), 2); // green
  assert.equal(classifyLpPixel(230, 230, 40), 3); // yellow
  assert.equal(classifyLpPixel(240, 140, 20), 4); // orange
  assert.equal(classifyLpPixel(210, 30, 30), 5); // red
  assert.equal(classifyLpPixel(230, 60, 200), 6); // magenta
  assert.equal(classifyLpPixel(250, 250, 250), 7); // white core
});

test('LP zones are ordered dark → bright and map to classes', () => {
  for (let i = 1; i < LP_ZONES.length; i++) {
    assert.ok(LP_ZONES[i].sqm < LP_ZONES[i - 1].sqm);
    assert.ok(LP_ZONES[i].cls >= LP_ZONES[i - 1].cls);
  }
  assert.equal(LP_CLASSES.length, 5);
});

test('trailLimit follows the 500 rule, capped at 30s', () => {
  assert.equal(trailLimit(20), 25);
  assert.equal(trailLimit(50), 10);
  assert.equal(trailLimit(14), 30);
});

test('astroIso hits the classic astro anchors', () => {
  // Pristine sky, 20mm f/2.8: the textbook 25s / ISO 3200
  assert.equal(astroIso(21.94, 2.8, 25).iso, 3200);
  // Bright metro sky: skyglow saturates fast — base ISO
  assert.equal(astroIso(17.5, 2.8, 25).iso, 100);
  // Pristine sky, slow lens, short telephoto shutter: beyond the ISO ladder
  assert.equal(astroIso(21.94, 4, 6).clipped, true);
});

test('moonPhase: anchor new moon is dark, +14.77d is full', () => {
  const newMoon = Date.UTC(2000, 0, 6, 18, 14);
  assert.ok(moonPhase(newMoon).illum < 2);
  assert.ok(moonPhase(newMoon + 14.765 * 86400000).illum > 98);
});

test('darknessWindow: Dutch midsummer has no astro dark, midwinter does', () => {
  const july = Date.UTC(2026, 6, 19, 12);
  const summer = darknessWindow(7200, july, 0, 51.92, 4.48);
  assert.equal(summer.astro, false);
  assert.ok(summer.deepest > -18 && summer.deepest < -15, `deepest ${summer.deepest}`);
  const jan = Date.UTC(2026, 0, 15, 12);
  const winter = darknessWindow(3600, jan, 0, 51.92, 4.48);
  assert.equal(winter.astro, true);
  assert.ok(winter.from && winter.to);
});

test('analyzePixels: flat gray frame has no contrast, neutral warmth', () => {
  const m = analyzePixels(flatImage(8, 8, [128, 128, 128]));
  assert.equal(m.mean, 128);
  assert.equal(m.contrast, 0);
  assert.equal(m.warmth, 1);
  assert.equal(m.sat, 0);
  assert.equal(m.clipHi, 0);
  assert.equal(m.topRatio, 1);
  assert.equal(m.hist[16], 64);
});

test('analyzePixels: white-over-black split maxes contrast, clipping, topRatio', () => {
  const img = flatImage(10, 10, [0, 0, 0]);
  for (let i = 0; i < 50; i++) { // top half white
    img.data[i * 4] = 255; img.data[i * 4 + 1] = 255; img.data[i * 4 + 2] = 255;
  }
  const m = analyzePixels(img);
  assert.ok(Math.abs(m.mean - 128) <= 1, `mean ${m.mean}`);
  assert.ok(m.contrast > 0.95, `contrast ${m.contrast}`);
  assert.equal(m.clipHi, 50);
  assert.equal(m.clipLo, 50);
  assert.ok(m.topRatio > 1.9, `topRatio ${m.topRatio}`);
});

test('analyzePixels: tungsten-lit frame reads warm', () => {
  const m = analyzePixels(flatImage(4, 4, [200, 150, 80]));
  assert.ok(m.warmth > 2, `warmth ${m.warmth}`);
  assert.ok(m.sat > 0.5, `sat ${m.sat}`);
});

test('parseExif reads the three exposure tags; garbage returns null', () => {
  const exif = parseExif(exifJpeg(1, 250, 28, 10, 100));
  assert.ok(exif);
  assert.ok(Math.abs(exif.t - 1 / 250) < 1e-9);
  assert.ok(Math.abs(exif.N - 2.8) < 1e-9);
  assert.equal(exif.iso, 100);
  assert.equal(parseExif(new ArrayBuffer(4)), null);
  assert.equal(parseExif(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 1, 2, 3]).buffer), null);
});

test('exifEV: sunny-16 photo measures EV 15', () => {
  assert.ok(Math.abs(exifEV({ N: 16, t: 1 / 125, iso: 100 }) - 15) < 0.1);
  assert.equal(exifEV({ N: null, t: 1 / 125, iso: 100 }), null);
});

test('exposureOffset: mid-gray render is neutral, dark/bright renders shift stops', () => {
  assert.ok(Math.abs(exposureOffset(118)) <= 0.1, `mid-gray ${exposureOffset(118)}`);
  assert.ok(Math.abs(exposureOffset(60) - -2.1) < 0.2, `dark ${exposureOffset(60)}`);
  assert.ok(Math.abs(exposureOffset(200) - 1.7) < 0.2, `bright ${exposureOffset(200)}`);
  // clipping hides extra range beyond the rails
  assert.ok(exposureOffset(140, 12, 0) > exposureOffset(140));
  assert.ok(exposureOffset(100, 0, 12) < exposureOffset(100));
  // artistic extremes stay bounded
  assert.equal(exposureOffset(5), -3);
  assert.equal(exposureOffset(255, 50, 0), 3);
});

test('EXIF + render combine into the true scene verdict', () => {
  // Dim room: camera maxed out (1/60 f/2 ISO 1600 → assumes EV 3.9) but the
  // photo STILL came out dark (mean 50) → real scene ≈ EV 1.2 → dim class.
  const rawDim = exifEV({ N: 2, t: 1 / 60, iso: 1600 });
  const evDim = rawDim + exposureOffset(50);
  assert.ok(evDim < 2, `dim scene ev ${evDim}`);
  assert.equal(classifyScene({ warmth: 1.3 }, evDim), 4);
  // Beach: sunny-16 settings AND a frame full of bright sand (mean 200)
  // → real scene ≈ EV 16.7, brighter than the settings alone suggest.
  const rawBeach = exifEV({ N: 16, t: 1 / 125, iso: 100 });
  const evBeach = rawBeach + exposureOffset(200);
  assert.ok(evBeach > 16, `beach scene ev ${evBeach}`);
  assert.equal(classifyScene({ warmth: 1 }, evBeach), 0);
});

test('classifyScene: EXIF EV bands with warmth tiebreaks', () => {
  assert.equal(classifyScene({ warmth: 1 }, 15), 0); // bright sun
  assert.equal(classifyScene({ warmth: 1 }, 12), 1); // overcast
  assert.equal(classifyScene({ warmth: 1 }, 8), 2); // cool → shade
  assert.equal(classifyScene({ warmth: 1.4 }, 8), 3); // warm bright room
  assert.equal(classifyScene({ warmth: 1.2 }, 5), 3); // lamp-lit room
  assert.equal(classifyScene({ warmth: 1 }, 5), 2); // cool dusk
  assert.equal(classifyScene({ warmth: 1 }, 2), 4); // dim
});

test('classifyScene: pixel-heuristic fallback separates the obvious looks', () => {
  const sun = { mean: 150, contrast: 0.4, warmth: 1.05, sat: 0.35, clipHi: 4, clipLo: 1, topRatio: 1.3 };
  const overcast = { mean: 140, contrast: 0.15, warmth: 1.0, sat: 0.1, clipHi: 2, clipLo: 0, topRatio: 1.3 };
  const indoor = { mean: 120, contrast: 0.3, warmth: 1.45, sat: 0.25, clipHi: 0.2, clipLo: 0, topRatio: 1.0 };
  const dim = { mean: 40, contrast: 0.2, warmth: 1.3, sat: 0.2, clipHi: 0, clipLo: 20, topRatio: 1 };
  assert.equal(classifyScene(sun), 0);
  assert.equal(classifyScene(overcast), 1);
  assert.equal(classifyScene(indoor), 3);
  assert.equal(classifyScene(dim), 4);
  assert.equal(SCENES.length, 5);
});

test('trackEV converts camera track settings in either unit form', () => {
  // 1/60 s @ ISO 100 f/1.8: EV = log2(3.24 × 60) ≈ 7.6
  assert.ok(Math.abs(trackEV({ exposureTime: 1 / 60, iso: 100 }) - 7.6) < 0.1);
  // same exposure in the spec's 100 µs units (1/60 s ≈ 166.7 units)
  assert.ok(Math.abs(trackEV({ exposureTime: 166.7, iso: 100 }) - 7.6) < 0.1);
  // dim room: 1/20 s @ ISO 800 → log2(3.24 / (0.05 × 8)) ≈ 3.0
  assert.ok(Math.abs(trackEV({ exposureTime: 500, iso: 800 }) - 3) < 0.1);
  assert.equal(trackEV({ exposureTime: 100 }), null);
  assert.equal(trackEV({ iso: 100 }), null);
  assert.equal(trackEV(), null);
});

test('streakAmount: frozen at 1/1000, full streaks at 1/15, log-scaled between', () => {
  assert.equal(streakAmount(1 / 1000), 0);
  assert.equal(streakAmount(1 / 15), 1);
  assert.ok(Math.abs(streakAmount(1 / 125) - 0.5) < 0.05, `mid ${streakAmount(1 / 125)}`);
  assert.equal(streakAmount(1 / 8000), 0);
  assert.equal(streakAmount(2), 1);
  assert.equal(motionLabel(1 / 8), 'motion streaks');
  assert.equal(motionLabel(1 / 40), 'visible motion blur');
  assert.equal(motionLabel(1 / 125), 'slight motion blur');
  assert.equal(motionLabel(1 / 2000), 'motion frozen');
});

test('ND stops subtract from scene EV in the shutter solve', () => {
  // Deep focus at bright noon: EV 15, f/11, ISO 100 → 1/250-ish
  const bare = shutterSeconds(15, 11, 100);
  assert.ok(bare < 1 / 100, `bare ${bare}`);
  // ND1000 (10 stops): same scene solves to ~4s of silky water
  const nd10 = shutterSeconds(15 - 10, 11, 100);
  assert.ok(Math.abs(nd10 - 121 / 32) < 1e-9);
  assert.equal(snapShutter(nd10).label, '4s');
  assert.equal(fmtSeconds(8), '8s');
  assert.equal(fmtSeconds(61), '1:01');
  assert.equal(fmtSeconds(125), '2:05');
  assert.equal(fmtSeconds(-3), '0s');
});

test('dofCalc matches the textbook 50mm f/1.8 portrait numbers', () => {
  const d = dofCalc(50, 1.8, 3);
  assert.ok(Math.abs(d.near - 2.82) < 0.02, `near ${d.near}`);
  assert.ok(Math.abs(d.far - 3.2) < 0.02, `far ${d.far}`);
  assert.ok(Math.abs(d.hyperfocal - 46.3) < 0.3, `hyperfocal ${d.hyperfocal}`);
  assert.ok(d.blurPct > 1.5 && d.blurPct < 2.5, `blur ${d.blurPct}`);
});

test('dofCalc: beyond hyperfocal everything to infinity is sharp', () => {
  const d = dofCalc(20, 11, 20); // wide + stopped down, subject at 20m
  assert.ok(d.hyperfocal < 2, `hyperfocal ${d.hyperfocal}`);
  assert.equal(d.far, Infinity);
  assert.ok(d.near < 1.5, `near ${d.near}`);
  // stopping down widens the sharp zone
  const wide = dofCalc(50, 1.8, 3);
  const stopped = dofCalc(50, 11, 3);
  assert.ok(stopped.far - stopped.near > (wide.far - wide.near) * 4);
});

test('fmtDist picks sensible units', () => {
  assert.equal(fmtDist(0.82), '82cm');
  assert.equal(fmtDist(3.24), '3.2m');
  assert.equal(fmtDist(46.3), '46m');
  assert.equal(fmtDist(Infinity), '∞');
});

test('dofCalc: a smaller sensor (smaller coc/frameMm) reads a tighter blur circle', () => {
  const ff = dofCalc(50, 1.8, 3); // full-frame defaults
  const mft = dofCalc(50, 1.8, 3, 0.03 / 2, 24 / 2); // MFT crop 2×
  // Same physical focal length/aperture/distance: the geometric blur disc
  // is identical, but expressed against half the frame height it reads
  // as roughly double the percentage.
  assert.ok(Math.abs(mft.blurPct - ff.blurPct * 2) < 0.5, `${mft.blurPct} vs ${ff.blurPct}`);
});

test('meterAngle maps the EV range onto the dial and clamps the ends', () => {
  assert.equal(meterAngle(-2), -80);
  assert.equal(meterAngle(8), 0);
  assert.equal(meterAngle(18), 80);
  assert.equal(meterAngle(-10), -80);
  assert.equal(meterAngle(25), 80);
});

test('altAz: Polaris sits at the observer latitude, due north', () => {
  // Polaris: RA 2h31m ≈ 37.95°, Dec +89.26°, any time from Rotterdam
  const p = altAz(Date.UTC(2026, 6, 19, 23), 51.92, 4.48, 37.95, 89.26);
  assert.ok(Math.abs(p.alt - 51.92) < 1.2, `alt ${p.alt}`);
  assert.ok(p.az < 3 || p.az > 357, `az ${p.az}`);
});

test('galacticCore culmination altitude ≈ 90 − |lat − dec|', () => {
  // From 52°N the core can never top ~9° — a real Dutch astro problem.
  let best = -90;
  for (let h = 0; h < 48; h++) {
    best = Math.max(best, galacticCore(Date.UTC(2026, 6, 19) + h * 1800000, 51.92, 4.48).alt);
  }
  assert.ok(best > 7 && best < 10.5, `Rotterdam core max ${best}`);
  // From Tenerife (28.3°N) it rides ~33° high — Milky Way country.
  best = -90;
  for (let h = 0; h < 48; h++) {
    best = Math.max(best, galacticCore(Date.UTC(2026, 6, 19) + h * 1800000, 28.3, -16.5).alt);
  }
  assert.ok(best > 31 && best < 34.5, `Tenerife core max ${best}`);
});

test('coreWindow: visible from Tenerife in spring, honestly low from Rotterdam', () => {
  const tf = coreWindow(3600, Date.UTC(2026, 3, 20, 12), 0, 28.3, -16.5);
  assert.equal(tf.visible, true);
  assert.ok(tf.peakAlt >= 20, `peak ${tf.peakAlt}`);
  assert.ok(tf.peakAz > 120 && tf.peakAz < 240, `az ${tf.peakAz}`); // southern sky
  const nl = coreWindow(3600, Date.UTC(2026, 0, 15, 12), 0, 51.92, 4.48);
  assert.equal(nl.visible, false); // core hugs the horizon at 52°N
  assert.equal(compass(0), 'N');
  assert.equal(compass(180), 'S');
  assert.equal(compass(202), 'SSW');
});

// === Solar eclipses ===

test('moonPosition matches Meeus example 47.a', () => {
  // 1992 April 12, 0h TD. Apparent λ 133.167265°, β −3.229126°, Δ 368409.7 km.
  const m = moonPosition(Date.UTC(1992, 3, 12));
  assert.ok(Math.abs(m.lon - 133.167265) < 0.001, `lon ${m.lon}`);
  assert.ok(Math.abs(m.lat + 3.229126) < 0.001, `lat ${m.lat}`);
  assert.ok(Math.abs(m.dist - 368409.7) < 2, `dist ${m.dist}`);
});

test('sunPosition matches Meeus example 25.b', () => {
  // 1992 October 13, 0h TD. Apparent λ 199.90895°.
  const s = sunPosition(Date.UTC(1992, 9, 13));
  assert.ok(Math.abs(s.lon - 199.90895) < 0.001, `lon ${s.lon}`);
  assert.ok(Math.abs(s.dist / 149597870.7 - 0.99766) < 0.0001, `dist ${s.dist}`);
});

test('deltaT is seventy-odd seconds this decade', () => {
  const dt = deltaT(Date.UTC(2026, 7, 12));
  assert.ok(dt > 65 && dt < 80, `ΔT ${dt}`);
  assert.equal(ttMs(1000) - 1000, deltaT(1000) * 1000);
});

test('circleOverlap covers the touching, partial and swallowed cases', () => {
  assert.equal(circleOverlap(1, 1, 2), 0); // just touching
  assert.equal(circleOverlap(1, 1, 3), 0); // clear of each other
  assert.equal(circleOverlap(1, 1.05, 0), 1); // total: sun gone
  assert.ok(Math.abs(circleOverlap(1, 0.95, 0) - 0.9025) < 1e-9); // annular: r²/R²
  assert.ok(Math.abs(circleOverlap(1, 1, 1) - 0.3910) < 0.001); // half a radius apart
  // Coincident equal discs, and monotonicity as they slide apart.
  assert.equal(circleOverlap(1, 1, 0), 1);
  let prev = 1;
  for (let d = 0.1; d < 2; d += 0.1) {
    const o = circleOverlap(1, 1, d);
    assert.ok(o <= prev, `overlap grew at d=${d}`);
    prev = o;
  }
});

test('the 12 August 2026 eclipse over the Netherlands', () => {
  // The one everybody is waiting for: a deep partial in the evening.
  const evs = nextEclipses(Date.UTC(2026, 7, 1), 52.3676, 4.9041, { years: 1, limit: 2 });
  assert.ok(evs.length >= 1, 'no eclipse found');
  const e = evs[0];
  assert.equal(e.kind, 'partial');
  // Quoted magnitude is ~0.90 of the sun's diameter; the covered area is less.
  assert.ok(Math.abs(e.mag - 0.90) < 0.02, `magnitude ${e.mag}`);
  assert.ok(e.obsc > 0.85 && e.obsc < 0.9, `obscuration ${e.obsc}`);
  // Maximum around 20:10 CEST (18:10 UTC), sun low in the west-north-west.
  assert.equal(localClock(e.peak, 7200).slice(0, 2), '20');
  assert.ok(Math.abs(e.sunAlt - 8) < 1.5, `sun altitude ${e.sunAlt}`);
  assert.equal(compass(e.sunAz), 'WNW');
  // First contact well before, last contact around sunset.
  assert.ok(e.peak - e.c1 > 45 * 60000 && e.peak - e.c1 < 70 * 60000, 'first half length');
  assert.ok(e.c4 > e.peak && e.c4 - e.c1 < 2.2 * 3600000, 'total length');
  assert.ok(e.vis && e.vis.sunAlt > 0, 'not visible at all');
});

test('eclipseAt: nothing to see on an ordinary day', () => {
  const e = eclipseAt(Date.UTC(2026, 5, 1, 12), 52.37, 4.9);
  assert.equal(e.obsc, 0);
  assert.equal(e.mag, 0);
  assert.ok(e.sunAlt > 55, `midday sun ${e.sunAlt}`);
  // Apparent radii: the sun near 0.263°; the moon 0.24–0.28° depending on
  // where in its orbit it is and how much of the Earth's radius the
  // observer's own position adds to the distance.
  assert.ok(e.sunRad > 0.259 && e.sunRad < 0.272, `sun radius ${e.sunRad}`);
  assert.ok(e.moonRad > 0.238 && e.moonRad < 0.281, `moon radius ${e.moonRad}`);
});

test('an eclipse below the horizon is not offered', () => {
  // The same 2026 eclipse, from Auckland: the sun is not up there for it.
  const evs = nextEclipses(Date.UTC(2026, 7, 1), -36.85, 174.76, { years: 1, limit: 1 });
  for (const e of evs) {
    assert.ok(e.vis && e.vis.sunAlt > -0.3, 'offered an eclipse nobody can see');
  }
});

test('air mass and extinction grow as the sun drops', () => {
  assert.ok(Math.abs(airmass(90) - 1) < 0.001);
  assert.ok(airmass(30) > 1.9 && airmass(30) < 2.1, `${airmass(30)}`);
  assert.ok(airmass(8) > 6 && airmass(8) < 8, `${airmass(8)}`);
  assert.equal(extinctionStops(90), 0);
  assert.ok(extinctionStops(8) > 1.5 && extinctionStops(8) < 2.5, `${extinctionStops(8)}`);
});

test('solarDiscEV lands on the classic filtered starting point', () => {
  // ND 5.0, sun high: ISO 100, f/8, 1/1000 — i.e. EV 16.
  assert.ok(Math.abs(solarDiscEV(5, 80, 0) - 16) < 0.15, `${solarDiscEV(5, 80, 0)}`);
  // A denser filter is darker; a lower, deeper-eclipsed sun darker still.
  assert.ok(solarDiscEV(5, 8, 0.88) < solarDiscEV(5, 80, 0) - 1.5);
  assert.ok(solarDiscEV(3.8, 80, 0) > solarDiscEV(5, 80, 0) + 3.5);
  assert.equal(SOLAR_FILTERS[0].density, 5);
});

test('ambient light drains with the uncovered fraction', () => {
  assert.equal(eclipseAmbientEV(12, 0), 12);
  assert.ok(Math.abs(eclipseAmbientEV(12, 0.5) - 11) < 0.05); // half covered = one stop
  assert.ok(Math.abs(eclipseAmbientEV(12, 0.88) - 8.9) < 0.15);
  assert.ok(eclipseAmbientEV(12, 1) > 3); // floored, not minus infinity
});

test('sunFrameFraction: the sun is a dot until you go long', () => {
  assert.ok(Math.abs(sunFrameFraction(400) - 0.155) < 0.005);
  assert.ok(sunFrameFraction(28) < 0.012); // 1% of the frame at 28mm
  assert.ok(sunFrameFraction(800) > 0.3);
});

test('eclipsePhase names where we are', () => {
  const ev = { c1: 0, peak: 3600000, c4: 7200000 };
  assert.equal(eclipsePhase(0, -1000, ev, 'partial').label, 'Before first contact');
  assert.equal(eclipsePhase(0.3, 1800000, ev, 'partial').label, 'Partial — deepening');
  assert.equal(eclipsePhase(0.9, 3600000, ev, 'partial').label, 'Maximum eclipse');
  assert.equal(eclipsePhase(0.3, 5400000, ev, 'partial').label, 'Partial — receding');
  assert.equal(eclipsePhase(0, 7300000, ev, 'partial').label, 'Eclipse over');
  assert.equal(eclipsePhase(1, 3600000, ev, 'total').label, 'Totality');
});

test('clock and countdown formatting', () => {
  assert.equal(localClock(Date.UTC(2026, 7, 12, 18, 10), 7200), '20:10');
  assert.equal(localClock(Date.UTC(2026, 7, 12, 23, 30), 3600), '00:30');
  assert.equal(fmtCountdown(5 * 86400000 + 3 * 3600000), '5d 3h');
  assert.equal(fmtCountdown(3 * 3600000 + 12 * 60000), '3h 12m');
  assert.equal(fmtCountdown(9 * 60000 + 40000), '9m 40s');
  assert.equal(fmtCountdown(-500), '0m 00s');
});

// === Light warmth ===

test('lightWarmth: artificial floor at night, peaks near sunrise/sunset', () => {
  assert.equal(lightWarmth(-90, 0), 0);
  assert.equal(lightWarmth(-8, 0), 0); // sun well down: nothing natural left
  assert.ok(lightWarmth(4, 0) > lightWarmth(0, 0), 'should still be climbing into the golden band');
  assert.ok(lightWarmth(4, 0) > 0.9, `golden-hour peak too low: ${lightWarmth(4, 0)}`);
  assert.ok(lightWarmth(4, 0) > lightWarmth(20, 0), 'noon should be cooler than golden hour');
  assert.ok(lightWarmth(20, 0) >= 0.33, 'clear midday should sit above the artificial floor');
});

test('lightWarmth: overcast cools the light, but never below the artificial floor', () => {
  assert.ok(lightWarmth(30, 2) < lightWarmth(30, 0), 'clouds should cool a clear midday');
  assert.ok(lightWarmth(30, 2) >= 0, 'never negative');
  assert.equal(lightWarmth(-30, 2), lightWarmth(-30, 0), 'no daylight left for clouds to cool');
});

test('warmthFromRatio maps the R/B pixel ratio onto the natural cool-warm band', () => {
  assert.ok(warmthFromRatio(0.82) >= 0.33 && warmthFromRatio(0.82) < 0.4, `${warmthFromRatio(0.82)}`);
  assert.ok(Math.abs(warmthFromRatio(1.0) - 0.5) < 0.05, `${warmthFromRatio(1.0)}`);
  assert.ok(warmthFromRatio(1.55) > 0.95, `${warmthFromRatio(1.55)}`);
  assert.ok(warmthFromRatio(2) <= 1, 'clamped at the top');
  assert.ok(warmthFromRatio(0.3) >= 0.33, 'clamped at the bottom of the natural band');
});

test('measuredWarmth: indoor/dim scenes are artificial regardless of cast', () => {
  assert.ok(measuredWarmth(3, 1.4) < 0.33, 'warm indoor still reads artificial');
  assert.ok(measuredWarmth(4, 0.8) < 0.33, 'cool indoor still reads artificial');
  assert.ok(measuredWarmth(3, 1.4) > measuredWarmth(4, 0.8), 'warmer cast sits higher within the band');
  assert.equal(measuredWarmth(0, 1.0), warmthFromRatio(1.0), 'outdoor scenes use the natural mapping directly');
});

test('warmthKelvinLabel: a word for artificial, a number for natural light', () => {
  assert.equal(warmthKelvinLabel(0.1), 'mixed / artificial');
  assert.equal(warmthKelvinLabel(0.33), '≈7500K');
  assert.equal(warmthKelvinLabel(1), '≈2800K');
  assert.ok(warmthKelvinLabel(0.665).startsWith('≈5'), warmthKelvinLabel(0.665));
});

// === Gear: sensor formats & lenses ===

test('SENSOR_FORMATS and CAMERA_BRANDS are sane, full-frame is the crop-1 anchor', () => {
  const ff = SENSOR_FORMATS.find((f) => f.key === 'ff');
  assert.equal(ff.crop, 1);
  assert.ok(SENSOR_FORMATS.every((f) => f.crop > 0));
  assert.ok(CAMERA_BRANDS.includes('Sony') && CAMERA_BRANDS.includes('Other'));
});

test('lensEnvelope spans the whole kit, or null with nothing owned', () => {
  assert.equal(lensEnvelope([]), null);
  assert.equal(lensEnvelope(null), null);
  const lenses = [
    { minMm: 24, maxMm: 70, minN: 2.8, maxN: 2.8 },
    { minMm: 100, maxMm: 400, minN: 4.5, maxN: 5.6 },
  ];
  assert.deepEqual(lensEnvelope(lenses), { min: 24, max: 400 });
});

test('fastestApertureAt interpolates a variable zoom and skips lenses that do not reach', () => {
  const lenses = [
    { minMm: 24, maxMm: 70, minN: 2.8, maxN: 2.8 },
    { minMm: 70, maxMm: 200, minN: 2.8, maxN: 2.8 },
    { minMm: 100, maxMm: 400, minN: 4.5, maxN: 5.6 },
  ];
  assert.equal(fastestApertureAt(lenses, 50), 2.8);
  // 100-400 at 250mm is halfway: f/4.5 -> f/5.6 interpolated ≈ f/5.1
  assert.ok(Math.abs(fastestApertureAt(lenses, 250) - 5.1) < 0.15);
  assert.equal(fastestApertureAt(lenses, 800), null, 'nothing in the bag reaches 800mm');
  assert.equal(fastestApertureAt([], 50), null);
  // Two lenses cover 100mm (70-200 and 100-400): the faster one wins.
  assert.equal(fastestApertureAt(lenses, 100), 2.8);
});

test('lensLabel: zoom vs prime formatting', () => {
  assert.equal(lensLabel({ minMm: 100, maxMm: 400, minN: 4.5, maxN: 5.6 }), '100-400mm f/4.5-5.6');
  assert.equal(lensLabel({ minMm: 50, maxMm: 50, minN: 1.8, maxN: 1.8 }), '50mm f/1.8');
  assert.equal(lensLabel({ minMm: 24, maxMm: 70, minN: 2.8, maxN: 2.8 }), '24-70mm f/2.8');
});

test('scales are well-formed', () => {
  assert.equal(F_STOPS.length, 26);
  assert.equal(ISOS[0], 100);
  for (let i = 1; i < SHUTTERS.length; i++) {
    assert.ok(SHUTTERS[i].t < SHUTTERS[i - 1].t, `shutter ladder out of order at ${i}`);
  }
});
