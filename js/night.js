/**
 * ナイトモード
 * - NightDetector: プレビューの明るさを小さく縮めて測り、暗さの段階（0=明るい / 1=暗い / 2=とても暗い）を返す。
 *   出入りの境目でちらつかないよう、入るときと出るときのしきい値をずらしている。
 * - captureNightSource: 続けて数コマ取り込み、手ブレのずれを合わせてから重ねてザラつきを減らし、明るく持ち上げる。
 *   動いたもの（前のコマと大きく違う画素）は重ねず、二重に写らないようにする。
 */
import { waitNextVideoFrame } from './isp.js';

// 0〜255 の平均の明るさ。暗いとカメラの自動露出が上がりきって、プレビューの平均が下がってくる
const ENTER_DIM = 62;
const EXIT_DIM = 76;
const ENTER_DARK = 34;
const EXIT_DARK = 44;

export const NIGHT_FRAMES = { 1: 4, 2: 8 };

export class NightDetector {
  constructor() {
    this.level = 0;
    this.mean = 128;
    this._canvas = null;
    this._ctx = null;
  }

  reset() {
    this.level = 0;
    this.mean = 128;
  }

  /** プレビューの明るさを測って暗さの段階を返す。測れないときは前の値のまま */
  sample(videoEl) {
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth) return this.level;
    if (!this._canvas) {
      this._canvas = document.createElement('canvas');
      this._canvas.width = 48;
      this._canvas.height = 36;
      this._ctx = this._canvas.getContext('2d', { willReadFrequently: true });
    }
    try {
      this._ctx.drawImage(videoEl, 0, 0, 48, 36);
      const d = this._ctx.getImageData(0, 0, 48, 36).data;
      let sum = 0;
      for (let i = 0; i < d.length; i += 4) sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
      this.mean = sum / (d.length / 4);
    } catch {
      return this.level;
    }
    this.level = nextLevel(this.level, this.mean);
    return this.level;
  }
}

/** 暗さの段階を、しきい値のずれ（ヒステリシス）つきで決める */
export function nextLevel(level, mean) {
  if (level === 2) {
    if (mean <= EXIT_DARK) return 2;
    return mean <= EXIT_DIM ? 1 : 0;
  }
  if (level === 1) {
    if (mean < ENTER_DARK) return 2;
    return mean <= EXIT_DIM ? 1 : 0;
  }
  if (mean < ENTER_DARK) return 2;
  return mean < ENTER_DIM ? 1 : 0;
}

function grayOf(ctx, w, h) {
  const d = ctx.getImageData(0, 0, w, h).data;
  const g = new Float32Array(w * h);
  for (let p = 0, i = 0; p < g.length; p++, i += 4) g[p] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
  return g;
}

/**
 * ref と cur（同じ大きさの明るさの配列）のずれを、(cx, cy) を中心に ±r の範囲で探す。
 * 返すのは cur の (x+dx, y+dy) が ref の (x, y) に重なる dx, dy。
 * 比べるのは画面の内側 margin より内の画素を step おきに。明るさの差の絶対値の平均が一番小さいところを選ぶ。
 */
export function findShift(ref, cur, w, h, { cx = 0, cy = 0, r = 4, step = 2, margin = 0 } = {}) {
  const m = Math.max(margin, r + Math.abs(cx), r + Math.abs(cy));
  let best = Infinity;
  let bx = cx;
  let by = cy;
  // 全体の明るさが揺れても合うよう、平均の差を引いてから比べる
  let refMean = 0;
  let n0 = 0;
  for (let y = m; y < h - m; y += step) {
    for (let x = m; x < w - m; x += step) {
      refMean += ref[y * w + x];
      n0++;
    }
  }
  if (!n0) return { dx: cx, dy: cy };
  refMean /= n0;
  for (let dy = cy - r; dy <= cy + r; dy++) {
    for (let dx = cx - r; dx <= cx + r; dx++) {
      let curMean = 0;
      for (let y = m; y < h - m; y += step) {
        const row = (y + dy) * w + dx;
        for (let x = m; x < w - m; x += step) curMean += cur[row + x];
      }
      const off = curMean / n0 - refMean;
      let sad = 0;
      for (let y = m; y < h - m && sad < best * n0; y += step) {
        const rrow = y * w;
        const crow = (y + dy) * w + dx;
        for (let x = m; x < w - m; x += step) sad += Math.abs(cur[crow + x] - off - ref[rrow + x]);
      }
      sad /= n0;
      // 同じくらいなら動きの小さいほうを選ぶ
      const score = sad + 0.002 * (Math.abs(dx) + Math.abs(dy));
      if (score < best) {
        best = score;
        bx = dx;
        by = dy;
      }
    }
  }
  return { dx: bx, dy: by };
}

