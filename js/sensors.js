/**
 * sensors.js
 * 位置情報（Geolocation API）・方位/仰角センサー（DeviceOrientation / iOS互換）
 * ・HTTPS環境チェック・手動フォールバックを統合管理するモジュール。
 */
(function (global) {
  'use strict';

  const PRESET_LOCATIONS = [
    { name: '東京', lat: 35.6762, lon: 139.6503, note: '都市光害あり' },
    { name: '大阪', lat: 34.6937, lon: 135.5023, note: '都市光害あり' },
    { name: '名古屋', lat: 35.1815, lon: 136.9066, note: '都市光害あり' },
    { name: '札幌', lat: 43.0618, lon: 141.3545, note: '中規模都市' },
    { name: '仙台', lat: 38.2682, lon: 140.8694, note: '中規模都市' },
    { name: '広島', lat: 34.3853, lon: 132.4553, note: '中規模都市' },
    { name: '福岡', lat: 33.5902, lon: 130.4017, note: '都市光害あり' },
    { name: '那覇', lat: 26.2124, lon: 127.6809, note: '低緯度・南天◎' },
    { name: '石垣島', lat: 24.3448, lon: 124.1572, note: '星空保護区' },
    { name: '富士山五合目', lat: 35.3946, lon: 138.7327, note: '高標高・暗空' },
    { name: '野辺山（長野）', lat: 35.9429, lon: 138.4728, note: '観測名所' },
  ];

  const isSecure = Boolean(
    global.isSecureContext ||
    location.hostname === 'localhost' ||
    location.hostname === '127.0.0.1'
  );

  function requestGeolocation(timeoutMs = 9000) {
    return new Promise((resolve, reject) => {
      if (!isSecure) {
        reject(new Error('HTTPS環境ではないため、位置情報は自動取得できません。手動選択モードをご利用ください。'));
        return;
      }
      if (!navigator.geolocation) {
        reject(new Error('お使いのブラウザは位置情報APIに対応していません。'));
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          resolve({
            lat: Number(pos.coords.latitude.toFixed(5)),
            lon: Number(pos.coords.longitude.toFixed(5)),
            accuracy: Math.round(pos.coords.accuracy || 0),
            altitude: pos.coords.altitude || 0,
            source: 'gps',
          });
        },
        (err) => {
          let msg = '位置情報の取得に失敗しました。手動選択モードに切り替えます。';
          if (err.code === 1) msg = '位置情報の利用が拒否されました。手動で場所を選択してください。';
          if (err.code === 2) msg = 'GPS信号を取得できませんでした。手動選択モードをご利用ください。';
          if (err.code === 3) msg = '位置情報の取得がタイムアウトしました。';
          reject(new Error(msg));
        },
        {
          enableHighAccuracy: true,
          timeout: timeoutMs,
          maximumAge: 60000,
        }
      );
    });
  }

  class OrientationController {
    constructor(onUpdate, onStatus) {
      this.onUpdate = onUpdate;
      this.onStatus = onStatus || (() => {});
      this.active = false;
      this.northOffsetDeg = 0; // Manual calibration / magnetic declination offset
      this.smoothAz = null;
      this.smoothAlt = null;
      this.usingAbsolute = false;
      this.lastEventAt = 0;
      this.northBasis = '不明';
      this._handlerAbs = (e) => this._handleEvent(e, true);
      this._handlerRel = (e) => this._handleEvent(e, false);
    }

    needsIOSPermission() {
      return (
        typeof DeviceOrientationEvent !== 'undefined' &&
        typeof DeviceOrientationEvent.requestPermission === 'function'
      );
    }

    isSupported() {
      return typeof DeviceOrientationEvent !== 'undefined';
    }

    setNorthOffset(deg) {
      const n = Number(deg);
      if (Number.isFinite(n)) this.northOffsetDeg = n;
    }

    async start() {
      if (!isSecure) {
        this.onStatus('error', 'HTTPS環境ではないため、方位センサーは利用できません。手動ドラッグ操作モードをご利用ください。');
        return false;
      }
      if (!this.isSupported()) {
        this.onStatus('error', 'お使いの端末/ブラウザは方位センサーに対応していません。手動ドラッグ操作モードをご利用ください。');
        return false;
      }

      if (this.needsIOSPermission()) {
        try {
          const state = await DeviceOrientationEvent.requestPermission();
          if (state !== 'granted') {
            this.onStatus('error', '方位・モーションセンサーの権限が許可されませんでした。手動操作モードで動作します。');
            return false;
          }
        } catch (err) {
          this.onStatus('error', 'センサー権限リクエストに失敗しました。手動操作モードをご利用ください。');
          return false;
        }
      }

      this.stop();
      this.active = true;
      this.smoothAz = null;
      this.smoothAlt = null;
      this.usingAbsolute = false;
      this.lastEventAt = 0;

      if ('ondeviceorientationabsolute' in global) {
        global.addEventListener('deviceorientationabsolute', this._handlerAbs, true);
      }
      global.addEventListener('deviceorientation', this._handlerRel, true);
      this.onStatus('waiting', 'センサー待機中…（反応しない場合は端末を8の字に動かすか手動操作へ）');

      // Warn calmly if no orientation data arrives (e.g., desktop PC / blocked sensor)
      setTimeout(() => {
        if (this.active && this.lastEventAt === 0) {
          this.onStatus('nodata', 'センサー値を受信できていません。PC環境や非対応端末では手動ドラッグ操作をご利用ください。');
        }
      }, 2200);

      return true;
    }

    stop() {
      this.active = false;
      if ('ondeviceorientationabsolute' in global) {
        global.removeEventListener('deviceorientationabsolute', this._handlerAbs, true);
      }
      global.removeEventListener('deviceorientation', this._handlerRel, true);
    }

    _handleEvent(e, isAbsEvent) {
      if (!this.active) return;
      // Prefer absolute event once received
      if (!isAbsEvent && this.usingAbsolute) return;
      if (isAbsEvent && (e.alpha !== null && e.alpha !== undefined)) {
        this.usingAbsolute = true;
      }

      let rawHeading = null;
      if (typeof e.webkitCompassHeading === 'number' && !Number.isNaN(e.webkitCompassHeading)) {
        // iOS Safari: degrees clockwise from Magnetic North (0=N, 90=E)
        rawHeading = e.webkitCompassHeading;
        this.northBasis = '磁北（iOS補正推奨）';
      } else if (typeof e.alpha === 'number' && !Number.isNaN(e.alpha)) {
        // Standard DeviceOrientationEvent: compute compass heading accounting for beta/gamma tilt
        const beta = typeof e.beta === 'number' ? e.beta : 90;
        const gamma = typeof e.gamma === 'number' ? e.gamma : 0;
        rawHeading = this._compassHeadingFromEuler(e.alpha, beta, gamma);
        this.northBasis = (e.absolute || isAbsEvent) ? '真北/絶対基準' : '相対方位（要補正）';
      }

      if (rawHeading === null) return;

      // Altitude (pitch): holding phone upright facing horizon => beta ≈ 90° => alt ≈ 0°
      // Tilting screen down to look at zenith => beta ≈ 180° => alt ≈ +90° (or reversed for back camera)
      const beta = typeof e.beta === 'number' ? e.beta : 90;
      const gamma = typeof e.gamma === 'number' ? e.gamma : 0;
      let screenAngle = 0;
      if (global.screen && global.screen.orientation && typeof global.screen.orientation.angle === 'number') {
        screenAngle = global.screen.orientation.angle;
      } else if (typeof global.orientation === 'number') {
        screenAngle = global.orientation;
      }

      let rawAlt = 0;
      if (screenAngle === 0) {
        rawAlt = beta - 90;
      } else if (screenAngle === 180) {
        rawAlt = 90 - beta;
      } else if (screenAngle === 90) {
        rawAlt = -gamma - 90;
      } else if (screenAngle === -90 || screenAngle === 270) {
        rawAlt = gamma - 90;
      } else {
        rawAlt = beta - 90;
      }
      // Clamp cleanly to [-85, 89]
      rawAlt = Math.max(-85, Math.min(89, rawAlt));

      const az = ((rawHeading + this.northOffsetDeg) % 360 + 360) % 360;

      // Exponential low-pass smoothing (handle 0/360 wraparound)
      const alphaSmooth = 0.22;
      if (this.smoothAz === null) {
        this.smoothAz = az;
        this.smoothAlt = rawAlt;
      } else {
        let diff = ((az - this.smoothAz + 540) % 360) - 180;
        this.smoothAz = ((this.smoothAz + diff * alphaSmooth) % 360 + 360) % 360;
        this.smoothAlt = this.smoothAlt + (rawAlt - this.smoothAlt) * alphaSmooth;
      }

      const wasFirst = this.lastEventAt === 0;
      this.lastEventAt = Date.now();
      if (wasFirst) {
        this.onStatus('active', `センサー追尾中（基準: ${this.northBasis}）`);
      }
      this.onUpdate(this.smoothAz, this.smoothAlt, this.northBasis);
    }

    _compassHeadingFromEuler(alpha, beta, gamma) {
      const degtorad = Math.PI / 180;
      const _x = beta * degtorad;
      const _y = gamma * degtorad;
      const _z = alpha * degtorad;

      const cY = Math.cos(_y);
      const cZ = Math.cos(_z);
      const sX = Math.sin(_x);
      const sY = Math.sin(_y);
      const sZ = Math.sin(_z);

      const Vx = -cZ * sY - sZ * sX * cY;
      const Vy = -sZ * sY + cZ * sX * cY;

      let heading = Math.atan(Vx / Vy);
      if (Vy < 0) {
        heading += Math.PI;
      } else if (Vx < 0) {
        heading += 2 * Math.PI;
      }
      return heading * (180 / Math.PI);
    }
  }

  /**
   * Light haptic pulse when target aligns (silent no-op if unsupported).
   */
  function vibrateAligned() {
    try {
      if (navigator.vibrate) {
        navigator.vibrate([30, 40, 25]);
      }
    } catch (_e) {
      // silently ignore
    }
  }

  global.StarSensors = {
    PRESET_LOCATIONS,
    isSecure,
    requestGeolocation,
    OrientationController,
    vibrateAligned,
  };
})(window);
