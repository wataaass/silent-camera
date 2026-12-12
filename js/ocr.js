/**
 * 文字認識（OCR）と、文字検索できる PDF の作成
 *
 * - 文字認識は PaddleOCR（PP-OCRv6 small・Apache-2.0）を ONNX Runtime Web（MIT）で動かし、
 *   端末の中だけで処理する（写真は外へ送らない）。処理は ocr-worker.js の中で行う
 * - モデルと実行エンジンは初回だけダウンロードする（約46MB。2回目からはネット不要）
 * - PDF は pdf-lib（MIT）で作る。写真の上に、見えない文字を認識した位置へ重ねる
 *   （フォントは文字の形を持たない「GlyphLessFont」を使うので、日本語フォントは要らない）
 */

const PDFLIB_SRC = 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js';
const PDFLIB_SRI = 'sha384-weMABwrltA6jWR8DDe9Jp5blk+tZQh7ugpCsF3JwSA53WZM9/14PjS5LAJNHNjAI';

const MAX_EDGE = 2400; // 認識と PDF に使う画像の長辺。大きすぎると端末で時間がかかる
const PAGE_DPI = 200; // 長辺 2400px ≒ A4 の長辺になる解像度

// Tesseract（Apache-2.0）の pdf.ttf。形のない1文字だけを持つ、透明テキスト用のフォント
const GLYPHLESS_FONT_B64 =
  'AAEAAAAKAIAAAwAgT1MvMlbeyJQAAAEoAAAAYGNtYXAACgA0AAABkAAAAB5nbHlmFSJBJAAAAbgAAAAYaGVhZAt48WUAAACsAAAA' +
  'NmhoZWEMAgQCAAAA5AAAACRobXR4BAAAAAAAAYgAAAAIbG9jYQAMAAAAAAGwAAAABm1heHAABAAFAAABCAAAACBuYW1l8usW2gAA' +
  'AdAAAABLcG9zdAABAAEAAAIcAAAAIAABAAAAAQAAsJRxEF8PPPUEBwgAAAAAAM+a/G4AAAAA1MOn8gAAAAAEAAgAAAAAEAACAAAA' +
  'AAAAAAEAAAgA//8AAAQAAAAAAAQAAAEAAAAAAAAAAAAAAAAAAAACAAEAAAACAAQAAQAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAwAA' +
  'AZAABQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAUAAQABAAAAAAAAAAAAAAAAAAAAAAAAAAAAR09PRwBAAAAAAAAB//8AAAABAAGA' +
  'AAAAAAAAAAAAAAAAAAABAAAAAAAABAAAAAAAAAIAAQAAAAAAFAADAAAAAAAUAAYACgAAAAAAAAAAAAAAAAAMAAAAAQAAAAAEAAgA' +
  'AAMAADEhESEEAPwACAAAAAADACoAAAADAAAABQAWAAAAAQAAAAAABQALABYAAwABBAkABQAWAAAAVgBlAHIAcwBpAG8AbgAgADEA' +
  'LgAwVmVyc2lvbiAxLjAAAAEAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAA=';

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
      const e = new Error('PDF を作る部品を読み込めませんでした（初めて使うときはネット接続が必要です）');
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

// ---------- 読み取り後の補正（形の似た字の取り違え） ----------

