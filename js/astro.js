/**
 * astro.js
 * Astronomy Engine (MIT) を用いた完全オフライン天体位置計算モジュール。
 * J2000.0 恒星・DSO座標を Rotation_EQJ_EQD で歳差・章動補正し、
 * 大気差込みの地平座標（方位角・高度）へ変換する。
 */
(function (global) {
  'use strict';

  const DEG2RAD = Math.PI / 180;
  const RAD2DEG = 180 / Math.PI;
  const SYNODIC_MONTH = 29.530588853;

  const SOLAR_SYSTEM_BODIES = [
    { id: 'Sun', bodyKey: 'Sun', nameJa: '太陽', nameEn: 'Sun', color: '#fff2cc', magFallback: -26.7 },
    { id: 'Moon', bodyKey: 'Moon', nameJa: '月', nameEn: 'Moon', color: '#e8ecf2', magFallback: -12.6 },
    { id: 'Mercury', bodyKey: 'Mercury', nameJa: '水星', nameEn: 'Mercury', color: '#c8c4bc', magFallback: 0.0 },
    { id: 'Venus', bodyKey: 'Venus', nameJa: '金星', nameEn: 'Venus', color: '#fff4dc', magFallback: -4.0 },
    { id: 'Mars', bodyKey: 'Mars', nameJa: '火星', nameEn: 'Mars', color: '#e88b68', magFallback: 0.5 },
    { id: 'Jupiter', bodyKey: 'Jupiter', nameJa: '木星', nameEn: 'Jupiter', color: '#e5d4b7', magFallback: -2.2 },
    { id: 'Saturn', bodyKey: 'Saturn', nameJa: '土星', nameEn: 'Saturn', color: '#e0cfa3', magFallback: 0.7 },
    { id: 'Uranus', bodyKey: 'Uranus', nameJa: '天王星', nameEn: 'Uranus', color: '#a5dce6', magFallback: 5.7 },
    { id: 'Neptune', bodyKey: 'Neptune', nameJa: '海王星', nameEn: 'Neptune', color: '#78a2f0', magFallback: 7.8 },
  ];

  const COMPASS_16 = [
    'N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
    'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW',
  ];

  const COMPASS_16_JA = [
    '北', '北北東', '北東', '東北東', '東', '東南東', '南東', '南南東',
    '南', '南南西', '南西', '西南西', '西', '西北西', '北西', '北北西',
  ];

  function norm360(deg) {
    let v = deg % 360;
    if (v < 0) v += 360;
    return v;
  }

  function norm180(deg) {
    let v = norm360(deg);
    if (v > 180) v -= 360;
    return v;
  }

  function compassLabel(azDeg) {
    const idx = Math.round(norm360(azDeg) / 22.5) % 16;
    return COMPASS_16[idx];
  }

  function compassLabelJa(azDeg) {
    const idx = Math.round(norm360(azDeg) / 22.5) % 16;
    return COMPASS_16_JA[idx];
  }

  function bvToHex(bv) {
    // Smooth blackbody-like tint for stars (clamped for natural night aesthetic)
    if (typeof bv !== 'number' || Number.isNaN(bv)) return '#dce7ff';
    if (bv < -0.15) return '#a8cbff';
    if (bv < 0.05) return '#cfe1ff';
    if (bv < 0.30) return '#eef3ff';
    if (bv < 0.60) return '#fff8eb';
    if (bv < 0.95) return '#ffe6be';
    if (bv < 1.35) return '#ffcf98';
    return '#ffae7b';
  }

  function createObserver(lat, lon, elevMeters = 0) {
    return new Astronomy.Observer(lat, lon, elevMeters);
  }

  /**
   * Convert J2000 equatorial (ra in hours, dec in deg) to horizontal coordinates (az, alt).
   */
  function j2000ToHorizon(raHours, decDeg, astroTime, observer, rotEqjEqd) {
    const raRad = raHours * 15 * DEG2RAD;
    const decRad = decDeg * DEG2RAD;
    const cosDec = Math.cos(decRad);
    const vEqj = new Astronomy.Vector(
      cosDec * Math.cos(raRad),
      cosDec * Math.sin(raRad),
      Math.sin(decRad),
      astroTime
    );
    const vEqd = Astronomy.RotateVector(rotEqjEqd, vEqj);
    const eqd = Astronomy.EquatorFromVector(vEqd);
    const hor = Astronomy.Horizon(astroTime, observer, eqd.ra, eqd.dec, 'normal');
    return {
      az: hor.azimuth,
      alt: hor.altitude,
      raEqd: eqd.ra,
      decEqd: eqd.dec,
    };
  }

  function moonPhaseName(ageDays) {
    if (ageDays < 1.2 || ageDays > 28.3) return '新月';
    if (ageDays < 5.5) return '三日月';
    if (ageDays < 8.8) return '上弦';
    if (ageDays < 13.3) return '十三夜・満月前';
    if (ageDays < 16.3) return '満月';
    if (ageDays < 20.8) return '寝待・下弦前';
    if (ageDays < 24.0) return '下弦';
    return '有明・新月前';
  }

  function getMoonInfo(date) {
    const astroTime = Astronomy.MakeTime(date);
    const phaseDeg = Astronomy.MoonPhase(astroTime); // 0 = New, 90 = First Q, 180 = Full, 270 = Last Q
    const ageDays = (phaseDeg / 360) * SYNODIC_MONTH;
    const illum = Astronomy.Illumination(Astronomy.Body.Moon, astroTime);
    return {
      phaseDeg,
      ageDays,
      illumination: illum.phase_fraction * 100,
      mag: illum.mag,
      nameJa: moonPhaseName(ageDays),
      waxing: phaseDeg < 180,
    };
  }

  function getSunTimes(date, lat, lon, elevMeters = 0) {
    try {
      const obs = createObserver(lat, lon, elevMeters);
      // Start search at local midnight of the provided date
      const localMidnight = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
      const sunrise = Astronomy.SearchRiseSet(Astronomy.Body.Sun, obs, +1, localMidnight, 2);
      const sunset = Astronomy.SearchRiseSet(Astronomy.Body.Sun, obs, -1, localMidnight, 2);
      return {
        sunrise: sunrise ? sunrise.date : null,
        sunset: sunset ? sunset.date : null,
      };
    } catch (_e) {
      return { sunrise: null, sunset: null };
    }
  }

  function computeSkySnapshot(catalog, date, lat, lon, elevMeters = 0) {
    if (!global.Astronomy) {
      throw new Error('Astronomy Engine が読み込まれていません。');
    }
    const astroTime = Astronomy.MakeTime(date);
    const observer = createObserver(lat, lon, elevMeters);
    const rotEqjEqd = Astronomy.Rotation_EQJ_EQD(astroTime);

    const stars = [];
    const starPosById = new Map();

    for (const s of catalog.stars) {
      const pos = j2000ToHorizon(s.ra, s.dec, astroTime, observer, rotEqjEqd);
      const entry = {
        ...s,
        category: 'star',
        az: pos.az,
        alt: pos.alt,
        color: bvToHex(s.bv),
        dir: compassLabel(pos.az),
      };
      stars.push(entry);
      starPosById.set(s.id, entry);
    }

    const constellations = [];
    for (const c of catalog.constellations) {
      const pos = j2000ToHorizon(c.ra, c.dec, astroTime, observer, rotEqjEqd);
      const segments = [];
      let anyAbove = false;
      for (const [idA, idB] of c.lines) {
        const a = starPosById.get(idA);
        const b = starPosById.get(idB);
        if (a && b) {
          if (a.alt > -5 || b.alt > -5) anyAbove = true;
          segments.push([a, b]);
        }
      }
      constellations.push({
        ...c,
        category: 'constellation',
        az: pos.az,
        alt: pos.alt,
        dir: compassLabel(pos.az),
        segments,
        anyAbove,
      });
    }

    const dso = [];
    for (const d of catalog.dso) {
      const pos = j2000ToHorizon(d.ra, d.dec, astroTime, observer, rotEqjEqd);
      dso.push({
        ...d,
        category: 'dso',
        az: pos.az,
        alt: pos.alt,
        dir: compassLabel(pos.az),
      });
    }

    const solarSystem = [];
    for (const info of SOLAR_SYSTEM_BODIES) {
      const bodyEnum = Astronomy.Body[info.bodyKey];
      const eq = Astronomy.Equator(bodyEnum, astroTime, observer, true, true);
      const hor = Astronomy.Horizon(astroTime, observer, eq.ra, eq.dec, 'normal');
      let mag = info.magFallback;
      let phaseFraction = null;
      if (info.bodyKey !== 'Sun') {
        try {
          const illum = Astronomy.Illumination(bodyEnum, astroTime);
          mag = illum.mag;
          phaseFraction = illum.phase_fraction;
        } catch (_e) {
          // keep fallback mag
        }
      }
      solarSystem.push({
        id: info.id,
        nameJa: info.nameJa,
        nameEn: info.nameEn,
        category: 'planet',
        isSun: info.id === 'Sun',
        isMoon: info.id === 'Moon',
        color: info.color,
        az: hor.azimuth,
        alt: hor.altitude,
        mag,
        phaseFraction,
        dir: compassLabel(hor.azimuth),
      });
    }

    const moonInfo = getMoonInfo(date);
    const sunTimes = getSunTimes(date, lat, lon, elevMeters);

    return {
      date,
      lat,
      lon,
      stars,
      starPosById,
      constellations,
      dso,
      solarSystem,
      moonInfo,
      sunTimes,
      allSearchable: [...solarSystem, ...dso, ...constellations, ...stars],
    };
  }

  /**
   * Great-circle angular separation (deg) between two horizontal coordinates.
   */
  function angularDistance(az1, alt1, az2, alt2) {
    const a1 = alt1 * DEG2RAD;
    const a2 = alt2 * DEG2RAD;
    const dz = (az2 - az1) * DEG2RAD;
    const cosD = Math.sin(a1) * Math.sin(a2) + Math.cos(a1) * Math.cos(a2) * Math.cos(dz);
    return Math.acos(Math.max(-1, Math.min(1, cosD))) * RAD2DEG;
  }

  /**
   * Compute guiding arrow angle (in canvas screen space, 0 = up, CW positive)
   * and signed azimuth/altitude deltas from view center to target.
   */
  function guidanceToTarget(viewAz, viewAlt, targetAz, targetAlt) {
    const dAz = norm180(targetAz - viewAz);
    const dAlt = targetAlt - viewAlt;
    const sepDeg = angularDistance(viewAz, viewAlt, targetAz, targetAlt);
    // Tangent plane direction from view center toward target
    const az0 = viewAz * DEG2RAD;
    const alt0 = viewAlt * DEG2RAD;
    const az1 = targetAz * DEG2RAD;
    const alt1 = targetAlt * DEG2RAD;
    const dL = az1 - az0;
    const x = Math.cos(alt1) * Math.sin(dL);
    const y = Math.cos(alt0) * Math.sin(alt1) - Math.sin(alt0) * Math.cos(alt1) * Math.cos(dL);
    // Screen angle: 0 = up (positive y), +90 = right (positive x)
    const screenAngleRad = Math.atan2(x, y);
    return {
      dAz,
      dAlt,
      sepDeg,
      screenAngleRad,
      screenAngleDeg: screenAngleRad * RAD2DEG,
      aligned: sepDeg <= 3.0,
    };
  }

  function formatTimeHM(date) {
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '--:--';
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }

  function formatTimeHMS(date) {
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '--:--:--';
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    const ss = String(date.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }

  global.AstroCalc = {
    SOLAR_SYSTEM_BODIES,
    norm360,
    norm180,
    compassLabel,
    compassLabelJa,
    bvToHex,
    getMoonInfo,
    getSunTimes,
    computeSkySnapshot,
    angularDistance,
    guidanceToTarget,
    formatTimeHM,
    formatTimeHMS,
  };
})(window);