/**
 * 暗いところで撮った絵を明るく持ち上げる。白いところは白のまま（1 → 1）で、暗いところほど強く上げる。
 * 色が変わらないよう、明るさの比で RGB をそろえて上げる。
 */
export function brightenInPlace(data, maxGain) {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < data.length; i += 64) {
    sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    n++;
  }
  const mean = n ? sum / n / 255 : 0.5;
  const gain = Math.min(maxGain, Math.max(1, 0.4 / Math.max(mean, 0.02)));
  if (gain <= 1.02) return 1;
  // 明るさごとの倍率を先に表にしておく
  const lut = new Float32Array(256);
  for (let v = 0; v < 256; v++) {
    const l = v / 255;
    const out = (l * gain) / (1 + l * (gain - 1));
    lut[v] = v === 0 ? gain : out / l;
  }
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const y = (0.2126 * r + 0.7152 * g + 0.0722 * b) | 0;
    const s = lut[y];
    data[i] = Math.min(255, r * s + 0.5);
    data[i + 1] = Math.min(255, g * s + 0.5);
    data[i + 2] = Math.min(255, b * s + 0.5);
  }
  return gain;
}

/**
 * 1コマ目と2コマ目の差から、ザラつき（ノイズ）の大きさを測り、「動いた」とみなす差のしきい値を決める。
 * ノイズの差は重ね、それより明らかに大きい差（動いたもの）だけを外す。
 */
export function estimateThresholds(acc, d, sw, sh, dx, dy, level) {
  const diffs = [];
  const stride = Math.max(1, Math.floor((sw * sh) / 20000));
  for (let p = 0; p < sw * sh; p += stride) {
    const x = p % sw;
    const y = (p / sw) | 0;
    const xx = x + dx;
    const yy = y + dy;
    if (xx < 0 || yy < 0 || xx >= sw || yy >= sh) continue;
    const a = p * 3;
    const i = (yy * sw + xx) * 4;
    diffs.push(Math.abs(d[i] - acc[a]) + Math.abs(d[i + 1] - acc[a + 1]) + Math.abs(d[i + 2] - acc[a + 2]));
  }
  diffs.sort((u, v) => u - v);
  const med = diffs.length ? diffs[diffs.length >> 1] : 0;
  // 2コマの差の中央値はノイズの大きさの目安。動いた画素はこれよりずっと大きい
  const t1 = Math.min(160, Math.max(level >= 2 ? 42 : 34, med * 2.5));
  return { t1, t2: t1 * 2 };
}

/**
 * 続けて frames コマ取り込み、ずれを合わせて重ね、明るく持ち上げた canvas を返す。
 * onProgress(done, total) はコマを取り込むたびに呼ぶ。
 */
