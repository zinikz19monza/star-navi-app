/**
 * app.js
 * StarNavi メインコントローラ
 * - オフライン天体計算・検索・方角ナビ
 * - Open-Meteo / RainViewer（過去2時間・Universal Blue・最大ズーム7）
 * - 位置情報 / 方位センサー / ARカメラ / Screen Wake Lock / 赤色表示モード
 */
(function () {
  'use strict';

  const STORAGE_KEY = 'starnavi_prefs_v1';

  const state = {
    catalog: null,
    snapshot: null,
    location: { name: '東京', lat: 35.6762, lon: 139.6503, source: 'preset' },
    redMode: false,
    arMode: false,
    arStream: null,
    wakeLockEnabled: false,
    wakeLockSentinel: null,
    trackingActive: false,
    northOffsetDeg: 0,
    targetId: null,
    targetObject: null,
    searchCategory: 'all',
    searchQuery: '',
    aboveHorizonOnly: true,
    activeSheet: null,

    weather: { status: 'loading', data: null, fetchedAt: null, reason: null },
    radar: {
      status: 'loading',
      host: '',
      frames: [],
      fetchedAt: null,
      reason: null,
      frameIdx: 0,
      playing: false,
      timer: null,
      zoom: 6,
    },

    layers: {
      cloud: { enabled: true, opacity: 0.48 },
      radar: { enabled: false, opacity: 0.78 },
      lightPollution: { enabled: true, opacity: 0.35, customTileUrl: '', customImage: null, customName: '' },
    },
  };

  let skyMap = null;
  let radarView = null;
  let orientationCtrl = null;
  let toastTimer = null;
  let lastSnapshotMs = 0;

  const $ = (id) => document.getElementById(id);

  function loadPrefs() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const p = JSON.parse(raw);
      if (p.location && typeof p.location.lat === 'number' && typeof p.location.lon === 'number') {
        state.location = p.location;
      }
      if (typeof p.redMode === 'boolean') state.redMode = p.redMode;
      if (typeof p.northOffsetDeg === 'number') state.northOffsetDeg = p.northOffsetDeg;
      if (p.layers) {
        if (p.layers.cloud) Object.assign(state.layers.cloud, p.layers.cloud);
        if (p.layers.radar) Object.assign(state.layers.radar, p.layers.radar);
        if (p.layers.lightPollution) {
          state.layers.lightPollution.enabled = Boolean(p.layers.lightPollution.enabled);
          if (typeof p.layers.lightPollution.opacity === 'number') {
            state.layers.lightPollution.opacity = p.layers.lightPollution.opacity;
          }
          if (typeof p.layers.lightPollution.customTileUrl === 'string') {
            state.layers.lightPollution.customTileUrl = p.layers.lightPollution.customTileUrl;
          }
        }
      }
    } catch (_e) {
      // ignore invalid prefs
    }
  }

  function savePrefs() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        location: state.location,
        redMode: state.redMode,
        northOffsetDeg: state.northOffsetDeg,
        layers: {
          cloud: state.layers.cloud,
          radar: state.layers.radar,
          lightPollution: {
            enabled: state.layers.lightPollution.enabled,
            opacity: state.layers.lightPollution.opacity,
            customTileUrl: state.layers.lightPollution.customTileUrl,
          },
        },
      }));
    } catch (_e) {
      // ignore
    }
  }

  function showToast(msg, durationMs = 3400) {
    const el = $('status-toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('visible'), durationMs);
  }

  // ==========================================================================
  // Init & Boot
  // ==========================================================================
  async function init() {
    loadPrefs();
    applyRedMode(state.redMode, false);
    populateCityPresets();
    syncLayerControlsUI();
    initWakeLockSupport();
    registerServiceWorker();
    preventBrowserGestureLeaks();

    // Init Sky Map Canvas
    skyMap = new SkyMapCanvas($('sky-canvas'), {
      onUserInteract: (kind) => {
        if (kind === 'drag' && state.trackingActive) {
          setTracking(false, false);
          showToast('手動ドラッグ操作モードに切り替えました。');
        }
      },
      onSelectObject: (obj) => {
        startNavigationTo(obj, false);
      },
      onGuidanceUpdate: updateNavBanner,
    });

    // Init Radar Canvas
    radarView = new RadarCanvasView($('radar-canvas'));
    radarView.setZoom(state.radar.zoom);
    radarView.onTileLoaded = () => {
      if (state.activeSheet === 'weather') renderRadarPanel();
    };

    // Init Orientation Controller
    orientationCtrl = new StarSensors.OrientationController(
      (az, alt, basis) => {
        if (state.trackingActive && skyMap) {
          skyMap.viewAz = az;
          skyMap.viewAlt = alt;
        }
        const badge = $('dock-track-label');
        if (badge && state.trackingActive) badge.textContent = '追尾中';
      },
      (status, message) => {
        if (status === 'error') {
          setTracking(false, false);
          showToast(message, 4600);
        } else if (status === 'nodata' || status === 'waiting' || status === 'active') {
          showToast(message, status === 'active' ? 2400 : 4200);
        }
      }
    );
    orientationCtrl.setNorthOffset(state.northOffsetDeg);
    $('slider-compass-offset').value = String(state.northOffsetDeg);
    $('compass-offset-val').textContent = `${state.northOffsetDeg > 0 ? '+' : ''}${state.northOffsetDeg}°`;

    bindUIEvents();

    // Load bundled J2000 catalog
    try {
      state.catalog = await StarCatalog.loadCatalog();
      updateCatalogStatsModal();
      recomputeSky(true);
    } catch (err) {
      showToast('天体カタログの読み込みに失敗しました。再読み込みしてください。', 5000);
      return;
    }

    // Load cached weather immediately for instant display, then refresh in background
    hydrateCachedWeather();
    refreshWeatherAndRadar();

    // Silently check HTTPS note
    if (!StarSensors.isSecure) {
      showToast('非HTTPS環境のため、位置情報・センサー・AR・PWAオフライン保存は手動/制限モードで動作します。', 5200);
      $('loc-status-text').textContent = '非HTTPS: 手動設定モード';
    } else if (state.location.source !== 'manual') {
      // Quietly attempt GPS update once on first secure launch if user hasn't picked a manual spot
      tryAutoGPSOnStart();
    }

    // Live animation loop + 1s sky recalculation
    startLoops();

    window.addEventListener('resize', () => {
      if (skyMap) skyMap.resize();
      if (state.activeSheet === 'weather') renderRadarPanel();
    });
    window.addEventListener('online', () => {
      showToast('オンライン復帰 — 気象情報を更新します。');
      refreshWeatherAndRadar();
    });
    window.addEventListener('offline', () => {
      showToast('オフラインモード — 天体計算・方角ナビは引き続き利用できます。');
    });
  }

  function preventBrowserGestureLeaks() {
    // Prevent Safari pinch-zoom outside canvas inside app shell
    ['gesturestart', 'gesturechange', 'gestureend'].forEach((ev) => {
      document.addEventListener(ev, (e) => {
        if (e.target && e.target.closest && e.target.closest('#map-stage')) {
          e.preventDefault();
        }
      }, { passive: false });
    });
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    if (!StarSensors.isSecure) return;
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {
        // Silent in restricted sandbox environments
      });
    });
  }

  function startLoops() {
    const tick = () => {
      const now = Date.now();
      if (now - lastSnapshotMs >= 1000) {
        recomputeSky(false);
        lastSnapshotMs = now;
      }
      renderSkyFrame();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  function recomputeSky(forceRefreshList = false) {
    if (!state.catalog) return;
    const now = new Date();
    state.snapshot = AstroCalc.computeSkySnapshot(
      state.catalog,
      now,
      state.location.lat,
      state.location.lon,
      0
    );

    // Refresh targetObject reference so its Az/Alt stays live!
    if (state.targetId) {
      const found = state.snapshot.allSearchable.find((o) => o.id === state.targetId);
      if (found) state.targetObject = found;
    }

    updateTopBarMoonAndSun();
    if (forceRefreshList || state.activeSheet === 'search') {
      renderSearchList();
    }
  }

  function renderSkyFrame() {
    if (!skyMap || !state.snapshot) return;
    let radarOverlayCanvas = null;
    if (state.layers.radar.enabled && state.radar.frames.length > 0 && radarView) {
      const frame = state.radar.frames[state.radar.frameIdx];
      radarOverlayCanvas = radarView.getCompositeForOverlay(
        state.location.lat,
        state.location.lon,
        state.radar.host,
        frame,
        220
      );
    }

    skyMap.render({
      snapshot: state.snapshot,
      redMode: state.redMode,
      arMode: state.arMode,
      layers: state.layers,
      weatherData: state.weather.data,
      radarOverlayCanvas,
      targetId: state.targetId,
      targetObject: state.targetObject,
      trackingActive: state.trackingActive,
    });

    // Subtle HUD corner readout
    const dir = AstroCalc.compassLabel(skyMap.viewAz);
    const azStr = String(Math.round(skyMap.viewAz)).padStart(3, '0');
    const altVal = Math.round(skyMap.viewAlt);
    $('hud-dir').textContent = `${dir} ${azStr}° / ${altVal >= 0 ? '+' : ''}${altVal}°`;
    $('hud-loc-time').textContent = `${state.location.name} · ${AstroCalc.formatTimeHMS(state.snapshot.date)}`;
    $('btn-hud-fov').textContent = `FOV ${Math.round(skyMap.fovDeg)}°`;
  }

  // ==========================================================================
  // UI Binding
  // ==========================================================================
  function bindUIEvents() {
    // Top Bar -> Weather sheet
    $('top-bar-toggle').addEventListener('click', () => {
      toggleSheet('weather');
    });

    // Bottom Dock (4 buttons)
    $('dock-layers').addEventListener('click', () => toggleSheet('layers'));
    $('dock-search').addEventListener('click', () => {
      toggleSheet('search');
      if (state.activeSheet === 'search') renderSearchList();
    });
    $('dock-track').addEventListener('click', () => {
      setTracking(!state.trackingActive, true);
    });
    $('dock-red').addEventListener('click', () => {
      applyRedMode(!state.redMode, true);
    });

    // Close sheets
    $('sheet-backdrop').addEventListener('click', closeSheets);
    document.querySelectorAll('[data-close-sheet]').forEach((btn) => {
      btn.addEventListener('click', closeSheets);
    });

    // Quick HUD pills
    $('btn-hud-fov').addEventListener('click', () => {
      if (skyMap) {
        skyMap.setFov(76);
        showToast('視野角を標準（76°）に戻しました。', 1800);
      }
    });
    $('btn-hud-ar').addEventListener('click', () => {
      toggleARMode(!state.arMode);
    });

    // Nav Banner buttons
    $('btn-nav-center').addEventListener('click', () => {
      if (state.targetObject && skyMap) {
        setTracking(false, false);
        skyMap.focusOn(state.targetObject.az, Math.max(-10, state.targetObject.alt), Math.min(skyMap.fovDeg, 62));
      }
    });
    $('btn-nav-clear').addEventListener('click', clearNavigation);

    // Weather panel
    $('btn-weather-refresh').addEventListener('click', () => {
      showToast('気象・雨雲データを更新中…', 1600);
      refreshWeatherAndRadar();
    });

    // Radar controls
    $('btn-radar-play').addEventListener('click', toggleRadarPlayback);
    $('btn-radar-prev').addEventListener('click', () => stepRadarFrame(-1));
    $('btn-radar-next').addEventListener('click', () => stepRadarFrame(+1));
    $('radar-slider').addEventListener('input', (e) => {
      stopRadarPlayback();
      state.radar.frameIdx = Number(e.target.value) || 0;
      renderRadarPanel();
    });
    [5, 6, 7].forEach((z) => {
      $(`btn-radar-z${z}`).addEventListener('click', () => {
        state.radar.zoom = z;
        if (radarView) radarView.setZoom(z);
        [5, 6, 7].forEach((k) => {
          $(`btn-radar-z${k}`).classList.toggle('btn-primary', k === z);
        });
        renderRadarPanel();
      });
    });

    // Layer controls
    $('toggle-cloud').addEventListener('change', (e) => {
      state.layers.cloud.enabled = e.target.checked;
      savePrefs();
    });
    $('opacity-cloud').addEventListener('input', (e) => {
      const v = Number(e.target.value);
      state.layers.cloud.opacity = v / 100;
      $('opacity-cloud-val').textContent = `${v}%`;
      savePrefs();
    });
    $('toggle-radar').addEventListener('change', (e) => {
      state.layers.radar.enabled = e.target.checked;
      savePrefs();
      if (e.target.checked && state.radar.frames.length === 0) {
        refreshWeatherAndRadar();
      }
    });
    $('opacity-radar').addEventListener('input', (e) => {
      const v = Number(e.target.value);
      state.layers.radar.opacity = v / 100;
      $('opacity-radar-val').textContent = `${v}%`;
      savePrefs();
    });
    $('toggle-lp').addEventListener('change', (e) => {
      state.layers.lightPollution.enabled = e.target.checked;
      savePrefs();
    });
    $('opacity-lp').addEventListener('input', (e) => {
      const v = Number(e.target.value);
      state.layers.lightPollution.opacity = v / 100;
      $('opacity-lp-val').textContent = `${v}%`;
      savePrefs();
      if (state.activeSheet === 'weather') renderRadarPanel();
    });

    // Custom Light Pollution Source
    $('btn-lp-save-url').addEventListener('click', () => {
      const url = $('input-lp-tile-url').value.trim();
      state.layers.lightPollution.customTileUrl = url;
      state.layers.lightPollution.customImage = null;
      state.layers.lightPollution.customName = url ? 'カスタムXYZタイル' : '';
      updateLightPollutionLabels();
      savePrefs();
      showToast(url ? '光害カスタムタイルURLを適用しました。' : '光害URLをクリアしました。');
    });
    $('input-lp-file').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          state.layers.lightPollution.customImage = img;
          state.layers.lightPollution.customTileUrl = '';
          state.layers.lightPollution.customName = file.name;
          state.layers.lightPollution.enabled = true;
          $('toggle-lp').checked = true;
          updateLightPollutionLabels();
          showToast(`光害画像「${file.name}」を読み込みました。`);
          if (state.activeSheet === 'weather') renderRadarPanel();
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
    $('btn-lp-clear').addEventListener('click', () => {
      state.layers.lightPollution.customTileUrl = '';
      state.layers.lightPollution.customImage = null;
      state.layers.lightPollution.customName = '';
      $('input-lp-tile-url').value = '';
      updateLightPollutionLabels();
      savePrefs();
      showToast('カスタム光害ソースをクリアしました（参考表示に戻りました）。');
    });

    // AR & Wake Lock
    $('toggle-ar').addEventListener('change', (e) => {
      toggleARMode(e.target.checked);
    });
    $('toggle-wakelock').addEventListener('change', (e) => {
      toggleWakeLock(e.target.checked);
    });

    // Direction shortcuts
    const face = (az, alt) => {
      setTracking(false, false);
      if (skyMap) skyMap.focusOn(az, alt);
      closeSheets();
    };
    $('btn-face-n').addEventListener('click', () => face(0, 22));
    $('btn-face-e').addEventListener('click', () => face(90, 22));
    $('btn-face-s').addEventListener('click', () => face(180, 22));
    $('btn-face-w').addEventListener('click', () => face(270, 22));
    $('btn-face-z').addEventListener('click', () => face(skyMap ? skyMap.viewAz : 180, 88));

    // Location
    $('btn-gps').addEventListener('click', handleGPSButton);
    $('select-city').addEventListener('change', (e) => {
      const idx = Number(e.target.value);
      const city = StarSensors.PRESET_LOCATIONS[idx];
      if (!city) return;
      setLocation(city.name, city.lat, city.lon, 'manual');
    });
    $('btn-apply-coords').addEventListener('click', () => {
      const lat = Number($('input-lat').value);
      const lon = Number($('input-lon').value);
      if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
        showToast('緯度(-90〜90)・経度(-180〜180)を正しく入力してください。');
        return;
      }
      setLocation(`指定地点`, lat, lon, 'manual');
    });

    // Compass offset calibration
    $('slider-compass-offset').addEventListener('input', (e) => {
      const val = Number(e.target.value);
      state.northOffsetDeg = val;
      $('compass-offset-val').textContent = `${val > 0 ? '+' : ''}${val}°`;
      if (orientationCtrl) orientationCtrl.setNorthOffset(val);
      savePrefs();
    });

    // Search Sheet
    $('search-input').addEventListener('input', (e) => {
      state.searchQuery = e.target.value.trim().toLowerCase();
      renderSearchList();
    });
    document.querySelectorAll('.chip[data-cat]').forEach((chip) => {
      chip.addEventListener('click', () => {
        document.querySelectorAll('.chip[data-cat]').forEach((c) => c.classList.remove('active'));
        chip.classList.add('active');
        state.searchCategory = chip.dataset.cat;
        renderSearchList();
      });
    });
    $('toggle-above-horizon').addEventListener('change', (e) => {
      state.aboveHorizonOnly = e.target.checked;
      renderSearchList();
    });

    // Licenses modal
    $('btn-open-licenses').addEventListener('click', () => {
      $('modal-licenses').hidden = false;
    });
    $('btn-close-licenses').addEventListener('click', () => {
      $('modal-licenses').hidden = true;
    });
    $('modal-licenses').addEventListener('click', (e) => {
      if (e.target === $('modal-licenses')) $('modal-licenses').hidden = true;
    });
  }

  function populateCityPresets() {
    const sel = $('select-city');
    sel.innerHTML = '';
    StarSensors.PRESET_LOCATIONS.forEach((c, idx) => {
      const opt = document.createElement('option');
      opt.value = String(idx);
      opt.textContent = `${c.name} (${c.note})`;
      if (c.name === state.location.name) opt.selected = true;
      sel.appendChild(opt);
    });
    $('input-lat').value = String(state.location.lat);
    $('input-lon').value = String(state.location.lon);
  }

  function syncLayerControlsUI() {
    $('toggle-cloud').checked = state.layers.cloud.enabled;
    $('opacity-cloud').value = String(Math.round(state.layers.cloud.opacity * 100));
    $('opacity-cloud-val').textContent = `${Math.round(state.layers.cloud.opacity * 100)}%`;

    $('toggle-radar').checked = state.layers.radar.enabled;
    $('opacity-radar').value = String(Math.round(state.layers.radar.opacity * 100));
    $('opacity-radar-val').textContent = `${Math.round(state.layers.radar.opacity * 100)}%`;

    $('toggle-lp').checked = state.layers.lightPollution.enabled;
    $('opacity-lp').value = String(Math.round(state.layers.lightPollution.opacity * 100));
    $('opacity-lp-val').textContent = `${Math.round(state.layers.lightPollution.opacity * 100)}%`;
    $('input-lp-tile-url').value = state.layers.lightPollution.customTileUrl || '';
    updateLightPollutionLabels();
  }

  function updateLightPollutionLabels() {
    const lp = state.layers.lightPollution;
    if (lp.customImage) {
      $('lp-level-label').textContent = `カスタム画像: ${lp.customName}`;
      $('lp-status-note').textContent = 'ユーザーが読み込んだ静的画像オーバーレイを表示しています。';
    } else if (lp.customTileUrl) {
      $('lp-level-label').textContent = 'カスタムXYZタイル';
      $('lp-status-note').textContent = 'ユーザー指定のタイルURLをレーダーマップ上に重ね表示します。';
    } else {
      $('lp-level-label').textContent = '参考表示（簡易スカイグロー）';
      $('lp-status-note').textContent = '外部タイルAPIへの無断直リンクは行っていません。「レイヤー」設定から任意の静的画像またはXYZタイルURLを指定できます。';
    }
  }

  // ==========================================================================
  // Sheets & Modals
  // ==========================================================================
  function toggleSheet(name) {
    if (state.activeSheet === name) {
      closeSheets();
    } else {
      openSheet(name);
    }
  }

  function openSheet(name) {
    closeSheets(false);
    state.activeSheet = name;
    const sheet = $(`sheet-${name}`);
    if (!sheet) return;
    sheet.classList.add('open');
    sheet.setAttribute('aria-hidden', 'false');
    $('sheet-backdrop').classList.add('open');

    $('top-bar-toggle').setAttribute('aria-expanded', String(name === 'weather'));
    $('dock-layers').classList.toggle('active', name === 'layers');
    $('dock-layers').setAttribute('aria-expanded', String(name === 'layers'));
    $('dock-search').classList.toggle('active', name === 'search');
    $('dock-search').setAttribute('aria-expanded', String(name === 'search'));

    if (name === 'weather') {
      requestAnimationFrame(() => renderRadarPanel());
    }
  }

  function closeSheets(clearBackdrop = true) {
    state.activeSheet = null;
    ['weather', 'layers', 'search'].forEach((n) => {
      const s = $(`sheet-${n}`);
      if (s) {
        s.classList.remove('open');
        s.setAttribute('aria-hidden', 'true');
      }
    });
    if (clearBackdrop) $('sheet-backdrop').classList.remove('open');
    $('top-bar-toggle').setAttribute('aria-expanded', 'false');
    $('dock-layers').classList.remove('active');
    $('dock-layers').setAttribute('aria-expanded', 'false');
    $('dock-search').classList.remove('active');
    $('dock-search').setAttribute('aria-expanded', 'false');
  }

  // ==========================================================================
  // Modes: Red Mode, Tracking, AR Camera, Wake Lock
  // ==========================================================================
  function applyRedMode(enabled, notify = true) {
    state.redMode = Boolean(enabled);
    document.body.classList.toggle('red-mode', state.redMode);
    $('dock-red').classList.toggle('active', state.redMode);
    $('dock-red').setAttribute('aria-pressed', String(state.redMode));
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) themeMeta.setAttribute('content', '#000000');
    savePrefs();
    updateTopBarMoonAndSun();
    if (state.activeSheet === 'weather') renderRadarPanel();
    if (notify) {
      showToast(state.redMode ? '赤色表示モードON（暗順応保護）' : '通常ダークテーマに戻しました。', 1800);
    }
  }

  async function setTracking(enabled, userInitiated) {
    if (!enabled) {
      state.trackingActive = false;
      if (orientationCtrl) orientationCtrl.stop();
      $('dock-track').classList.remove('active');
      $('dock-track').setAttribute('aria-pressed', 'false');
      $('dock-track-label').textContent = '追尾';
      return;
    }

    if (!orientationCtrl) return;
    const ok = await orientationCtrl.start();
    if (ok) {
      state.trackingActive = true;
      $('dock-track').classList.add('active');
      $('dock-track').setAttribute('aria-pressed', 'true');
      $('dock-track-label').textContent = '追尾中';
    } else if (userInitiated) {
      state.trackingActive = false;
    }
  }

  async function toggleARMode(enable) {
    const toggle = $('toggle-ar');
    const pill = $('btn-hud-ar');
    const desc = $('ar-desc');

    if (!enable) {
      state.arMode = false;
      document.body.classList.remove('ar-active');
      if (state.arStream) {
        state.arStream.getTracks().forEach((t) => t.stop());
        state.arStream = null;
      }
      $('ar-video').srcObject = null;
      toggle.checked = false;
      pill.style.borderColor = '';
      pill.style.color = '';
      return;
    }

    if (!StarSensors.isSecure) {
      toggle.checked = false;
      desc.textContent = 'HTTPS環境ではないためARカメラは利用できません。';
      showToast('ARカメラはHTTPS環境でのみ動作します。');
      return;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toggle.checked = false;
      desc.textContent = 'お使いのブラウザはカメラAPIに対応していません。';
      showToast('このブラウザはARカメラに非対応です。');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      state.arStream = stream;
      const video = $('ar-video');
      video.srcObject = stream;
      await video.play().catch(() => {});
      state.arMode = true;
      document.body.classList.add('ar-active');
      toggle.checked = true;
      pill.style.borderColor = 'var(--accent)';
      pill.style.color = 'var(--accent)';
      desc.textContent = '背面カメラ稼働中（星空オーバーレイ表示）';
      showToast('ARカメラ背景をONにしました。', 2000);
    } catch (_err) {
      state.arMode = false;
      toggle.checked = false;
      desc.textContent = 'カメラ権限が拒否されたか、利用できません。';
      showToast('カメラ権限が許可されませんでした。通常の星空マップで動作します。', 3800);
    }
  }

  function initWakeLockSupport() {
    const row = $('wakelock-row');
    if (!('wakeLock' in navigator)) {
      // Silently skip on unsupported browsers per specification
      if (row) row.style.display = 'none';
      return;
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.wakeLockEnabled) {
        acquireWakeLock();
      }
    });
  }

  async function acquireWakeLock() {
    if (!('wakeLock' in navigator) || !StarSensors.isSecure) return false;
    try {
      state.wakeLockSentinel = await navigator.wakeLock.request('screen');
      state.wakeLockSentinel.addEventListener('release', () => {
        if (!state.wakeLockEnabled) return;
        $('wakelock-desc').textContent = 'スリープ防止：復帰待機中';
      });
      $('wakelock-desc').textContent = 'スリープ防止：有効（画面消灯を抑制）';
      return true;
    } catch (_e) {
      return false;
    }
  }

  async function toggleWakeLock(enable) {
    const toggle = $('toggle-wakelock');
    if (!('wakeLock' in navigator)) {
      toggle.checked = false;
      return;
    }
    state.wakeLockEnabled = enable;
    if (enable) {
      const ok = await acquireWakeLock();
      if (!ok) {
        state.wakeLockEnabled = false;
        toggle.checked = false;
        $('wakelock-desc').textContent = 'HTTPS環境またはブラウザ制約により利用できません';
      } else {
        showToast('画面スリープ防止をONにしました。', 1800);
      }
    } else {
      if (state.wakeLockSentinel) {
        await state.wakeLockSentinel.release().catch(() => {});
        state.wakeLockSentinel = null;
      }
      $('wakelock-desc').textContent = 'Screen Wake Lock API（観測中の消灯防止）';
    }
  }

  // ==========================================================================
  // Location
  // ==========================================================================
  function setLocation(name, lat, lon, source = 'manual') {
    state.location = { name, lat: Number(lat.toFixed(4)), lon: Number(lon.toFixed(4)), source };
    $('input-lat').value = String(state.location.lat);
    $('input-lon').value = String(state.location.lon);
    $('loc-status-text').textContent = `${name} (${state.location.lat}, ${state.location.lon})`;
    savePrefs();
    recomputeSky(true);
    refreshWeatherAndRadar();
    showToast(`観測地点を「${name}」に設定しました。`, 2200);
  }

  async function tryAutoGPSOnStart() {
    try {
      const loc = await StarSensors.requestGeolocation(6000);
      setLocation('現在地(GPS)', loc.lat, loc.lon, 'gps');
    } catch (_err) {
      // Quietly keep default location on initial auto-attempt
    }
  }

  async function handleGPSButton() {
    $('loc-status-text').textContent = 'GPS取得中…';
    try {
      const loc = await StarSensors.requestGeolocation(9000);
      setLocation('現在地(GPS)', loc.lat, loc.lon, 'gps');
    } catch (err) {
      $('loc-status-text').textContent = '取得不可 — 手動選択モード';
      showToast(err.message, 4200);
    }
  }

  // ==========================================================================
  // Weather & RainViewer
  // ==========================================================================
  function hydrateCachedWeather() {
    const cachedWx = StarWeather.getCachedOpenMeteo();
    if (cachedWx && cachedWx.data) {
      state.weather = { status: 'cached', data: cachedWx.data, fetchedAt: cachedWx.fetchedAt, reason: 'キャッシュ表示' };
      renderWeatherUI();
    }
    const cachedRv = StarWeather.getCachedRainViewer();
    if (cachedRv && Array.isArray(cachedRv.frames) && cachedRv.frames.length > 0) {
      state.radar.status = 'cached';
      state.radar.host = cachedRv.host;
      state.radar.frames = cachedRv.frames;
      state.radar.fetchedAt = cachedRv.fetchedAt;
      state.radar.frameIdx = Math.max(0, cachedRv.frames.length - 1);
      syncRadarSliderUI();
    }
  }

  async function refreshWeatherAndRadar() {
    const [wxRes, rvRes] = await Promise.all([
      StarWeather.fetchOpenMeteo(state.location.lat, state.location.lon),
      StarWeather.fetchRainViewerMeta(),
    ]);

    state.weather = wxRes;
    renderWeatherUI();

    state.radar.status = rvRes.status;
    state.radar.host = rvRes.host;
    state.radar.frames = rvRes.frames || [];
    state.radar.fetchedAt = rvRes.fetchedAt;
    state.radar.reason = rvRes.reason;
    state.radar.frameIdx = Math.max(0, state.radar.frames.length - 1);
    syncRadarSliderUI();
    if (state.activeSheet === 'weather') renderRadarPanel();
  }

  function renderWeatherUI() {
    const { status, data, fetchedAt, reason } = state.weather;
    if (!data) {
      $('top-cloud').textContent = '取得不可';
      $('top-wind').innerHTML = '--<small>m/s</small>';
      $('wx-cloud').textContent = '--%';
      $('wx-wind').textContent = '--';
      $('wx-precip').textContent = '--';
      $('wx-temp').textContent = '--';
      $('weather-status-text').textContent = reason || '取得不可';
      $('cloud-sparkline').innerHTML = '';
      return;
    }

    const cloudStr = data.cloudCover !== null ? `${data.cloudCover}%` : '--%';
    const windStr = data.windSpeed !== null ? `${data.windSpeed}` : '--';
    $('top-cloud').textContent = cloudStr;
    $('top-wind').innerHTML = `${windStr}<small>m/s</small>`;

    $('wx-cloud').textContent = cloudStr;
    $('wx-wind').textContent = data.windSpeed !== null ? `${data.windSpeed} m/s` : '--';
    $('wx-precip').textContent = data.precipitation !== null ? `${data.precipitation} mm` : '--';
    $('wx-temp').textContent = data.temperature !== null ? `${data.temperature}°C` : '--';

    const tStr = StarWeather.formatFetchedAt(fetchedAt);
    if (status === 'ok') {
      $('weather-status-text').textContent = `最新取得 ${tStr}`;
    } else if (status === 'cached') {
      $('weather-status-text').textContent = `キャッシュ (${tStr})`;
    } else {
      $('weather-status-text').textContent = reason || '取得不可';
    }

    // 12h cloud cover sparkline
    const spark = $('cloud-sparkline');
    spark.innerHTML = '';
    if (Array.isArray(data.hourly) && data.hourly.length > 0) {
      data.hourly.slice(0, 12).forEach((h, idx) => {
        const col = document.createElement('div');
        col.className = 'spark-col';
        const bar = document.createElement('div');
        bar.className = 'spark-bar';
        bar.style.height = `${Math.max(6, Math.round(h.cloudCover * 0.30))}px`;
        bar.title = `${h.label} 雲量 ${h.cloudCover}%`;
        const lbl = document.createElement('span');
        lbl.className = 'spark-lbl';
        lbl.textContent = idx % 3 === 0 ? h.label.slice(0, 2) : '';
        col.appendChild(bar);
        col.appendChild(lbl);
        spark.appendChild(col);
      });
    }
  }

  function updateTopBarMoonAndSun() {
    if (!state.snapshot) return;
    const moon = state.snapshot.moonInfo;
    const sunTimes = state.snapshot.sunTimes;

    if (moon) {
      $('top-moon-age').textContent = moon.ageDays.toFixed(1);
      $('wx-moon-age').textContent = moon.ageDays.toFixed(1);
      $('wx-moon-illum').textContent = `${Math.round(moon.illumination)}%`;
      $('moon-phase-name').textContent = moon.nameJa;
      renderMiniMoonSvg(moon.phaseDeg);
    }

    const sunsetStr = (state.weather.data && state.weather.data.sunset) || AstroCalc.formatTimeHM(sunTimes.sunset);
    const sunriseStr = (state.weather.data && state.weather.data.sunrise) || AstroCalc.formatTimeHM(sunTimes.sunrise);
    $('wx-sunset').textContent = sunsetStr;
    $('wx-sunrise').textContent = sunriseStr;

    const hour = new Date().getHours();
    if (hour >= 12) {
      $('top-sun-label').textContent = '日の入';
      $('top-sun').textContent = sunsetStr;
    } else {
      $('top-sun-label').textContent = '日の出';
      $('top-sun').textContent = sunriseStr;
    }
  }

  function renderMiniMoonSvg(phaseDeg) {
    const svg = $('top-moon-svg');
    if (!svg) return;
    const red = state.redMode;
    const dark = red ? '#240000' : '#1b2435';
    const lit = red ? '#cc0000' : '#f1f5f9';
    const stroke = red ? '#770000' : 'rgba(200,220,255,0.45)';
    const cx = 12, cy = 12, r = 9;
    const p = ((phaseDeg % 360) + 360) % 360;
    const waxing = p <= 180;
    const rx = Math.abs(Math.cos(p * Math.PI / 180)) * r;
    const sweepTerm = p < 90 || p > 270 ? (waxing ? 0 : 1) : (waxing ? 1 : 0);
    const d = `M ${cx} ${cy - r} A ${r} ${r} 0 0 ${waxing ? 1 : 0} ${cx} ${cy + r} A ${rx.toFixed(2)} ${r} 0 0 ${sweepTerm} ${cx} ${cy - r} Z`;
    svg.innerHTML = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${dark}" stroke="${stroke}" stroke-width="1"/><path d="${d}" fill="${lit}"/>`;
  }

  function syncRadarSliderUI() {
    const slider = $('radar-slider');
    const max = Math.max(0, state.radar.frames.length - 1);
    slider.max = String(max);
    slider.value = String(Math.min(state.radar.frameIdx, max));
    const frame = state.radar.frames[state.radar.frameIdx];
    $('radar-time-label').textContent = frame ? AstroCalc.formatTimeHM(new Date(frame.time * 1000)) : '--:--';
  }

  function renderRadarPanel() {
    if (!radarView) return;
    syncRadarSliderUI();
    const overlay = $('radar-status-overlay');
    const frame = state.radar.frames[state.radar.frameIdx];

    const res = radarView.render({
      lat: state.location.lat,
      lon: state.location.lon,
      host: state.radar.host,
      frame,
      opacity: state.layers.radar.opacity,
      redMode: state.redMode,
      customLpTileUrl: state.layers.lightPollution.enabled ? state.layers.lightPollution.customTileUrl : '',
      customLpOpacity: state.layers.lightPollution.opacity,
      customLpImg: state.layers.lightPollution.enabled ? state.layers.lightPollution.customImage : null,
    });

    if (state.radar.frames.length === 0) {
      overlay.hidden = false;
      overlay.textContent = state.radar.reason || '雨雲レーダー取得不可（オフラインまたはCORS制限）';
    } else if (res && res.loadedTiles === 0 && res.errorTiles > 0) {
      overlay.hidden = false;
      overlay.textContent = 'レーダータイルの取得に失敗しました（CORS/通信制限）';
    } else {
      overlay.hidden = true;
    }

    const fetchedTxt = state.radar.fetchedAt ? `最終取得 ${StarWeather.formatFetchedAt(state.radar.fetchedAt)}` : '';
    const statusTxt = state.radar.status === 'cached' ? `キャッシュ・${fetchedTxt}` : fetchedTxt;
    $('radar-note').textContent = `Universal Blue配色・過去2時間・最大ズーム7 ${statusTxt ? '／ ' + statusTxt : ''}`;
  }

  function stepRadarFrame(delta) {
    if (state.radar.frames.length === 0) return;
    stopRadarPlayback();
    const len = state.radar.frames.length;
    state.radar.frameIdx = (state.radar.frameIdx + delta + len) % len;
    renderRadarPanel();
  }

  function toggleRadarPlayback() {
    if (state.radar.playing) {
      stopRadarPlayback();
      return;
    }
    if (state.radar.frames.length <= 1) return;
    state.radar.playing = true;
    $('btn-radar-play').textContent = '停止';
    state.radar.timer = setInterval(() => {
      state.radar.frameIdx = (state.radar.frameIdx + 1) % state.radar.frames.length;
      renderRadarPanel();
    }, 680);
  }

  function stopRadarPlayback() {
    state.radar.playing = false;
    $('btn-radar-play').textContent = '再生';
    if (state.radar.timer) {
      clearInterval(state.radar.timer);
      state.radar.timer = null;
    }
  }

  // ==========================================================================
  // Celestial Search & Directional Navigation
  // ==========================================================================
  const CATEGORY_LABELS = {
    planet: '惑星・太陽系',
    dso: '星雲・銀河',
    constellation: '星座',
    star: '恒星',
  };

  function renderSearchList() {
    const listEl = $('search-list');
    if (!state.snapshot || !listEl) return;

    const q = state.searchQuery;
    const items = state.snapshot.allSearchable.filter((obj) => {
      if (state.aboveHorizonOnly && obj.alt <= 0) return false;
      if (state.searchCategory !== 'all' && obj.category !== state.searchCategory) return false;
      if (q) {
        const hay = `${obj.nameJa} ${obj.nameEn || ''} ${obj.id} ${obj.con || ''} ${obj.dsoType || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    // Sort: priority visible bright objects / planets first, then altitude descending
    items.sort((a, b) => {
      if ((a.alt > 0) !== (b.alt > 0)) return b.alt - a.alt;
      if (state.searchCategory === 'all' && !q) {
        const rank = { planet: 0, dso: 1, constellation: 2, star: 3 };
        if (rank[a.category] !== rank[b.category]) return rank[a.category] - rank[b.category];
      }
      return b.alt - a.alt;
    });

    $('search-count-label').textContent = `${items.length}件ヒット${state.aboveHorizonOnly ? '（地平線より上）' : '（全天）'}`;

    if (items.length === 0) {
      listEl.innerHTML = '<div class="empty-state">条件に合う天体が見つかりません。<br>「地平線より上のみ」のチェックを外すと沈んでいる天体も検索できます。</div>';
      return;
    }

    const frag = document.createDocumentFragment();
    for (const obj of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `obj-row${obj.id === state.targetId ? ' selected' : ''}`;

      const magTxt = typeof obj.mag === 'number' ? `${obj.mag.toFixed(1)}等` : '';
      const subParts = [obj.nameEn || ''];
      if (obj.dsoType) subParts.push(obj.dsoType);
      if (magTxt) subParts.push(magTxt);

      const altCls = obj.alt > 0 ? 'alt-pos' : 'alt-neg';
      btn.innerHTML = `
        <div class="obj-row-left">
          <div class="obj-name">
            <span>${escapeHtml(obj.nameJa)}</span>
            <span class="obj-cat-tag">${CATEGORY_LABELS[obj.category] || ''}</span>
          </div>
          <div class="obj-sub">${escapeHtml(subParts.filter(Boolean).join(' · '))}</div>
        </div>
        <div class="obj-coords tabular">
          <div>${obj.dir} ${Math.round(obj.az)}°</div>
          <div class="${altCls}">高度 ${obj.alt >= 0 ? '+' : ''}${obj.alt.toFixed(1)}°</div>
        </div>
      `;
      btn.addEventListener('click', () => startNavigationTo(obj, true));
      frag.appendChild(btn);
    }
    listEl.innerHTML = '';
    listEl.appendChild(frag);
  }

  function startNavigationTo(obj, fromSearch = false) {
    state.targetId = obj.id;
    state.targetObject = obj;
    $('nav-banner').hidden = false;
    if (fromSearch) {
      closeSheets();
      if (!state.trackingActive && skyMap) {
        // Show direction gently; leave user in control of rotating/tracking
        skyMap.focusOn(obj.az, Math.max(-5, Math.min(85, obj.alt)), Math.min(skyMap.fovDeg, 70));
      }
      showToast(`「${obj.nameJa}」の方角ナビを開始しました。追尾ONで端末の向きに連動します。`, 3000);
    }
  }

  function clearNavigation() {
    state.targetId = null;
    state.targetObject = null;
    $('nav-banner').hidden = true;
  }

  function updateNavBanner(g) {
    if (!g || !g.target) return;
    const banner = $('nav-banner');
    banner.hidden = false;
    banner.classList.toggle('aligned', g.aligned);
    $('nav-target-name').textContent = g.target.nameJa;

    const tag = $('nav-status-tag');
    if (g.aligned) {
      tag.textContent = '正面捕捉 (±3°)';
    } else if (g.target.alt <= 0) {
      tag.textContent = '地平線下';
    } else {
      tag.textContent = `角度差 ${g.sepDeg.toFixed(1)}°`;
    }

    $('nav-target-pos').textContent = `${g.target.dir} ${Math.round(g.target.az)}° / 高度 ${g.target.alt >= 0 ? '+' : ''}${g.target.alt.toFixed(1)}°`;

    const lr = g.dAz >= 0 ? `右 ${Math.abs(g.dAz).toFixed(0)}°` : `左 ${Math.abs(g.dAz).toFixed(0)}°`;
    const ud = g.dAlt >= 0 ? `上 ${Math.abs(g.dAlt).toFixed(0)}°` : `下 ${Math.abs(g.dAlt).toFixed(0)}°`;
    $('nav-target-delta').textContent = g.aligned ? 'そのまま視野中央です' : `${lr}・${ud}`;
  }

  function updateCatalogStatsModal() {
    if (!state.catalog) return;
    const c = state.catalog.counts;
    $('modal-catalog-stats').textContent =
      `恒星 ${c.stars}件 / 主要星座 ${c.constellations}件 / メシエ等DSO ${c.dso}件 / 太陽系天体 ${c.solarSystem}件（合計 ${c.total}件）`;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[ch]));
  }

  document.addEventListener('DOMContentLoaded', init);
})();
