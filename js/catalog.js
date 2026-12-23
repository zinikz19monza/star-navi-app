/**
 * catalog.js
 * 内蔵天体カタログ（data/catalog.json）の読み込みと将来拡張インターフェース。
 * HYG Database / OpenNGC 形式への差し替え・追加を想定した正規化構造で保持する。
 */
(function (global) {
  'use strict';

  const DEFAULT_CATALOG_URL = './data/catalog.json';

  async function loadCatalog(url = DEFAULT_CATALOG_URL) {
    const res = await fetch(url, { cache: 'force-cache' });
    if (!res.ok) {
      throw new Error(`カタログ読込エラー: HTTP ${res.status}`);
    }
    const raw = await res.json();
    return normalizeCatalog(raw);
  }

  function normalizeCatalog(raw) {
    const stars = Array.isArray(raw.stars) ? raw.stars : [];
    const constellations = Array.isArray(raw.constellations) ? raw.constellations : [];
    const dso = Array.isArray(raw.dso) ? raw.dso : [];

    const starById = new Map();
    for (const s of stars) {
      starById.set(s.id, s);
    }

    return {
      schemaVersion: raw.schemaVersion || '1.0.0',
      epoch: raw.epoch || 'J2000.0',
      extensibleFor: raw.extensibleFor || ['HYG Database', 'OpenNGC'],
      license: raw.license || 'Public domain astronomical coordinates',
      notes: raw.notes || '',
      stars,
      starById,
      constellations,
      dso,
      counts: {
        stars: stars.length,
        constellations: constellations.length,
        dso: dso.length,
        solarSystem: 9,
        total: stars.length + constellations.length + dso.length + 9,
      },
    };
  }

  global.StarCatalog = {
    loadCatalog,
    normalizeCatalog,
  };
})(window);
