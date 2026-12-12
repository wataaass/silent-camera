/**
 * 文字認識ワーカー（PaddleOCR PP-OCRv6 small を ONNX Runtime Web で動かす）
 *
 * - 画面が固まらないよう、検出・認識はすべてこのワーカーの中で行う
 * - モデルと実行エンジン（wasm）は初回だけダウンロードし、SHA-256 で中身を確かめてから
 *   Cache Storage に保存する。2回目からはネットに接続しなくても動く
 * - 写真は外へ送らない（ネットへ出るのは上のファイルの取得だけ）
 */
import { PaddleOcrService, parseRecognitionDictionary } from './vendor/paddleocr/paddleocr.min.mjs';

const CACHE_PREFIX = 'quietcam-ocr-';
const CACHE_NAME = `${CACHE_PREFIX}v1`;

// 改ざん確認のため、取得するファイルは版を固定し、SHA-256 と大きさを持っておく
const ASSETS = {
  // GPU（WebGPU）で動かすときの実行エンジン。設定でオンにしたときだけダウンロードする
  wasmGpu: {
    url: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.asyncify.wasm',
    sha256: 'ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec',
    size: 28747738,
  },
  wasm: {
    url: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm',
    sha256: '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d',
    size: 14848852,
  },
  det: {
    url: 'https://huggingface.co/PaddlePaddle/PP-OCRv6_small_det_onnx/resolve/28fe5895c24fd108c19eb3e8479f4ab385fbfc62/inference.onnx',
    sha256: 'd73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e',
    size: 9880512,
  },
  rec: {
    url: 'https://huggingface.co/PaddlePaddle/PP-OCRv6_small_rec_onnx/resolve/b8f84f0b80c529de40b4fbb3544b84fa7233a513/inference.onnx',
    sha256: '5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634',
    size: 21159378,
  },
  // 高精度（設定でオンにしたときだけ使う）
  detMedium: {
    url: 'https://huggingface.co/PaddlePaddle/PP-OCRv6_medium_det_onnx/resolve/61323801669c338b7891481ec7bac61ce31b576a/inference.onnx',
    sha256: 'eb13b44b25bb36f89528b68720af8a61d9cf381176107f465db1757b65d086e1',
    size: 62032837,
  },
  recMedium: {
    url: 'https://huggingface.co/PaddlePaddle/PP-OCRv6_medium_rec_onnx/resolve/50c7eacafc52fa7bcf4194e8cd08e46f8558504b/inference.onnx',
    sha256: '9c09abf0957f7968c7586464b7397b84ad2387a0497a351af40e9acc71b673ba',
    size: 76554979,
  },
};
const DICT_URL = new URL('./vendor/ppocr/ppocrv6_small_dict.txt', import.meta.url).href;

// 写真の中の小さな文字も拾えるよう、検出のしきい値を少し下げている
const DETECTION_OPTIONS = {
  maxSideLength: 960,
  textPixelThreshold: 0.2,
  boxScoreThreshold: 0.4,
  scoreMode: 'slow',
  minimumAreaThreshold: 4,
};

const post = (msg) => self.postMessage(msg);

async function sha256Hex(buf) {
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function openCache() {
  try {
    const cache = await self.caches.open(CACHE_NAME);
    // 古い版のモデルは消す
    const keys = await self.caches.keys();
    await Promise.all(
      keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME).map((k) => self.caches.delete(k))
    );
    return cache;
  } catch {
    return null; // 保存できない環境でも、毎回ダウンロードすれば動く
  }
}

async function loadAsset(cache, asset, onBytes) {
  if (cache) {
    const hit = await cache.match(asset.url);
    if (hit) {
      const buf = await hit.arrayBuffer();
      if (buf.byteLength === asset.size) {
        onBytes(asset.size);
        return buf;
      }
    }
  }
  let res;
  try {
    res = await fetch(asset.url, { credentials: 'omit' });
  } catch (err) {
    const e = new Error('文字認識データをダウンロードできませんでした（初めて使うときはネット接続が必要です）');
    e.cause = err;
    throw e;
  }
  if (!res.ok) throw new Error(`文字認識データをダウンロードできませんでした（${res.status}）`);

  const out = new Uint8Array(asset.size);
  let received = 0;
  if (res.body?.getReader) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (received + value.length > asset.size) throw new Error('文字認識データの大きさが想定と違います');
      out.set(value, received);
      received += value.length;
      onBytes(received);
    }
  } else {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > asset.size) throw new Error('文字認識データの大きさが想定と違います');
    out.set(buf);
    received = buf.length;
    onBytes(received);
  }
  if (received !== asset.size || (await sha256Hex(out)) !== asset.sha256) {
    throw new Error('文字認識データが壊れているため使えません。通信の良い場所でもう一度お試しください');
  }
  if (cache) {
    try {
      await cache.put(
        asset.url,
        new Response(out, { headers: { 'Content-Type': 'application/octet-stream' } })
      );
    } catch {
      // 空き容量が足りないときは保存せずに使う（次回また取得する）
    }
  }
  return out.buffer;
}

