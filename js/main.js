import { FILTERS, buildCssFilter, getFilterById } from './filters.js';
import {
  DEFAULT_COLOR_TUNING,
  SceneAnalyzer,
  WebGLIspRenderer,
  applyCpuIspToCanvas,
  computeIspUniforms,
} from './isp.js';
import {
  initDB,
  saveMediaItem,
  getStorageSummary,
  clearAllMedia,
  deleteMediaItems,
  getMediaBlob,
  downloadMediaItem,
  formatBytes,
  formatDuration,
} from './storage.js';
import { CameraController } from './camera.js';
import {
  grabSilentPhotoFrame,
  encodeSilentPhotoFrame,
  computeCropRect,
  VideoRecorderController,
  IMAGE_FORMAT_PRESETS,
  makeTimestampFilename,
  createThumbnailBlob,
  injectJpegExif,
} from './capture.js';
import { LevelController } from './level.js';
import { GalleryController } from './gallery.js';
import { MotionGate } from './stabilizer.js';
import { QrScanner, toSafeHttpUrl } from './qr.js';
import { OcrEngine, tidyOcrText, takeGpuCrashMark } from './ocr.js';
import { warpDocument } from './docscan.js';
import { extractOcrActions } from './ocr-links.js';
import { ScanEditor } from './scan-editor.js';

const BENCH_KEY = 'quietcam_ocr_bench_v1';

function formatSec(ms) {
  return `${(ms / 1000).toFixed(1)}秒`;
}

function loadBenchmark() {
  try {
    return JSON.parse(localStorage.getItem(BENCH_KEY) || 'null');
  } catch {
    return null;
  }
}

function saveBenchmark(value) {
  try {
    localStorage.setItem(BENCH_KEY, JSON.stringify(value));
  } catch {
    // 保存できなくても計測は続ける
  }
}

/** 速さ比べの途中でアプリが終わっていたら、どこで止まったかを結果として残す */
function noteBenchmarkCrash() {
  const b = loadBenchmark();
  if (b?.state !== 'running') return;
  const text =
    b.step === 'gpu'
      ? `いまの方式：${formatSec(b.baseMs || 0)}。GPUで計測している途中でアプリが終了しました。この端末ではGPUを使わないほうが安全です。`
      : 'いまの方式で計測している途中でアプリが終了しました。もう一度お試しください。';
  saveBenchmark({ state: 'done', text, at: Date.now() });
}

/** 速さを比べるための画像（文字の行が並んだ書類のような絵）を作る */
async function makeBenchmarkImage() {
  const c = document.createElement('canvas');
  c.width = 1200;
  c.height = 1600;
  const x = c.getContext('2d');
  x.fillStyle = '#ffffff';
  x.fillRect(0, 0, c.width, c.height);
  x.fillStyle = '#111111';
  x.font = 'bold 56px sans-serif';
  x.fillText('お知らせ 2026年12月', 80, 140);
  x.font = '40px sans-serif';
  const lines = [
    '株式会社サンプル 東京都千代田区1-2-3',
    'TEL 03-1234-5678 受付 9:00〜18:00',
    '品名 数量 単価 金額',
    'コピー用紙 A4 5 480 2,400',
    'ボールペン 黒 12 110 1,320',
    'クリアファイル 20 55 1,100',
    '小計 4,820円 消費税 482円',
    '合計 5,302円',
    'お支払い期限 令和8年12月25日',
    '振込先 サンプル銀行 本店 普通 1234567',
    'ご不明な点はお問い合わせください',
    'https://example.com/support',
  ];
  lines.forEach((line, i) => x.fillText(line, 80, 260 + i * 100));
  const blob = await new Promise((resolve) => c.toBlob(resolve, 'image/jpeg', 0.92));
  c.width = 0;
  c.height = 0;
  return blob;
}

const PREFS_KEY = 'quietcam_prefs_v1';
const ZOOM_MAX = 8.0;
const ZOOM_TICK_STEP = 0.25;
const ZOOM_TICK_PITCH_PX = 7;

const isIOSDevice =
  typeof navigator !== 'undefined' &&
  (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

let safeTopProbeEl = null;

function measureSafeAreaTop() {
  if (typeof document === 'undefined' || !document.body) return 0;
  if (!safeTopProbeEl) {
    safeTopProbeEl = document.createElement('div');
    safeTopProbeEl.setAttribute('aria-hidden', 'true');
    safeTopProbeEl.style.cssText =
      'position:fixed;top:0;left:0;width:0;height:0;padding-top:env(safe-area-inset-top, 0px);visibility:hidden;pointer-events:none;';
    document.body.appendChild(safeTopProbeEl);
  }
  const val = parseFloat(window.getComputedStyle(safeTopProbeEl).paddingTop);
  return Number.isFinite(val) ? val : 0;
}

function syncAppViewportHeight() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const rootStyle = document.documentElement.style;
  if (window.innerWidth >= 601) {
    rootStyle.removeProperty('--app-height');
    rootStyle.removeProperty('--top-clearance');
    return;
  }
  const isStandalone =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.navigator.standalone === true;
  const rawH = window.visualViewport?.height || window.innerHeight || 0;
  let h = rawH;
  if (isIOSDevice && isStandalone) {
    const portrait = window.innerHeight >= window.innerWidth;
    const screenH = portrait
      ? Math.max(window.screen.height, window.screen.width)
      : Math.min(window.screen.height, window.screen.width);
    const safeTop = measureSafeAreaTop();
    if (safeTop >= 30) {
      if (screenH > h) h = screenH;
      rootStyle.setProperty('--top-clearance', `${Math.round(safeTop + 40)}px`);
    } else if (safeTop > 0) {
      if (screenH > h) h = screenH;
      rootStyle.setProperty('--top-clearance', `${Math.round(safeTop + 8)}px`);
    } else if (portrait && rawH >= screenH - 10 && screenH >= 800) {
      if (screenH > h) h = screenH;
      rootStyle.setProperty('--top-clearance', '100px');
    } else {
      rootStyle.setProperty('--top-clearance', '0px');
    }
  } else {
    rootStyle.removeProperty('--top-clearance');
  }
  if (h > 0) {
    rootStyle.setProperty('--app-height', `${Math.round(h)}px`);
  }
}

syncAppViewportHeight();
if (typeof window !== 'undefined') {
  window.requestAnimationFrame?.(syncAppViewportHeight);
  window.addEventListener('load', syncAppViewportHeight);
  window.addEventListener('pageshow', syncAppViewportHeight);
  window.addEventListener('resize', syncAppViewportHeight);
  window.addEventListener('orientationchange', () => setTimeout(syncAppViewportHeight, 120));
  window.visualViewport?.addEventListener('resize', syncAppViewportHeight);
}

const DEFAULT_PREFS = {
  prefsVersion: 2,
  resolutionPreset: 'max', // 'max' | 'hd' | 'ultra' | 'std'
  formatPreset: 'jpeg98', // 'jpeg98' | 'png' | 'jpeg90'
  mirrorFront: true,
  gridEnabled: false,
  levelEnabled: false,
  autoDownload: false,
  autoDeleteAfterSave: true, // 保存（共有/DL）後にアプリ内から自動削除。♥お気に入りは保護
  videoAudio: true,
  photoAspect: '4:3', // '4:3' | '16:9' | '1:1'
  timerSec: 0, // 0 | 3 | 10
  filterId: 'original',
  smartEnhance: false,
  multiFrame: false,
  stillShutter: false, // 静止待ちシャッター（端末が止まった瞬間に撮影）
  bestShot: true, // ベストショット選択（直後の数コマから最もブレの少ない1枚）
  qrScan: true, // 写真モードで QR コードを読み取って表示する
  ocrAccurate: false, // 文字認識の高精度モード（大きいモデル PP-OCRv6 medium を使う）
  ocrGpu: false, // 文字認識を WebGPU で動かす（テスト中。使えない端末では今までの方式）
  temperature: 0,
  vibrance: 0,
  tone: 0,
  sharpness: DEFAULT_COLOR_TUNING.sharpness,
};

const TONE_PARAM_CONFIGS = {
  ev: {
    label: '露出',
    min: -2,
    max: 2,
    step: 0.1,
    def: 0,
    format: (v) => (Math.abs(v) < 0.05 ? '±0.0' : `${v > 0 ? '+' : ''}${v.toFixed(1)}`),
  },
  temperature: {
    label: '色温度',
    min: -100,
    max: 100,
    step: 5,
    def: 0,
    format: (v) => (v === 0 ? '±0' : `${v > 0 ? '+' : ''}${Math.round(v)}`),
  },
  vibrance: {
    label: '鮮やかさ',
    min: -50,
    max: 50,
    step: 2,
    def: 0,
    format: (v) => (v === 0 ? '±0' : `${v > 0 ? '+' : ''}${Math.round(v)}`),
  },
  tone: {
    label: '明暗HDR',
    min: -50,
    max: 50,
    step: 2,
    def: 0,
    format: (v) => (v === 0 ? '±0' : `${v > 0 ? '+' : ''}${Math.round(v)}`),
  },
  sharpness: {
    label: '鮮明度',
    min: 0,
    max: 100,
    step: 5,
    def: DEFAULT_COLOR_TUNING.sharpness,
    format: (v) => `${Math.round(v)}`,
  },
};

function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw);
    if ((parsed.prefsVersion || 1) < 2) {
      const migrated = {
        ...DEFAULT_PREFS,
        ...parsed,
        prefsVersion: 2,
        smartEnhance: false,
        multiFrame: false,
        sharpness: DEFAULT_COLOR_TUNING.sharpness,
        temperature: 0,
        vibrance: 0,
        tone: 0,
      };
      savePrefs(migrated);
      return migrated;
    }
    return { ...DEFAULT_PREFS, ...parsed };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

