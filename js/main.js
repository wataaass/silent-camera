import { FILTERS, buildCssFilter } from './filters.js';
import {
  initDB,
  saveMediaItem,
  listMediaItems,
  clearAllMedia,
  downloadMediaItem,
  formatBytes,
  formatDuration,
} from './storage.js';
import { CameraController } from './camera.js';
import { captureSilentPhoto, VideoRecorderController, IMAGE_FORMAT_PRESETS } from './capture.js';
import { LevelController } from './level.js';
import { GalleryController } from './gallery.js';

const PREFS_KEY = 'quietcam_prefs_v1';

const isIOSDevice =
  typeof navigator !== 'undefined' &&
  (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

const DEFAULT_PREFS = {
  resolutionPreset: 'max', // 'max' | 'hd' | 'std'
  formatPreset: 'jpeg98', // 'jpeg98' | 'png' | 'jpeg90'
  mirrorFront: true,
  gridEnabled: false,
  levelEnabled: false,
  autoDownload: false,
  videoAudio: false,
  photoAspect: '4:3', // '4:3' | '16:9' | '1:1'
  timerSec: 0, // 0 | 3 | 10
  filterId: 'original',
};

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    return { ...DEFAULT_PREFS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

class QuietCamApp {
  constructor() {
    this.prefs = loadPrefs();
    this.mode = 'photo'; // 'video' | 'photo' | 'square' | 'burst'
    this.flashMode = 'off'; // 'off' | 'screen' | 'torch'
    this.visualEvOffset = 0;
    this.trayOpen = false;
    this.isCapturing = false;
    this.isBurstRunning = false;
    this.countdownActive = false;
    this._countdownCancel = null;
    this.deferredInstallPrompt = null;
    this._lastThumbUrl = null;
    this._reticleTimer = null;
    this._toastTimer = null;
    this._zoomDialHideTimer = null;

    this._cacheElements();
    this.camera = new CameraController(this.els.video);
    this.recorder = new VideoRecorderController();
    this.level = new LevelController({
      gridOverlayEl: this.els.gridOverlay,
      horizonOverlayEl: this.els.horizonOverlay,
      horizonLineEl: this.els.horizonLine,
    });
    this.gallery = new GalleryController({
      onLibraryChange: (items) => this._updateGalleryThumb(items),
      onToast: (msg) => this.showToast(msg),
    });
  }

  _cacheElements() {
    const $ = (id) => document.getElementById(id);
    this.els = {
      app: $('camera-app'),
      screenFlash: $('screen-flash-overlay'),
      shutterBlink: $('shutter-blink-overlay'),
      toast: $('toast-banner'),

      // Top bar
      flashBtn: $('flash-btn'),
      flashBadge: $('flash-badge-label'),
      silentPill: $('silent-status-pill'),
      chevronBtn: $('chevron-toggle-btn'),
      qualityBadgeBtn: $('quality-badge-btn'),
      settingsBtn: $('settings-btn'),
      recTimerPill: $('rec-timer-pill'),
      recTimerText: $('rec-timer-text'),

      // Viewfinder
      viewfinder: $('viewfinder'),
      video: $('camera-video'),
      gridOverlay: $('grid-overlay'),
      horizonOverlay: $('horizon-overlay'),
      horizonLine: $('horizon-line'),
      aeafBanner: $('aeaf-lock-banner'),
      focusReticle: $('focus-reticle'),
      focusSunTrack: $('focus-sun-track'),
      focusSunThumb: $('focus-sun-thumb'),
      focusEvLabel: $('focus-ev-label'),
      countdownOverlay: $('countdown-overlay'),
      countdownNumber: $('countdown-number'),

      // Permission overlay
      permOverlay: $('permission-overlay'),
      permTitle: $('permission-title'),
      permDesc: $('permission-desc'),
      retryCamBtn: $('retry-camera-btn'),
      demoCamBtn: $('demo-camera-btn'),

      // Zoom UI
      zoomArcDial: $('zoom-arc-dial'),
      zoomArcTicks: $('zoom-arc-ticks'),
      zoomArcValue: $('zoom-arc-value'),
      zoomPillRow: $('zoom-pill-row'),

      // Chevron tray
      chevronTray: $('chevron-tray'),
      trayFlashBtn: $('tray-flash-btn'),
      trayAspectBtn: $('tray-aspect-btn'),
      trayTimerBtn: $('tray-timer-btn'),
      trayGridBtn: $('tray-grid-btn'),
      trayLevelBtn: $('tray-level-btn'),
      trayMicBtn: $('tray-mic-btn'),
      trayEvSlider: $('tray-ev-slider'),
      trayEvValue: $('tray-ev-value'),
      trayEvReset: $('tray-ev-reset'),
      filterStrip: $('filter-strip'),

      // Bottom deck
      modeStrip: $('mode-strip'),
      galleryThumbBtn: $('gallery-thumb-btn'),
      galleryThumbImg: $('gallery-thumb-img'),
      galleryCountBadge: $('gallery-count-badge'),
      shutterBtn: $('shutter-btn'),
      shutterInner: $('shutter-inner'),
      burstCounter: $('burst-counter'),
      flipBtn: $('flip-camera-btn'),

      // Settings modal
      settingsModal: $('settings-modal'),
      settingsCloseBtn: $('settings-close-btn'),
      settingRes: $('setting-resolution'),
      settingFmt: $('setting-format'),
      settingMirror: $('setting-mirror-front'),
      settingGrid: $('setting-grid'),
      settingLevel: $('setting-level'),
      settingAutoDl: $('setting-auto-download'),
      settingVideoAudio: $('setting-video-audio'),
      settingLensRow: $('setting-lens-row'),
      settingLensSelect: $('setting-lens-select'),
      pwaInstallBtn: $('pwa-install-btn'),
      pwaGuideIos: $('pwa-guide-ios'),
      pwaGuideAndroid: $('pwa-guide-android'),
      storageInfo: $('settings-storage-info'),
      clearAllBtn: $('settings-clear-all-btn'),
      demoToggleBtn: $('settings-demo-toggle-btn'),
    };
  }

  async init() {
    await initDB();
    this._registerServiceWorker();
    this._buildFilterStrip();
    this._buildZoomArcTicks();
    this._syncSettingsUI();
    this._bindEvents();
    this._setupPwaInstallPrompt();

    // Restore grid / level states
    this.level.setGridEnabled(this.prefs.gridEnabled);
    if (this.prefs.levelEnabled) {
      this.level.setLevelEnabled(true, { fromUserGesture: false });
    }

    await this.gallery.refresh();
    this._applyMode('photo', { silent: true });
    this._applyPreviewVisuals();

    const params = new URLSearchParams(window.location.search);
    const forceDemo = params.get('demo') === '1';
    await this.launchCamera({ demo: forceDemo });
  }

  _registerServiceWorker() {
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {
          // ignore if served without HTTPS / unsupported context
        });
      });
    }
  }

  _setupPwaInstallPrompt() {
    if (isIOSDevice) {
      this.els.pwaGuideIos.hidden = false;
      this.els.pwaGuideAndroid.hidden = false;
    } else {
      this.els.pwaGuideIos.hidden = false;
      this.els.pwaGuideAndroid.hidden = false;
    }

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.deferredInstallPrompt = e;
      this.els.pwaInstallBtn.hidden = false;
    });

    window.addEventListener('appinstalled', () => {
      this.deferredInstallPrompt = null;
      this.els.pwaInstallBtn.hidden = true;
      this.showToast('ホーム画面にインストールされました');
    });

    this.els.pwaInstallBtn.addEventListener('click', async () => {
      if (!this.deferredInstallPrompt) return;
      this.deferredInstallPrompt.prompt();
      const { outcome } = await this.deferredInstallPrompt.userChoice;
      if (outcome === 'accepted') {
        this.els.pwaInstallBtn.hidden = true;
      }
      this.deferredInstallPrompt = null;
    });
  }

  async launchCamera({ demo = false } = {}) {
    this.els.permOverlay.classList.remove('is-open');
    try {
      const info = await this.camera.startCamera({
        facingMode: this.camera.facingMode,
        resolutionPreset: this.prefs.resolutionPreset,
        demo,
      });

      this._updateLensSelector(info.rearCameras);
      this._updateSilentPill(info.isDemoMode);
      this._updateFlashUI();
      this._applyPreviewVisuals();
      this._updateFilterPreviews();

      if (info.isDemoMode) {
        this.els.demoToggleBtn.textContent = '実機カメラに切替';
      } else {
        this.els.demoToggleBtn.textContent = 'デモカメラを起動';
      }
    } catch (err) {
      this._showPermissionOverlay(err);
    }
  }

  _showPermissionOverlay(err) {
    const name = err?.name || '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      this.els.permTitle.textContent = 'カメラへのアクセスが必要です';
      this.els.permDesc.textContent =
        '端末の設定またはブラウザのURLバーからカメラ権限を許可してください。権限がない環境でもデモカメラで全機能を試せます。';
    } else if (err?.code === 'UNSUPPORTED' || !window.isSecureContext) {
      this.els.permTitle.textContent = 'HTTPS接続が必要です';
      this.els.permDesc.textContent =
        'カメラ機能はHTTPSまたはlocalhost環境でのみ利用できます。下のデモカメラでは無音撮影やギャラリー保存を試せます。';
    } else {
      this.els.permTitle.textContent = 'カメラを検出できませんでした';
      this.els.permDesc.textContent =
        '利用可能なカメラが見つからないか他のアプリが使用中です。デモカメラで撮影体験をお試しいただけます。';
    }
    this.els.permOverlay.classList.add('is-open');
  }

  _updateSilentPill(isDemo) {
    this.els.silentPill.textContent = isDemo ? '無音 · DEMO' : '無音 · SILENT';
    this.els.silentPill.classList.toggle('is-demo', isDemo);
  }

  _updateLensSelector(rearCameras) {
    if (!rearCameras || rearCameras.length <= 1 || this.camera.facingMode !== 'environment') {
      this.els.settingLensRow.hidden = true;
      return;
    }
    this.els.settingLensRow.hidden = false;
    this.els.settingLensSelect.innerHTML = '<option value="">標準（自動選択）</option>';
    rearCameras.forEach((cam, idx) => {
      const opt = document.createElement('option');
      opt.value = cam.deviceId;
      opt.textContent = cam.label || `背面レンズ ${idx + 1}`;
      if (this.camera.preferredDeviceId === cam.deviceId) {
        opt.selected = true;
      }
      this.els.settingLensSelect.appendChild(opt);
    });
  }

  _buildFilterStrip() {
    this.els.filterStrip.innerHTML = '';
    FILTERS.forEach((filter) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'filter-chip';
      btn.dataset.filter = filter.id;
      btn.id = `filter-chip-${filter.id}`;

      const swatch = document.createElement('span');
      swatch.className = 'filter-chip-preview';
      swatch.style.filter = filter.css || 'none';

      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 64;
      swatch.appendChild(canvas);

      const label = document.createElement('span');
      label.className = 'filter-chip-label';
      label.textContent = filter.name;

      btn.appendChild(swatch);
      btn.appendChild(label);

      btn.addEventListener('click', () => {
        this.prefs.filterId = filter.id;
        savePrefs(this.prefs);
        this._syncFilterChips();
        this._applyPreviewVisuals();
      });

      this.els.filterStrip.appendChild(btn);
    });
    this._syncFilterChips();
  }

  _syncFilterChips() {
    this.els.filterStrip.querySelectorAll('.filter-chip').forEach((el) => {
      el.classList.toggle('is-active', el.dataset.filter === this.prefs.filterId);
    });
  }

  _updateFilterPreviews() {
    if (!this.els.video || this.els.video.readyState < 2) return;
    const vw = this.els.video.videoWidth || 320;
    const vh = this.els.video.videoHeight || 320;
    const side = Math.min(vw, vh);
    const sx = (vw - side) / 2;
    const sy = (vh - side) / 2;

    this.els.filterStrip.querySelectorAll('canvas').forEach((canvas) => {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(this.els.video, sx, sy, side, side, 0, 0, canvas.width, canvas.height);
    });
  }

  _buildZoomArcTicks() {
    this.els.zoomArcTicks.innerHTML = '';
    // 1.0x to 8.0x with subtle major/minor ticks
    const totalTicks = 36;
    for (let i = 0; i <= totalTicks; i++) {
      const tick = document.createElement('span');
      tick.className = i % 5 === 0 ? 'zoom-tick is-major' : 'zoom-tick';
      this.els.zoomArcTicks.appendChild(tick);
    }
  }

  _bindEvents() {
    // Top bar controls
    this.els.flashBtn.addEventListener('click', () => this._cycleFlashMode());
    this.els.chevronBtn.addEventListener('click', () => this.toggleTray());
    this.els.qualityBadgeBtn.addEventListener('click', () => this._cycleQualityBadge());
    this.els.settingsBtn.addEventListener('click', () => this.openSettings());

    // Permission overlay
    this.els.retryCamBtn.addEventListener('click', () => this.launchCamera({ demo: false }));
    this.els.demoCamBtn.addEventListener('click', () => this.launchCamera({ demo: true }));

    // Tray quick buttons
    this.els.trayFlashBtn.addEventListener('click', () => this._cycleFlashMode());
    this.els.trayAspectBtn.addEventListener('click', () => this._cycleAspectRatio());
    this.els.trayTimerBtn.addEventListener('click', () => this._cycleTimer());
    this.els.trayGridBtn.addEventListener('click', () => this._toggleGrid());
    this.els.trayLevelBtn.addEventListener('click', () => this._toggleLevel());
    this.els.trayMicBtn.addEventListener('click', () => this._toggleVideoAudio());

    this.els.trayEvSlider.addEventListener('input', async (e) => {
      await this._setExposure(parseFloat(e.target.value));
    });
    this.els.trayEvReset.addEventListener('click', async () => {
      await this._setExposure(0);
    });

    // Zoom pill buttons + drag dial
    this._bindZoomInteractions();

    // Viewfinder gestures (tap to focus, vertical EV drag, long press AE/AF lock, pinch zoom, mode swipe)
    this._bindViewfinderGestures();

    // Mode strip buttons
    this.els.modeStrip.querySelectorAll('.mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (this.recorder.isRecording()) return;
        this._applyMode(btn.dataset.mode);
      });
    });

    // Shutter button (supports tap & burst hold)
    this._bindShutterButton();

    // Flip camera
    this.els.flipBtn.addEventListener('click', () => this._flipCamera());

    // Gallery button
    this.els.galleryThumbBtn.addEventListener('click', () => {
      this.gallery.open();
    });

    // Settings modal
    this.els.settingsCloseBtn.addEventListener('click', () => this.closeSettings());
    this.els.settingsModal.addEventListener('click', (e) => {
      if (e.target === this.els.settingsModal) this.closeSettings();
    });

    this.els.settingRes.addEventListener('change', async (e) => {
      this.prefs.resolutionPreset = e.target.value;
      savePrefs(this.prefs);
      this._updateQualityBadge();
      await this.launchCamera({ demo: this.camera.isDemoMode });
    });

    this.els.settingFmt.addEventListener('change', (e) => {
      this.prefs.formatPreset = e.target.value;
      savePrefs(this.prefs);
      this._updateQualityBadge();
    });

    this.els.settingMirror.addEventListener('change', (e) => {
      this.prefs.mirrorFront = e.target.checked;
      savePrefs(this.prefs);
      this._applyPreviewVisuals();
    });

    this.els.settingGrid.addEventListener('change', (e) => {
      this.prefs.gridEnabled = e.target.checked;
      savePrefs(this.prefs);
      this.level.setGridEnabled(this.prefs.gridEnabled);
      this._syncTrayButtons();
    });

    this.els.settingLevel.addEventListener('change', async (e) => {
      const ok = await this.level.setLevelEnabled(e.target.checked, { fromUserGesture: true });
      this.prefs.levelEnabled = ok && e.target.checked;
      e.target.checked = this.prefs.levelEnabled;
      savePrefs(this.prefs);
      this._syncTrayButtons();
    });

    this.els.settingAutoDl.addEventListener('change', (e) => {
      this.prefs.autoDownload = e.target.checked;
      savePrefs(this.prefs);
    });

    this.els.settingVideoAudio.addEventListener('change', (e) => {
      this.prefs.videoAudio = e.target.checked;
      savePrefs(this.prefs);
      this._syncTrayButtons();
    });

    this.els.settingLensSelect.addEventListener('change', async (e) => {
      this.camera.preferredDeviceId = e.target.value;
      await this.launchCamera({ demo: false });
    });

    this.els.clearAllBtn.addEventListener('click', async () => {
      await clearAllMedia();
      await this.gallery.refresh();
      await this._refreshSettingsStorage();
      this.showToast('アプリ内ライブラリをすべて削除しました');
    });

    this.els.demoToggleBtn.addEventListener('click', async () => {
      const nextDemo = !this.camera.isDemoMode;
      this.closeSettings();
      await this.launchCamera({ demo: nextDemo });
    });

    // Keyboard shortcuts
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (this.gallery.isOpen()) {
          if (this.gallery.activeIndex >= 0) this.gallery.closeLightbox();
          else this.gallery.close();
        } else if (this.els.settingsModal.classList.contains('is-open')) {
          this.closeSettings();
        } else if (this.trayOpen) {
          this.toggleTray(false);
        }
        return;
      }

      if (
        (e.code === 'Space' || e.code === 'Enter') &&
        !this.gallery.isOpen() &&
        !this.els.settingsModal.classList.contains('is-open') &&
        document.activeElement?.tagName !== 'SELECT' &&
        document.activeElement?.tagName !== 'INPUT'
      ) {
        if (e.target === document.body) {
          e.preventDefault();
          this._triggerPrimaryShutter();
        }
      }
    });
  }

  _bindZoomInteractions() {
    this.els.zoomPillRow.querySelectorAll('.zoom-pill').forEach((pill) => {
      pill.addEventListener('click', async () => {
        const target = parseFloat(pill.dataset.zoom);
        await this._setZoom(target);
      });
    });

    // Drag horizontally across zoom pills to open Apple curved zoom dial ruler
    let dragStartX = 0;
    let dragStartZoom = 1.0;
    let draggingDial = false;

    this.els.zoomPillRow.addEventListener('pointerdown', (e) => {
      dragStartX = e.clientX;
      dragStartZoom = this.camera.zoom;
      draggingDial = false;

      const onMove = async (ev) => {
        const dx = ev.clientX - dragStartX;
        if (!draggingDial && Math.abs(dx) > 10) {
          draggingDial = true;
          try {
            this.els.zoomPillRow.setPointerCapture?.(e.pointerId);
          } catch {
            // ignore synthetic pointer capture errors
          }
        }
        if (draggingDial) {
          this._showZoomArcDial();
          // Dragging left increases zoom, dragging right decreases (Apple dial feel)
          const nextZoom = Math.max(1.0, Math.min(8.0, dragStartZoom - dx * 0.025));
          await this._setZoom(nextZoom);
        }
      };

      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (draggingDial) {
          try {
            if (this.els.zoomPillRow.hasPointerCapture?.(e.pointerId)) {
              this.els.zoomPillRow.releasePointerCapture(e.pointerId);
            }
          } catch {
            // ignore
          }
          this._scheduleHideZoomArcDial();
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
  }

  _showZoomArcDial() {
    if (this._zoomDialHideTimer) {
      clearTimeout(this._zoomDialHideTimer);
      this._zoomDialHideTimer = null;
    }
    this.els.zoomArcDial.classList.add('is-visible');
  }

  _scheduleHideZoomArcDial() {
    if (this._zoomDialHideTimer) clearTimeout(this._zoomDialHideTimer);
    this._zoomDialHideTimer = setTimeout(() => {
      this.els.zoomArcDial.classList.remove('is-visible');
    }, 1100);
  }

  async _setZoom(targetZoom) {
    const res = await this.camera.setZoom(targetZoom);
    this._applyPreviewVisuals();
    this._updateZoomUI(res.zoom);
    if (this.recorder.isRecording()) {
      this.recorder.updateLiveParams({ digitalZoom: res.digitalZoom });
    }
  }

  _updateZoomUI(zoom) {
    const rounded = Math.round(zoom * 10) / 10;
    this.els.zoomArcValue.textContent = `${rounded.toFixed(1)}×`;

    const progress = (zoom - 1.0) / 7.0; // 0..1 across 1x..8x
    const shiftPx = (0.5 - progress) * 160;
    this.els.zoomArcTicks.style.transform = `translateX(${shiftPx.toFixed(1)}px)`;

    const pills = Array.from(this.els.zoomPillRow.querySelectorAll('.zoom-pill'));
    const presets = [1, 2, 3];
    let matchedIdx = 0;
    let minDiff = Infinity;
    presets.forEach((p, idx) => {
      const diff = Math.abs(zoom - p);
      if (diff < minDiff) {
        minDiff = diff;
        matchedIdx = idx;
      }
    });

    pills.forEach((pill, idx) => {
      const base = presets[idx];
      const active = idx === matchedIdx;
      pill.classList.toggle('is-active', active);
      if (active) {
        pill.textContent =
          Math.abs(rounded - Math.round(rounded)) < 0.05
            ? `${Math.round(rounded)}×`
            : `${rounded.toFixed(1)}×`;
      } else {
        pill.textContent = `${base}`;
      }
    });
  }

  _bindViewfinderGestures() {
    const vf = this.els.viewfinder;
    let activePointers = new Map();
    let pinchStartDist = 0;
    let pinchStartZoom = 1.0;

    let tapStartX = 0;
    let tapStartY = 0;
    let tapStartTime = 0;
    let longPressTimer = null;
    let evDragMode = false;
    let evDragStartY = 0;
    let evStartVal = 0;
    let movedSignificantly = false;

    const getDistance = (p1, p2) => Math.hypot(p2.clientX - p1.clientX, p2.clientY - p1.clientY);

    vf.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.zoom-pill-row, .zoom-arc-dial, .permission-overlay')) return;
      activePointers.set(e.pointerId, e);

      if (activePointers.size === 2) {
        clearTimeout(longPressTimer);
        const pts = Array.from(activePointers.values());
        pinchStartDist = getDistance(pts[0], pts[1]);
        pinchStartZoom = this.camera.zoom;
        this._showZoomArcDial();
        return;
      }

      if (activePointers.size === 1) {
        tapStartX = e.clientX;
        tapStartY = e.clientY;
        tapStartTime = Date.now();
        movedSignificantly = false;
        evDragMode = false;
        evDragStartY = e.clientY;
        evStartVal = this.camera.evOffset;

        longPressTimer = setTimeout(async () => {
          if (!movedSignificantly && activePointers.size === 1) {
            const nextLock = !this.camera.aeAfLocked;
            await this.camera.setAeAfLock(nextLock);
            this._placeFocusReticle(tapStartX, tapStartY, { locked: nextLock });
            this.els.aeafBanner.classList.toggle('is-visible', nextLock);
            try {
              navigator.vibrate?.(12);
            } catch {
              // ignore
            }
          }
        }, 550);
      }
    });

    vf.addEventListener('pointermove', async (e) => {
      if (!activePointers.has(e.pointerId)) return;
      activePointers.set(e.pointerId, e);

      if (activePointers.size === 2 && pinchStartDist > 0) {
        const pts = Array.from(activePointers.values());
        const dist = getDistance(pts[0], pts[1]);
        const nextZoom = Math.max(1.0, Math.min(8.0, pinchStartZoom * (dist / pinchStartDist)));
        await this._setZoom(nextZoom);
        return;
      }

      if (activePointers.size === 1) {
        const dx = e.clientX - tapStartX;
        const dy = e.clientY - tapStartY;
        if (Math.hypot(dx, dy) > 12) {
          movedSignificantly = true;
          clearTimeout(longPressTimer);
        }

        // If reticle is already visible and vertical drag occurs, smoothly adjust Apple Sun EV slider!
        if (
          this.els.focusReticle.classList.contains('is-visible') &&
          Math.abs(dy) > 14 &&
          Math.abs(dy) > Math.abs(dx) * 1.3
        ) {
          evDragMode = true;
          const deltaEv = (evDragStartY - e.clientY) / 90;
          await this._setExposure(evStartVal + deltaEv);
          this._keepReticleAlive();
        }
      }
    });

    const endPointer = async (e) => {
      clearTimeout(longPressTimer);
      const wasTwoFingers = activePointers.size === 2;
      activePointers.delete(e.pointerId);

      if (wasTwoFingers && activePointers.size < 2) {
        pinchStartDist = 0;
        this._scheduleHideZoomArcDial();
        return;
      }

      if (activePointers.size === 0 && !evDragMode && !movedSignificantly && Date.now() - tapStartTime < 500) {
        // Horizontal swipe check was small, so this is a clean tap-to-focus
        const rect = vf.getBoundingClientRect();
        const normX = (e.clientX - rect.left) / rect.width;
        const normY = (e.clientY - rect.top) / rect.height;
        if (this.camera.aeAfLocked) {
          await this.camera.setAeAfLock(false);
          this.els.aeafBanner.classList.remove('is-visible');
        }
        await this.camera.setFocusPoint(normX, normY);
        this._placeFocusReticle(e.clientX, e.clientY, { locked: false });
      } else if (movedSignificantly && !evDragMode && activePointers.size === 0) {
        const dx = e.clientX - tapStartX;
        const dy = e.clientY - tapStartY;
        if (Math.abs(dx) > 65 && Math.abs(dx) > Math.abs(dy) * 1.5 && !this.recorder.isRecording()) {
          const modes = ['video', 'photo', 'square', 'burst'];
          const curIdx = modes.indexOf(this.mode);
          const nextIdx = dx < 0 ? Math.min(modes.length - 1, curIdx + 1) : Math.max(0, curIdx - 1);
          if (nextIdx !== curIdx) this._applyMode(modes[nextIdx]);
        }
      }
    };

    vf.addEventListener('pointerup', endPointer);
    vf.addEventListener('pointercancel', endPointer);
  }

  _placeFocusReticle(clientX, clientY, { locked = false } = {}) {
    const rect = this.els.viewfinder.getBoundingClientRect();
    const x = Math.max(44, Math.min(rect.width - 44, clientX - rect.left));
    const y = Math.max(44, Math.min(rect.height - 44, clientY - rect.top));

    this.els.focusReticle.style.left = `${x}px`;
    this.els.focusReticle.style.top = `${y}px`;
    this.els.focusReticle.classList.remove('is-visible', 'is-pulse');
    void this.els.focusReticle.offsetWidth; // trigger animation restart
    this.els.focusReticle.classList.add('is-visible', 'is-pulse');
    this.els.focusReticle.classList.toggle('is-locked', locked);
    this._syncSunThumbPosition();
    this._keepReticleAlive(locked ? 6000 : 3200);
  }

  _keepReticleAlive(ms = 3200) {
    if (this._reticleTimer) clearTimeout(this._reticleTimer);
    this._reticleTimer = setTimeout(() => {
      if (!this.camera.aeAfLocked) {
        this.els.focusReticle.classList.remove('is-visible');
      }
    }, ms);
  }

  _syncSunThumbPosition() {
    const ev = this.camera.evOffset || 0;
    // Map [-2, +2] to [88%, 12%] vertical track position
    const pct = 50 - (ev / 2.0) * 38;
    this.els.focusSunThumb.style.top = `${pct}%`;
    this.els.focusEvLabel.textContent = ev === 0 ? '0.0' : `${ev > 0 ? '+' : ''}${ev.toFixed(1)}`;
  }

  async _setExposure(ev) {
    const res = await this.camera.setExposureCompensation(ev);
    this.visualEvOffset = res.visualEv;
    this.els.trayEvSlider.value = res.evOffset.toFixed(1);
    this.els.trayEvValue.textContent =
      res.evOffset === 0 ? '±0.0' : `${res.evOffset > 0 ? '+' : ''}${res.evOffset.toFixed(1)}`;
    this._syncSunThumbPosition();
    this._applyPreviewVisuals();
    if (this.recorder.isRecording()) {
      this.recorder.updateLiveParams({ evOffset: this.visualEvOffset });
    }
  }

  _bindShutterButton() {
    let holdTimer = null;
    let startedHoldBurst = false;

    this.els.shutterBtn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (this.mode !== 'burst') return;
      startedHoldBurst = false;
      holdTimer = setTimeout(() => {
        startedHoldBurst = true;
        this._startContinuousBurst();
      }, 240);
    });

    const releaseShutter = () => {
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = null;
      }
      if (this.mode === 'burst' && startedHoldBurst) {
        this.isBurstRunning = false;
      }
    };

    window.addEventListener('pointerup', releaseShutter);
    window.addEventListener('pointercancel', releaseShutter);

    this.els.shutterBtn.addEventListener('click', () => {
      if (this.mode === 'burst' && startedHoldBurst) {
        startedHoldBurst = false;
        return;
      }
      this._triggerPrimaryShutter();
    });
  }

  async _triggerPrimaryShutter() {
    if (this.countdownActive) {
      this._cancelCountdown();
      return;
    }

    if (this.mode === 'video') {
      await this._toggleVideoRecording();
      return;
    }

    if (this.mode === 'burst') {
      if (!this.isBurstRunning) {
        await this._runFixedBurst(5);
      }
      return;
    }

    if (this.prefs.timerSec > 0) {
      const completed = await this._runVisualCountdown(this.prefs.timerSec);
      if (!completed) return;
    }

    await this._takeSingleSilentPhoto();
  }

  async _runVisualCountdown(seconds) {
    this.countdownActive = true;
    this.els.countdownOverlay.classList.add('is-visible');
    let cancelled = false;
    this._countdownCancel = () => {
      cancelled = true;
    };

    for (let s = seconds; s >= 1; s--) {
      if (cancelled) break;
      this.els.countdownNumber.textContent = String(s);
      this.els.countdownNumber.classList.remove('is-pop');
      void this.els.countdownNumber.offsetWidth;
      this.els.countdownNumber.classList.add('is-pop');
      await new Promise((r) => setTimeout(r, 1000));
    }

    this.countdownActive = false;
    this._countdownCancel = null;
    this.els.countdownOverlay.classList.remove('is-visible');
    return !cancelled;
  }

  _cancelCountdown() {
    if (this._countdownCancel) {
      this._countdownCancel();
    }
  }

  _getCurrentAspectConfig() {
    if (this.mode === 'square') return { label: '1:1', ratio: 1 };
    if (this.mode === 'video') return { label: '16:9', ratio: 9 / 16 };
    const asp = this.prefs.photoAspect || '4:3';
    if (asp === '16:9') return { label: '16:9', ratio: 9 / 16 };
    if (asp === '1:1') return { label: '1:1', ratio: 1 };
    return { label: '4:3', ratio: 3 / 4 };
  }

  async _takeSingleSilentPhoto() {
    if (this.isCapturing) return;
    this.isCapturing = true;
    try {
      const useScreenFlash =
        this.flashMode === 'screen' ||
        (this.flashMode === 'torch' && !this.camera.torchSupported);

      if (useScreenFlash) {
        this.els.screenFlash.classList.add('is-active');
        await new Promise((r) => setTimeout(r, 220));
      } else {
        this._triggerShutterBlink();
      }

      const aspectCfg = this._getCurrentAspectConfig();
      const targetAspect =
        this.els.viewfinder.clientWidth && this.els.viewfinder.clientHeight
          ? this.els.viewfinder.clientWidth / this.els.viewfinder.clientHeight
          : aspectCfg.ratio;

      const record = await captureSilentPhoto({
        videoEl: this.els.video,
        targetAspect,
        digitalZoom: this.camera.getDigitalZoom(),
        filterId: this.prefs.filterId,
        evOffset: this.visualEvOffset,
        mirror: this.camera.facingMode === 'user' && this.prefs.mirrorFront,
        formatPreset: this.prefs.formatPreset,
        aspectLabel: aspectCfg.label,
      });

      if (useScreenFlash) {
        this.els.screenFlash.classList.remove('is-active');
      }

      await saveMediaItem(record);
      if (this.prefs.autoDownload) {
        downloadMediaItem(record);
      }
      await this.gallery.refresh();
    } catch (err) {
      this.els.screenFlash.classList.remove('is-active');
      this.showToast(err?.message || '撮影に失敗しました');
    } finally {
      this.isCapturing = false;
    }
  }

  async _runFixedBurst(count = 5) {
    if (this.isBurstRunning || this.isCapturing) return;
    this.isBurstRunning = true;
    let shotCount = 0;
    this.els.shutterBtn.classList.add('is-bursting');

    try {
      for (let i = 0; i < count; i++) {
        if (!this.isBurstRunning) break;
        shotCount += 1;
        this.els.burstCounter.textContent = String(shotCount);
        await this._takeSingleSilentPhoto();
        if (i < count - 1) {
          await new Promise((r) => setTimeout(r, 95));
        }
      }
      this.showToast(`${shotCount}枚を無音連写で保存しました`);
    } finally {
      this.isBurstRunning = false;
      this.els.shutterBtn.classList.remove('is-bursting');
      this.els.burstCounter.textContent = '';
    }
  }

  async _startContinuousBurst() {
    if (this.isBurstRunning || this.isCapturing) return;
    this.isBurstRunning = true;
    let shotCount = 0;
    this.els.shutterBtn.classList.add('is-bursting');

    try {
      while (this.isBurstRunning && shotCount < 30) {
        shotCount += 1;
        this.els.burstCounter.textContent = String(shotCount);
        await this._takeSingleSilentPhoto();
        await new Promise((r) => setTimeout(r, 110));
      }
      if (shotCount > 0) {
        this.showToast(`${shotCount}枚を無音連写で保存しました`);
      }
    } finally {
      this.isBurstRunning = false;
      this.els.shutterBtn.classList.remove('is-bursting');
      this.els.burstCounter.textContent = '';
    }
  }

  async _toggleVideoRecording() {
    if (this.recorder.isRecording()) {
      this.els.shutterBtn.disabled = true;
      try {
        const record = await this.recorder.stop();
        this.els.shutterBtn.classList.remove('is-recording');
        this.els.recTimerPill.classList.remove('is-visible');
        this.els.app.classList.remove('is-recording-active');
        if (record) {
          await saveMediaItem(record);
          if (this.prefs.autoDownload) {
            downloadMediaItem(record);
          }
          await this.gallery.refresh();
          this.showToast(`無音ビデオを保存しました (${formatDuration(record.durationMs)})`);
        }
      } finally {
        this.els.shutterBtn.disabled = false;
      }
      return;
    }

    try {
      const aspectCfg = this._getCurrentAspectConfig();
      const targetAspect =
        this.els.viewfinder.clientWidth && this.els.viewfinder.clientHeight
          ? this.els.viewfinder.clientWidth / this.els.viewfinder.clientHeight
          : aspectCfg.ratio;

      await this.recorder.start({
        videoEl: this.els.video,
        baseStream: this.camera.getStream(),
        targetAspect,
        digitalZoom: this.camera.getDigitalZoom(),
        filterId: this.prefs.filterId,
        evOffset: this.visualEvOffset,
        mirror: this.camera.facingMode === 'user' && this.prefs.mirrorFront,
        aspectLabel: aspectCfg.label,
        recordAudio: this.prefs.videoAudio,
        onTick: (ms) => {
          this.els.recTimerText.textContent = formatDuration(ms);
        },
      });

      this.els.shutterBtn.classList.add('is-recording');
      this.els.recTimerPill.classList.add('is-visible');
      this.els.app.classList.add('is-recording-active');
      this.els.recTimerText.textContent = '00:00';
    } catch (err) {
      this.showToast(err?.message || '録画を開始できませんでした');
    }
  }

  _triggerShutterBlink() {
    this.els.shutterBlink.classList.remove('is-blink');
    void this.els.shutterBlink.offsetWidth;
    this.els.shutterBlink.classList.add('is-blink');
  }

  _applyMode(nextMode) {
    if (!nextMode) return;
    this.mode = nextMode;

    this.els.modeStrip.querySelectorAll('.mode-btn').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.mode === nextMode);
    });

    this.els.shutterBtn.dataset.mode = nextMode;
    this.els.trayMicBtn.hidden = nextMode !== 'video';

    const aspectCfg = this._getCurrentAspectConfig();
    this.els.viewfinder.dataset.aspect = aspectCfg.label;
    this._syncTrayButtons();
  }

  async _flipCamera() {
    if (this.recorder.isRecording()) return;
    this.els.flipBtn.classList.remove('is-spin');
    void this.els.flipBtn.offsetWidth;
    this.els.flipBtn.classList.add('is-spin');

    const nextFacing = this.camera.facingMode === 'environment' ? 'user' : 'environment';
    this.camera.facingMode = nextFacing;
    await this.launchCamera({ demo: this.camera.isDemoMode });
  }

  async _cycleFlashMode() {
    const order = this.camera.torchSupported ? ['off', 'torch', 'screen'] : ['off', 'screen'];
    const idx = order.indexOf(this.flashMode);
    this.flashMode = order[(idx + 1) % order.length];

    if (this.flashMode === 'torch') {
      await this.camera.setTorch(true);
    } else if (this.camera.torchEnabled) {
      await this.camera.setTorch(false);
    }
    this._updateFlashUI();
    this._syncTrayButtons();
  }

  _updateFlashUI() {
    const labels = {
      off: 'オフ',
      torch: 'ライト',
      screen: '画面光',
    };
    this.els.flashBtn.dataset.flash = this.flashMode;
    this.els.flashBadge.textContent = labels[this.flashMode] || 'オフ';
    this.els.flashBtn.classList.toggle('is-active', this.flashMode !== 'off');
  }

  _cycleQualityBadge() {
    if (this.prefs.formatPreset === 'png') {
      this.prefs.formatPreset = 'jpeg98';
      this.prefs.resolutionPreset = 'max';
    } else if (this.prefs.resolutionPreset === 'max') {
      this.prefs.resolutionPreset = 'hd';
    } else {
      this.prefs.formatPreset = 'png';
      this.prefs.resolutionPreset = 'max';
    }
    savePrefs(this.prefs);
    this._syncSettingsUI();
    this._updateQualityBadge();
    this.launchCamera({ demo: this.camera.isDemoMode });
  }

  _updateQualityBadge() {
    const fmt = IMAGE_FORMAT_PRESETS[this.prefs.formatPreset] || IMAGE_FORMAT_PRESETS.jpeg98;
    const resLabel =
      this.prefs.resolutionPreset === 'max'
        ? '4K'
        : this.prefs.resolutionPreset === 'hd'
        ? 'HD'
        : 'SD';
    this.els.qualityBadgeBtn.textContent = fmt.id === 'png' ? 'PNG' : resLabel;
    this.els.qualityBadgeBtn.classList.toggle('is-active', fmt.id === 'png' || resLabel === '4K');
  }

  _cycleAspectRatio() {
    if (this.mode === 'square' || this.mode === 'video') {
      this._applyMode('photo');
    }
    const order = ['4:3', '16:9', '1:1'];
    const idx = order.indexOf(this.prefs.photoAspect || '4:3');
    this.prefs.photoAspect = order[(idx + 1) % order.length];
    savePrefs(this.prefs);
    this.els.viewfinder.dataset.aspect = this.prefs.photoAspect;
    this._syncTrayButtons();
  }

  _cycleTimer() {
    const order = [0, 3, 10];
    const idx = order.indexOf(this.prefs.timerSec || 0);
    this.prefs.timerSec = order[(idx + 1) % order.length];
    savePrefs(this.prefs);
    this._syncTrayButtons();
  }

  _toggleGrid() {
    this.prefs.gridEnabled = !this.prefs.gridEnabled;
    savePrefs(this.prefs);
    this.level.setGridEnabled(this.prefs.gridEnabled);
    this._syncSettingsUI();
    this._syncTrayButtons();
  }

  async _toggleLevel() {
    const target = !this.prefs.levelEnabled;
    const ok = await this.level.setLevelEnabled(target, { fromUserGesture: true });
    this.prefs.levelEnabled = ok && target;
    savePrefs(this.prefs);
    this._syncSettingsUI();
    this._syncTrayButtons();
  }

  _toggleVideoAudio() {
    this.prefs.videoAudio = !this.prefs.videoAudio;
    savePrefs(this.prefs);
    this._syncSettingsUI();
    this._syncTrayButtons();
    this.showToast(this.prefs.videoAudio ? '動画の音声録音：オン' : '動画の音声録音：完全無音');
  }

  toggleTray(force) {
    this.trayOpen = typeof force === 'boolean' ? force : !this.trayOpen;
    this.els.chevronTray.classList.toggle('is-open', this.trayOpen);
    this.els.chevronBtn.classList.toggle('is-open', this.trayOpen);
    if (this.trayOpen) {
      this._updateFilterPreviews();
    }
  }

  _syncTrayButtons() {
    const flashText =
      this.flashMode === 'torch' ? 'ライト' : this.flashMode === 'screen' ? '画面フラッシュ' : 'フラッシュオフ';
    this.els.trayFlashBtn.querySelector('.tray-chip-value').textContent = flashText;
    this.els.trayFlashBtn.classList.toggle('is-active', this.flashMode !== 'off');

    const asp = this._getCurrentAspectConfig().label;
    this.els.trayAspectBtn.querySelector('.tray-chip-value').textContent = asp;
    this.els.trayAspectBtn.classList.toggle('is-active', asp !== '4:3');

    const timerText = this.prefs.timerSec ? `${this.prefs.timerSec}秒` : 'オフ';
    this.els.trayTimerBtn.querySelector('.tray-chip-value').textContent = timerText;
    this.els.trayTimerBtn.classList.toggle('is-active', this.prefs.timerSec > 0);

    this.els.trayGridBtn.classList.toggle('is-active', this.prefs.gridEnabled);
    this.els.trayLevelBtn.classList.toggle('is-active', this.prefs.levelEnabled);

    this.els.trayMicBtn.classList.toggle('is-active', this.prefs.videoAudio);
    this.els.trayMicBtn.querySelector('.tray-chip-value').textContent = this.prefs.videoAudio
      ? 'マイクオン'
      : '無音録画';
  }

  _applyPreviewVisuals() {
    const mirror = this.camera.facingMode === 'user' && this.prefs.mirrorFront;
    const dz = this.camera.getDigitalZoom();
    const scaleX = mirror ? -dz : dz;
    this.els.video.style.transform = `scale(${scaleX.toFixed(4)}, ${dz.toFixed(4)})`;
    this.els.video.style.filter = buildCssFilter(this.prefs.filterId, this.visualEvOffset) || 'none';
  }

  _updateGalleryThumb(items) {
    if (this._lastThumbUrl) {
      URL.revokeObjectURL(this._lastThumbUrl);
      this._lastThumbUrl = null;
    }

    if (!items || items.length === 0) {
      this.els.galleryThumbImg.hidden = true;
      this.els.galleryThumbImg.removeAttribute('src');
      this.els.galleryCountBadge.hidden = true;
      return;
    }

    const latest = items[0];
    const thumb = latest.thumbBlob || (latest.type === 'photo' ? latest.blob : null);
    if (thumb) {
      this._lastThumbUrl = URL.createObjectURL(thumb);
      this.els.galleryThumbImg.src = this._lastThumbUrl;
      this.els.galleryThumbImg.hidden = false;
    }
    this.els.galleryCountBadge.textContent = items.length > 99 ? '99+' : String(items.length);
    this.els.galleryCountBadge.hidden = false;
  }

  async openSettings() {
    this._syncSettingsUI();
    await this._refreshSettingsStorage();
    this.els.settingsModal.classList.add('is-open');
    this.els.settingsModal.setAttribute('aria-hidden', 'false');
  }

  closeSettings() {
    this.els.settingsModal.classList.remove('is-open');
    this.els.settingsModal.setAttribute('aria-hidden', 'true');
  }

  _syncSettingsUI() {
    this.els.settingRes.value = this.prefs.resolutionPreset;
    this.els.settingFmt.value = this.prefs.formatPreset;
    this.els.settingMirror.checked = Boolean(this.prefs.mirrorFront);
    this.els.settingGrid.checked = Boolean(this.prefs.gridEnabled);
    this.els.settingLevel.checked = Boolean(this.prefs.levelEnabled);
    this.els.settingAutoDl.checked = Boolean(this.prefs.autoDownload);
    this.els.settingVideoAudio.checked = Boolean(this.prefs.videoAudio);
    this._updateQualityBadge();
    this._syncTrayButtons();
  }

  async _refreshSettingsStorage() {
    const items = await listMediaItems();
    const total = items.reduce((s, x) => s + (x.size || 0), 0);
    this.els.storageInfo.textContent = `${items.length}件（${formatBytes(total)}）`;
    this.els.clearAllBtn.disabled = items.length === 0;
  }

  showToast(message) {
    if (!this.els.toast) return;
    this.els.toast.textContent = message;
    this.els.toast.classList.add('is-visible');
    if (this._toastTimer) clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      this.els.toast.classList.remove('is-visible');
    }, 3200);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const app = new QuietCamApp();
  window.__quietCam = app;
  app.init();
});