/**
 * 日本語で使わない漢字（簡体字など）を認識の候補から外すための印を作る。
 * Shift_JIS（JIS 第1・第2水準＋機種依存文字）で表せない漢字を「使わない」とみなす。
 */
function buildExcludedClasses(dictionary) {
  const decoder = new TextDecoder('shift_jis');
  const sjis = new Set();
  const pair = new Uint8Array(2);
  for (let a = 0x81; a <= 0xfc; a += 1) {
    if (a > 0x9f && a < 0xe0) continue;
    pair[0] = a;
    for (let b = 0x40; b <= 0xfc; b += 1) {
      if (b === 0x7f) continue;
      pair[1] = b;
      const s = decoder.decode(pair);
      if (s.length === 1 && s !== '�') sjis.add(s);
    }
  }
  // 出力の 0 番は CTC の空白なので、辞書の i 番目は i+1 番目の出力になる
  const excluded = new Uint8Array(dictionary.length + 2);
  const han = /\p{Script=Han}/u;
  dictionary.forEach((ch, i) => {
    if (ch.length === 1 && han.test(ch) && !sjis.has(ch)) excluded[i + 1] = 1;
  });
  return excluded;
}

/** 認識モデルの出力から、日本語で使わない漢字が選ばれないようにする */
function suppressExcluded(tensor, excluded) {
  const dims = tensor?.dims;
  if (!dims || dims.length !== 3 || !(tensor.data instanceof Float32Array)) return;
  const C = dims[2];
  if (C > excluded.length) return;
  const data = tensor.data;
  for (let o = 0; o < data.length; o += C) {
    for (;;) {
      let best = 0;
      let bestScore = -Infinity;
      for (let i = 0; i < C; i += 1) {
        if (data[o + i] > bestScore) {
          bestScore = data[o + i];
          best = i;
        }
      }
      if (!excluded[best]) break;
      data[o + best] = -Infinity;
    }
  }
}

// 実行エンジン（onnxruntime-web）。GPU を使うかどうかで読み込むファイルが違う
let ort = null;