const KATA = 'ァ-ヴヵヶ';
// カタカナの中に紛れた、形の似た漢字・ひらがな・記号 → カタカナ
const KATA_LOOKALIKE = {
  口: 'ロ', 工: 'エ', 力: 'カ', 夕: 'タ', 卜: 'ト', 二: 'ニ', 八: 'ハ', 才: 'オ', 已: 'コ',
  へ: 'ヘ', べ: 'ベ', ぺ: 'ペ',
};
// ひらがなの中に紛れたカタカナ → ひらがな（形がほぼ同じもの）
const HIRA_LOOKALIKE = { ヘ: 'へ', ベ: 'べ', ペ: 'ぺ' };
const KANJI_LOOKALIKE = Object.keys(KATA_LOOKALIKE).filter((ch) => /\p{Script=Han}/u.test(ch)).join('');
const LOOKALIKE_RE = new RegExp(
  // 前後がカタカナ（口コミ の「口」は言葉なので除く）
  `(?<=[${KATA}ー])(?:口(?!コミ)|[${Object.keys(KATA_LOOKALIKE).join('').replace('口', '')}])(?=[${KATA}ー])` +
    // 長音記号の前の漢字（口ーソン → ローソン）
    `|[${KANJI_LOOKALIKE}](?=ー)` +
    // 言葉の頭でカタカナが2字以上続く（工ネルギー → エネルギー）。体力アップ のように漢字のあとは変えない
    `|(?<![\\p{L}\\p{N}])[工力夕卜才](?=[${KATA}]{2})`,
  'gu'
);
const HIRA_RE = new RegExp(`(?<=[ぁ-ゖ])[${Object.keys(HIRA_LOOKALIKE).join('')}](?=[ぁ-ゖ])`, 'gu');
// カタカナのあとの横棒・漢字の「一」は長音記号（スーパー の ー）。後ろに文字が続く「タイプ-A」などは変えない
const CHOON_RE = new RegExp(`(?<=[${KATA}])[-‐－―—一](?=[${KATA}]|$|[^\\p{L}\\p{N}])`, 'gu');

/**
 * 日本語の読み取り結果によくある、形の似た字の取り違えを直す。
 * 前後がカタカナのときだけ直すので、ふつうの漢字の言葉（口コミ・工場 など）は変えない。
 */
export function fixJapaneseOcr(text) {
  if (!text) return text || '';
  return text
    .replace(CHOON_RE, 'ー')
    .replace(LOOKALIKE_RE, (ch) => KATA_LOOKALIKE[ch] || ch)
    .replace(HIRA_RE, (ch) => HIRA_LOOKALIKE[ch] || ch);
}

