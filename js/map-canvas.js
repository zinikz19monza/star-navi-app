/**
 * map-canvas.js
 * 高精細インタラクティブ星空マップ（ステレオ投影 / 天球ドーム）・気象/光害オーバーレイ・
 * AR透過対応・方角ナビゲーション用コンパス＆矢印HUD描画モジュール。
 */
(function (global) {
  'use strict';

  const DEG2RAD = Math.PI / 180;
  const RAD2DEG = 180 / Math.PI;

  // Approximate J2000 Galactic Plane spine points (RA hours, Dec deg) for subtle Milky Way glow
  const MILKY_WAY_GAL_POINTS = [];
  (function initGalacticPoints() {
    // Galactic North Pole (J2000): RA = 192.8595°, Dec = +27.1283°
    // Galactic center direction (l=0, b=0): RA = 266.4051°, Dec = -28.9362°
    const ngpRa = 192.8595 * DEG2RAD;
    const ngpDec = 27.1283 * DEG2RAD;
    const zAxis = [
      Math.cos(ngpDec) * Math.cos(ngpRa),
      Math.cos(ngpDec) * Math.sin(ngpRa),
      Math.sin(ngpDec),
    ];
    const gcRa = 266.4051 * DEG2RAD;
    const gcDec = -28.9362 * DEG2RAD;
    const xAxis = [
      Math.cos(gcDec) * Math.cos(gcRa),
      Math.cos(gcDec) * Math.sin(gcRa),
      Math.sin(gcDec),
    ];
    // y = z × x
    const yAxis = [
      zAxis[1] * xAxis[2] - zAxis[2] * xAxis[1],
      zAxis[2] * xAxis[0] - zAxis[0] * xAxis[2],
      zAxis[0] * xAxis[1] - zAxis[1] * xAxis[0],
    ];
    for (let l = 0; l < 360; l += 6) {
      const lr = l * DEG2RAD;
      const vx = Math.cos(lr) * xAxis[0] + Math.sin(lr) * yAxis[0];
      const vy = Math.cos(lr) * xAxis[1] + Math.sin(lr) * yAxis[1];
      const vz = Math.cos(lr) * xAxis[2] + Math.sin(lr) * yAxis[2];
      let raDeg = Math.atan2(vy, vx) * RAD2DEG;
      if (raDeg < 0) raDeg += 360;
      const decDeg = Math.asin(Math.max(-1, Math.min(1, vz))) * RAD2DEG;
      // Richer near galactic center (l near 0 / 360)
      const distCenter = Math.min(l, 360 - l);
      const strength = 0.25 + 0.75 * Math.exp(-Math.pow(distCenter / 65, 2));
      MILKY_WAY_GAL_POINTS.push({ ra: raDeg / 15, dec: decDeg, strength });
    }
  })();

  function createCloudNoiseCanvas(redPalette = false) {
    const c = document.createElement('canvas');
    c.width = 512;
    c.height = 512;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, 512, 512);
    // Soft multi-lobe procedural cloud puffs (deterministic pseudo-random)
    let seed = 4219;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };
    for (let i = 0; i < 65; i++) {
      const x = rand() * 512;
      const y = rand() * 512;
      const r = 40 + rand() * 88;
      const alpha = 0.075 + rand() * 0.12;
      for (const ox of [-512, 0, 512]) {
        for (const oy of [-512, 0, 512]) {
          const px = x + ox;
          const py = y + oy;
          if (px + r < 0 || px - r > 512 || py + r < 0 || py - r > 512) continue;
          const g = ctx.createRadialGradient(px, py, 0, px, py, r);
          if (redPalette) {
            g.addColorStop(0, `rgba(115, 0, 0, ${alpha})`);
            g.addColorStop(0.55, `rgba(72, 0, 0, ${alpha * 0.45})`);
            g.addColorStop(1, 'rgba(0, 0, 0, 0)');
          } else {
            g.addColorStop(0, `rgba(185, 200, 224, ${alpha})`);
            g.addColorStop(0.55, `rgba(145, 165, 195, ${alpha * 0.45})`);
            g.addColorStop(1, 'rgba(120, 140, 175, 0)');
          }
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(px, py, r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    return c;
  }

  class SkyMapCanvas {
    constructor(canvas, callbacks = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.callbacks = callbacks;

      this.viewAz = 180; // South default for Japan evening sky
      this.viewAlt = 28;
      this.fovDeg = 76;  // Vertical/horizontal base field of view (zoomable 18..130)

      this.width = 360;
      this.height = 540;
      this.dpr = 1;
      this.screenItems = []; // Hit-testable items rendered last frame

      // Gestures
      this.pointers = new Map();
      this.lastPinchDist = null;
      this.dragStart = null;
      this.dragMoved = false;

      // Procedural texture (pre-tinted red variant avoids ctx.filter gaps on older Safari)
      this.cloudTex = createCloudNoiseCanvas(false);
      this.cloudTexRed = createCloudNoiseCanvas(true);
      this.cloudOffset = 0;

      // Alignment pulse state
      this.lastAlignedState = false;
      this.lastVibrateAt = 0;

      // Cached galactic points converted for current timestamp
      this.cachedMwKey = '';
      this.cachedMwPoints = [];

      this._bindEvents();
      this.resize();
    }

    resize() {
      const rect = this.canvas.getBoundingClientRect();
      this.width = Math.max(100, Math.round(rect.width));
      this.height = Math.max(100, Math.round(rect.height));
      this.dpr = Math.min(global.devicePixelRatio || 1, 2);
      if (this.canvas.width !== this.width * this.dpr || this.canvas.height !== this.height * this.dpr) {
        this.canvas.width = this.width * this.dpr;
        this.canvas.height = this.height * this.dpr;
      }
    }

    _bindEvents() {
      const c = this.canvas;
      c.addEventListener('pointerdown', (e) => {
        c.setPointerCapture(e.pointerId);
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this.pointers.size === 1) {
          this.dragStart = { x: e.clientX, y: e.clientY, az: this.viewAz, alt: this.viewAlt };
          this.dragMoved = false;
        } else if (this.pointers.size === 2) {
          this.lastPinchDist = this._pinchDistance();
          this.dragMoved = true;
        }
      });

      c.addEventListener('pointermove', (e) => {
        if (!this.pointers.has(e.pointerId)) return;
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (this.pointers.size === 2) {
          const dist = this._pinchDistance();
          if (this.lastPinchDist && dist > 10) {
            const ratio = this.lastPinchDist / dist;
            this.setFov(this.fovDeg * ratio);
          }
          this.lastPinchDist = dist;
          this.dragMoved = true;
          if (this.callbacks.onUserInteract) this.callbacks.onUserInteract('zoom');
          return;
        }

        if (this.pointers.size === 1 && this.dragStart) {
          const dx = e.clientX - this.dragStart.x;
          const dy = e.clientY - this.dragStart.y;
          if (Math.hypot(dx, dy) > 5) {
            this.dragMoved = true;
          }
          if (this.dragMoved) {
            const minDim = Math.min(this.width, this.height);
            const degPerPx = this.fovDeg / minDim;
            // Scale azimuth delta smoothly when looking near zenith to avoid jumpiness
            const cosAlt = Math.max(0.28, Math.cos(this.viewAlt * DEG2RAD));
            this.viewAz = global.AstroCalc.norm360(this.dragStart.az - (dx * degPerPx) / cosAlt);
            this.viewAlt = Math.max(-25, Math.min(89, this.dragStart.alt + dy * degPerPx));
            if (this.callbacks.onUserInteract) this.callbacks.onUserInteract('drag');
          }
        }
      });

      const endPointer = (e) => {
        if (!this.pointers.has(e.pointerId)) return;
        const wasSingle = this.pointers.size === 1;
        this.pointers.delete(e.pointerId);
        if (this.pointers.size < 2) this.lastPinchDist = null;
        if (wasSingle && !this.dragMoved && this.dragStart) {
          const rect = c.getBoundingClientRect();
          this._handleTap(e.clientX - rect.left, e.clientY - rect.top);
        }
        if (this.pointers.size === 0) this.dragStart = null;
      };

      c.addEventListener('pointerup', endPointer);
      c.addEventListener('pointercancel', endPointer);

      c.addEventListener(
        'wheel',
        (e) => {
          e.preventDefault();
          const factor = e.deltaY > 0 ? 1.1 : 0.9;
          this.setFov(this.fovDeg * factor);
          if (this.callbacks.onUserInteract) this.callbacks.onUserInteract('zoom');
        },
        { passive: false }
      );
    }

    _pinchDistance() {
      const pts = Array.from(this.pointers.values());
      if (pts.length < 2) return 0;
      return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    }

    setFov(fov) {
      this.fovDeg = Math.max(18, Math.min(130, fov));
    }

    focusOn(az, alt, targetFov = null) {
      this.viewAz = global.AstroCalc.norm360(az);
      this.viewAlt = Math.max(-20, Math.min(89, alt));
      if (targetFov !== null) this.setFov(targetFov);
    }

    _handleTap(x, y) {
      let best = null;
      let bestDist = 26;
      for (const item of this.screenItems) {
        const d = Math.hypot(x - item.x, y - item.y);
        if (d < bestDist) {
          bestDist = d;
          best = item.obj;
        }
      }
      if (best && this.callbacks.onSelectObject) {
        this.callbacks.onSelectObject(best);
      }
    }

    /**
     * Stereographic sky sphere projection centered at (viewAz, viewAlt).
     * Returns { x, y, behind } in CSS pixel coordinates.
     */
    project(azDeg, altDeg) {
      const az0 = this.viewAz * DEG2RAD;
      const alt0 = this.viewAlt * DEG2RAD;
      const az = azDeg * DEG2RAD;
      const alt = altDeg * DEG2RAD;

      const dAz = az - az0;
      const sinAlt0 = Math.sin(alt0);
      const cosAlt0 = Math.cos(alt0);
      const sinAlt = Math.sin(alt);
      const cosAlt = Math.cos(alt);
      const cosDAz = Math.cos(dAz);

      const cosC = sinAlt0 * sinAlt + cosAlt0 * cosAlt * cosDAz;
      // Avoid singularity behind viewer
      if (cosC <= -0.92) {
        return { x: 0, y: 0, behind: true, cosC };
      }

      const k = 2 / (1 + cosC);
      const projX = k * cosAlt * Math.sin(dAz);
      const projY = k * (cosAlt0 * sinAlt - sinAlt0 * cosAlt * cosDAz);

      const minDim = Math.min(this.width, this.height);
      const halfFovRad = (this.fovDeg * 0.5) * DEG2RAD;
      const stereographicScale = (minDim * 0.5) / (2 * Math.tan(halfFovRad * 0.5));

      return {
        x: this.width * 0.5 + projX * stereographicScale,
        y: this.height * 0.5 - projY * stereographicScale,
        behind: false,
        cosC,
      };
    }

    _getMilkyWayHorizontal(snapshot) {
      const key = `${Math.floor(snapshot.date.getTime() / 60000)}_${snapshot.lat.toFixed(2)}_${snapshot.lon.toFixed(2)}`;
      if (key === this.cachedMwKey) return this.cachedMwPoints;

      const astroTime = Astronomy.MakeTime(snapshot.date);
      const obs = new Astronomy.Observer(snapshot.lat, snapshot.lon, 0);
      const rot = Astronomy.Rotation_EQJ_EQD(astroTime);

      const pts = MILKY_WAY_GAL_POINTS.map((p) => {
        const raRad = p.ra * 15 * DEG2RAD;
        const decRad = p.dec * DEG2RAD;
        const vEqj = new Astronomy.Vector(
          Math.cos(decRad) * Math.cos(raRad),
          Math.cos(decRad) * Math.sin(raRad),
          Math.sin(decRad),
          astroTime
        );
        const vEqd = Astronomy.RotateVector(rot, vEqj);
        const eqd = Astronomy.EquatorFromVector(vEqd);
        const hor = Astronomy.Horizon(astroTime, obs, eqd.ra, eqd.dec, 'normal');
        return { az: hor.azimuth, alt: hor.altitude, strength: p.strength };
      });
      this.cachedMwKey = key;
      this.cachedMwPoints = pts;
      return pts;
    }

    render(state) {
      this.resize();
      const ctx = this.ctx;
      const w = this.width;
      const h = this.height;
      const red = state.redMode;
      const ar = state.arMode;
      const snapshot = state.snapshot;

      ctx.save();
      ctx.scale(this.dpr, this.dpr);

      // 1. Background sky (transparent when AR camera is active)
      if (ar) {
        ctx.clearRect(0, 0, w, h);
        // Subtle dark veil so stars remain crisp over camera feed
        ctx.fillStyle = red ? 'rgba(0, 0, 0, 0.55)' : 'rgba(2, 6, 16, 0.36)';
        ctx.fillRect(0, 0, w, h);
      } else if (red) {
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, w, h);
      } else {
        // Rich deep night obsidian-navy gradient shifting subtly warmer near horizon
        const horizonPt = this.project(this.viewAz, 0);
        const skyGrad = ctx.createLinearGradient(0, 0, 0, h);
        skyGrad.addColorStop(0, '#010308');
        skyGrad.addColorStop(0.55, '#050c1a');
        skyGrad.addColorStop(1, '#091529');
        ctx.fillStyle = skyGrad;
        ctx.fillRect(0, 0, w, h);

        if (!horizonPt.behind && horizonPt.y < h + 200) {
          const glowG = ctx.createRadialGradient(w * 0.5, horizonPt.y, 10, w * 0.5, horizonPt.y, w * 0.9);
          glowG.addColorStop(0, 'rgba(28, 52, 92, 0.24)');
          glowG.addColorStop(1, 'rgba(0, 0, 0, 0)');
          ctx.fillStyle = glowG;
          ctx.fillRect(0, 0, w, h);
        }
      }

      if (!snapshot) {
        ctx.restore();
        return;
      }

      // 2. Subtle Milky Way band
      if (!ar) {
        this._drawMilkyWay(ctx, snapshot, red);
      }

      // 3. Alt-Az subtle grid (optional, ultra-delicate)
      this._drawGrid(ctx, red);

      // 4. Ground mask below horizon (subtle translucent so below-horizon targets remain traceable)
      this._drawHorizon(ctx, red, ar);

      // 5. Light Pollution horizon glow / static custom overlay
      if (state.layers.lightPollution.enabled && state.layers.lightPollution.opacity > 0) {
        this._drawLightPollutionLayer(ctx, state.layers.lightPollution, red);
      }

      // 6. RainViewer radar echo direction overlay on horizon compass (when enabled & loaded)
      if (state.layers.radar.enabled && state.radarOverlayCanvas) {
        this._drawRadarOverlayOnSky(ctx, state.radarOverlayCanvas, state.layers.radar.opacity, red);
      }

      // 7. Constellations (lines & names)
      this._drawConstellations(ctx, snapshot, red);

      // 8. Hit-test reset
      this.screenItems = [];

      // 9. Deep Sky Objects (Messier)
      this._drawDSOs(ctx, snapshot, state.targetId, red);

      // 10. Stars
      this._drawStars(ctx, snapshot, state.targetId, red);

      // 11. Solar System bodies (Sun, Moon, Planets)
      this._drawSolarSystem(ctx, snapshot, state.targetId, red);

      // 12. Procedural Cloud Cover overlay based on Open-Meteo %
      if (state.layers.cloud.enabled && state.layers.cloud.opacity > 0) {
        const cloudPct = state.weatherData && typeof state.weatherData.cloudCover === 'number'
          ? state.weatherData.cloudCover
          : 20;
        this._drawCloudLayer(ctx, cloudPct, state.layers.cloud.opacity, red);
      }

      // 13. Subtle center crosshair & orientation readout when not locked on target
      if (state.targetObject) {
        this._drawNavigationHUD(ctx, state.targetObject, red, state.trackingActive);
      } else {
        this._drawIdleReticle(ctx, red);
      }

      ctx.restore();
    }

    _drawMilkyWay(ctx, snapshot, red) {
      const pts = this._getMilkyWayHorizontal(snapshot);
      ctx.save();
      for (const p of pts) {
        if (p.alt < -8) continue;
        const sp = this.project(p.az, p.alt);
        if (sp.behind || sp.x < -200 || sp.x > this.width + 200 || sp.y < -200 || sp.y > this.height + 200) continue;
        const radius = (this.width * 0.24) * (76 / this.fovDeg);
        const alpha = (red ? 0.032 : 0.055) * p.strength;
        const g = ctx.createRadialGradient(sp.x, sp.y, 0, sp.x, sp.y, radius);
        if (red) {
          g.addColorStop(0, `rgba(110, 0, 0, ${alpha})`);
          g.addColorStop(1, 'rgba(0, 0, 0, 0)');
        } else {
          g.addColorStop(0, `rgba(165, 192, 238, ${alpha})`);
          g.addColorStop(0.5, `rgba(120, 148, 198, ${alpha * 0.45})`);
          g.addColorStop(1, 'rgba(0, 0, 0, 0)');
        }
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, radius, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    _drawGrid(ctx, red) {
      ctx.save();
      ctx.strokeStyle = red ? 'rgba(102, 0, 0, 0.22)' : 'rgba(130, 165, 220, 0.09)';
      ctx.lineWidth = 0.75;

      // Altitude circles: 30°, 60°
      for (const alt of [30, 60]) {
        ctx.beginPath();
        let started = false;
        for (let az = 0; az <= 360; az += 6) {
          const p = this.project(az, alt);
          if (p.behind) {
            started = false;
            continue;
          }
          if (!started) {
            ctx.moveTo(p.x, p.y);
            started = true;
          } else {
            ctx.lineTo(p.x, p.y);
          }
        }
        ctx.stroke();
      }

      // Zenith marker
      const zPt = this.project(0, 90);
      if (!zPt.behind && zPt.x >= -20 && zPt.x <= this.width + 20 && zPt.y >= -20 && zPt.y <= this.height + 20) {
        ctx.fillStyle = red ? 'rgba(180, 0, 0, 0.5)' : 'rgba(165, 198, 240, 0.42)';
        ctx.font = '500 10px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('天頂', zPt.x, zPt.y - 6);
        ctx.beginPath();
        ctx.moveTo(zPt.x - 4, zPt.y);
        ctx.lineTo(zPt.x + 4, zPt.y);
        ctx.moveTo(zPt.x, zPt.y - 4);
        ctx.lineTo(zPt.x, zPt.y + 4);
        ctx.stroke();
      }
      ctx.restore();
    }

    _drawHorizon(ctx, red, ar) {
      ctx.save();
      const samples = [];
      for (let az = 0; az <= 360; az += 4) {
        const p = this.project(az, 0);
        samples.push({ az, p });
      }

      // Horizon line stroke
      ctx.strokeStyle = red ? 'rgba(170, 0, 0, 0.65)' : 'rgba(120, 165, 225, 0.45)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      let started = false;
      for (const s of samples) {
        if (s.p.behind) {
          started = false;
          continue;
        }
        if (!started) {
          ctx.moveTo(s.p.x, s.p.y);
          started = true;
        } else {
          ctx.lineTo(s.p.x, s.p.y);
        }
      }
      ctx.stroke();

      // Subtle shading below horizon when not AR
      if (!ar) {
        const nadir = this.project(this.viewAz, -90);
        const hMid = this.project(this.viewAz, 0);
        if (!hMid.behind && hMid.y < this.height && this.viewAlt < 55) {
          ctx.fillStyle = red ? 'rgba(18, 0, 0, 0.72)' : 'rgba(2, 6, 12, 0.62)';
          ctx.beginPath();
          let first = true;
          for (const s of samples) {
            if (s.p.behind) continue;
            if (first) {
              ctx.moveTo(s.p.x, s.p.y);
              first = false;
            } else {
              ctx.lineTo(s.p.x, s.p.y);
            }
          }
          if (!first) {
            const bottomY = Math.max(this.height + 50, nadir.behind ? this.height + 50 : nadir.y);
            ctx.lineTo(this.width + 200, bottomY);
            ctx.lineTo(-200, bottomY);
            ctx.closePath();
            ctx.fill();
          }
        }
      }

      // Cardinal ticks & labels
      const cardinals = [
        { az: 0, label: 'N 北', major: true },
        { az: 45, label: 'NE', major: false },
        { az: 90, label: 'E 東', major: true },
        { az: 135, label: 'SE', major: false },
        { az: 180, label: 'S 南', major: true },
        { az: 225, label: 'SW', major: false },
        { az: 270, label: 'W 西', major: true },
        { az: 315, label: 'NW', major: false },
      ];
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (const c of cardinals) {
        const p = this.project(c.az, 0);
        if (p.behind || p.x < -30 || p.x > this.width + 30 || p.y < -30 || p.y > this.height + 30) continue;
        ctx.fillStyle = red
          ? (c.major ? '#cc0000' : '#880000')
          : (c.az === 0 ? '#f5c06b' : c.major ? '#c8dcfa' : 'rgba(165, 192, 232, 0.72)');
        ctx.font = c.major ? '700 12px system-ui, sans-serif' : '500 10px system-ui, sans-serif';
        ctx.fillText(c.label, p.x, p.y + 7);
        ctx.beginPath();
        ctx.moveTo(p.x, p.y - 3);
        ctx.lineTo(p.x, p.y + 4);
        ctx.stroke();
      }
      ctx.restore();
    }

    _drawLightPollutionLayer(ctx, lpLayer, red) {
      ctx.save();
      ctx.globalAlpha = lpLayer.opacity;
      if (lpLayer.customImage instanceof HTMLImageElement) {
        if (red) ctx.filter = 'grayscale(100%) brightness(45%) sepia(100%) hue-rotate(-55deg) saturate(400%)';
        ctx.drawImage(lpLayer.customImage, 0, 0, this.width, this.height);
      } else {
        // Safe offline default: subtle warm atmospheric skyglow near horizon representing Bortle/urban light dome
        const hPt = this.project(this.viewAz, 0);
        const glowY = hPt.behind ? this.height : Math.max(this.height * 0.2, Math.min(this.height * 1.15, hPt.y));
        const g = ctx.createLinearGradient(0, glowY - this.height * 0.38, 0, glowY + 20);
        if (red) {
          g.addColorStop(0, 'rgba(0, 0, 0, 0)');
          g.addColorStop(0.65, 'rgba(110, 0, 0, 0.22)');
          g.addColorStop(1, 'rgba(140, 0, 0, 0.42)');
        } else {
          g.addColorStop(0, 'rgba(255, 165, 70, 0)');
          g.addColorStop(0.65, 'rgba(255, 160, 68, 0.14)');
          g.addColorStop(1, 'rgba(255, 148, 52, 0.32)');
        }
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, this.width, this.height);
      }
      ctx.restore();
    }

    _drawRadarOverlayOnSky(ctx, overlayCanvas, opacity, red) {
      // Subtle compass radar halo anchored softly at bottom-right/center horizon ring
      ctx.save();
      const size = Math.min(this.width, this.height) * 0.46;
      const cx = this.width - size * 0.58 - 10;
      const cy = this.height - size * 0.58 - 14;
      const r = size * 0.46;

      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = red ? 'rgba(0, 0, 0, 0.78)' : 'rgba(5, 12, 24, 0.74)';
      ctx.fill();
      ctx.strokeStyle = red ? 'rgba(180, 0, 0, 0.55)' : 'rgba(130, 175, 230, 0.4)';
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, r - 1, 0, Math.PI * 2);
      ctx.clip();
      ctx.translate(cx, cy);
      // Rotate radar mini-map so top matches current facing azimuth
      ctx.rotate(-this.viewAz * DEG2RAD);
      ctx.globalAlpha = opacity;
      if (red) ctx.filter = 'grayscale(100%) brightness(60%) sepia(100%) hue-rotate(-55deg) saturate(500%)';
      ctx.drawImage(overlayCanvas, -r, -r, r * 2, r * 2);
      ctx.restore();

      // Observer center dot & label
      ctx.fillStyle = red ? '#ff2222' : '#7dd3fc';
      ctx.beginPath();
      ctx.arc(cx, cy, 2.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = red ? 'rgba(204,0,0,0.85)' : 'rgba(200,222,255,0.85)';
      ctx.font = '600 9px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('雨雲（周辺）', cx, cy + r - 8);
      ctx.restore();
    }

    _drawCloudLayer(ctx, cloudCoverPct, opacity, red) {
      if (cloudCoverPct <= 2) return;
      this.cloudOffset = (this.cloudOffset + 0.08) % 512;
      ctx.save();
      const coverAlpha = Math.min(1, (cloudCoverPct / 100) * 1.15) * opacity;
      ctx.globalAlpha = coverAlpha;
      const tex = red ? this.cloudTexRed : this.cloudTex;
      const x1 = -this.cloudOffset;
      for (let x = x1; x < this.width; x += 512) {
        for (let y = 0; y < this.height; y += 512) {
          ctx.drawImage(tex, x, y, 512, 512);
        }
      }
      ctx.restore();
    }

    _drawConstellations(ctx, snapshot, red) {
      ctx.save();
      ctx.lineWidth = 1.0;
      ctx.strokeStyle = red ? 'rgba(130, 0, 0, 0.42)' : 'rgba(116, 154, 212, 0.30)';
      for (const c of snapshot.constellations) {
        if (!c.anyAbove && this.viewAlt > 15) continue;
        for (const [a, b] of c.segments) {
          const pa = this.project(a.az, a.alt);
          const pb = this.project(b.az, b.alt);
          if (pa.behind || pb.behind) continue;
          if (Math.hypot(pa.x - pb.x, pa.y - pb.y) > Math.max(this.width, this.height) * 1.4) continue;
          ctx.beginPath();
          ctx.moveTo(pa.x, pa.y);
          ctx.lineTo(pb.x, pb.y);
          ctx.stroke();
        }
        // Label
        if (c.alt > -5) {
          const pc = this.project(c.az, c.alt);
          if (!pc.behind && pc.x > 0 && pc.x < this.width && pc.y > 0 && pc.y < this.height) {
            ctx.fillStyle = red ? 'rgba(160, 0, 0, 0.62)' : 'rgba(148, 180, 226, 0.56)';
            ctx.font = '500 10.5px system-ui, sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText(c.nameJa.replace(/（.*）/, ''), pc.x, pc.y);
          }
        }
      }
      ctx.restore();
    }

    _drawDSOs(ctx, snapshot, targetId, red) {
      ctx.save();
      for (const d of snapshot.dso) {
        if (d.alt < -8) continue;
        const p = this.project(d.az, d.alt);
        if (p.behind || p.x < -30 || p.x > this.width + 30 || p.y < -30 || p.y > this.height + 30) continue;

        const isTarget = d.id === targetId;
        const stroke = red ? (isTarget ? '#ff2a2a' : '#aa0000') : (isTarget ? '#6ee7b7' : '#7ea8e0');
        ctx.strokeStyle = stroke;
        ctx.lineWidth = isTarget ? 1.6 : 1.0;

        if (d.dsoType === '銀河') {
          ctx.save();
          ctx.translate(p.x, p.y);
          ctx.rotate(-0.45);
          ctx.beginPath();
          ctx.ellipse(0, 0, 6.5, 3.2, 0, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        } else if (d.dsoType.includes('星団')) {
          ctx.setLineDash([2, 2]);
          ctx.beginPath();
          ctx.arc(p.x, p.y, 5, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);
        } else {
          ctx.beginPath();
          ctx.rect(p.x - 4, p.y - 4, 8, 8);
          ctx.stroke();
        }

        if (this.fovDeg < 88 || d.mag <= 5.5 || isTarget) {
          ctx.fillStyle = red ? (isTarget ? '#ff2a2a' : 'rgba(190,0,0,0.8)') : (isTarget ? '#6ee7b7' : 'rgba(175,202,240,0.78)');
          ctx.font = '500 9.5px system-ui, sans-serif';
          ctx.textAlign = 'left';
          ctx.fillText(d.id, p.x + 8, p.y + 3);
        }

        this.screenItems.push({ x: p.x, y: p.y, obj: d });
      }
      ctx.restore();
    }

    _drawStars(ctx, snapshot, targetId, red) {
      ctx.save();
      for (const s of snapshot.stars) {
        if (s.alt < -8) continue;
        const p = this.project(s.az, s.alt);
        if (p.behind || p.x < -30 || p.x > this.width + 30 || p.y < -30 || p.y > this.height + 30) continue;

        const isTarget = s.id === targetId;
        const r = Math.max(1.2, Math.min(5.2, 3.9 - s.mag * 0.65));
        const fill = red ? (s.mag < 1.2 ? '#e60000' : '#b30000') : s.color;

        if (s.mag < 1.5 || isTarget) {
          const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r * 3.8);
          g.addColorStop(0, red ? 'rgba(220, 0, 0, 0.55)' : 'rgba(220, 236, 255, 0.55)');
          g.addColorStop(1, 'rgba(0, 0, 0, 0)');
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(p.x, p.y, r * 3.8, 0, Math.PI * 2);
          ctx.fill();
        }

        ctx.fillStyle = fill;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.fill();

        if (s.mag <= 2.15 || this.fovDeg < 60 || isTarget) {
          ctx.fillStyle = red
            ? (isTarget ? '#ff3333' : 'rgba(204, 0, 0, 0.85)')
            : (isTarget ? '#6ee7b7' : 'rgba(228, 238, 255, 0.88)');
          ctx.font = (s.mag < 1.0 || isTarget) ? '600 11px system-ui, sans-serif' : '500 9.5px system-ui, sans-serif';
          ctx.textAlign = 'left';
          ctx.fillText(s.nameJa.replace(/（.*）/, ''), p.x + r + 4, p.y + 3);
        }

        this.screenItems.push({ x: p.x, y: p.y, obj: s });
      }
      ctx.restore();
    }

    _drawSolarSystem(ctx, snapshot, targetId, red) {
      ctx.save();
      for (const b of snapshot.solarSystem) {
        const p = this.project(b.az, b.alt);
        if (p.behind || p.x < -40 || p.x > this.width + 40 || p.y < -40 || p.y > this.height + 40) continue;

        const isTarget = b.id === targetId;
        if (b.isMoon) {
          const mr = 9.5;
          // Dark base disc
          ctx.fillStyle = red ? '#220000' : '#1b2230';
          ctx.beginPath();
          ctx.arc(p.x, p.y, mr, 0, Math.PI * 2);
          ctx.fill();
          // Illuminated portion approximation using moon phase
          const phase = snapshot.moonInfo ? snapshot.moonInfo.phaseDeg : 180;
          const frac = (1 - Math.cos(phase * DEG2RAD)) / 2;
          const waxing = phase <= 180;
          ctx.fillStyle = red ? '#cc0000' : '#f2f5fa';
          ctx.beginPath();
          ctx.arc(p.x, p.y, mr, -Math.PI / 2, Math.PI / 2, !waxing);
          const rx = Math.abs(Math.cos(phase * DEG2RAD)) * mr;
          ctx.ellipse(p.x, p.y, rx, mr, 0, Math.PI / 2, -Math.PI / 2, frac < 0.5 ? !waxing : waxing);
          ctx.closePath();
          ctx.fill();
          ctx.strokeStyle = red ? '#880000' : 'rgba(255,255,255,0.4)';
          ctx.lineWidth = 0.8;
          ctx.beginPath();
          ctx.arc(p.x, p.y, mr, 0, Math.PI * 2);
          ctx.stroke();
        } else if (b.isSun) {
          const g = ctx.createRadialGradient(p.x, p.y, 2, p.x, p.y, 26);
          g.addColorStop(0, red ? 'rgba(220, 0, 0, 0.95)' : 'rgba(255, 240, 190, 0.98)');
          g.addColorStop(0.45, red ? 'rgba(150, 0, 0, 0.4)' : 'rgba(255, 200, 100, 0.35)');
          g.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(p.x, p.y, 26, 0, Math.PI * 2);
          ctx.fill();
        } else {
          const r = Math.max(2.6, Math.min(5.8, 4.4 - b.mag * 0.42));
          ctx.strokeStyle = red ? 'rgba(204, 0, 0, 0.55)' : 'rgba(255, 224, 150, 0.55)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.arc(p.x, p.y, r + 4, 0, Math.PI * 2);
          ctx.stroke();

          ctx.fillStyle = red ? '#dd0000' : b.color;
          ctx.beginPath();
          ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
          ctx.fill();
        }

        ctx.fillStyle = red ? (isTarget ? '#ff3333' : '#e00000') : (isTarget ? '#6ee7b7' : '#ffe6b3');
        ctx.font = '700 11.5px system-ui, sans-serif';
        ctx.textAlign = 'left';
        const offset = b.isMoon ? 13 : b.isSun ? 14 : 11;
        ctx.fillText(b.nameJa, p.x + offset, p.y + 4);
        this.screenItems.push({ x: p.x, y: p.y, obj: b });
      }
      ctx.restore();
    }

    _drawIdleReticle(ctx, red) {
      const cx = this.width / 2;
      const cy = this.height / 2;
      ctx.save();
      ctx.strokeStyle = red ? 'rgba(180, 0, 0, 0.35)' : 'rgba(170, 204, 245, 0.25)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, 18, 0, Math.PI * 2);
      ctx.moveTo(cx - 24, cy);
      ctx.lineTo(cx - 12, cy);
      ctx.moveTo(cx + 12, cy);
      ctx.lineTo(cx + 24, cy);
      ctx.moveTo(cx, cy - 24);
      ctx.lineTo(cx, cy - 12);
      ctx.moveTo(cx, cy + 12);
      ctx.lineTo(cx, cy + 24);
      ctx.stroke();
      ctx.restore();
    }

    _drawNavigationHUD(ctx, target, red, trackingActive) {
      const cx = this.width / 2;
      const cy = this.height / 2;
      const g = global.AstroCalc.guidanceToTarget(this.viewAz, this.viewAlt, target.az, target.alt);

      // Haptic pulse when entering ±3° aligned zone (with cooldown)
      if (g.aligned && !this.lastAlignedState) {
        const now = Date.now();
        if (now - this.lastVibrateAt > 1600) {
          global.StarSensors.vibrateAligned();
          this.lastVibrateAt = now;
        }
      }
      this.lastAlignedState = g.aligned;

      const accent = g.aligned
        ? (red ? '#ff3333' : '#34d399')
        : (red ? '#cc0000' : '#7dd3fc');
      const dimRing = g.aligned
        ? (red ? 'rgba(255, 51, 51, 0.55)' : 'rgba(52, 211, 153, 0.45)')
        : (red ? 'rgba(170, 0, 0, 0.45)' : 'rgba(125, 211, 252, 0.35)');

      ctx.save();

      // Target marker pulse ring on sky
      const tp = this.project(target.az, target.alt);
      if (!tp.behind && tp.x > -40 && tp.x < this.width + 40 && tp.y > -40 && tp.y < this.height + 40) {
        ctx.strokeStyle = accent;
        ctx.lineWidth = g.aligned ? 2.4 : 1.8;
        ctx.beginPath();
        ctx.arc(tp.x, tp.y, g.aligned ? 22 : 16, 0, Math.PI * 2);
        ctx.stroke();

        // Guiding dashed line from center to target
        if (!g.aligned) {
          ctx.setLineDash([5, 5]);
          ctx.strokeStyle = dimRing;
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(cx, cy);
          ctx.lineTo(tp.x, tp.y);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }

      // Circular Compass Navigation Ring centered in viewport
      const ringR = Math.min(this.width, this.height) * 0.24;
      ctx.strokeStyle = dimRing;
      ctx.lineWidth = g.aligned ? 2.2 : 1.3;
      ctx.beginPath();
      ctx.arc(cx, cy, ringR, 0, Math.PI * 2);
      ctx.stroke();

      // Small degree tick marks around compass ring
      ctx.strokeStyle = red ? 'rgba(150,0,0,0.4)' : 'rgba(165,205,245,0.28)';
      ctx.lineWidth = 1;
      for (let i = 0; i < 36; i++) {
        const a = (i * 10) * DEG2RAD;
        const len = i % 9 === 0 ? 8 : i % 3 === 0 ? 5 : 3;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * (ringR - len), cy + Math.sin(a) * (ringR - len));
        ctx.lineTo(cx + Math.cos(a) * ringR, cy + Math.sin(a) * ringR);
        ctx.stroke();
      }

      // Center precision crosshair (for ±3° lock-on)
      ctx.strokeStyle = accent;
      ctx.lineWidth = g.aligned ? 2.0 : 1.1;
      ctx.beginPath();
      ctx.arc(cx, cy, 12, 0, Math.PI * 2);
      ctx.stroke();

      // Rotating Guiding Arrow pointing toward target
      if (!g.aligned) {
        const arrowAngle = g.screenAngleRad; // 0 = up, CW positive
        const tipR = ringR - 2;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(arrowAngle);
        ctx.fillStyle = accent;
        ctx.beginPath();
        ctx.moveTo(0, -(tipR + 14));
        ctx.lineTo(-9, -(tipR - 6));
        ctx.lineTo(0, -(tipR - 1));
        ctx.lineTo(9, -(tipR - 6));
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      } else {
        // Aligned lock-on glow ring
        ctx.save();
        const glow = ctx.createRadialGradient(cx, cy, 8, cx, cy, 42);
        glow.addColorStop(0, red ? 'rgba(255, 40, 40, 0.28)' : 'rgba(52, 211, 153, 0.28)');
        glow.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(cx, cy, 42, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      ctx.restore();

      // Notify app HUD overlay with numeric guidance values
      if (this.callbacks.onGuidanceUpdate) {
        this.callbacks.onGuidanceUpdate({
          target,
          ...g,
          trackingActive,
        });
      }
    }
  }

  global.SkyMapCanvas = SkyMapCanvas;
})(window);