export async function captureNightSource({ videoEl, cropRect, frames = 4, level = 1, onProgress = null }) {
  const sw = Math.max(2, cropRect.sw);
  const sh = Math.max(2, cropRect.sh);
  const N = Math.max(2, frames | 0);

  const work = document.createElement('canvas');
  work.width = sw;
  work.height = sh;
  const wctx = work.getContext('2d', { willReadFrequently: true });

  // ずれ探し用の小さい絵（粗い・中くらいの2段）
  const W0 = 256;
  const H0 = Math.max(2, Math.round((sh / sw) * W0));
  const W1 = Math.min(sw, 1024);
  const H1 = Math.max(2, Math.round((sh / sw) * W1));
  const c0 = document.createElement('canvas');
  c0.width = W0;
  c0.height = H0;
  const x0 = c0.getContext('2d', { willReadFrequently: true });
  const c1 = document.createElement('canvas');
  c1.width = W1;
  c1.height = H1;
  const x1 = c1.getContext('2d', { willReadFrequently: true });

  const grab = () => {
    wctx.drawImage(videoEl, cropRect.sx, cropRect.sy, sw, sh, 0, 0, sw, sh);
    x0.drawImage(work, 0, 0, W0, H0);
    x1.drawImage(work, 0, 0, W1, H1);
    return { g0: grayOf(x0, W0, H0), g1: grayOf(x1, W1, H1), img: wctx.getImageData(0, 0, sw, sh) };
  };

  const pixels = sw * sh;
  const acc = new Uint16Array(pixels * 3);
  let ref = null;
  let refPatch = null;
  let used = 0;
  let thresholds = null;
  try {
    for (let f = 0; f < N; f++) {
      if (f > 0) await waitNextVideoFrame(videoEl, 80);
      const fr = grab();
      const d = fr.img.data;
      if (!ref) {
        ref = fr;
        for (let p = 0, i = 0; p < pixels; p++, i += 4) {
          const a = p * 3;
          acc[a] = d[i];
          acc[a + 1] = d[i + 1];
          acc[a + 2] = d[i + 2];
        }
        used = 1;
        onProgress?.(1, N);
        continue;
      }
      // 粗い段 → 中くらいの段 → 元の大きさの段で、ずれを順に細かく合わせる
      const s0 = findShift(ref.g0, fr.g0, W0, H0, { r: 10, step: 2 });
      const k1 = W1 / W0;
      const s1 = findShift(ref.g1, fr.g1, W1, H1, {
        cx: Math.round(s0.dx * k1),
        cy: Math.round(s0.dy * k1),
        r: Math.ceil(k1) + 1,
        step: 4,
      });
      const k2 = sw / W1;
      let dx = Math.round(s1.dx * k2);
      let dy = Math.round(s1.dy * k2);
      if (k2 > 1.01) {
        // 中央の一部だけ元の大きさで確かめる
        const pw = Math.min(sw, 384);
        const ph = Math.min(sh, 384);
        const ox = ((sw - pw) / 2) | 0;
        const oy = ((sh - ph) / 2) | 0;
        const r2 = Math.ceil(k2);
        const pad = r2 + 2;
        const big = (img, sx, sy, w, h) => {
          const g = new Float32Array(w * h);
          const src = img.data;
          for (let y = 0; y < h; y++) {
            const yy = Math.min(sh - 1, Math.max(0, sy + y));
            for (let x = 0; x < w; x++) {
              const xx = Math.min(sw - 1, Math.max(0, sx + x));
              const i = (yy * sw + xx) * 4;
              g[y * w + x] = 0.299 * src[i] + 0.587 * src[i + 1] + 0.114 * src[i + 2];
            }
          }
          return g;
        };
        const bw = pw + 2 * (pad + Math.abs(dx));
        const bh = ph + 2 * (pad + Math.abs(dy));
        const bx = ox - pad - Math.abs(dx);
        const by = oy - pad - Math.abs(dy);
        // 参照フレームは固定。ずれ探しに使う範囲が同じなら、輝度も同一になる。
        if (!refPatch || refPatch.x !== bx || refPatch.y !== by) {
          refPatch = { x: bx, y: by, gray: big(ref.img, bx, by, bw, bh) };
        }
        const curPatch = big(fr.img, bx, by, bw, bh);
        const s2 = findShift(refPatch.gray, curPatch, bw, bh, { cx: dx, cy: dy, r: r2, step: 2 });
        dx = s2.dx;
        dy = s2.dy;
      }

      // 重ねる。いままでの平均と大きく違う画素（動いたもの）は重ねず、平均をそのまま足す
      const k = used;
      if (!thresholds) thresholds = estimateThresholds(acc, d, sw, sh, dx, dy, level);
      const { t1, t2 } = thresholds;
      for (let y = 0; y < sh; y++) {
        const yy = y + dy;
        const rowOk = yy >= 0 && yy < sh;
        for (let x = 0; x < sw; x++) {
          const p = y * sw + x;
          const a = p * 3;
          const mr = acc[a] / k;
          const mg = acc[a + 1] / k;
          const mb = acc[a + 2] / k;
          const xx = x + dx;
          if (!rowOk || xx < 0 || xx >= sw) {
            acc[a] += mr + 0.5;
            acc[a + 1] += mg + 0.5;
            acc[a + 2] += mb + 0.5;
            continue;
          }
          const i = (yy * sw + xx) * 4;
          const r = d[i];
          const g = d[i + 1];
          const b = d[i + 2];
          const diff = Math.abs(r - mr) + Math.abs(g - mg) + Math.abs(b - mb);
          if (diff <= t1) {
            acc[a] += r;
            acc[a + 1] += g;
            acc[a + 2] += b;
          } else if (diff >= t2) {
            acc[a] += mr + 0.5;
            acc[a + 1] += mg + 0.5;
            acc[a + 2] += mb + 0.5;
          } else {
            const w = (t2 - diff) / (t2 - t1);
            acc[a] += mr + (r - mr) * w + 0.5;
            acc[a + 1] += mg + (g - mg) * w + 0.5;
            acc[a + 2] += mb + (b - mb) * w + 0.5;
          }
        }
      }
      used++;
      onProgress?.(used, N);
    }

    // 平均を取って明るく持ち上げる
    const out = ref.img;
    const od = out.data;
    for (let p = 0, i = 0; p < pixels; p++, i += 4) {
      const a = p * 3;
      od[i] = acc[a] / used + 0.5;
      od[i + 1] = acc[a + 1] / used + 0.5;
      od[i + 2] = acc[a + 2] / used + 0.5;
      od[i + 3] = 255;
    }
    const gain = brightenInPlace(od, level >= 2 ? 3 : 2);
    wctx.putImageData(out, 0, 0);
    return { canvas: work, framesUsed: used, gain };
  } catch (err) {
    work.width = 0;
    work.height = 0;
    throw err;
  } finally {
    c0.width = 0;
    c0.height = 0;
    c1.width = 0;
    c1.height = 0;
  }
}