/** 写真を縮小し、認識用の画素（RGBA）と PDF 用の JPEG を作る */
export async function prepareOcrImage(blob, maxEdge = MAX_EDGE) {
  const bmp = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
    const width = Math.max(1, Math.round(bmp.width * scale));
    const height = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bmp, 0, 0, width, height);
    const pixels = ctx.getImageData(0, 0, width, height).data;
    const jpeg = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
    canvas.width = 0;
    canvas.height = 0;
    if (!jpeg) throw new Error('画像を準備できませんでした');
    return { width, height, pixels, jpeg };
  } finally {
    bmp.close?.();
  }
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/** Identity-H で書いた文字コード（UTF-16）を、そのまま Unicode に戻す対応表 */
function identityToUnicodeCMap() {
  const ranges = [];
  for (let hi = 0; hi < 256; hi += 1) {
    if (hi >= 0xd8 && hi <= 0xdf) continue; // サロゲートは使わない
    const h = hi.toString(16).padStart(2, '0').toUpperCase();
    ranges.push(`<${h}00> <${h}FF> <${h}00>`);
  }
  const blocks = [];
  for (let i = 0; i < ranges.length; i += 100) {
    const chunk = ranges.slice(i, i + 100);
    blocks.push(`${chunk.length} beginbfrange\n${chunk.join('\n')}\nendbfrange`);
  }
  return [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
    ...blocks,
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n');
}

function embedGlyphlessFont(PDFLib, doc) {
  const { PDFName, PDFString } = PDFLib;
  const ctx = doc.context;
  const ttf = base64ToBytes(GLYPHLESS_FONT_B64);
  const fontFile = ctx.register(ctx.flateStream(ttf, { Length1: ttf.length }));
  const descriptor = ctx.register(
    ctx.obj({
      Type: 'FontDescriptor',
      FontName: 'GlyphLessFont',
      Flags: 5,
      FontBBox: [0, 0, 500, 1000],
      ItalicAngle: 0,
      Ascent: 1000,
      Descent: -1,
      CapHeight: 1000,
      StemV: 80,
      FontFile2: fontFile,
    })
  );
  // どの文字コードも、形のない 1 番のグリフで描く
  const cidToGid = new Uint8Array(65536 * 2);
  for (let i = 1; i < cidToGid.length; i += 2) cidToGid[i] = 1;
  const cidFont = ctx.register(
    ctx.obj({
      Type: 'Font',
      Subtype: 'CIDFontType2',
      BaseFont: 'GlyphLessFont',
      CIDSystemInfo: ctx.obj({
        Registry: PDFString.of('Adobe'),
        Ordering: PDFString.of('Identity'),
        Supplement: 0,
      }),
      FontDescriptor: descriptor,
      DW: 500,
      CIDToGIDMap: ctx.register(ctx.flateStream(cidToGid)),
    })
  );
  const font = ctx.register(
    ctx.obj({
      Type: 'Font',
      Subtype: 'Type0',
      BaseFont: 'GlyphLessFont',
      Encoding: 'Identity-H',
      DescendantFonts: [cidFont],
      ToUnicode: ctx.register(ctx.flateStream(identityToUnicodeCMap())),
    })
  );
  return { key: 'QcOcr', name: PDFName.of('QcOcr'), ref: font };
}

const fmt = (n) => (Number.isFinite(n) ? Number(n.toFixed(3)) : 0);

/**
 * 認識した1行を、見えない文字として置く PDF の命令にする。
 * 4つの角の順番に頼らず、長い辺の向きから「横書き（左→右）」か「縦書き（上→下）」かを決める。
 */
function lineOperators(line, k, pageHeight, fontName) {
  const units = [];
  for (const ch of line.text) {
    const code = ch.codePointAt(0);
    if (code <= 0xffff && (code < 0xd800 || code > 0xdfff)) units.push(code);
  }
  if (!units.length || line.points?.length !== 4) return '';
  const [p0, p1, , p3] = line.points; // 画像の座標（y は下向き）
  const e1 = [p1[0] - p0[0], p1[1] - p0[1]];
  const e2 = [p3[0] - p0[0], p3[1] - p0[1]];
  const len1 = Math.hypot(...e1);
  const len2 = Math.hypot(...e2);
  if (len1 < 0.5 || len2 < 0.5) return '';
  const longVec = len1 >= len2 ? e1 : e2;
  const L = Math.max(len1, len2);
  const H = Math.min(len1, len2);
  const cx = line.points.reduce((s, p) => s + p[0], 0) / 4;
  const cy = line.points.reduce((s, p) => s + p[1], 0) / 4;
  const vertical = units.length > 1 && Math.abs(longVec[1]) > Math.abs(longVec[0]);

  let d = [longVec[0] / L, longVec[1] / L];
  let origin;
  if (!vertical) {
    if (d[0] < 0) d = [-d[0], -d[1]]; // 左から右へ
    const down = [-d[1], d[0]];
    origin = [cx - (d[0] * L) / 2 + (down[0] * H) / 2, cy - (d[1] * L) / 2 + (down[1] * H) / 2]; // 左下
  } else {
    if (d[1] < 0) d = [-d[0], -d[1]]; // 上から下へ
    const right = [d[1], -d[0]];
    origin = [cx - (d[0] * L) / 2 - (right[0] * H) / 2, cy - (d[1] * L) / 2 - (right[1] * H) / 2]; // 左上
  }
  // PDF の座標（y は上向き）に直す
  const ox = origin[0] * k;
  const oy = pageHeight - origin[1] * k;
  const angle = Math.atan2(-d[1], d[0]);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const fontSize = Math.max(1, H * k);
  const scale = ((L * k) / (units.length * fontSize * 0.5)) * 100; // 1文字の幅は 0.5em
  const hex = units.map((c) => c.toString(16).padStart(4, '0')).join('');
  return (
    `BT 3 Tr /${fontName} ${fmt(fontSize)} Tf ${fmt(scale)} Tz ` +
    `${fmt(cos)} ${fmt(sin)} ${fmt(-sin)} ${fmt(cos)} ${fmt(ox)} ${fmt(oy)} Tm <${hex}> Tj ET\n`
  );
}

const isDownloadError = (err) => /ダウンロード|壊れて|辞書/.test(err?.message || '');

// ---------- GPU で動かしている途中にアプリが落ちたかの目印 ----------
// iPhone では GPU の処理でメモリが足りなくなり、アプリごと終了することがある。
// GPU で動かしている間だけ目印を残し、次に開いたときに目印が残っていれば「落ちた」とみなす。
const GPU_INFLIGHT_KEY = 'quietcam_gpu_inflight';
let gpuInflight = 0;

function markGpuWork(delta) {
  gpuInflight = Math.max(0, gpuInflight + delta);
  try {
    if (gpuInflight > 0) localStorage.setItem(GPU_INFLIGHT_KEY, String(Date.now()));
    else localStorage.removeItem(GPU_INFLIGHT_KEY);
  } catch {
    // 保存できない環境では目印を使わない
  }
}

/** 前回 GPU で動かしている途中でアプリが終わったか。調べたら目印は消す */
export function takeGpuCrashMark() {
  try {
    const v = localStorage.getItem(GPU_INFLIGHT_KEY);
    if (v) localStorage.removeItem(GPU_INFLIGHT_KEY);
    return Boolean(v);
  } catch {
    return false;
  }
}

/** GPU を使う設定のときだけ、処理の間に目印を残す */
async function withGpuMark(engine, fn) {
  const gpu = Boolean(engine._options.gpu);
  if (gpu) markGpuWork(1);
  try {
    return await fn();
  } finally {
    if (gpu) markGpuWork(-1);
  }
}

export class OcrEngine {
  /**
   * @param {{ model?: 'small' | 'medium', gpu?: boolean }} [options]
   *   medium は高精度（大きいモデル）。gpu は使える端末で WebGPU を使う（テスト中）
   */
  constructor(options = {}) {
    this._options = { model: 'small', gpu: false, ...options };
    this._backend = null; // 実際に動いている方式: 'wasm' | 'webgpu'
    this._worker = null;
    this._pending = new Map();
    this._nextId = 1;
    this._initPromise = null;
    this._queue = Promise.resolve();
    this._listeners = new Set();
    this._ready = false;
  }

  /** 進み具合を受け取る：{ status: 'loading' | 'ready' | 'recognizing', progress } */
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
    return this._ready;
  }

  _ensureWorker() {
    if (this._worker) return this._worker;
    const worker = new Worker(new URL('./ocr-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      const msg = e.data || {};
      if (msg.type === 'progress') {
        if (msg.status === 'ready' && msg.backend) this._backend = msg.backend;
        this._emit(msg);
        return;
      }
      const job = this._pending.get(msg.id);
      if (!job) return;
      this._pending.delete(msg.id);
      if (msg.type === 'error') job.reject(new Error(msg.message));
      else job.resolve(msg.result);
    };
    worker.onerror = (e) => {
      e.preventDefault?.();
      this._resetWorker(new Error('文字認識を始められませんでした（この端末のブラウザでは使えない可能性があります）'));
    };
    this._worker = worker;
    // 最初のメッセージで設定を渡す（ワーカーはメッセージを順番に処理する）
    worker.postMessage({ type: 'configure', id: 0, options: this._options });
    return worker;
  }

  get model() {
    return this._options.model;
  }

  /** 使うモデルを切り替える。認識の途中なら、それが終わってから切り替える */
  setModel(model) {
    const next = model === 'medium' ? 'medium' : 'small';
    if (next === this._options.model) return;
    this._options = { ...this._options, model: next };
    this._queue = this._queue
      .catch(() => {})
      .then(() => {
        if (this._worker) this._resetWorker(new Error('文字認識の設定を変えたため中止しました'));
      });
  }

  /** 実際に動いている方式（準備ができるまでは null） */
  get backend() {
    return this._backend;
  }

  /** GPU で動かすかを切り替える。認識の途中なら、それが終わってから切り替える */
  setGpu(on) {
    const next = Boolean(on);
    if (next === Boolean(this._options.gpu)) return;
    this._options = { ...this._options, gpu: next };
    this._queue = this._queue
      .catch(() => {})
      .then(() => {
        if (this._worker) this._resetWorker(new Error('文字認識の設定を変えたため中止しました'));
      });
  }

  /** 認識の途中のものが無いか */
  get isIdle() {
    return this._pending.size === 0;
  }

  /** ワーカーを止める（速さを比べるときの一時的なエンジンや、メモリを空けたいとき用） */
  dispose() {
    this._resetWorker(new Error('文字認識を終了しました'));
  }

  _resetWorker(err) {
    this._worker?.terminate();
    this._worker = null;
    this._initPromise = null;
    this._ready = false;
    this._backend = null;
    const pending = [...this._pending.values()];
    this._pending.clear();
    pending.forEach((job) => job.reject(err));
  }

  _call(message, transfer = []) {
    const worker = this._ensureWorker();
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      worker.postMessage({ ...message, id }, transfer);
    });
  }

  /** モデルを読み込む（2回目以降はすぐ返る） */
  warmUp() {
    if (!this._initPromise) {
      this._initPromise = withGpuMark(this, () => this._call({ type: 'init' }))
        .catch((err) => {
          // GPU で始められなかったら、今までの方式でもう一度だけ試す（設定はそのまま）
          if (!this._options.gpu || isDownloadError(err)) throw err;
          this._options = { ...this._options, gpu: false };
          this._worker?.terminate();
          this._worker = null;
          return this._call({ type: 'init' });
        })
        .catch((err) => {
          // 複数スレッドで始められない端末では、1スレッドでもう一度だけ試す
          if (this._options.threads === 1 || !self.crossOriginIsolated || isDownloadError(err)) throw err;
          this._options = { ...this._options, threads: 1 };
          this._worker?.terminate();
          this._worker = null;
          return this._call({ type: 'init' });
        })
        .then(() => {
          this._ready = true;
          // 以前の Tesseract が保存していた認識データ（数MB）は、もう使わないので消す
          try {
            indexedDB.deleteDatabase('keyval-store');
          } catch {
            // ignore
          }
        })
        .catch((err) => {
          this._initPromise = null;
          throw err;
        });
    }
    return this._initPromise;
  }

  /**
   * 1枚の写真を認識し、テキストと PDF 1ページ分の材料を返す。
   * 認識は1本のワーカーで順番に処理する。
   */
  recognizePage(photoBlob) {
    const run = async () => {
      await this.warmUp();
      const { width, height, pixels, jpeg } = await prepareOcrImage(photoBlob);
      const buffer = pixels.buffer;
      const result = await withGpuMark(this, () =>
        this._call({ type: 'recognize', width, height, buffer }, [buffer])
      );
      const lines = (result.lines || []).map((line) => ({ ...line, text: fixJapaneseOcr(line.text) }));
      return {
        text: fixJapaneseOcr(result.text || ''),
        confidence: result.confidence,
        page: { width, height, jpeg, lines },
      };
    };
    const job = this._queue.then(run, run);
    this._queue = job.catch(() => {});
    return job;
  }

  /** 認識したページから、文字検索できる PDF を1つ作る */
  async buildPdf(pages, { title = 'QuietCam' } = {}) {
    const list = (pages || []).filter((p) => p && p.jpeg);
    if (!list.length) throw new Error('PDF を作れませんでした');
    const PDFLib = await loadScript(PDFLIB_SRC, PDFLIB_SRI, 'PDFLib');
    const doc = await PDFLib.PDFDocument.create();
    doc.setTitle(title);
    doc.setProducer('QuietCam');
    doc.setCreator('QuietCam');
    const font = embedGlyphlessFont(PDFLib, doc);
    const k = 72 / PAGE_DPI;
    for (const pg of list) {
      const pageWidth = pg.width * k;
      const pageHeight = pg.height * k;
      const page = doc.addPage([pageWidth, pageHeight]);
      const img = await doc.embedJpg(new Uint8Array(await pg.jpeg.arrayBuffer()));
      page.drawImage(img, { x: 0, y: 0, width: pageWidth, height: pageHeight });
      const ops = pg.lines.map((line) => lineOperators(line, k, pageHeight, font.key)).join('');
      if (ops) {
        page.node.setFontDictionary(font.name, font.ref);
        page.node.addContentStream(doc.context.register(doc.context.flateStream(ops)));
      }
    }
    return doc.save();
  }
}
