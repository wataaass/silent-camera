/**
 * 手ぶれ対策
 * - MotionGate: ジャイロ（devicemotion の rotationRate）を見て、端末が止まった瞬間まで撮影を待つ
 * - pickSharpestFrame: 直後の数フレームからいちばんブレの少ない1枚を選ぶ（ベストショット選択）
 */

import { waitNextVideoFrame } from './isp.js';

const STILL_THRESHOLD_DEG = 3; // この角速度（度/秒）未満を「静止」とみなす
const STILL_HOLD_MS = 90; // 静止がこの時間続いたら撮影
const STILL_TIMEOUT_MS = 800; // 静止しなくてもこの時間で撮影
const NO_SENSOR_GRACE_MS = 250; // この時間イベントが来なければセンサーなしとして待たない

export class MotionGate {
  constructor() {
    this.active = false;
    this.lastRate = null; // 度/秒
    this.lastEventAt = 0;
    this.granted = false;
    this._onMotion = this._onMotion.bind(this);
  }

  /**
   * センサーの受信を始める。iOS で許可を求めるには、ユーザー操作の中で
   * fromUserGesture: true を付けて呼ぶ（起動時は許可を求めずに受信だけ始める）。
   */
  async enable({ fromUserGesture = false } = {}) {
    if (typeof window === 'undefined' || typeof DeviceMotionEvent === 'undefined') {
      return false;
    }
    const needsAsk = typeof DeviceMotionEvent.requestPermission === 'function';
    if (fromUserGesture && needsAsk) {
      try {
        const res = await DeviceMotionEvent.requestPermission();
        if (res !== 'granted') return false;
        this.granted = true;
      } catch {
        // デスクトップのエミュレーションなどでは呼べないことがある
      }
    } else if (!needsAsk) {
      this.granted = true;
    }
    if (!this.active) {
      window.addEventListener('devicemotion', this._onMotion, true);
      this.active = true;
    }
    return true;
  }

  /**
   * センサーを使うのにユーザーの許可（タップ）が要る状態か。
   * iPhone は許可がページを開き直すと消えるため、起動直後はこの状態になる。
   */
  get needsPermission() {
    return (
      typeof DeviceMotionEvent !== 'undefined' &&
      typeof DeviceMotionEvent.requestPermission === 'function' &&
      !this.granted &&
      !this.hasData
    );
  }

  /** 実際にジャイロの値を受け取れているか */
  get hasData() {
    return this.lastEventAt > 0;
  }

  disable() {
    if (!this.active) return;
    window.removeEventListener('devicemotion', this._onMotion, true);
    this.active = false;
    this.lastRate = null;
    this.lastEventAt = 0;
  }

  _onMotion(e) {
    const r = e.rotationRate;
    if (!r || (r.alpha == null && r.beta == null && r.gamma == null)) return;
    const mag = Math.hypot(r.alpha || 0, r.beta || 0, r.gamma || 0);
    // 軽く平滑化してノイズで誤判定しないようにする
    this.lastRate = this.lastRate == null ? mag : this.lastRate * 0.4 + mag * 0.6;
    const first = this.lastEventAt === 0;
    this.lastEventAt = performance.now();
    if (first) this.onFirstData?.();
  }

  /**
   * 端末が静止するまで待つ。
   * @returns {Promise<{waitedMs: number, still: boolean, sensor: boolean}>}
   */
  waitForStill({
    threshold = STILL_THRESHOLD_DEG,
    holdMs = STILL_HOLD_MS,
    timeoutMs = STILL_TIMEOUT_MS,
    signal,
  } = {}) {
    const start = performance.now();
    return new Promise((resolve) => {
      if (!this.active) {
        resolve({ waitedMs: 0, still: false, sensor: false });
        return;
      }
      let stillSince = 0;
      const tick = () => {
        const now = performance.now();
        const elapsed = now - start;
        if (signal?.aborted) {
          resolve({ waitedMs: elapsed, still: false, sensor: true });
          return;
        }
        const fresh = this.lastEventAt && now - this.lastEventAt < 200;
        if (!fresh) {
          if (elapsed >= NO_SENSOR_GRACE_MS) {
            resolve({ waitedMs: elapsed, still: false, sensor: false });
            return;
          }
        } else if (this.lastRate < threshold) {
          if (!stillSince) stillSince = now;
          if (now - stillSince >= holdMs) {
            resolve({ waitedMs: elapsed, still: true, sensor: true });
            return;
          }
        } else {
          stillSince = 0;
        }
        if (elapsed >= timeoutMs) {
          resolve({ waitedMs: elapsed, still: false, sensor: Boolean(fresh) });
          return;
        }
        setTimeout(tick, 16);
      };
      tick();
    });
  }
}

/**
 * 画像の中央部分のシャープさ（ラプラシアンの分散）を返す。値が大きいほどブレが少ない。
 * 縮小するとブレが見えなくなるので、等倍で中央を切り出して測る。
 */
export function measureSharpness(source, srcW, srcH, scratch) {
  const size = Math.max(16, Math.min(360, srcW, srcH));
  const canvas = scratch || document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const sx = Math.max(0, Math.floor((srcW - size) / 2));
  const sy = Math.max(0, Math.floor((srcH - size) / 2));
  ctx.drawImage(source, sx, sy, size, size, 0, 0, size, size);
  const { data } = ctx.getImageData(0, 0, size, size);
  return laplacianVariance(data, size, size);
}

export function laplacianVariance(rgba, w, h) {
  const lum = new Float32Array(w * h);
  for (let i = 0, p = 0; i < lum.length; i += 1, p += 4) {
    lum[i] = rgba[p] * 0.299 + rgba[p + 1] * 0.587 + rgba[p + 2] * 0.114;
  }
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let y = 1; y < h - 1; y += 1) {
    const row = y * w;
    for (let x = 1; x < w - 1; x += 1) {
      const i = row + x;
      const v = lum[i - w] + lum[i + w] + lum[i - 1] + lum[i + 1] - 4 * lum[i];
      sum += v;
      sumSq += v * v;
      n += 1;
    }
  }
  if (!n) return 0;
  const mean = sum / n;
  return sumSq / n - mean * mean;
}

/**
 * 映像から連続で count フレームを切り出し、いちばんシャープな1枚を ImageBitmap で返す。
 * 返す bitmap は cropRect で切り抜き済み（呼び出し側で close() すること）。
 * 使えない環境では null を返す（呼び出し側は通常の1枚撮影にフォールバックする）。
 */
export async function pickSharpestFrame(videoEl, cropRect, { count = 4 } = {}) {
  if (typeof createImageBitmap !== 'function') return null;
  const { sx, sy, sw, sh } = cropRect;
  const scratch = document.createElement('canvas');
  let best = null;
  let bestScore = -1;
  let bestIndex = 0;
  let frames = 0;
  try {
    for (let i = 0; i < count; i += 1) {
      if (i > 0) await waitNextVideoFrame(videoEl, 70);
      let bmp;
      try {
        bmp = await createImageBitmap(videoEl, sx, sy, sw, sh);
      } catch {
        break;
      }
      frames += 1;
      const score = measureSharpness(bmp, sw, sh, scratch);
      if (score > bestScore) {
        best?.close?.();
        best = bmp;
        bestScore = score;
        bestIndex = i;
      } else {
        bmp.close?.();
      }
    }
  } finally {
    scratch.width = 0;
    scratch.height = 0;
  }
  if (!best) return null;
  return { bitmap: best, score: bestScore, index: bestIndex, frames };
}