/** この端末のブラウザで WebGPU が使えるか（ワーカーの中から確かめる） */
async function webGpuAvailable() {
  try {
    if (!self.navigator?.gpu) return false;
    const adapter = await self.navigator.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

function wrapOrt(excluded, { gpu = false } = {}) {
  const wrapSession = (session) =>
    new Proxy(session, {
      get(target, key) {
        if (key === 'run') {
          return async (...args) => {
            const out = await target.run(...args);
            Object.values(out).forEach((t) => suppressExcluded(t, excluded));
            return out;
          };
        }
        const v = target[key];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  return {
    ...ort,
    InferenceSession: {
      create: async (model, options = {}) =>
        wrapSession(
          await ort.InferenceSession.create(
            model,
            gpu ? { ...options, executionProviders: ['webgpu', 'wasm'], logSeverityLevel: 3 } : options
          )
        ),
    },
  };
}

let enginePromise = null;
// 画面側から 'configure' で変えられる設定。エンジンを作る前に決める
// model: 'small' | 'medium'、threads: 1 にすると複数スレッドを使わない（うまく動かなかったときの戻り先）
// gpu: true なら、使える端末では WebGPU で動かす（テスト中の機能）
let config = { model: 'small' };

/** 使うスレッドの数。ページが cross-origin isolated のときだけ複数にできる */
function threadCount() {
  if (Number.isInteger(config.threads) && config.threads > 0) return config.threads;
  if (!self.crossOriginIsolated) return 1;
  const cores = Number(self.navigator?.hardwareConcurrency) || 1;
  return Math.max(1, Math.min(4, cores));
}

/**
 * 認識の入力幅を行ごとに決める。
 * ライブラリは「いちばん長い行」の幅に全部の行をそろえて余白を足すので、
 * 長い行が1本あると短い行まで何倍も計算することになる。
 */
function usePerLineWidth(service) {
  const rec = service?.recognitionService;
  if (!rec || typeof rec.calculateBatchMaxWhRatio !== 'function') return;
  rec.calculateBatchMaxWhRatio = (_boxes, options) => options.imageWidth / options.imageHeight;
}

function initEngine() {
  if (!enginePromise) {
    enginePromise = (async () => {
      const cache = await openCache();
      const medium = config.model === 'medium';
      // GPU は設定でオンにしていて、この端末で使えるときだけ。使えなければ今までの方式で動かす
      const gpu = Boolean(config.gpu) && (await webGpuAvailable());
      ort = gpu
        ? await import('./vendor/ort/ort.webgpu.bundle.min.mjs')
        : await import('./vendor/ort/ort.wasm.bundle.min.mjs');
      // GPU のときに出る「一部の計算は CPU で行う」などの注意書きは、動作に影響しないので出さない
      ort.env.logLevel = 'error';
      const list = [
        gpu ? ASSETS.wasmGpu : ASSETS.wasm,
        medium ? ASSETS.detMedium : ASSETS.det,
        medium ? ASSETS.recMedium : ASSETS.rec,
      ];
      const total = list.reduce((s, a) => s + a.size, 0);
      const loaded = list.map(() => 0);
      let lastSent = 0;
      const report = () => {
        const sum = loaded.reduce((s, n) => s + n, 0);
        const now = Date.now();
        if (sum < total && now - lastSent < 150) return;
        lastSent = now;
        post({ type: 'progress', status: 'loading', progress: sum / total, loaded: sum, total });
      };
      const [wasm, det, rec, dictText] = await Promise.all([
        ...list.map((a, i) =>
          loadAsset(cache, a, (n) => {
            loaded[i] = n;
            report();
          })
        ),
        fetch(DICT_URL).then((r) => {
          if (!r.ok) throw new Error('文字認識の辞書を読み込めませんでした');
          return r.text();
        }),
      ]);

      ort.env.wasm.wasmBinary = wasm;
      // 複数スレッドは、Service Worker がページを cross-origin isolated にしたときだけ使える
      ort.env.wasm.numThreads = threadCount();
      ort.env.wasm.proxy = false;

      const dictionary = parseRecognitionDictionary(dictText);
      const service = await PaddleOcrService.createInstance({
        ort: wrapOrt(buildExcludedClasses(dictionary), { gpu }),
        modelPreset: medium ? 'PP-OCRv6_medium' : 'PP-OCRv6_small',
        detection: { modelBuffer: det, ...DETECTION_OPTIONS },
        recognition: { modelBuffer: rec, charactersDictionary: dictionary },
      });
      usePerLineWidth(service);
      post({
        type: 'progress',
        status: 'ready',
        progress: 1,
        threads: ort.env.wasm.numThreads,
        backend: gpu ? 'webgpu' : 'wasm',
        gpuRequested: Boolean(config.gpu),
      });
      return service;
    })().catch((err) => {
      enginePromise = null;
      throw err;
    });
  }
  return enginePromise;
}

function boxPoints(box) {
  if (box?.points?.length === 4) return box.points.map((p) => [p.x, p.y]);
  const { x = 0, y = 0, width = 0, height = 0 } = box || {};
  return [
    [x, y],
    [x + width, y],
    [x + width, y + height],
    [x, y + height],
  ];
}

async function recognize({ width, height, buffer }) {
  const service = await initEngine();
  const results = await service.recognize(
    { width, height, data: new Uint8Array(buffer) },
    {
      onProgress(ev) {
        if (ev?.type === 'det') {
          post({ type: 'progress', status: 'recognizing', progress: 0.1 });
        } else if (ev?.type === 'rec' && ev.progress?.total) {
          post({
            type: 'progress',
            status: 'recognizing',
            progress: 0.1 + 0.9 * (ev.progress.current / ev.progress.total),
          });
        }
      },
    }
  );
  const processed = service.processRecognition(results);
  const lines = [];
  for (const row of processed.lines || []) {
    for (const r of row) {
      const text = (r.text || '').trim();
      if (text) lines.push({ text, points: boxPoints(r.box), confidence: r.confidence });
    }
  }
  return { text: processed.text || '', lines, confidence: processed.confidence };
}

self.onmessage = async (e) => {
  const msg = e.data || {};
  try {
    if (msg.type === 'configure') {
      if (!enginePromise) config = { ...config, ...(msg.options || {}) };
      post({ type: 'done', id: msg.id });
    } else if (msg.type === 'init') {
      await initEngine();
      post({ type: 'done', id: msg.id });
    } else if (msg.type === 'recognize') {
      const result = await recognize(msg);
      post({ type: 'done', id: msg.id, result });
    }
  } catch (err) {
    post({ type: 'error', id: msg.id, message: err?.message || '文字認識に失敗しました' });
  }
};
