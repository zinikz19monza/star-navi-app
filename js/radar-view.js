/**
 * radar-view.js
 * RainViewer 過去2時間レーダータイル（Universal Blue・最大ズーム7）を
 * Web Mercator 投影で描画する軽量キャンバスモジュール。
 * 外部ベースマップタイルに依存せず、簡易日本列島輪郭・経緯線・距離リングをオフライン描画する。
 */
(function (global) {
  'use strict';

  // Simplified offline reference coastline polygons [lon, lat] for Japan
  const JAPAN_OUTLINES = [
    // Honshu
    [[141.4,41.4],[141.9,39.7],[141.5,38.3],[140.9,36.6],[140.8,35.7],[139.9,35.0],[138.8,34.7],[137.1,34.6],[135.8,33.5],[135.0,34.6],[132.7,34.0],[130.9,33.9],[131.8,35.4],[134.2,35.6],[136.6,36.6],[137.8,37.4],[139.0,37.9],[139.8,39.6],[140.3,41.0],[141.4,41.4]],
    // Hokkaido
    [[140.5,41.6],[141.8,42.0],[143.3,42.9],[145.6,43.3],[144.8,44.0],[142.8,44.9],[141.7,45.5],[141.3,43.5],[140.2,42.6],[140.5,41.6]],
    // Shikoku
    [[132.4,33.5],[133.5,34.2],[134.7,34.2],[134.4,33.3],[133.0,32.8],[132.4,33.5]],
    // Kyushu
    [[130.9,33.9],[131.9,33.3],[131.7,31.9],[130.7,31.0],[130.1,31.8],[129.8,32.8],[130.3,33.6],[130.9,33.9]],
    // Okinawa
    [[127.6,26.1],[128.0,26.5],[128.3,26.8],[128.1,26.8],[127.7,26.3],[127.6,26.1]],
    // Ishigaki
    [[124.1,24.3],[124.3,24.5],[124.2,24.5],[124.1,24.3]],
  ];

  function lonToTileX(lon, z) {
    return ((lon + 180) / 360) * Math.pow(2, z);
  }

  function latToTileY(lat, z) {
    const clamped = Math.max(-85.0511, Math.min(85.0511, lat));
    const rad = clamped * Math.PI / 180;
    return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * Math.pow(2, z);
  }

  class RadarCanvasView {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas ? canvas.getContext('2d') : null;
      this.tileCache = new Map(); // url -> HTMLImageElement | 'loading' | 'error'
      this.zoom = 6; // <= 7 per RainViewer 2026 personal spec
      this.lastRenderArgs = null;
      this.onTileLoaded = null;
    }

    setZoom(z) {
      this.zoom = Math.max(4, Math.min(global.StarWeather.MAX_RAINVIEWER_ZOOM, Math.floor(z)));
    }

    _getTile(url, onLoad) {
      const existing = this.tileCache.get(url);
      if (existing) return existing;
      this.tileCache.set(url, 'loading');
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        this.tileCache.set(url, img);
        if (onLoad) onLoad();
        if (this.onTileLoaded) this.onTileLoaded();
      };
      img.onerror = () => {
        this.tileCache.set(url, 'error');
      };
      img.src = url;
      return 'loading';
    }

    /**
     * Render centered radar map for observer (lat, lon) and given RainViewer frame.
     */
    render({ lat, lon, host, frame, opacity = 0.8, redMode = false, customLpTileUrl = '', customLpOpacity = 0, customLpImg = null }) {
      if (!this.canvas || !this.ctx) return { loadedTiles: 0, errorTiles: 0 };
      this.lastRenderArgs = arguments[0];

      const dpr = Math.min(global.devicePixelRatio || 1, 2);
      const rect = this.canvas.getBoundingClientRect();
      const w = Math.max(100, Math.round(rect.width));
      const h = Math.max(100, Math.round(rect.height));
      if (this.canvas.width !== w * dpr || this.canvas.height !== h * dpr) {
        this.canvas.width = w * dpr;
        this.canvas.height = h * dpr;
      }

      const ctx = this.ctx;
      ctx.save();
      ctx.scale(dpr, dpr);

      // Background
      ctx.fillStyle = redMode ? '#000000' : '#050b16';
      ctx.fillRect(0, 0, w, h);

      const z = Math.min(global.StarWeather.MAX_RAINVIEWER_ZOOM, this.zoom);
      const tilePx = 256; // Display scale per Web Mercator tile
      const centerTX = lonToTileX(lon, z);
      const centerTY = latToTileY(lat, z);

      const project = (pLon, pLat) => ({
        x: w / 2 + (lonToTileX(pLon, z) - centerTX) * tilePx,
        y: h / 2 + (latToTileY(pLat, z) - centerTY) * tilePx,
      });

      // Subtle lat/lon graticule
      ctx.strokeStyle = redMode ? 'rgba(130, 0, 0, 0.22)' : 'rgba(130, 165, 220, 0.12)';
      ctx.lineWidth = 1;
      const latStart = Math.floor(lat - 12);
      const latEnd = Math.ceil(lat + 12);
      const lonStart = Math.floor(lon - 15);
      const lonEnd = Math.ceil(lon + 15);
      for (let gLat = latStart; gLat <= latEnd; gLat += 2) {
        const p1 = project(lonStart, gLat);
        const p2 = project(lonEnd, gLat);
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.stroke();
      }
      for (let gLon = lonStart; gLon <= lonEnd; gLon += 2) {
        const p1 = project(gLon, latStart);
        const p2 = project(gLon, latEnd);
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.stroke();
      }

      // Offline Japan reference outlines
      ctx.fillStyle = redMode ? 'rgba(60, 0, 0, 0.45)' : 'rgba(28, 42, 66, 0.72)';
      ctx.strokeStyle = redMode ? 'rgba(160, 20, 20, 0.55)' : 'rgba(120, 155, 205, 0.42)';
      ctx.lineWidth = 1.1;
      for (const poly of JAPAN_OUTLINES) {
        ctx.beginPath();
        poly.forEach(([plon, plat], i) => {
          const p = project(plon, plat);
          if (i === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        });
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }

      // Tile bounds
      const halfTilesX = Math.ceil(w / (2 * tilePx)) + 1;
      const halfTilesY = Math.ceil(h / (2 * tilePx)) + 1;
      const maxTile = Math.pow(2, z);
      const txMin = Math.floor(centerTX) - halfTilesX;
      const txMax = Math.floor(centerTX) + halfTilesX;
      const tyMin = Math.max(0, Math.floor(centerTY) - halfTilesY);
      const tyMax = Math.min(maxTile - 1, Math.floor(centerTY) + halfTilesY);

      // Optional user-configured Light Pollution XYZ tiles
      if (customLpTileUrl && customLpOpacity > 0) {
        ctx.save();
        ctx.globalAlpha = customLpOpacity;
        if (redMode) ctx.filter = 'grayscale(100%) brightness(55%) sepia(100%) hue-rotate(-55deg) saturate(400%)';
        for (let ty = tyMin; ty <= tyMax; ty++) {
          for (let tx = txMin; tx <= txMax; tx++) {
            const wx = ((tx % maxTile) + maxTile) % maxTile;
            const lpUrl = customLpTileUrl
              .replace('{z}', String(z))
              .replace('{x}', String(wx))
              .replace('{y}', String(ty));
            const tile = this._getTile(lpUrl, () => {
              if (this.lastRenderArgs) this.render(this.lastRenderArgs);
            });
            if (tile instanceof HTMLImageElement) {
              const dx = w / 2 + (tx - centerTX) * tilePx;
              const dy = h / 2 + (ty - centerTY) * tilePx;
              ctx.drawImage(tile, dx, dy, tilePx, tilePx);
            }
          }
        }
        ctx.restore();
      }

      // Optional user static light-pollution image
      if (customLpImg instanceof HTMLImageElement && customLpOpacity > 0) {
        ctx.save();
        ctx.globalAlpha = customLpOpacity;
        if (redMode) ctx.filter = 'grayscale(100%) brightness(55%) sepia(100%) hue-rotate(-55deg) saturate(400%)';
        ctx.drawImage(customLpImg, 0, 0, w, h);
        ctx.restore();
      }

      // RainViewer Radar tiles (past 2h, Universal Blue, z <= 7)
      let loadedTiles = 0;
      let errorTiles = 0;
      if (host && frame && frame.path) {
        ctx.save();
        ctx.globalAlpha = opacity;
        if (redMode) {
          ctx.filter = 'grayscale(100%) brightness(60%) sepia(100%) hue-rotate(-55deg) saturate(500%)';
        }
        for (let ty = tyMin; ty <= tyMax; ty++) {
          for (let tx = txMin; tx <= txMax; tx++) {
            const tileUrl = global.StarWeather.buildRainViewerTileUrl(host, frame.path, z, tx, ty);
            const tile = this._getTile(tileUrl, () => {
              if (this.lastRenderArgs) this.render(this.lastRenderArgs);
            });
            if (tile instanceof HTMLImageElement) {
              const dx = w / 2 + (tx - centerTX) * tilePx;
              const dy = h / 2 + (ty - centerTY) * tilePx;
              ctx.drawImage(tile, dx, dy, tilePx, tilePx);
              loadedTiles++;
            } else if (tile === 'error') {
              errorTiles++;
            }
          }
        }
        ctx.restore();
      }

      // Range rings (50km, 100km, 200km)
      const kmPerDegLon = 111.32 * Math.cos(lat * Math.PI / 180);
      const pxPerKm = ((lonToTileX(lon + 1, z) - centerTX) * tilePx) / Math.max(1, kmPerDegLon);
      ctx.strokeStyle = redMode ? 'rgba(204, 0, 0, 0.35)' : 'rgba(180, 210, 255, 0.25)';
      ctx.setLineDash([4, 4]);
      ctx.font = '10px system-ui, sans-serif';
      ctx.fillStyle = redMode ? 'rgba(204, 0, 0, 0.7)' : 'rgba(180, 210, 255, 0.6)';
      for (const km of [50, 100, 200]) {
        const r = km * pxPerKm;
        if (r > 18 && r < Math.max(w, h) * 0.9) {
          ctx.beginPath();
          ctx.arc(w / 2, h / 2, r, 0, Math.PI * 2);
          ctx.stroke();
          ctx.fillText(`${km}km`, w / 2 + 4, h / 2 - r + 11);
        }
      }
      ctx.setLineDash([]);

      // Observer pin
      ctx.fillStyle = redMode ? '#ff2222' : '#7dd3fc';
      ctx.beginPath();
      ctx.arc(w / 2, h / 2, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = redMode ? '#000' : '#050b16';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      // Compass N label
      ctx.fillStyle = redMode ? '#cc0000' : 'rgba(220, 235, 255, 0.75)';
      ctx.font = '600 10px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('N', w / 2, 13);

      ctx.restore();
      return { loadedTiles, errorTiles };
    }

    /**
     * Get cached tile image directly so map-canvas.js can project nearby rain echoes around observer.
     */
    getCompositeForOverlay(lat, lon, host, frame, size = 256) {
      if (!host || !frame || !frame.path) return null;
      const off = document.createElement('canvas');
      off.width = size;
      off.height = size;
      const ctx = off.getContext('2d');
      const z = Math.min(global.StarWeather.MAX_RAINVIEWER_ZOOM, 6);
      const centerTX = lonToTileX(lon, z);
      const centerTY = latToTileY(lat, z);
      const maxTile = Math.pow(2, z);
      const tilePx = 256;

      let drawn = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const tx = Math.floor(centerTX) + dx;
          const ty = Math.floor(centerTY) + dy;
          if (ty < 0 || ty >= maxTile) continue;
          const url = global.StarWeather.buildRainViewerTileUrl(host, frame.path, z, tx, ty);
          const tile = this._getTile(url);
          if (tile instanceof HTMLImageElement) {
            const xPos = size / 2 + (tx - centerTX) * tilePx;
            const yPos = size / 2 + (ty - centerTY) * tilePx;
            ctx.drawImage(tile, xPos, yPos, tilePx, tilePx);
            drawn++;
          }
        }
      }
      return drawn > 0 ? off : null;
    }
  }

  global.RadarCanvasView = RadarCanvasView;
})(window);