class QuietCamApp {
  constructor() {
    this.prefs = loadPrefs();
    this.mode = 'photo'; // 'video' | 'photo' | 'square' | 'burst'
    this.flashMode = 'off'; // 'off' | 'screen' | 'torch'
    this.visualEvOffset = 0;
    this.activeToneParam = 'ev';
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
    this._filterPreviewTimer = null;
    this._zoomPresets = [1, 2, 3];
    this._justDraggedZoom = false;

    this._previewLoopActive = false;
    this._previewRafId = null;
    this._previewRvfcId = null;
    this._previewWidth = 720;
    this._previewHeight = 960;
    this._vfCssWidth = 360;
    this._vfCssHeight = 480;
    this._previewResizeObserver = null;

    this._saveQueue = Promise.resolve();
    this._pendingSaveCount = 0;
    this._pausedByBackground = false;
    this._isResumingCamera = false;
    this._wakeLock = null;
    this._optimisticMediaCount = 0;

    this._cacheElements();
    this.camera = new CameraController(this.els.video);
    this.recorder = new VideoRecorderController();
    this.sceneAnalyzer = new SceneAnalyzer();
    this.previewRenderer = new WebGLIspRenderer(this.els.previewCanvas, {
      preserveDrawingBuffer: false,
    });
    this.captureRenderer = new WebGLIspRenderer(null, {
      preserveDrawingBuffer: true,
    });
    this.level = new LevelController({
      gridOverlayEl: this.els.gridOverlay,
      horizonOverlayEl: this.els.horizonOverlay,
      horizonLineEl: this.els.horizonLine,
    });
    this.motionGate = new MotionGate();
    // 許可済みの端末では起動後に最初の値が届いた時点で「許可待ち」表示を消す
    this.motionGate.onFirstData = () => this._syncStillShutterUI();
    this.gallery = new GalleryController({
      onLibraryChange: (items) => this._updateGalleryThumb(items),
      onQuickUpdate: (record, count) => this._updateGalleryThumbQuick(record, count),
      onToast: (msg) => this.showToast(msg),
      onExportItems: (items) => this._handleExportItems(items),
      onOcrItems: (items) => this._openOcrForItems(items),
      onCorrectItem: (item) => this._correctLibraryItem(item),
      onRegionOcrItem: (item) => this._readRegionOfItem(item),
    });
    // 前回 GPU で文字認識している途中でアプリが終わっていたら、GPU を使う設定を止める
    // 速さ比べの途中で終わっていたら、どこで止まったかを結果として残す
    noteBenchmarkCrash();
    this._gpuCrashed = takeGpuCrashMark();
    if (this._gpuCrashed) {
      if (this.prefs.ocrGpu) {
        this.prefs.ocrGpu = false;
        savePrefs(this.prefs);
        this._gpuTurnedOff = true;
      }
    }
    this.ocr = new OcrEngine({ model: this.prefs.ocrAccurate ? 'medium' : 'small', gpu: this.prefs.ocrGpu });
    this.scanEditor = new ScanEditor();
    this._docPages = []; // 書類モードで撮ったページ: { id, job }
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
      previewCanvas: $('camera-preview-canvas'),
      gridOverlay: $('grid-overlay'),
      horizonOverlay: $('horizon-overlay'),
      horizonLine: $('horizon-line'),
      aeafBanner: $('aeaf-lock-banner'),
      focusReticle: $('focus-reticle'),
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
      trayProIspBtn: $('tray-pro-isp-btn'),
      trayFlashBtn: $('tray-flash-btn'),
      trayAspectBtn: $('tray-aspect-btn'),
      trayTimerBtn: $('tray-timer-btn'),
      trayGridBtn: $('tray-grid-btn'),
      trayLevelBtn: $('tray-level-btn'),
      trayMicBtn: $('tray-mic-btn'),
      trayToneLabel: $('tray-tone-label'),
      trayToneSlider: $('tray-tone-slider'),
      trayToneValue: $('tray-tone-value'),
      trayToneReset: $('tray-tone-reset'),
      trayToneResetAll: $('tray-tone-reset-all'),
      filterStrip: $('filter-strip'),

      // Bottom deck
      deckAspectBtn: $('deck-aspect-btn'),
      deckAspectLabel: $('deck-aspect-label'),
      deckToolsBtn: $('deck-tools-btn'),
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
      settingSmartEnhance: $('setting-smart-enhance'),
      settingMultiFrame: $('setting-multi-frame'),
      settingBestShot: $('setting-best-shot'),
      settingStillShutter: $('setting-still-shutter'),
      stillShutterBtn: $('still-shutter-btn'),
      settingQrScan: $('setting-qr-scan'),
      settingOcrAccurate: $('setting-ocr-accurate'),
      settingOcrGpu: $('setting-ocr-gpu'),
      ocrBenchBtn: $('ocr-bench-btn'),
      ocrBenchResult: $('ocr-bench-result'),
      qrResult: $('qr-result'),
      qrResultBtn: $('qr-result-btn'),
      qrResultText: $('qr-result-text'),
      qrResultClose: $('qr-result-close'),
      docSession: $('doc-session'),
      docSessionBtn: $('doc-session-btn'),
      docSessionText: $('doc-session-text'),
      docSessionClear: $('doc-session-clear'),
      updateNotice: $('update-notice'),
      updateCloseBtn: $('update-close-btn'),
      settingsVersion: $('settings-version'),
      settingsUpdateCheckBtn: $('settings-update-check-btn'),
      settingsUpdateStatus: $('settings-update-status'),
      ocrModal: $('ocr-modal'),
      ocrCloseBtn: $('ocr-close-btn'),
      ocrStatus: $('ocr-status'),
      ocrProgressBar: $('ocr-progress-bar'),
      ocrText: $('ocr-text'),
      ocrLinks: $('ocr-links'),
      ocrPdfBtn: $('ocr-pdf-btn'),
      ocrCopyBtn: $('ocr-copy-btn'),
      settingsSensorInfo: $('settings-sensor-info'),
      settingMirror: $('setting-mirror-front'),
      settingGrid: $('setting-grid'),
      settingLevel: $('setting-level'),
      settingAutoDl: $('setting-auto-download'),
      settingAutoDelete: $('setting-auto-delete'),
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

  _getTuning() {
    return {
      temperature: this.prefs.temperature ?? 0,
      vibrance: this.prefs.vibrance ?? 0,
      tone: this.prefs.tone ?? 0,
      sharpness: this.prefs.sharpness ?? DEFAULT_COLOR_TUNING.sharpness,
    };
  }

  _needsWebGLPreview() {
    if (!this.previewRenderer?.ok) return false;
    return (
      this.prefs.filterId !== 'original' ||
      Boolean(this.prefs.smartEnhance) ||
      Math.abs(this.visualEvOffset) > 0.01 ||
      (this.prefs.temperature || 0) !== 0 ||
      (this.prefs.vibrance || 0) !== 0 ||
      (this.prefs.tone || 0) !== 0
    );
  }

  async init() {
    await initDB();
    this._registerServiceWorker();
    this._buildFilterStrip();
    this._buildZoomArcTicks();
    this._setupPreviewResizeObserver();
    this._syncToneDeckUI();
    this._syncSettingsUI();
    this._bindEvents();
    this._setupPwaInstallPrompt();

    this.camera.setOnTrackEnded(() => {
      this._stopPreviewLoop();
      this._releaseWakeLock();
      this._pausedByBackground = true;
      if (!document.hidden) {
        setTimeout(() => {
          if (
            !document.hidden &&
            this._pausedByBackground &&
            !this.camera.isStreamHealthy() &&
            !this._isResumingCamera &&
            !this.els.permOverlay.classList.contains('is-open')
          ) {
            this._resumeCameraFromBackground();
          }
        }, 400);
      }
    });

    this._setupQrScanner();
    this._setupOcr();
    this._setupUpdateCheck();
    if (this._gpuTurnedOff) {
      setTimeout(() => {
        this.showToast('前回、GPUで文字認識している途中でアプリが終了したため、「GPUで認識」をオフにしました');
      }, 1200);
    }

    // Restore grid / level / still-shutter states
    if (this.prefs.stillShutter) {
      this.motionGate.enable({ fromUserGesture: false });
    }
    this.level.setGridEnabled(this.prefs.gridEnabled);
    if (this.prefs.levelEnabled) {
      this.level.setLevelEnabled(true, { fromUserGesture: false });
    }

    await this.gallery.refresh();
    this._applyMode('photo');
    this._applyPreviewVisuals();

    const params = new URLSearchParams(window.location.search);
    const forceDemo = params.get('demo') === '1';
    await this.launchCamera({ demo: forceDemo });
  }

  _registerServiceWorker() {
    if ('serviceWorker' in navigator) {
      // 初めて開いたときは Service Worker がまだ付いておらず、文字認識を複数スレッドで動かせない
      // （cross-origin isolated にならない）。Service Worker が付いたら1回だけ読み込み直す
      if (!navigator.serviceWorker.controller && !self.crossOriginIsolated) {
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          try {
            if (sessionStorage.getItem('quietcam-isolation-reload')) return;
            sessionStorage.setItem('quietcam-isolation-reload', '1');
          } catch {
            return; // 印を残せないときは、読み込み直しを繰り返さないよう何もしない
          }
          window.location.reload();
        }, { once: true });
      }
      const register = () => {
        // version.js の変更も確実に拾えるよう、HTTP キャッシュを使わずに更新を確かめる
        navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' }).catch(() => {
          // ignore if served without HTTPS / unsupported context
        });
      };
      // 起動処理を待っている間に load が終わっていると登録されないので、その場合はすぐ登録する
      if (document.readyState === 'complete') {
        register();
      } else {
        window.addEventListener('load', register, { once: true });
      }
    }
  }

  // ---------- 新しいバージョンのお知らせ ----------

  _setupUpdateCheck() {
    this._appVersion = String(self.QUIETCAM_VERSION || '');
    this._updateDismissed = null;
    this._lastUpdateCheck = 0;
    this.els.settingsVersion.textContent = this._appVersion || '不明';
    this.els.updateCloseBtn.addEventListener('click', () => {
      this._updateDismissed = this._latestVersion;
      this.els.updateNotice.hidden = true;
    });
    this.els.settingsUpdateCheckBtn.addEventListener('click', () => this._checkForUpdate({ manual: true }));
    // ホーム画面のアプリは、閉じずに戻ってくることが多いので、戻ったときにも確かめる
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this._checkForUpdate();
    });
    window.setTimeout(() => this._checkForUpdate(), 4000);
    window.setInterval(() => this._checkForUpdate(), 60 * 60 * 1000);
  }

  /** 設定の「新しいバージョンを確認」の下に、結果を小さく書く */
  _setUpdateStatus(text) {
    this.els.settingsUpdateStatus.textContent = text;
    this.els.settingsUpdateStatus.hidden = !text;
  }

  async _checkForUpdate({ manual = false } = {}) {
    if (manual) this._setUpdateStatus('確認中…');
    const now = Date.now();
    if (!manual && now - this._lastUpdateCheck < 10 * 60 * 1000) return;
    this._lastUpdateCheck = now;
    let latest = null;
    try {
      const res = await fetch(`./js/version.js?check=${now}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      const text = await res.text();
      latest = { version: /QUIETCAM_VERSION\s*=\s*'([^']+)'/.exec(text)?.[1] || '' };
    } catch {
      if (manual) this._setUpdateStatus('確認できませんでした。ネット接続を確かめてください');
      return;
    }
    const current = Number(this._appVersion);
    const next = Number(latest.version);
    const isNewer =
      Number.isFinite(current) && Number.isFinite(next) ? next > current : latest.version && latest.version !== this._appVersion;
    if (!isNewer) {
      if (manual) this._setUpdateStatus('最新のバージョンです');
      return;
    }
    this._latestVersion = latest.version;
    // Service Worker（オフライン用のキャッシュ）も新しい版に入れ替えておく
    try {
      const reg = await navigator.serviceWorker?.getRegistration?.();
      await reg?.update();
    } catch {
      // 入れ替えに失敗しても、開き直せばネットから新しい版を読み込む
    }
    if (manual) this._setUpdateStatus('');
    if (!manual && this._updateDismissed === latest.version) return;
    this.els.updateNotice.hidden = false;
    if (manual) this.closeSettings();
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

  _setupPreviewResizeObserver() {
    this._syncPreviewCanvasSize();
    if (typeof ResizeObserver === 'function') {
      this._previewResizeObserver = new ResizeObserver(() => {
        this._syncPreviewCanvasSize();
        if (this._needsWebGLPreview()) {
          this._renderPreviewFrameOnce();
        }
      });
      this._previewResizeObserver.observe(this.els.viewfinder);
    } else {
      window.addEventListener('resize', () => {
        this._syncPreviewCanvasSize();
        if (this._needsWebGLPreview()) {
          this._renderPreviewFrameOnce();
        }
      });
    }
  }

  _syncPreviewCanvasSize() {
    const vf = this.els.viewfinder;
    if (!vf) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssW = Math.max(1, vf.clientWidth || 360);
    const cssH = Math.max(1, vf.clientHeight || 480);
    this._vfCssWidth = cssW;
    this._vfCssHeight = cssH;

    let pw = Math.round(cssW * dpr);
    let ph = Math.round(cssH * dpr);
    const maxEdge = Math.max(pw, ph);
    if (maxEdge > 960) {
      const s = 960 / maxEdge;
      pw = Math.round(pw * s);
      ph = Math.round(ph * s);
    }
    this._previewWidth = Math.max(2, pw);
    this._previewHeight = Math.max(2, ph);
  }

  _startPreviewLoop() {
    if (this._previewLoopActive) return;
    this._previewLoopActive = true;
    this._syncPreviewCanvasSize();

    const step = () => {
      if (!this._previewLoopActive) return;
      this._renderPreviewFrameOnce();
      this._scheduleNextPreviewFrame(step);
    };

    step();
  }

  _scheduleNextPreviewFrame(step) {
    if (!this._previewLoopActive) return;
    const video = this.els.video;
    if (
      video &&
      typeof video.requestVideoFrameCallback === 'function' &&
      !document.hidden &&
      !this.gallery.isOpen()
    ) {
      this._previewRvfcId = video.requestVideoFrameCallback(() => {
        this._previewRvfcId = null;
        step();
      });
    } else {
      this._previewRafId = requestAnimationFrame(() => {
        this._previewRafId = null;
        step();
      });
    }
  }

  _stopPreviewLoop() {
    this._previewLoopActive = false;
    if (this._previewRafId !== null) {
      cancelAnimationFrame(this._previewRafId);
      this._previewRafId = null;
    }
    if (
      this._previewRvfcId !== null &&
      this.els.video &&
      typeof this.els.video.cancelVideoFrameCallback === 'function'
    ) {
      try {
        this.els.video.cancelVideoFrameCallback(this._previewRvfcId);
      } catch {
        // ignore
      }
      this._previewRvfcId = null;
    }
  }

  _applyZeroCopyVideoStyles() {
    this.els.viewfinder.classList.remove('is-webgl-active');
    const mirror = this.camera.facingMode === 'user' && this.prefs.mirrorFront;
    const dz = this.camera.getDigitalZoom();
    const scaleX = mirror ? -dz : dz;
    this.els.video.style.transform = `scale(${scaleX.toFixed(4)}, ${dz.toFixed(4)})`;
    this.els.video.style.filter = this.previewRenderer?.ok
      ? 'none'
      : buildCssFilter(this.prefs.filterId, this.visualEvOffset, this._getTuning()) || 'none';
  }

  _renderPreviewFrameOnce() {
    const video = this.els.video;
    if (!this._needsWebGLPreview()) {
      this._applyZeroCopyVideoStyles();
      return;
    }

    if (!video || video.readyState < 2 || !video.videoWidth) return;
    if (document.hidden || this.gallery.isOpen()) return;

    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const vfW = this._vfCssWidth || vw;
    const vfH = this._vfCssHeight || vh;
    const cropRect = computeCropRect(vw, vh, vfW / vfH, this.camera.getDigitalZoom());
    const preset = getFilterById(this.prefs.filterId);
    const uniforms = computeIspUniforms({
      recipe: preset.recipe,
      evOffset: this.visualEvOffset,
      tuning: this._getTuning(),
      smartEnhance: this.prefs.smartEnhance,
      sceneStats: null,
    });

    const ok = this.previewRenderer.render({
      source: video,
      srcWidth: vw,
      srcHeight: vh,
      outWidth: this._previewWidth || vfW,
      outHeight: this._previewHeight || vfH,
      cropRect,
      mirror: this.camera.facingMode === 'user' && this.prefs.mirrorFront,
      uniforms,
      skipSharpen: true,
    });

    if (ok) {
      this.els.viewfinder.classList.add('is-webgl-active');
      this.els.video.style.transform = 'none';
      this.els.video.style.filter = 'none';
      return;
    }

    this._applyZeroCopyVideoStyles();
  }

  async _requestWakeLock() {
    if (typeof navigator === 'undefined' || !('wakeLock' in navigator) || document.hidden) return;
    if (this._wakeLock) return;
    try {
      const lock = await navigator.wakeLock.request('screen');
      this._wakeLock = lock;
      lock.addEventListener('release', () => {
        if (this._wakeLock === lock) this._wakeLock = null;
      });
    } catch {
      // Wake Lock unavailable or blocked by power-saving mode
    }
  }

  async _releaseWakeLock() {
    if (!this._wakeLock) return;
    const lock = this._wakeLock;
    this._wakeLock = null;
    try {
      await lock.release();
    } catch {
      // ignore
    }
  }

  _handleVisibilityChange() {
    if (document.hidden) {
      this.isBurstRunning = false;
      this._cancelCountdown();
      if (this.recorder.isRecording()) {
        this._toggleVideoRecording();
      }
      this._stopPreviewLoop();
      this._releaseWakeLock();
      if (!this.camera.isDemoMode && this.camera.getStream()) {
        this.camera.stopCamera();
        this._pausedByBackground = true;
      }
      return;
    }
    this._handleForegroundResume();
  }

  _handleForegroundResume() {
    this._requestWakeLock();
    if (
      (this._pausedByBackground || !this.camera.isStreamHealthy()) &&
      !this.els.permOverlay.classList.contains('is-open') &&
      !this._isResumingCamera
    ) {
      this._resumeCameraFromBackground();
      return;
    }
    this._applyPreviewVisuals();
    this.els.video.play?.().catch(() => {});
  }

  async _resumeCameraFromBackground() {
    if (this._isResumingCamera) return;
    this._isResumingCamera = true;
    try {
      this._pausedByBackground = false;
      await this.launchCamera({ demo: this.camera.isDemoMode });
    } finally {
      this._isResumingCamera = false;
    }
  }

  /**
   * カメラ起動は1本ずつ順番に実行する。解像度変更・レンズ変更・復帰などが重なっても、
   * 前のストリームが止まらずに残らないようにし、待っている間に新しい要求が来たら古い要求は捨てる。
   */
  launchCamera(opts = {}) {
    this._launchSeq = (this._launchSeq || 0) + 1;
    const seq = this._launchSeq;
    this._launchChain = (this._launchChain || Promise.resolve())
      .catch(() => {})
      .then(() => {
        if (seq !== this._launchSeq) return undefined;
        return this._launchCameraNow(opts);
      });
    return this._launchChain;
  }

  async _launchCameraNow({ demo = false } = {}) {
    this.els.permOverlay.classList.remove('is-open');
    this._pausedByBackground = false;
    this._stopPreviewLoop();
    try {
      const info = await this.camera.startCamera({
        facingMode: this.camera.facingMode,
        resolutionPreset: this.prefs.resolutionPreset,
        demo,
      });

      this._updateLensSelector(info.rearCameras);
      this._updateSilentPill(info.isDemoMode);
      this._updateFlashUI();
      this._rebuildZoomPills();
      this._applyPreviewVisuals();
      this._requestWakeLock();
      if (this.trayOpen) {
        this._updateFilterPreviews();
      }
      this._updateSensorInfo();

      this.els.video.addEventListener(
        'loadeddata',
        () => {
          this._applyPreviewVisuals();
          if (this.trayOpen) {
            this._updateFilterPreviews();
          }
          this._updateSensorInfo();
        },
        { once: true }
      );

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

  _updateSensorInfo() {
    if (!this.els.settingsSensorInfo) return;
    const d = this.camera.getDiagnostics();
    const engineLabel = this._needsWebGLPreview()
      ? 'WebGL ISP'
      : this.previewRenderer?.ok
      ? 'ネイティブ高速'
      : '標準';
    this.els.settingsSensorInfo.textContent = `${d.width}×${d.height} · ${d.frameRate}fps · ${engineLabel}`;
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
      canvas.width = 48;
      canvas.height = 48;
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
        this._syncTrayButtons();
        this._applyPreviewVisuals();
        if (this.recorder.isRecording()) {
          this.recorder.updateLiveParams({ filterId: filter.id });
        }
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

  _scheduleFilterPreviews() {
    if (!this.trayOpen) return;
    if (this._filterPreviewTimer) clearTimeout(this._filterPreviewTimer);
    this._filterPreviewTimer = setTimeout(() => {
      this._filterPreviewTimer = null;
      if (this.trayOpen) {
        this._updateFilterPreviews();
      }
    }, 160);
  }

  _updateFilterPreviews() {
    if (!this.els.video || this.els.video.readyState < 2 || !this.els.video.videoWidth) return;
    const vw = this.els.video.videoWidth;
    const vh = this.els.video.videoHeight;
    const side = Math.min(vw, vh);
    const sx = Math.round((vw - side) / 2);
    const sy = Math.round((vh - side) / 2);
    const tuning = this._getTuning();

    this.els.filterStrip.querySelectorAll('.filter-chip').forEach((chip) => {
      const canvas = chip.querySelector('canvas');
      const swatch = chip.querySelector('.filter-chip-preview');
      if (!canvas) return;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;

      const preset = getFilterById(chip.dataset.filter);
      const uniforms = computeIspUniforms({
        recipe: preset.recipe,
        evOffset: this.visualEvOffset,
        tuning,
        smartEnhance: this.prefs.smartEnhance,
        sceneStats: null,
      });

      if (swatch) swatch.style.filter = 'none';
      applyCpuIspToCanvas(
        ctx,
        this.els.video,
        { sx, sy, sw: side, sh: side },
        canvas.width,
        canvas.height,
        false,
        uniforms,
        { skipSharpen: true }
      );
    });
  }

  _buildZoomArcTicks() {
    const minZ = Math.round((this.camera?.getMinZoom?.() || 1.0) * 100) / 100;
    this.els.zoomArcTicks.innerHTML = '';

    const addTick = (z, isMajor) => {
      const xPx = ((z - minZ) / ZOOM_TICK_STEP) * ZOOM_TICK_PITCH_PX;
      const tick = document.createElement('span');
      tick.className = isMajor ? 'zoom-tick is-major' : 'zoom-tick';
      tick.style.left = `${xPx.toFixed(2)}px`;
      tick.dataset.zoom = z.toFixed(2);
      this.els.zoomArcTicks.appendChild(tick);
    };

    addTick(minZ, true);
    const startStep = Math.ceil((minZ + 0.001) / ZOOM_TICK_STEP);
    const endStep = Math.round(ZOOM_MAX / ZOOM_TICK_STEP);
    for (let step = startStep; step <= endStep; step++) {
      const z = step * ZOOM_TICK_STEP;
      if (z - minZ < 0.12) continue;
      const isMajor = Math.abs(z - Math.round(z)) < 0.01 || Math.abs(z - ZOOM_MAX) < 0.01;
      addTick(z, isMajor);
    }
  }

  _rebuildZoomPills() {
    const minZ = this.camera.getMinZoom();
    this._zoomPresets = minZ <= 0.6 ? [0.5, 1, 2, 3] : [1, 2, 3];
    this.els.zoomPillRow.innerHTML = '';
    this._zoomPresets.forEach((z) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'zoom-pill';
      btn.dataset.zoom = String(z);
      btn.textContent = z === 1 ? '1×' : String(z);
      btn.addEventListener('click', async () => {
        if (this._justDraggedZoom) return;
        await this._setZoom(z);
      });
      this.els.zoomPillRow.appendChild(btn);
    });
    this._buildZoomArcTicks();
    this._updateZoomUI(this.camera.zoom);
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
    this.els.trayProIspBtn.addEventListener('click', () => this._toggleSmartEnhance());
    this.els.trayFlashBtn.addEventListener('click', () => this._cycleFlashMode());
    this.els.trayAspectBtn.addEventListener('click', () => this._cycleAspectRatio());
    this.els.trayTimerBtn.addEventListener('click', () => this._cycleTimer());
    this.els.trayGridBtn.addEventListener('click', () => this._toggleGrid());
    this.els.trayLevelBtn.addEventListener('click', () => this._toggleLevel());
    this.els.trayMicBtn.addEventListener('click', () => this._toggleVideoAudio());

    // Deck aspect & tools buttons
    this.els.deckAspectBtn.addEventListener('click', () => this._cycleAspectRatio());
    this.els.deckToolsBtn.addEventListener('click', () => this.toggleTray());

    // Tone & Color tuning deck
    document.querySelectorAll('.tone-tab-btn').forEach((tab) => {
      tab.addEventListener('click', () => {
        this.activeToneParam = tab.dataset.toneParam || 'ev';
        this._syncToneDeckUI();
      });
    });

    this.els.trayToneSlider.addEventListener('input', async (e) => {
      await this._setToneParamValue(this.activeToneParam, parseFloat(e.target.value));
    });

    this.els.trayToneReset.addEventListener('click', async () => {
      const cfg = TONE_PARAM_CONFIGS[this.activeToneParam] || TONE_PARAM_CONFIGS.ev;
      await this._setToneParamValue(this.activeToneParam, cfg.def);
    });

    this.els.trayToneResetAll.addEventListener('click', async () => {
      await this._resetAllToneParams();
    });

    // Zoom pill buttons + drag dial
    this._bindZoomInteractions();

    // Viewfinder gestures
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
    this.els.galleryThumbBtn.addEventListener('click', async () => {
      await this._saveQueue;
      await this.gallery.open();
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

    this.els.settingSmartEnhance.addEventListener('change', (e) => {
      this._setSmartEnhance(e.target.checked);
    });

    this.els.settingBestShot?.addEventListener('change', (e) => {
      this.prefs.bestShot = e.target.checked;
      savePrefs(this.prefs);
    });

    this.els.settingQrScan?.addEventListener('change', (e) => {
      this.prefs.qrScan = e.target.checked;
      savePrefs(this.prefs);
      if (!this.prefs.qrScan) this._hideQrResult();
    });

    this.els.settingOcrAccurate?.addEventListener('change', (e) => {
      this.prefs.ocrAccurate = e.target.checked;
      savePrefs(this.prefs);
      this.ocr?.setModel(this.prefs.ocrAccurate ? 'medium' : 'small');
    });

    this.els.settingOcrGpu?.addEventListener('change', (e) => {
      this.prefs.ocrGpu = e.target.checked;
      savePrefs(this.prefs);
      this.ocr?.setGpu(this.prefs.ocrGpu);
    });

    this.els.ocrBenchBtn?.addEventListener('click', () => this._runOcrBenchmark());

    this.els.settingStillShutter?.addEventListener('change', (e) => {
      this._setStillShutter(e.target.checked);
    });

    this.els.stillShutterBtn?.addEventListener('click', async () => {
      // ON のままセンサーの許可が切れている（iPhone でページを開き直した）ときは、OFF にせず許可だけ求める
      if (this.prefs.stillShutter && this.motionGate.needsPermission) {
        const ok = await this.motionGate.enable({ fromUserGesture: true });
        this._syncStillShutterUI();
        this.showToast(ok ? '静止待ちシャッター：オン' : 'センサーが許可されなかったため、静止待ちは使えません');
        return;
      }
      this._setStillShutter(!this.prefs.stillShutter);
    });

    this.els.settingMultiFrame.addEventListener('change', (e) => {
      this.prefs.multiFrame = e.target.checked;
      savePrefs(this.prefs);
    });

    this.els.settingMirror.addEventListener('change', (e) => {
      this.prefs.mirrorFront = e.target.checked;
      savePrefs(this.prefs);
      this._applyPreviewVisuals();
      if (this.recorder.isRecording()) {
        this.recorder.updateLiveParams({
          mirror: this.camera.facingMode === 'user' && this.prefs.mirrorFront,
        });
      }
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

    this.els.settingAutoDelete?.addEventListener('change', (e) => {
      this.prefs.autoDeleteAfterSave = e.target.checked;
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
      const items = this.gallery.allItems || [];
      const favCount = items.filter((i) => i.favorite).length;
      const ok = await this.gallery.askConfirm(
        'ライブラリをすべて削除しますか？',
        favCount > 0
          ? `♥ お気に入り ${favCount}件も含めて、アプリ内の写真・動画がすべて削除されます。元に戻せません。`
          : 'アプリ内の写真・動画がすべて削除されます。元に戻せません。',
        'すべて削除する'
      );
      if (!ok) return;
      await this._saveQueue;
      await clearAllMedia();
      this._optimisticMediaCount = 0;
      await this.gallery.refresh();
      await this._refreshSettingsStorage();
      this.showToast('アプリ内ライブラリをすべて削除しました');
    });

    this.els.demoToggleBtn.addEventListener('click', async () => {
      const nextDemo = !this.camera.isDemoMode;
      this.closeSettings();
      await this.launchCamera({ demo: nextDemo });
    });

    document.addEventListener('visibilitychange', () => {
      this._handleVisibilityChange();
    });

    window.addEventListener('pageshow', () => {
      if (!document.hidden) {
        this._handleForegroundResume();
      }
    });

    // Keyboard shortcuts
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (this.els.ocrModal.classList.contains('is-open')) {
          this._closeOcr();
        } else if (this.gallery.isConfirmOpen()) {
          this.gallery.cancelConfirm();
        } else if (this.gallery.isOpen()) {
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
        !this.els.ocrModal.classList.contains('is-open') &&
        document.activeElement?.tagName !== 'SELECT' &&
        document.activeElement?.tagName !== 'TEXTAREA' &&
        document.activeElement?.tagName !== 'INPUT'
      ) {
        if (e.target === document.body) {
          e.preventDefault();
          this._triggerPrimaryShutter();
        }
      }
    });
  }

  _getToneParamValue(param) {
    if (param === 'ev') return this.camera?.evOffset || 0;
    return this.prefs[param] ?? TONE_PARAM_CONFIGS[param]?.def ?? 0;
  }

  async _setToneParamValue(param, value) {
    const cfg = TONE_PARAM_CONFIGS[param];
    if (!cfg) return;
    const clamped = Math.max(cfg.min, Math.min(cfg.max, Number(value) || 0));

    if (param === 'ev') {
      await this._setExposure(clamped);
    } else {
      this.prefs[param] = clamped;
      savePrefs(this.prefs);
      this._syncToneDeckUI();
      this._applyPreviewVisuals();
      this._scheduleFilterPreviews();
      if (this.recorder.isRecording()) {
        this.recorder.updateLiveParams({ tuning: this._getTuning() });
      }
    }
  }

  async _resetAllToneParams() {
    this.prefs.temperature = 0;
    this.prefs.vibrance = 0;
    this.prefs.tone = 0;
    this.prefs.sharpness = DEFAULT_COLOR_TUNING.sharpness;
    savePrefs(this.prefs);
    await this._setExposure(0);
    this._syncToneDeckUI();
    this._applyPreviewVisuals();
    this._scheduleFilterPreviews();
    if (this.recorder.isRecording()) {
      this.recorder.updateLiveParams({
        evOffset: this.visualEvOffset,
        tuning: this._getTuning(),
      });
    }
    this.showToast('画質・露出の調整をリセットしました');
  }

  _syncToneDeckUI() {
    const param = this.activeToneParam || 'ev';
    const cfg = TONE_PARAM_CONFIGS[param] || TONE_PARAM_CONFIGS.ev;
    const val = this._getToneParamValue(param);

    this.els.trayToneLabel.textContent = cfg.label;
    this.els.trayToneSlider.min = String(cfg.min);
    this.els.trayToneSlider.max = String(cfg.max);
    this.els.trayToneSlider.step = String(cfg.step);
    this.els.trayToneSlider.value = String(val);
    this.els.trayToneValue.textContent = cfg.format(val);

    let anyModified = false;
    document.querySelectorAll('.tone-tab-btn').forEach((tab) => {
      const p = tab.dataset.toneParam;
      const pCfg = TONE_PARAM_CONFIGS[p];
      const pVal = this._getToneParamValue(p);
      const isModified = pCfg ? Math.abs(pVal - pCfg.def) > 0.01 : false;
      if (isModified) anyModified = true;
      tab.classList.toggle('is-active', p === param);
      tab.classList.toggle('has-value', isModified);
      tab.setAttribute('aria-selected', p === param ? 'true' : 'false');
    });

    this.els.trayToneResetAll.hidden = !anyModified;
    this._syncTrayButtons();
  }

  _toggleSmartEnhance() {
    const next = !this.prefs.smartEnhance;
    this._setSmartEnhance(next);
    this.showToast(next ? 'スマートHDR補正：オン' : 'スマートHDR補正：オフ（標準）');
  }

  _setSmartEnhance(enabled) {
    this.prefs.smartEnhance = Boolean(enabled);
    savePrefs(this.prefs);
    this._syncSettingsUI();
    this._syncTrayButtons();
    this._applyPreviewVisuals();
    this._scheduleFilterPreviews();
    this._updateSensorInfo();
    if (this.recorder.isRecording()) {
      this.recorder.updateLiveParams({ smartEnhance: this.prefs.smartEnhance });
    }
  }

  _bindZoomInteractions() {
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
          this._justDraggedZoom = true;
          try {
            this.els.zoomPillRow.setPointerCapture?.(e.pointerId);
          } catch {
            // ignore synthetic pointer capture errors
          }
        }
        if (draggingDial) {
          this._showZoomArcDial();
          const minZ = this.camera.getMinZoom();
          const nextZoom = Math.max(
            minZ,
            Math.min(ZOOM_MAX, dragStartZoom - dx * (ZOOM_TICK_STEP / ZOOM_TICK_PITCH_PX))
          );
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
          setTimeout(() => {
            this._justDraggedZoom = false;
          }, 80);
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

  /**
   * 画面上のタップ位置を、カメラ映像（センサー）上の 0〜1 の座標に直す。
   * プレビューは object-fit: cover で端が切れているうえ、デジタルズームで中央を拡大しているので、
   * その分を戻してから渡す（左右反転は setFocusPoint 側で戻す）。
   */
  _viewfinderToSensorPoint(clientX, clientY) {
    const rect = this.els.viewfinder.getBoundingClientRect();
    let u = (clientX - rect.left) / rect.width;
    let v = (clientY - rect.top) / rect.height;
    const dz = this.camera.getDigitalZoom?.() || 1;
    if (dz > 1.0001) {
      u = 0.5 + (u - 0.5) / dz;
      v = 0.5 + (v - 0.5) / dz;
    }
    const vw = this.els.video.videoWidth;
    const vh = this.els.video.videoHeight;
    if (vw > 0 && vh > 0 && rect.width > 0 && rect.height > 0) {
      const scale = Math.max(rect.width / vw, rect.height / vh);
      const dispW = vw * scale;
      const dispH = vh * scale;
      u = (u * rect.width + (dispW - rect.width) / 2) / dispW;
      v = (v * rect.height + (dispH - rect.height) / 2) / dispH;
    }
    return { x: Math.min(1, Math.max(0, u)), y: Math.min(1, Math.max(0, v)) };
  }

  /**
   * ピンチ中のズームは pointermove ごとに applyConstraints を待たず、
   * 処理中なら最新の値だけを覚えておき、終わったら最後の値で1回だけ反映する。
   */
  _queuePinchZoom(zoom) {
    this._pendingPinchZoom = zoom;
    if (this._pinchZoomBusy) return;
    this._pinchZoomBusy = true;
    const run = async () => {
      while (this._pendingPinchZoom != null) {
        const z = this._pendingPinchZoom;
        this._pendingPinchZoom = null;
        try {
          await this._setZoom(z);
        } catch {
          // ignore: 次の値で再試行される
        }
      }
      this._pinchZoomBusy = false;
    };
    run();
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

    const minZ = Math.round((this.camera.getMinZoom() || 1.0) * 100) / 100;
    const clamped = Math.max(minZ, Math.min(ZOOM_MAX, Number(zoom) || minZ));
    const xPx = ((clamped - minZ) / ZOOM_TICK_STEP) * ZOOM_TICK_PITCH_PX;
    this.els.zoomArcTicks.style.transform = `translateX(${(-xPx).toFixed(2)}px)`;

    const pills = Array.from(this.els.zoomPillRow.querySelectorAll('.zoom-pill'));
    const presets = this._zoomPresets;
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
    const activePointers = new Map();
    let pinchStartDist = 0;
    let pinchStartZoom = 1.0;
    let pinchSessionActive = false;

    let tapStartX = 0;
    let tapStartY = 0;
    let tapStartTime = 0;
    let longPressTimer = null;
    let movedSignificantly = false;

    const getDistance = (p1, p2) => Math.hypot(p2.clientX - p1.clientX, p2.clientY - p1.clientY);

    vf.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.zoom-pill-row, .zoom-arc-dial, .permission-overlay')) return;
      activePointers.set(e.pointerId, e);

      if (activePointers.size === 2) {
        pinchSessionActive = true;
        movedSignificantly = true;
        clearTimeout(longPressTimer);
        const pts = Array.from(activePointers.values());
        pinchStartDist = getDistance(pts[0], pts[1]);
        pinchStartZoom = this.camera.zoom;
        this._showZoomArcDial();
        return;
      }

      if (activePointers.size === 1 && !pinchSessionActive) {
        tapStartX = e.clientX;
        tapStartY = e.clientY;
        tapStartTime = Date.now();
        movedSignificantly = false;

        longPressTimer = setTimeout(async () => {
          if (!movedSignificantly && !pinchSessionActive && activePointers.size === 1) {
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
        const minZ = this.camera.getMinZoom();
        const nextZoom = Math.max(minZ, Math.min(8.0, pinchStartZoom * (dist / pinchStartDist)));
        this._queuePinchZoom(nextZoom);
        return;
      }

      if (activePointers.size === 1) {
        if (pinchSessionActive) return;
        const dx = e.clientX - tapStartX;
        const dy = e.clientY - tapStartY;
        if (Math.hypot(dx, dy) > 12) {
          movedSignificantly = true;
          clearTimeout(longPressTimer);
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
        if (activePointers.size === 0) {
          pinchSessionActive = false;
        }
        return;
      }

      if (pinchSessionActive) {
        if (activePointers.size === 0) {
          pinchSessionActive = false;
        }
        return;
      }

      if (activePointers.size === 0 && !movedSignificantly && Date.now() - tapStartTime < 500) {
        const { x: normX, y: normY } = this._viewfinderToSensorPoint(e.clientX, e.clientY);
        if (this.camera.aeAfLocked) {
          await this.camera.setAeAfLock(false);
          this.els.aeafBanner.classList.remove('is-visible');
        }
        await this.camera.setFocusPoint(normX, normY, {
          mirror: this.camera.facingMode === 'user' && this.prefs.mirrorFront,
        });
        this._placeFocusReticle(e.clientX, e.clientY, { locked: false });
      } else if (movedSignificantly && activePointers.size === 0) {
        const dx = e.clientX - tapStartX;
        const dy = e.clientY - tapStartY;
        if (Math.abs(dx) > 65 && Math.abs(dx) > Math.abs(dy) * 1.5 && !this.recorder.isRecording()) {
          const modes = ['video', 'photo', 'square', 'burst', 'document'];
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
    void this.els.focusReticle.offsetWidth;
    this.els.focusReticle.classList.add('is-visible', 'is-pulse');
    this.els.focusReticle.classList.toggle('is-locked', locked);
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

  async _setExposure(ev) {
    const res = await this.camera.setExposureCompensation(ev);
    this.visualEvOffset = res.visualEv;
    this._syncToneDeckUI();
    this._applyPreviewVisuals();
    this._scheduleFilterPreviews();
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
    // 静止待ちの最中にもう一度押したら、待たずにすぐ撮る
    if (this._stillWaitAbort) {
      this._stillWaitAbort.abort();
      return;
    }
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

    await this._takeSingleSilentPhoto({ isBurst: false });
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

  async _takeSingleSilentPhoto({ isBurst = false } = {}) {
    if (this.isCapturing) return;
    this.isCapturing = true;
    try {
      if (this._pendingSaveCount >= 3) {
        await this._saveQueue;
      }

      if (!isBurst && this.prefs.stillShutter && this.mode !== 'video' && this.motionGate.needsPermission) {
        // 撮影の途中で許可ダイアログは出さない。右上のボタンで許可してもらうよう一度だけ案内する
        if (!this._stillPermissionHinted) {
          this._stillPermissionHinted = true;
          this.showToast('静止待ちを使うには、右上の黄色いボタンを押してセンサーを許可してください');
        }
      } else if (!isBurst && this.prefs.stillShutter && this.mode !== 'video') {
        this.els.shutterBtn.classList.add('is-waiting-still');
        this._stillWaitAbort = new AbortController();
        try {
          await this.motionGate.waitForStill({ signal: this._stillWaitAbort.signal });
        } finally {
          this._stillWaitAbort = null;
          this.els.shutterBtn.classList.remove('is-waiting-still');
        }
      }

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

      const sceneStats = this.prefs.smartEnhance
        ? this.sceneAnalyzer.analyzeImmediate(this.els.video, {
            smartEnhance: true,
            locked: this.camera.aeAfLocked,
          })
        : null;

      const captured = await grabSilentPhotoFrame({
        videoEl: this.els.video,
        targetAspect,
        digitalZoom: this.camera.getDigitalZoom(),
        filterId: this.prefs.filterId,
        evOffset: this.visualEvOffset,
        mirror: this.camera.facingMode === 'user' && this.prefs.mirrorFront,
        formatPreset: this.prefs.formatPreset,
        aspectLabel: aspectCfg.label,
        tuning: this._getTuning(),
        smartEnhance: this.prefs.smartEnhance,
        multiFrame: this.prefs.multiFrame,
        sceneStats,
        ispRenderer: this.captureRenderer,
        isDemoMode: this.camera.isDemoMode,
        isBurst,
        bestShot: this.prefs.bestShot,
      });

      if (useScreenFlash) {
        this.els.screenFlash.classList.remove('is-active');
      }

      // Update bottom-left thumbnail immediately for zero-lag shutter feedback
      const nextCount = this._optimisticMediaCount + 1;
      this._updateGalleryThumbQuick({ thumbBlob: captured.thumbBlob, type: 'photo' }, nextCount);

      // Encode JPEG/EXIF and persist in background queue
      const shotForDocument = this.mode === 'document' && !isBurst;
      this._pendingSaveCount += 1;
      this._saveQueue = this._saveQueue
        .then(async () => {
          const record = await encodeSilentPhotoFrame(captured);
          await saveMediaItem(record);
          if (shotForDocument) this._addDocPageWithCorrection(record);
          if (this.prefs.autoDownload) {
            downloadMediaItem(record);
          }
          await this.gallery.notifyItemAdded(record);
        })
        .catch((err) => {
          this.showToast(err?.message || '写真の保存に失敗しました');
        })
        .finally(() => {
          this._pendingSaveCount = Math.max(0, this._pendingSaveCount - 1);
        });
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
        await this._takeSingleSilentPhoto({ isBurst: true });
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
        await this._takeSingleSilentPhoto({ isBurst: true });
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
          try {
            await saveMediaItem(record);
          } catch (err) {
            // アプリ内に保存できなくても動画を失わないよう、その場でダウンロードする
            downloadMediaItem(record);
            this.showToast(
              `${err?.message || '動画をアプリ内に保存できませんでした'}（動画はダウンロードしました）`
            );
            return;
          }
          if (this.prefs.autoDownload) {
            downloadMediaItem(record);
          }
          await this.gallery.notifyItemAdded(record);
          this.showToast(`無音ビデオを保存しました (${formatDuration(record.durationMs)})`);
        }
      } catch (err) {
        this.els.shutterBtn.classList.remove('is-recording');
        this.els.recTimerPill.classList.remove('is-visible');
        this.els.app.classList.remove('is-recording-active');
        this.showToast(err?.message || '録画の停止に失敗しました');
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
        tuning: this._getTuning(),
        smartEnhance: this.prefs.smartEnhance,
        getSceneStats: null,
        ispRenderer: this.captureRenderer,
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
      const isActive = btn.dataset.mode === nextMode;
      btn.classList.toggle('is-active', isActive);
      if (isActive) {
        btn.scrollIntoView?.({ inline: 'center', block: 'nearest' });
      }
    });

    this.els.shutterBtn.dataset.mode = nextMode;
    this.els.trayMicBtn.hidden = nextMode !== 'video';
    if (nextMode !== 'photo' && nextMode !== 'square') this._hideQrResult?.();
    this._syncDocSessionUI?.();
    if (nextMode === 'document' && this.ocr) {
      if (!this.ocr.isReady && !this._docHinted) {
        this._docHinted = true;
        this.showToast(
          `書類モード：撮るとすぐ文字認識します（初回は認識データ 約${this.ocr.model === 'medium' ? 150 : 46}MB を読み込みます）`
        );
      }
      // 先に読み込んでおき、撮ってすぐ認識を始められるようにする
      this.ocr.warmUp().catch(() => {});
    }
    if (this.els.stillShutterBtn) this.els.stillShutterBtn.hidden = nextMode === 'video';

    const aspectCfg = this._getCurrentAspectConfig();
    this.els.viewfinder.dataset.aspect = aspectCfg.label;
    this._syncTrayButtons();
    requestAnimationFrame(() => {
      this._syncPreviewCanvasSize();
      if (this._needsWebGLPreview()) {
        this._renderPreviewFrameOnce();
      }
    });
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
      this.prefs.resolutionPreset = 'ultra';
    } else if (this.prefs.resolutionPreset === 'ultra') {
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
    const resPreset = this.prefs.resolutionPreset;
    const resLabel =
      resPreset === 'ultra'
        ? '4K'
        : resPreset === 'max'
        ? 'HQ'
        : resPreset === 'hd'
        ? 'HD'
        : 'SD';
    this.els.qualityBadgeBtn.textContent = fmt.id === 'png' ? 'PNG' : resLabel;
    this.els.qualityBadgeBtn.classList.toggle(
      'is-active',
      fmt.id === 'png' || resPreset === 'ultra' || resPreset === 'max'
    );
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
    requestAnimationFrame(() => {
      this._syncPreviewCanvasSize();
      if (this._needsWebGLPreview()) {
        this._renderPreviewFrameOnce();
      }
    });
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

  // ---------- 文字認識・PDF ----------

  _setupOcr() {
    this._ocrRunId = 0;
    this._ocrPdfBlob = null;
    this.ocr.onProgress((m) => this._onOcrProgress(m));
    this.els.ocrCloseBtn.addEventListener('click', () => this._closeOcr());
    this.els.ocrModal.addEventListener('click', (e) => {
      if (e.target === this.els.ocrModal) this._closeOcr();
    });
    this.els.ocrPdfBtn.addEventListener('click', () => this._exportOcrPdf());
    this.els.ocrCopyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(this.els.ocrText.value);
        this.showToast('テキストをコピーしました');
      } catch {
        this.els.ocrText.removeAttribute('readonly');
        this.els.ocrText.select();
        this.showToast('コピーできませんでした。テキストを長押ししてコピーしてください');
      }
    });
    this.els.docSessionBtn.addEventListener('click', () => this._openOcrForDocSession());
    this.els.docSessionClear.addEventListener('click', () => {
      this._docPages = [];
      this._syncDocSessionUI();
      this.showToast('書類のページをリセットしました（写真はライブラリに残っています）');
    });
  }

  /**
   * 書類モードで撮った写真の台形補正。四隅を確かめてもらい、補正した写真を別に保存して、
   * それを PDF と文字認識に使う（元の写真はライブラリに残す）。
   * 撮影の保存の流れは止めず、ページの順番だけ先に確保する。
   */
  _addDocPageWithCorrection(record) {
    if (!record?.blob) return;
    const entry = { id: record.id, job: null };
    entry.job = (async () => {
      let chosen = record;
      try {
        const picked = await this.scanEditor.open(record.blob);
        if (picked) chosen = await this._saveCorrectedCopy(record, picked);
      } catch (err) {
        console.warn('台形補正に失敗', err);
        this.showToast('台形補正できなかったので、元の写真を使います');
      }
      entry.id = chosen.id;
      return this.ocr.recognizePage(chosen.blob);
    })();
    entry.job.catch(() => {});
    this._docPages.push(entry);
    this._syncDocSessionUI();
  }

  /** ライブラリの写真を台形補正して、別の写真として保存する */
  async _correctLibraryItem(item) {
    if (this.scanEditor.isOpen) return;
    try {
      const blob = item.blob || (await getMediaBlob(item.id));
      if (!blob) throw new Error('写真を読み込めませんでした');
      const picked = await this.scanEditor.open(blob);
      if (!picked) return;
      const saved = await this._saveCorrectedCopy(item, picked);
      await this.gallery.showItemById(saved.id);
      this.showToast('補正した写真を保存しました（元の写真も残っています）');
    } catch (err) {
      this.showToast(err?.message || '台形補正に失敗しました');
    }
  }

  /** 写真の一部を四隅で囲んで、そこだけまっすぐに直して読む（文字だけ） */
  async _readRegionOfItem(item) {
    if (this.scanEditor.isOpen) return;
    try {
      const blob = item.blob || (await getMediaBlob(item.id));
      if (!blob) throw new Error('写真を読み込めませんでした');
      const picked = await this.scanEditor.open(blob, { purpose: 'region' });
      if (!picked) return;
      let canvas;
      try {
        canvas = warpDocument(picked.source, picked.corners, { maxEdge: 3000 });
      } finally {
        picked.source.close?.();
      }
      const regionBlob = await new Promise((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('範囲を切り出せませんでした'))), 'image/jpeg', 0.92)
      );
      canvas.width = 0;
      canvas.height = 0;
      const job = this.ocr.recognizePage(regionBlob);
      job.catch(() => {});
      this._runOcr([{ id: item.id, job }], { textOnly: true });
    } catch (err) {
      this.showToast(err?.message || '範囲の文字認識に失敗しました');
    }
  }

  async _saveCorrectedCopy(original, { corners, source }) {
    let canvas;
    try {
      canvas = warpDocument(source, corners, { maxEdge: 3000 });
    } finally {
      source.close?.();
    }
    try {
      const createdAt = Date.now();
      let blob = await new Promise((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('補正した写真を作れませんでした'))), 'image/jpeg', 0.92)
      );
      blob = await injectJpegExif(blob, createdAt);
      const thumbBlob = await createThumbnailBlob(canvas, 280);
      const record = {
        id: `photo_${createdAt}_${Math.random().toString(36).slice(2, 8)}`,
        type: 'photo',
        mimeType: 'image/jpeg',
        filename: makeTimestampFilename('jpg'),
        width: canvas.width,
        height: canvas.height,
        size: blob.size,
        createdAt,
        filterId: original.filterId,
        aspectRatio: '補正後',
        colorSpace: original.colorSpace || 'srgb',
        enhanced: original.enhanced,
        framesUsed: original.framesUsed,
        bestShotFrames: original.bestShotFrames || 0,
        docCorrected: true,
        sourceId: original.id,
        savedToPhotos: false,
        blob,
        thumbBlob,
      };
      await saveMediaItem(record);
      if (this.prefs.autoDownload) downloadMediaItem(record);
      await this.gallery.notifyItemAdded(record);
      return record;
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  _syncDocSessionUI() {
    const n = this._docPages.length;
    const show = this.mode === 'document' && n > 0;
    this.els.docSession.hidden = !show;
    if (show) this.els.docSessionText.textContent = `書類 ${n}ページ · PDFにする`;
  }

  _openOcrForDocSession() {
    if (!this._docPages.length) return;
    const pages = this._docPages.slice();
    this._docPages = [];
    this._syncDocSessionUI();
    this._runOcr(pages.map((pg) => ({ id: pg.id, job: pg.job })));
  }

  _openOcrForItems(items) {
    const photos = (items || []).filter((i) => i && i.type !== 'video');
    if (!photos.length) return;
    this._runOcr(photos.map((item) => ({ id: item.id, title: item.filename })));
  }

  _setOcrStatus(text, { error = false, progress = null } = {}) {
    this.els.ocrStatus.textContent = text;
    this.els.ocrStatus.classList.toggle('is-error', error);
    if (progress != null) {
      this.els.ocrProgressBar.style.width = `${Math.round(Math.max(0, Math.min(1, progress)) * 100)}%`;
    }
  }

  _onOcrProgress(m) {
    if (!this._ocrActive || !m) return;
    if (m.status === 'loading') {
      const pct = typeof m.progress === 'number' ? ` ${Math.round(m.progress * 100)}%` : '';
      const mb = m.total ? `（初回のみ約${Math.round(m.total / 1e6)}MB）` : '';
      this._setOcrStatus(`文字認識データを準備中…${pct}${mb}`);
    } else if (m.status === 'recognizing' && typeof m.progress === 'number' && this._ocrPageInfo) {
      const { index, total } = this._ocrPageInfo;
      this._setOcrStatus(`ページ ${index + 1}/${total} を認識中…`, {
        progress: (index + m.progress) / total,
      });
    }
  }

  async _runOcr(pages, { textOnly = false } = {}) {
    const runId = ++this._ocrRunId;
    this._ocrActive = true;
    this._ocrPdfBlob = null;
    this._ocrPageInfo = null;
    this.els.ocrText.value = '';
    this.els.ocrText.setAttribute('readonly', '');
    this._renderOcrLinks('');
    this.els.ocrPdfBtn.disabled = true;
    this.els.ocrCopyBtn.disabled = true;
    // 範囲を選んで読んだときは文字だけ（PDF は作らない）
    this.els.ocrPdfBtn.hidden = textOnly;
    this._setOcrStatus(this.ocr.isReady ? '認識を始めます…' : '文字認識データを準備中…', { progress: 0 });
    this.els.ocrModal.classList.add('is-open');
    this.els.ocrModal.setAttribute('aria-hidden', 'false');

    const total = pages.length;
    const texts = [];
    const pdfPages = [];
    try {
      for (let i = 0; i < total; i += 1) {
        if (runId !== this._ocrRunId) return;
        this._ocrPageInfo = { index: i, total };
        this._setOcrStatus(`ページ ${i + 1}/${total} を認識中…`, { progress: i / total });
        const page = pages[i];
        let result;
        if (page.job) {
          result = await page.job;
        } else {
          const blob = await getMediaBlob(page.id);
          if (!blob) throw new Error('写真を読み込めませんでした');
          result = await this.ocr.recognizePage(blob);
        }
        texts.push(tidyOcrText(result.text));
        pdfPages.push(result.page);
        if (runId !== this._ocrRunId) return;
        this.els.ocrText.value =
          total > 1 ? texts.map((t, idx) => `── ${idx + 1}ページ ──\n${t}`).join('\n\n') : texts[0];
        this._renderOcrLinks(texts.join('\n'));
      }
      if (textOnly) {
        const chars = texts.join('').replace(/\s/g, '').length;
        this._setOcrStatus(chars > 0 ? `完了：${chars}文字を認識しました` : '完了：文字は見つかりませんでした', { progress: 1 });
        this.els.ocrCopyBtn.disabled = chars === 0;
        return;
      }
      this._setOcrStatus('PDF を作成中…', { progress: 1 });
      const merged = await this.ocr.buildPdf(pdfPages, { title: 'QuietCam' });
      if (runId !== this._ocrRunId) return;
      this._ocrPdfBlob = new Blob([merged], { type: 'application/pdf' });
      this._ocrPdfName = makeTimestampFilename('pdf');
      const chars = texts.join('').replace(/\s/g, '').length;
      this._setOcrStatus(
        chars > 0
          ? `完了：${total}ページ・${chars}文字を認識しました`
          : `完了：${total}ページ（文字は見つかりませんでした。PDF は作成できます）`,
        { progress: 1 }
      );
      this.els.ocrPdfBtn.disabled = false;
      this.els.ocrCopyBtn.disabled = chars === 0;
    } catch (err) {
      if (runId !== this._ocrRunId) return;
      this._setOcrStatus(err?.message || '文字認識に失敗しました', { error: true });
    } finally {
      if (runId === this._ocrRunId) this._ocrActive = false;
    }
  }

  /** 認識した文字の中の電話番号・URL・メールアドレスを、タップで使えるボタンにする */
  _renderOcrLinks(text) {
    const box = this.els.ocrLinks;
    if (!box) return;
    const items = extractOcrActions(text);
    const labels = { tel: '電話', url: '開く', mail: 'メール' };
    box.replaceChildren(
      ...items.map((item) => {
        const a = document.createElement('a');
        a.className = `ocr-link is-${item.type}`;
        a.href = item.href;
        if (item.type === 'url') {
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
        }
        const kind = document.createElement('span');
        kind.className = 'ocr-link-kind';
        kind.textContent = labels[item.type];
        const value = document.createElement('span');
        value.className = 'ocr-link-value';
        value.textContent = item.label;
        a.append(kind, value);
        return a;
      })
    );
    box.hidden = items.length === 0;
  }

  /**
   * いまの方式（wasm）と GPU（WebGPU）で同じ画像を読み、かかった時間を比べる。
   * 1回目は準備（シェーダーの用意など）を含むので、2回目の時間を比べる。
   * 途中でアプリが落ちても結果が分かるよう、1段ごとに端末へ保存する
   */
  async _runOcrBenchmark() {
    const btn = this.els.ocrBenchBtn;
    const out = this.els.ocrBenchResult;
    if (!btn || !out || btn.disabled) return;
    if (this._ocrActive) {
      this.showToast('文字認識が終わってから比べてください');
      return;
    }
    btn.disabled = true;
    out.hidden = false;
    const show = (text) => {
      out.textContent = text;
    };
    const model = this.prefs.ocrAccurate ? 'medium' : 'small';
    // メモリを空けるため、ふだん使う文字認識のエンジンをいったん止める（次に使うときにまた準備する）
    if (this.ocr.isIdle) this.ocr.dispose();
    const image = await makeBenchmarkImage();
    const measure = async (gpu, label) => {
      const engine = new OcrEngine({ model, gpu });
      const off = engine.onProgress((m) => {
        if (m.status === 'loading' && m.total) show(`${label}：データを準備中… ${Math.round((m.progress || 0) * 100)}%`);
      });
      try {
        show(`${label}：準備中…`);
        await engine.warmUp();
        show(`${label}：計測中…`);
        await engine.recognizePage(image);
        const t0 = performance.now();
        const r = await engine.recognizePage(image);
        return { ms: performance.now() - t0, text: r.text, backend: engine.backend };
      } finally {
        off();
        engine.dispose();
      }
    };
    const finish = (text) => {
      saveBenchmark({ state: 'done', text, at: Date.now() });
      show(text);
    };
    try {
      saveBenchmark({ state: 'running', step: 'wasm', at: Date.now() });
      const base = await measure(false, 'いまの方式');
      saveBenchmark({ state: 'running', step: 'gpu', baseMs: base.ms, at: Date.now() });
      // 少し待って、前のエンジンのメモリが解放されてから GPU を始める
      await new Promise((r) => setTimeout(r, 500));
      const gpu = await measure(true, 'GPU');
      if (gpu.backend !== 'webgpu') {
        finish(`いまの方式：${formatSec(base.ms)}。この端末ではGPUを使えなかったため、比べられませんでした。`);
        return;
      }
      const ratio = base.ms / gpu.ms;
      const verdict =
        ratio >= 1.15
          ? `GPUのほうが約${ratio.toFixed(1)}倍速いです`
          : ratio <= 0.87
            ? `GPUのほうが約${(1 / ratio).toFixed(1)}倍遅いです`
            : 'ほぼ同じ速さです';
      const same = base.text.replace(/\s/g, '') === gpu.text.replace(/\s/g, '');
      finish(
        `いまの方式：${formatSec(base.ms)} ／ GPU：${formatSec(gpu.ms)}。${verdict}。` +
          (same ? '読み取った文字は同じでした。' : '読み取った文字に違いがありました。')
      );
    } catch (err) {
      finish(`比べられませんでした：${err?.message || '不明なエラー'}`);
    } finally {
      btn.disabled = false;
    }
  }

  /** 前回の速さ比べの結果を設定画面に出す */
  _syncBenchmarkUI() {
    const out = this.els.ocrBenchResult;
    if (!out || this.els.ocrBenchBtn?.disabled) return;
    const b = loadBenchmark();
    if (!b?.text) return;
    out.hidden = false;
    out.textContent = `前回の結果：${b.text}`;
  }

  _closeOcr() {
    // 実行中なら以降のページは処理しない（今のページの認識は裏で終わる）
    this._ocrRunId += 1;
    this._ocrActive = false;
    this.els.ocrModal.classList.remove('is-open');
    this.els.ocrModal.setAttribute('aria-hidden', 'true');
  }

  async _exportOcrPdf() {
    const blob = this._ocrPdfBlob;
    if (!blob) return;
    const name = this._ocrPdfName || makeTimestampFilename('pdf');
    const file = new File([blob], name, { type: 'application/pdf' });
    if (navigator.canShare?.({ files: [file] }) && typeof navigator.share === 'function') {
      try {
        await navigator.share({ files: [file], title: name });
        return;
      } catch (err) {
        if (err?.name === 'AbortError') return;
      }
    }
    downloadMediaItem({ blob, filename: name });
    this.showToast(`${name} をダウンロードしました`);
  }

  _setupQrScanner() {
    this._qrDismissed = { text: null, until: 0 };
    this._qrCurrent = null;
    this._qrHideTimer = null;
    this.qrScanner = new QrScanner({
      videoEl: this.els.video,
      shouldScan: () =>
        Boolean(this.prefs.qrScan) &&
        (this.mode === 'photo' || this.mode === 'square') &&
        !document.hidden &&
        !this.recorder.isRecording() &&
        !this.isCapturing &&
        !this.gallery.isOpen() &&
        !this.els.settingsModal.classList.contains('is-open') &&
        !this.els.ocrModal.classList.contains('is-open'),
      onResult: (text) => this._showQrResult(text),
    });
    this.qrScanner.start();

    this.els.qrResultBtn?.addEventListener('click', () => this._openQrResult());
    this.els.qrResultClose?.addEventListener('click', () => {
      if (this._qrCurrent) {
        // 閉じた直後に同じ QR がまた出てこないよう、しばらく無視する
        this._qrDismissed = { text: this._qrCurrent, until: Date.now() + 8000 };
      }
      this._hideQrResult();
    });
  }

  _showQrResult(text) {
    if (!text) return;
    if (this._qrDismissed.text === text && Date.now() < this._qrDismissed.until) return;
    if (this.mode !== 'photo' && this.mode !== 'square') return;
    this._qrCurrent = text;
    const url = toSafeHttpUrl(text);
    const shown = url ? `${url.host}${url.pathname.length > 1 ? url.pathname : ''}` : text.replace(/\s+/g, ' ');
    this.els.qrResultText.textContent = url ? `${shown} を開く` : `「${shown}」をコピー`;
    this.els.qrResultBtn.setAttribute('aria-label', url ? `QR のリンク ${url.href} を開く` : 'QR の内容をコピー');
    this.els.qrResult.hidden = false;
    // QR が映らなくなってしばらくしたら消す
    clearTimeout(this._qrHideTimer);
    this._qrHideTimer = setTimeout(() => this._hideQrResult(), 4000);
  }

  _hideQrResult() {
    clearTimeout(this._qrHideTimer);
    this._qrHideTimer = null;
    this._qrCurrent = null;
    if (this.els.qrResult) this.els.qrResult.hidden = true;
  }

  async _openQrResult() {
    const text = this._qrCurrent;
    if (!text) return;
    const url = toSafeHttpUrl(text);
    if (url) {
      // http / https 以外（javascript: など）は開かない
      window.open(url.href, '_blank', 'noopener,noreferrer');
      this._hideQrResult();
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      this.showToast('QR の内容をコピーしました');
    } catch {
      this.showToast('コピーできませんでした');
    }
    this._hideQrResult();
  }

  async _setStillShutter(on) {
    if (on) {
      const ok = await this.motionGate.enable({ fromUserGesture: true });
      if (!ok) {
        this.prefs.stillShutter = false;
        savePrefs(this.prefs);
        this._syncStillShutterUI();
        this.showToast('モーションセンサーが使えないため、静止待ちシャッターをオンにできません');
        return;
      }
    } else {
      this.motionGate.disable();
    }
    this.prefs.stillShutter = Boolean(on);
    savePrefs(this.prefs);
    this._syncStillShutterUI();
    this.showToast(
      this.prefs.stillShutter
        ? '静止待ちシャッター：オン（端末が止まった瞬間に撮影）'
        : '静止待ちシャッター：オフ'
    );
  }

  _syncStillShutterUI() {
    const on = Boolean(this.prefs.stillShutter);
    if (this.els.stillShutterBtn) {
      this.els.stillShutterBtn.classList.toggle('is-active', on);
      this.els.stillShutterBtn.classList.toggle('needs-permission', on && this.motionGate.needsPermission);
      this.els.stillShutterBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    if (this.els.settingStillShutter) this.els.settingStillShutter.checked = on;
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
    this.els.app.classList.toggle('is-tray-open', this.trayOpen);
    this.els.chevronTray.classList.toggle('is-open', this.trayOpen);
    this.els.chevronBtn.classList.toggle('is-open', this.trayOpen);
    this.els.chevronBtn.setAttribute('aria-expanded', this.trayOpen ? 'true' : 'false');
    if (this.trayOpen) {
      this._updateFilterPreviews();
      this._syncToneDeckUI();
    }
    this._syncTrayButtons();
    setTimeout(() => {
      this._syncPreviewCanvasSize();
      if (this._needsWebGLPreview()) {
        this._renderPreviewFrameOnce();
      }
    }, 240);
  }

  _syncTrayButtons() {
    this.els.trayProIspBtn.classList.toggle('is-active', Boolean(this.prefs.smartEnhance));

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

    // Sync 2-row iOS 26 deck controls
    if (this.els.deckAspectLabel) {
      this.els.deckAspectLabel.textContent = asp;
    }
    if (this.els.deckAspectBtn) {
      this.els.deckAspectBtn.classList.toggle('is-active', asp !== '4:3');
    }
    if (this.els.deckToolsBtn) {
      const hasToneMod =
        Math.abs(this.camera?.evOffset || 0) > 0.05 ||
        (this.prefs.temperature || 0) !== 0 ||
        (this.prefs.vibrance || 0) !== 0 ||
        (this.prefs.tone || 0) !== 0;
      this.els.deckToolsBtn.classList.toggle(
        'is-active',
        Boolean(
          this.trayOpen ||
            this.prefs.filterId !== 'original' ||
            this.prefs.smartEnhance ||
            this.prefs.timerSec > 0 ||
            this.prefs.gridEnabled ||
            hasToneMod
        )
      );
    }
  }

  _applyPreviewVisuals() {
    if (this._needsWebGLPreview()) {
      if (this.camera.getStream() && !this._previewLoopActive) {
        this._startPreviewLoop();
      }
      this._renderPreviewFrameOnce();
    } else {
      if (this._previewLoopActive) {
        this._stopPreviewLoop();
      }
      this._applyZeroCopyVideoStyles();
    }
  }

  _updateGalleryThumbQuick(record, count) {
    if (this._lastThumbUrl) {
      URL.revokeObjectURL(this._lastThumbUrl);
      this._lastThumbUrl = null;
    }

    const total = Math.max(0, Number(count) || 0);
    this._optimisticMediaCount = total;

    if (!record || total <= 0) {
      this.els.galleryThumbImg.hidden = true;
      this.els.galleryThumbImg.removeAttribute('src');
      this.els.galleryCountBadge.hidden = true;
      return;
    }

    const thumb = record.thumbBlob || (record.type === 'photo' ? record.blob : null);
    if (thumb) {
      this._lastThumbUrl = URL.createObjectURL(thumb);
      this.els.galleryThumbImg.src = this._lastThumbUrl;
      this.els.galleryThumbImg.hidden = false;
    }
    this.els.galleryCountBadge.textContent = total > 99 ? '99+' : String(total);
    this.els.galleryCountBadge.hidden = false;
  }

  _updateGalleryThumb(items) {
    if (!items || items.length === 0) {
      this._updateGalleryThumbQuick(null, 0);
      return;
    }
    this._updateGalleryThumbQuick(items[0], items.length);
  }

  /**
   * ギャラリーから保存（共有 / ダウンロード）した後の処理。
   * 「保存後にアプリ内から自動削除」が ON なら、書き出した項目のうち
   * ♥お気に入り以外をアプリ内ライブラリから削除する。
   * @returns {Promise<{deleted: number, kept: number}>}
   */
  async _handleExportItems(items) {
    const exported = (items || []).filter((i) => i && i.id);
    if (!this.prefs.autoDeleteAfterSave || exported.length === 0) {
      return { deleted: 0, kept: 0 };
    }
    // 書き出し時のスナップショットではなく、最新の ♥ 状態で判定する
    const latest = new Map((this.gallery.allItems || []).map((i) => [i.id, i]));
    const kept = exported.filter((i) => (latest.get(i.id) || i).favorite);
    const deleteIds = exported.filter((i) => !(latest.get(i.id) || i).favorite).map((i) => i.id);
    if (deleteIds.length === 0) {
      return { deleted: 0, kept: kept.length };
    }
    await this._saveQueue;
    await deleteMediaItems(deleteIds);
    await this.gallery.syncAfterRemoval();
    return { deleted: deleteIds.length, kept: kept.length };
  }

  async openSettings() {
    this._syncSettingsUI();
    this._updateSensorInfo();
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
    this.els.settingSmartEnhance.checked = Boolean(this.prefs.smartEnhance);
    this.els.settingMultiFrame.checked = Boolean(this.prefs.multiFrame);
    if (this.els.settingBestShot) this.els.settingBestShot.checked = Boolean(this.prefs.bestShot);
    if (this.els.settingQrScan) this.els.settingQrScan.checked = Boolean(this.prefs.qrScan);
    if (this.els.settingOcrAccurate) this.els.settingOcrAccurate.checked = Boolean(this.prefs.ocrAccurate);
    if (this.els.settingOcrGpu) this.els.settingOcrGpu.checked = Boolean(this.prefs.ocrGpu);
    this._syncBenchmarkUI();
    this._syncStillShutterUI();
    this.els.settingMirror.checked = Boolean(this.prefs.mirrorFront);
    this.els.settingGrid.checked = Boolean(this.prefs.gridEnabled);
    this.els.settingLevel.checked = Boolean(this.prefs.levelEnabled);
    this.els.settingAutoDl.checked = Boolean(this.prefs.autoDownload);
    if (this.els.settingAutoDelete) {
      this.els.settingAutoDelete.checked = Boolean(this.prefs.autoDeleteAfterSave);
    }
    this.els.settingVideoAudio.checked = Boolean(this.prefs.videoAudio);
    this._updateQualityBadge();
    this._syncTrayButtons();
  }

  async _refreshSettingsStorage() {
    await this._saveQueue;
    const { count, totalBytes } = await getStorageSummary();
    this._optimisticMediaCount = count;
    this.els.storageInfo.textContent = `${count}件（${formatBytes(totalBytes)}）`;
    this.els.clearAllBtn.disabled = count === 0;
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
