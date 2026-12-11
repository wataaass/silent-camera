/**
 * 文字認識（OCR）と、文字検索できる PDF の作成
 *
 * - 文字認識は Tesseract.js（Apache-2.0）を使い、端末の中だけで処理する（画像は外へ送らない）
 * - ライブラリと日本語・英語の認識データは、初めて使うときに jsDelivr から読み込む
 *   （本体スクリプトは SRI で改ざんを確認する。認識データは Tesseract.js が IndexedDB に保存し、次回から再取得しない）
 * - 1ページずつ Tesseract が「画像＋透明テキスト」の PDF を作り、複数ページは pdf-lib（MIT）で1つにまとめる
 */

const TESSERACT_SRC = 'https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/tesseract.min.js';
const TESSERACT_SRI = 'sha384-2BQ3U3OdKOb0Uczxqr41I9UvZkzr4V9Hv8uSzMMZAlmhsFClvdZX5wi5fDCzG+tM';
const PDFLIB_SRC = 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js';
const PDFLIB_SRI = 'sha384-weMABwrltA6jWR8DDe9Jp5blk+tZQh7ugpCsF3JwSA53WZM9/14PjS5LAJNHNjAI';

const OCR_LANGS = ['jpn', 'eng'];
const MAX_EDGE = 2400; // 認識と PDF に使う画像の長辺。大きすぎると端末で時間がかかる
const PAGE_DPI = 200; // 長辺 2400px ≒ A4 の長辺になる解像度

const scriptPromises = new Map();

function loadScript(src, integrity, globalName) {
  if (window[globalName]) return Promise.resolve(window[globalName]);
  if (!scriptPromises.has(src)) {
    const p = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src;
      el.async = true;
      el.crossOrigin = 'anonymous';
      if (integrity) el.integrity = integrity;
      el.onload = () => (window[globalName] ? resolve(window[globalName]) : reject(new Error(`${globalName} unavailable`)));
      el.onerror = () => reject(new Error('load failed'));
      document.head.appendChild(el);
    }).catch((err) => {
      scriptPromises.delete(src);
      const e = new Error('文字認識の部品を読み込めませんでした（初めて使うときはネット接続が必要です）');
      e.cause = err;
      throw e;
    });
    scriptPromises.set(src, p);
  }
  return scriptPromises.get(src);
}

/** 日本語の文字の間に入る余計な空白を取る（コピー用のテキストだけに使う） */
export function tidyOcrText(text) {
  if (!text) return '';
  const cjk = '\\u3000-\\u303f\\u3040-\\u30ff\\u3400-\\u9fff\\uff00-\\uffef';
  const re = new RegExp(`([${cjk}])[ \\t]+(?=[${cjk}])`, 'g');
  return text
    .replace(re, '$1')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 写真を認識用・PDF 用の JPEG に縮小する */
export async function prepareOcrImage(blob, maxEdge = MAX_EDGE) {
  const bmp = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    const out = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
    canvas.width = 0;
    canvas.height = 0;
    if (!out) throw new Error('画像を準備できませんでした');
    return out;
  } finally {
    bmp.close?.();
  }
}

export class OcrEngine {
  constructor() {
    this._workerPromise = null;
    this._queue = Promise.resolve();
    this._listeners = new Set();
  }

  /** 進み具合（Tesseract の logger）を受け取る */
  onProgress(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _emit(m) {
    this._listeners.forEach((fn) => {
      try {
        fn(m);
      } catch {
        // ignore listener errors
      }
    });
  }

  get isReady() {
    return Boolean(this._ready);
  }

  /** ライブラリと認識データを読み込む（2回目以降はすぐ返る） */
  warmUp() {
    if (!this._workerPromise) {
      this._workerPromise = (async () => {
        const Tesseract = await loadScript(TESSERACT_SRC, TESSERACT_SRI, 'Tesseract');
        let worker;
        try {
          worker = await Tesseract.createWorker(OCR_LANGS, 1, {
            logger: (m) => this._emit(m),
          });
        } catch (err) {
          const e = new Error('文字認識データを読み込めませんでした（初めて使うときはネット接続が必要です）');
          e.cause = err;
          throw e;
        }
        await worker.setParameters({ user_defined_dpi: String(PAGE_DPI) });
        this._ready = true;
        return worker;
      })().catch((err) => {
        this._workerPromise = null;
        throw err;
      });
    }
    return this._workerPromise;
  }

  /**
   * 1枚の写真を認識し、テキストと1ページの PDF を返す。
   * 認識は1本の worker で順番に処理する。
   */
  recognizePage(photoBlob, { title = 'QuietCam' } = {}) {
    const run = async () => {
      const worker = await this.warmUp();
      const image = await prepareOcrImage(photoBlob);
      const { data } = await worker.recognize(image, { pdfTitle: title }, { text: true, pdf: true });
      const pdfBytes = data.pdf instanceof Uint8Array ? data.pdf : new Uint8Array(data.pdf || []);
      return { text: data.text || '', pdfBytes, confidence: data.confidence };
    };
    const job = this._queue.then(run, run);
    this._queue = job.catch(() => {});
    return job;
  }

  /** 1ページずつの PDF を1つにまとめる */
  async mergePdfs(pdfByteList, { title = 'QuietCam' } = {}) {
    const list = pdfByteList.filter((b) => b && b.length);
    if (!list.length) throw new Error('PDF を作れませんでした');
    if (list.length === 1) return list[0];
    const PDFLib = await loadScript(PDFLIB_SRC, PDFLIB_SRI, 'PDFLib');
    const out = await PDFLib.PDFDocument.create();
    out.setTitle(title);
    out.setProducer('QuietCam');
    for (const bytes of list) {
      const src = await PDFLib.PDFDocument.load(bytes);
      const pages = await out.copyPages(src, src.getPageIndices());
      pages.forEach((pg) => out.addPage(pg));
    }
    return out.save();
  }
}
