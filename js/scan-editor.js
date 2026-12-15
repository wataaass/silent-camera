/**
 * 台形補正の範囲を直す画面
 *
 * 写真と、自動で見つけた四隅を表示し、角の丸をドラッグして直せるようにする。
 * open() は「補正する」なら四隅（元画像の画素座標）、「補正しない」なら null を返す。
 */
import { detectDocumentQuad } from './docscan.js';

const LOUPE_SIZE = 112;
const LOUPE_ZOOM = 2.2;

export class ScanEditor {
  constructor() {
    this.root = document.getElementById('scan-editor');
    this.stage = document.getElementById('scan-stage');
    this.canvas = document.getElementById('scan-canvas');
    this.overlay = document.getElementById('scan-overlay');
    this.poly = document.getElementById('scan-poly');
    this.loupe = document.getElementById('scan-loupe');
    this.hint = document.getElementById('scan-hint');
    this.applyBtn = document.getElementById('scan-apply-btn');
    this.skipBtn = document.getElementById('scan-skip-btn');
    this.autoBtn = document.getElementById('scan-auto-btn');
    this.fullBtn = document.getElementById('scan-full-btn');
    this.heading = document.getElementById('scan-heading');
    this.handles = [...this.root.querySelectorAll('.scan-handle')];
    this.corners = null;
    this.source = null;
    this._resolve = null;
    this._queue = Promise.resolve();
    this._layout = { scale: 1, ox: 0, oy: 0 };

    this.applyBtn.addEventListener('click', () => this._finish(this.corners.map((p) => ({ ...p }))));
    this.skipBtn.addEventListener('click', () => this._finish(null));
    this.autoBtn.addEventListener('click', () => this._setCorners(this._detected.corners));
    this.fullBtn.addEventListener('click', () => {
      const { width: w, height: h } = this.source;
      this._setCorners([
        { x: 0, y: 0 },
        { x: w - 1, y: 0 },
        { x: w - 1, y: h - 1 },
        { x: 0, y: h - 1 },
      ]);
    });
    this.handles.forEach((el, i) => this._bindHandle(el, i));
    window.addEventListener('resize', () => {
      if (this.isOpen) this._draw();
    });
    this.root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this._finish(null);
    });
  }

  get isOpen() {
    return this.root.classList.contains('is-open');
  }

  /**
   * 写真を開いて、四隅を決めてもらう。続けて呼ばれたときは、前のものが終わってから開く
   * @param {Blob} blob
   * @param {{ purpose?: 'document' | 'region' }} [options]
   *   document: 書類の台形補正（既定）／ region: 文字を読む範囲を選ぶ
   * @returns {Promise<{corners: {x:number,y:number}[], source: ImageBitmap} | null>}
   */
  open(blob, options = {}) {
    const run = this._queue.then(() => this._openNow(blob, options));
    this._queue = run.catch(() => {});
    return run;
  }

  async _openNow(blob, { purpose = 'document' } = {}) {
    const source = await createImageBitmap(blob);
    this.source = source;
    this._previewDrawn = false;
    this._detected = detectDocumentQuad(source);
    const region = purpose === 'region';
    this.heading.textContent = region ? '読む範囲' : '台形補正';
    this.applyBtn.textContent = region ? '読む' : '補正する';
    this.skipBtn.textContent = region ? 'キャンセル' : '補正しない';
    if (region) {
      this.hint.textContent = '四隅の丸を動かして、読みたいところを囲んでください。斜めでもまっすぐに直して読みます';
    } else {
      this.hint.textContent = this._detected.found
        ? '四隅の丸を動かして、書類の角に合わせられます'
        : '書類の角が見つかりませんでした。四隅の丸を書類の角に合わせてください';
    }
    this.root.classList.add('is-open');
    this.root.setAttribute('aria-hidden', 'false');
    // 範囲を選ぶときは、書類が見つかればその四隅、なければ真ん中あたりから始める
    if (region && !this._detected.found) {
      const { width: w, height: h } = source;
      this._setCorners([
        { x: w * 0.2, y: h * 0.35 },
        { x: w * 0.8, y: h * 0.35 },
        { x: w * 0.8, y: h * 0.65 },
        { x: w * 0.2, y: h * 0.65 },
      ]);
    } else {
      this._setCorners(this._detected.corners);
    }
    this.applyBtn.focus({ preventScroll: true });
    const corners = await new Promise((resolve) => {
      this._resolve = resolve;
    });
    if (!corners) source.close?.();
    return corners ? { corners, source } : null;
  }

  _finish(result) {
    if (!this._resolve) return;
    const resolve = this._resolve;
    this._resolve = null;
    this.root.classList.remove('is-open');
    this.root.setAttribute('aria-hidden', 'true');
    this.loupe.hidden = true;
    this.source = null;
    resolve(result);
  }

  _setCorners(corners) {
    this.corners = corners.map((p) => ({ x: p.x, y: p.y }));
    this._draw();
  }

  _draw() {
    const src = this.source;
    if (!src) return;
    const rect = this.stage.getBoundingClientRect();
    const pad = 22; // 角の丸が画面の外に出ないための余白
    const scale = Math.min((rect.width - pad * 2) / src.width, (rect.height - pad * 2) / src.height);
    const dw = Math.max(1, Math.round(src.width * scale));
    const dh = Math.max(1, Math.round(src.height * scale));
    const ox = Math.round((rect.width - dw) / 2);
    const oy = Math.round((rect.height - dh) / 2);
    this._layout = { scale, ox, oy };

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const previewWidth = Math.round(dw * dpr);
    const previewHeight = Math.round(dh * dpr);
    // 四隅だけの変更では、同じ大きさの元画像を描き直さない。
    if (!this._previewDrawn || this.canvas.width !== previewWidth || this.canvas.height !== previewHeight) {
      this.canvas.width = previewWidth;
      this.canvas.height = previewHeight;
      const ctx = this.canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(src, 0, 0, previewWidth, previewHeight);
      this._previewDrawn = true;
    }
    this.canvas.style.width = `${dw}px`;
    this.canvas.style.height = `${dh}px`;
    this.canvas.style.left = `${ox}px`;
    this.canvas.style.top = `${oy}px`;
    this.overlay.setAttribute('viewBox', `0 0 ${rect.width} ${rect.height}`);
    this._drawQuad();
  }

  _toScreen(p) {
    const { scale, ox, oy } = this._layout;
    return { x: ox + p.x * scale, y: oy + p.y * scale };
  }

  _drawQuad() {
    const pts = this.corners.map((p) => this._toScreen(p));
    this.poly.setAttribute('points', pts.map((p) => `${p.x},${p.y}`).join(' '));
    this.handles.forEach((el, i) => {
      el.style.transform = `translate(${pts[i].x}px, ${pts[i].y}px)`;
    });
    const valid = isConvexQuad(this.corners);
    this.poly.classList.toggle('is-invalid', !valid);
    this.applyBtn.disabled = !valid;
  }

  _bindHandle(el, index) {
    let start = null;
    el.addEventListener('pointerdown', (e) => {
      if (!this.source) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      el.classList.add('is-dragging');
      start = { x: e.clientX, y: e.clientY, corner: { ...this.corners[index] } };
      this._showLoupe(index);
    });
    el.addEventListener('pointermove', (e) => {
      if (!start || !this.source) return;
      const { scale } = this._layout;
      const w = this.source.width;
      const h = this.source.height;
      const x = start.corner.x + (e.clientX - start.x) / scale;
      const y = start.corner.y + (e.clientY - start.y) / scale;
      this.corners[index] = { x: Math.min(w - 1, Math.max(0, x)), y: Math.min(h - 1, Math.max(0, y)) };
      this._drawQuad();
      this._showLoupe(index);
    });
    const end = () => {
      if (!start) return;
      start = null;
      el.classList.remove('is-dragging');
      this.loupe.hidden = true;
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    // キーボードでも少しずつ動かせるようにする
    el.addEventListener('keydown', (e) => {
      if (!this.source) return;
      const step = (e.shiftKey ? 20 : 4) / this._layout.scale;
      const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      if (!d) return;
      e.preventDefault();
      const p = this.corners[index];
      this.corners[index] = {
        x: Math.min(this.source.width - 1, Math.max(0, p.x + d[0])),
        y: Math.min(this.source.height - 1, Math.max(0, p.y + d[1])),
      };
      this._drawQuad();
    });
  }

  /** 指で隠れる角の周りを、反対側の上の隅に拡大して見せる */
  _showLoupe(index) {
    const p = this.corners[index];
    const lctx = this.loupe.getContext('2d');
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const size = Math.round(LOUPE_SIZE * dpr);
    if (this.loupe.width !== size) {
      this.loupe.width = size;
      this.loupe.height = size;
    }
    // 拡大鏡の1画素あたりの元画像の画素
    const srcPerPx = 1 / (this._layout.scale * LOUPE_ZOOM * dpr);
    const half = (size / 2) * srcPerPx;
    lctx.fillStyle = '#000';
    lctx.fillRect(0, 0, size, size);
    lctx.imageSmoothingQuality = 'high';
    lctx.drawImage(this.source, p.x - half, p.y - half, half * 2, half * 2, 0, 0, size, size);
    // 十字
    lctx.strokeStyle = 'rgba(255, 214, 10, 0.95)';
    lctx.lineWidth = 1.5 * dpr;
    lctx.beginPath();
    lctx.moveTo(size / 2, size / 2 - 14 * dpr);
    lctx.lineTo(size / 2, size / 2 + 14 * dpr);
    lctx.moveTo(size / 2 - 14 * dpr, size / 2);
    lctx.lineTo(size / 2 + 14 * dpr, size / 2);
    lctx.stroke();
    const onLeft = this._toScreen(p).x > this.stage.clientWidth / 2;
    this.loupe.classList.toggle('is-left', onLeft);
    this.loupe.hidden = false;
  }
}

function isConvexQuad(q) {
  let sign = 0;
  for (let i = 0; i < 4; i += 1) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const c = q[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-6) return false;
    const s = Math.sign(cross);
    if (!sign) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}
