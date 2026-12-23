/**
 * weather.js
 * 無料・APIキー不要の外部気象データ取得とキャッシュ管理モジュール。
 * - Open-Meteo API（非商用無料）: 雲量・風速・降水量・日の出/日の入・12時間予報
 * - RainViewer API（2026年仕様準拠）: 過去2時間分のレーダータイルのみ、
 *   最大ズームレベル7、Universal Blue配色（2）のみ使用。
 *   nowcast（未来予測）および satellite（赤外線衛星）は呼ばない。
 */
(function (global) {
  'use strict';

  const OPEN_METEO_CACHE_KEY = 'starnavi_open_meteo_cache_v1';
  const RAINVIEWER_CACHE_KEY = 'starnavi_rainviewer_cache_v1';
  const MAX_RAINVIEWER_ZOOM = 7;
  const RAINVIEWER_COLOR_SCHEME = 2; // Universal Blue only
  const RAINVIEWER_TILE_SIZE = 512;  // 512px tiles at z <= 7

  function safeReadCache(key) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch (_e) {
      return null;
    }
  }

  function safeWriteCache(key, data) {
    try {
      localStorage.setItem(key, JSON.stringify(data));
    } catch (_e) {
      // Quota exceeded or disabled storage: ignore calmly
    }
  }

  async function fetchWithTimeout(url, timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Fetch Open-Meteo weather summary for lat/lon.
   * Always resolves (never throws) with status: 'ok' | 'cached' | 'unavailable'.
   */
  async function fetchOpenMeteo(lat, lon) {
    const cached = safeReadCache(OPEN_METEO_CACHE_KEY);
    if (!navigator.onLine) {
      if (cached && cached.data) {
        return { status: 'cached', data: cached.data, fetchedAt: cached.fetchedAt, reason: 'オフライン' };
      }
      return { status: 'unavailable', data: null, fetchedAt: null, reason: 'オフラインのため取得不可' };
    }

    const params = new URLSearchParams({
      latitude: String(lat.toFixed(4)),
      longitude: String(lon.toFixed(4)),
      current: 'cloud_cover,wind_speed_10m,precipitation,temperature_2m',
      hourly: 'cloud_cover,precipitation',
      daily: 'sunrise,sunset',
      wind_speed_unit: 'ms',
      timezone: 'auto',
      forecast_days: '1',
    });
    const url = `https://api.open-meteo.com/v1/forecast?${params.toString()}`;

    try {
      const json = await fetchWithTimeout(url, 8500);
      const cur = json.current || {};
      const daily = json.daily || {};
      const hourly = json.hourly || {};
      const nowIsoHour = (cur.time || '').slice(0, 13);
      let startIdx = 0;
      if (Array.isArray(hourly.time) && nowIsoHour) {
        const found = hourly.time.findIndex((t) => t.slice(0, 13) >= nowIsoHour);
        if (found >= 0) startIdx = found;
      }
      const nextHours = [];
      if (Array.isArray(hourly.time)) {
        for (let i = startIdx; i < Math.min(startIdx + 12, hourly.time.length); i++) {
          nextHours.push({
            time: hourly.time[i],
            label: hourly.time[i].slice(11, 16),
            cloudCover: Number(hourly.cloud_cover?.[i] ?? 0),
            precipitation: Number(hourly.precipitation?.[i] ?? 0),
          });
        }
      }

      const data = {
        lat: Number(lat.toFixed(4)),
        lon: Number(lon.toFixed(4)),
        cloudCover: typeof cur.cloud_cover === 'number' ? Math.round(cur.cloud_cover) : null,
        windSpeed: typeof cur.wind_speed_10m === 'number' ? Number(cur.wind_speed_10m.toFixed(1)) : null,
        precipitation: typeof cur.precipitation === 'number' ? Number(cur.precipitation.toFixed(1)) : null,
        temperature: typeof cur.temperature_2m === 'number' ? Number(cur.temperature_2m.toFixed(1)) : null,
        sunrise: Array.isArray(daily.sunrise) && daily.sunrise[0] ? daily.sunrise[0].slice(11, 16) : null,
        sunset: Array.isArray(daily.sunset) && daily.sunset[0] ? daily.sunset[0].slice(11, 16) : null,
        hourly: nextHours,
      };
      const fetchedAt = Date.now();
      safeWriteCache(OPEN_METEO_CACHE_KEY, { data, fetchedAt });
      return { status: 'ok', data, fetchedAt, reason: null };
    } catch (_err) {
      if (cached && cached.data) {
        return {
          status: 'cached',
          data: cached.data,
          fetchedAt: cached.fetchedAt,
          reason: '通信/CORSエラーのためキャッシュ表示',
        };
      }
      return {
        status: 'unavailable',
        data: null,
        fetchedAt: null,
        reason: '取得不可（通信制限またはCORSエラー）',
      };
    }
  }

  /**
   * Fetch RainViewer past 2h radar frame metadata ONLY (2026 personal use spec).
   * Explicitly ignores nowcast and satellite fields.
   */
  async function fetchRainViewerMeta() {
    const cached = safeReadCache(RAINVIEWER_CACHE_KEY);
    if (!navigator.onLine) {
      if (cached && Array.isArray(cached.frames) && cached.frames.length > 0) {
        return { status: 'cached', host: cached.host, frames: cached.frames, fetchedAt: cached.fetchedAt, reason: 'オフライン' };
      }
      return { status: 'unavailable', host: '', frames: [], fetchedAt: null, reason: 'オフラインのため取得不可' };
    }

    const url = 'https://api.rainviewer.com/public/weather-maps.json';
    try {
      const json = await fetchWithTimeout(url, 8500);
      const host = typeof json.host === 'string' ? json.host.replace(/\/$/, '') : 'https://tilecache.rainviewer.com';
      // 2026 spec: strictly use radar.past ONLY (never call nowcast or satellite)
      const pastRaw = json && json.radar && Array.isArray(json.radar.past) ? json.radar.past : [];
      const twoHoursAgoSec = Math.floor(Date.now() / 1000) - 2 * 3600 - 600;
      const frames = pastRaw
        .filter((f) => f && typeof f.path === 'string' && typeof f.time === 'number' && f.time >= twoHoursAgoSec)
        .map((f) => ({ time: f.time, path: f.path }));

      if (frames.length === 0 && pastRaw.length > 0) {
        // Fallback: take up to latest 12 past frames
        for (const f of pastRaw.slice(-12)) {
          if (f && f.path && f.time) frames.push({ time: f.time, path: f.path });
        }
      }

      const fetchedAt = Date.now();
      safeWriteCache(RAINVIEWER_CACHE_KEY, { host, frames, fetchedAt });
      return { status: 'ok', host, frames, fetchedAt, reason: null };
    } catch (_err) {
      if (cached && Array.isArray(cached.frames) && cached.frames.length > 0) {
        return {
          status: 'cached',
          host: cached.host,
          frames: cached.frames,
          fetchedAt: cached.fetchedAt,
          reason: '通信/CORSエラーのためキャッシュ表示',
        };
      }
      return {
        status: 'unavailable',
        host: '',
        frames: [],
        fetchedAt: null,
        reason: 'レーダー取得不可（CORS/通信制限）',
      };
    }
  }

  /**
   * Build compliant RainViewer tile URL (Universal Blue=2, zoom<=7, 512px).
   */
  function buildRainViewerTileUrl(host, framePath, z, x, y) {
    const safeZ = Math.max(0, Math.min(MAX_RAINVIEWER_ZOOM, Math.floor(z)));
    const maxTile = Math.pow(2, safeZ);
    const wrappedX = ((Math.floor(x) % maxTile) + maxTile) % maxTile;
    const clampedY = Math.max(0, Math.min(maxTile - 1, Math.floor(y)));
    return `${host}${framePath}/${RAINVIEWER_TILE_SIZE}/${safeZ}/${wrappedX}/${clampedY}/${RAINVIEWER_COLOR_SCHEME}/1_1.png`;
  }

  function formatFetchedAt(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }

  global.StarWeather = {
    MAX_RAINVIEWER_ZOOM,
    RAINVIEWER_COLOR_SCHEME,
    fetchOpenMeteo,
    fetchRainViewerMeta,
    buildRainViewerTileUrl,
    formatFetchedAt,
    getCachedOpenMeteo: () => safeReadCache(OPEN_METEO_CACHE_KEY),
    getCachedRainViewer: () => safeReadCache(RAINVIEWER_CACHE_KEY),
  };
})(window);
