/**
 * QR コード読み取り
 * - BarcodeDetector があればそれを使う（Android の Chrome など）
 * - なければ同梱の jsQR を初回だけ読み込んで使う（iPhone の Safari など）
 * 撮影の邪魔をしないよう、縮小したフレームを一定間隔で調べるだけにする。
 */

const SCAN_INTERVAL_MS = 600;
const MAX_SCAN_EDGE = 640;
const JSQR_SRC = './js/vendor/jsQR.min.js';

let jsQrPromise = null;

function loadJsQr() {
  if (typeof window !== 'undefined' && typeof window.jsQR === 'function') {
    return Promise.resolve(window.jsQR);
  }
  if (!jsQrPromise) {
    jsQrPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = JSQR_SRC;
      script.async = true;
      script.onload = () =>
        typeof window.jsQR === 'function' ? resolve(window.jsQR) : reject(new Error('jsQR unavailable'));
      script.onerror = () => reject(new Error('jsQR failed to load'));
      document.head.appendChild(script);
    }).catch((err) => {
      jsQrPromise = null;
      throw err;
    });
  }
  return jsQrPromise;
}

async function createNativeDetector() {
  if (typeof window === 'undefined' || typeof window.BarcodeDetector !== 'function') return null;
  try {
    const formats = await window.BarcodeDetector.getSupportedFormats?.();
    if (Array.isArray(formats) && !formats.includes('qr_code')) return null;
    return new window.BarcodeDetector({ formats: ['qr_code'] });
  } catch {
    return null;
  }
}

/** http / https の URL ならその URL を返す。それ以外（javascript: など）は null */
export function toSafeHttpUrl(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url;
  } catch {
    return null;
  }
}

export class QrScanner {
  constructor({ videoEl, shouldScan, onResult }) {
    this.videoEl = videoEl;
    this.shouldScan = shouldScan;
    this.onResult = onResult;
    this._timer = null;
    this._running = false;
    this._busy = false;
    this._native = undefined; // undefined: 未確認 / null: 使えない
    this._canvas = null;
  }

  start() {
    if (this._running) return;
    this._running = true;
    this._schedule(SCAN_INTERVAL_MS);
  }

  stop() {
    this._running = false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (this._canvas) {
      this._canvas.width = 0;
      this._canvas.height = 0;
      this._canvas = null;
    }
  }

  _schedule(delay) {
    if (!this._running) return;
    this._timer = setTimeout(() => this._tick(), delay);
  }

  async _tick() {
    this._timer = null;
    if (!this._running) return;
    try {
      if (!this._busy && this.shouldScan?.()) {
        this._busy = true;
        const text = await this.scanOnce();
        if (text && this._running) this.onResult?.(text);
      }
    } catch {
      // 読み取りの失敗は無視して次の周期で再試行する
    } finally {
      this._busy = false;
      this._schedule(SCAN_INTERVAL_MS);
    }
  }

  /** 今の映像を1回だけ調べ、QR の中身（文字列）を返す。見つからなければ null */
  async scanOnce() {
    const video = this.videoEl;
    const vw = video?.videoWidth || 0;
    const vh = video?.videoHeight || 0;
    if (!vw || !vh || video.readyState < 2) return null;

    if (this._native === undefined) {
      this._native = await createNativeDetector();
    }
    if (this._native) {
      try {
        const codes = await this._native.detect(video);
        const hit = codes?.find((c) => c && c.rawValue);
        return hit ? hit.rawValue : null;
      } catch {
        // detect が使えない環境なら jsQR に切り替える
        this._native = null;
      }
    }

    const jsQR = await loadJsQr();
    const scale = Math.min(1, MAX_SCAN_EDGE / Math.max(vw, vh));
    const w = Math.max(1, Math.round(vw * scale));
    const h = Math.max(1, Math.round(vh * scale));
    if (!this._canvas) this._canvas = document.createElement('canvas');
    const canvas = this._canvas;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(video, 0, 0, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);
    const result = jsQR(data, w, h, { inversionAttempts: 'dontInvert' });
    return result && result.data ? result.data : null;
  }
}
