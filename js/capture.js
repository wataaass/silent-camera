import { drawFilteredToCanvas, getFilterById } from './filters.js';
import { pickSharpestFrame } from './stabilizer.js';
import {
  DEFAULT_COLOR_TUNING,
  applyCpuIspToCanvas,
  computeIspUniforms,
  isIdentityUniforms,
} from './isp.js';
import { captureNightSource } from './night.js';

export const IMAGE_FORMAT_PRESETS = {
  jpeg98: { id: 'jpeg98', mime: 'image/jpeg', quality: 0.98, ext: 'jpg', shortLabel: 'JPEG' },
  png: { id: 'png', mime: 'image/png', quality: undefined, ext: 'png', shortLabel: 'PNG' },
  jpeg90: { id: 'jpeg90', mime: 'image/jpeg', quality: 0.9, ext: 'jpg', shortLabel: 'JPEG' },
};

export function makeTimestampFilename(ext, prefix = 'QuietCam') {
  const d = new Date();
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${prefix}_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(
    d.getHours()
  )}${pad(d.getMinutes())}${pad(d.getSeconds())}_${pad(d.getMilliseconds(), 3)}.${ext}`;
}

export function computeCropRect(videoWidth, videoHeight, targetAspect, digitalZoom = 1.0) {
  const vw = Math.max(1, videoWidth || 1440);
  const vh = Math.max(1, videoHeight || 1920);
  const videoAspect = vw / vh;
  const viewAspect = targetAspect || videoAspect;

  let visW = vw;
  let visH = vh;
  if (videoAspect > viewAspect) {
    visH = vh;
    visW = vh * viewAspect;
  } else {
    visW = vw;
    visH = vw / viewAspect;
  }

  const z = Math.max(1.0, digitalZoom || 1.0);
  const sw = Math.max(2, Math.round(visW / z));
  const sh = Math.max(2, Math.round(visH / z));
  const sx = Math.max(0, Math.round((vw - sw) / 2));
  const sy = Math.max(0, Math.round((vh - sh) / 2));

  return {
    sx: Math.min(vw - 1, sx),
    sy: Math.min(vh - 1, sy),
    sw: Math.min(vw - Math.min(vw - 1, sx), sw),
    sh: Math.min(vh - Math.min(vh - 1, sy), sh),
  };
}

function canvasToBlob(canvas, mimeType, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('画像の生成に失敗しました'));
      },
      mimeType,
      quality
    );
  });
}

function encodeAsciiBytes(str) {
  const bytes = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    bytes[i] = str.charCodeAt(i) & 0x7f;
  }
  return bytes;
}

function formatExifDateTime(timestampMs = Date.now()) {
  const d = new Date(timestampMs);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}:${pad(d.getMonth() + 1)}:${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}:${pad(d.getSeconds())}\0`;
}

/**
 * Injects Big-Endian TIFF/EXIF APP1 metadata (Make, Model, Orientation, DateTime, DateTimeOriginal, DateTimeDigitized, ColorSpace)
 * into a JPEG Blob so photos imported to iPhone Photos preserve exact capture timestamps.
 */
export async function injectJpegExif(blob, timestampMs = Date.now()) {
  if (!blob || blob.type !== 'image/jpeg') return blob;
  try {
    const srcBuf = await blob.arrayBuffer();
    const src = new Uint8Array(srcBuf);
    if (src.length < 4 || src[0] !== 0xff || src[1] !== 0xd8) {
      return blob;
    }

    const makeBytes = encodeAsciiBytes('QuietCam\0');
    const modelBytes = encodeAsciiBytes('QuietCam Silent PWA\0');
    const dtBytes = encodeAsciiBytes(formatExifDateTime(timestampMs));

    const ifd0Offset = 8;
    const ifd0Size = 2 + 5 * 12 + 4; // 66
    const exifIfdOffset = ifd0Offset + ifd0Size; // 74
    const exifIfdSize = 2 + 3 * 12 + 4; // 42
    const dataOffset = exifIfdOffset + exifIfdSize; // 116

    const makeOffset = dataOffset; // 116 (9 bytes -> pad 1 to stay word-aligned)
    const modelOffset = makeOffset + ((makeBytes.length + 1) & ~1); // 126 (20 bytes)
    const dtOffset = modelOffset + ((modelBytes.length + 1) & ~1); // 146 (20 bytes)
    const tiffSize = dtOffset + ((dtBytes.length + 1) & ~1); // 166

    const app1PayloadLen = 2 + 6 + tiffSize; // length field (2) + "Exif\0\0" (6) + TIFF
    const app1 = new Uint8Array(2 + app1PayloadLen);
    const view = new DataView(app1.buffer);

    // APP1 marker + length + "Exif\0\0"
    app1[0] = 0xff;
    app1[1] = 0xe1;
    view.setUint16(2, app1PayloadLen, false);
    app1[4] = 0x45; // 'E'
    app1[5] = 0x78; // 'x'
    app1[6] = 0x69; // 'i'
    app1[7] = 0x66; // 'f'
    app1[8] = 0x00;
    app1[9] = 0x00;

    const t = 10; // byte offset where TIFF header begins inside app1

    // TIFF Header ("MM", 0x002A, IFD0 offset = 8)
    app1[t + 0] = 0x4d;
    app1[t + 1] = 0x4d;
    view.setUint16(t + 2, 0x002a, false);
    view.setUint32(t + 4, ifd0Offset, false);

    const writeTag = (pos, tag, type, count, valueOrOffset, isShort = false) => {
      view.setUint16(pos, tag, false);
      view.setUint16(pos + 2, type, false);
      view.setUint32(pos + 4, count, false);
      if (isShort) {
        view.setUint16(pos + 8, valueOrOffset, false);
        view.setUint16(pos + 10, 0, false);
      } else {
        view.setUint32(pos + 8, valueOrOffset, false);
      }
    };

    // IFD0 (5 tags in strict ascending order)
    let p = t + ifd0Offset;
    view.setUint16(p, 5, false);
    p += 2;
    writeTag(p, 0x010f, 2, makeBytes.length, makeOffset);
    p += 12;
    writeTag(p, 0x0110, 2, modelBytes.length, modelOffset);
    p += 12;
    writeTag(p, 0x0112, 3, 1, 1, true); // Orientation = 1 (Top-left)
    p += 12;
    writeTag(p, 0x0132, 2, dtBytes.length, dtOffset);
    p += 12;
    writeTag(p, 0x8769, 4, 1, exifIfdOffset);
    p += 12;
    view.setUint32(p, 0, false); // No IFD1

    // ExifIFD (3 tags in strict ascending order)
    p = t + exifIfdOffset;
    view.setUint16(p, 3, false);
    p += 2;
    writeTag(p, 0x9003, 2, dtBytes.length, dtOffset); // DateTimeOriginal
    p += 12;
    writeTag(p, 0x9004, 2, dtBytes.length, dtOffset); // DateTimeDigitized
    p += 12;
    writeTag(p, 0xa001, 3, 1, 1, true); // ColorSpace = 1 (sRGB)
    p += 12;
    view.setUint32(p, 0, false);

    // Value data section
    app1.set(makeBytes, t + makeOffset);
    app1.set(modelBytes, t + modelOffset);
    app1.set(dtBytes, t + dtOffset);

    // Splice APP1 right after APP0 (if present), else right after SOI (byte 2)
    let insertAt = 2;
    if (src.length >= 6 && src[2] === 0xff && src[3] === 0xe0) {
      const app0Len = (src[4] << 8) | src[5];
      if (4 + app0Len <= src.length) {
        insertAt = 4 + app0Len;
      }
    }

    const out = new Uint8Array(src.length + app1.length);
    out.set(src.subarray(0, insertAt), 0);
    out.set(app1, insertAt);
    out.set(src.subarray(insertAt), insertAt + app1.length);
    return new Blob([out], { type: 'image/jpeg' });
  } catch {
    return blob;
  }
}

let reusableThumbCanvas = null;

export async function createThumbnailBlob(sourceCanvas, maxEdge = 280) {
  const sw = sourceCanvas.width;
  const sh = sourceCanvas.height;
  const scale = Math.min(1, maxEdge / Math.max(sw, sh));
  const tw = Math.max(1, Math.round(sw * scale));
  const th = Math.max(1, Math.round(sh * scale));

  if (!reusableThumbCanvas) {
    reusableThumbCanvas = document.createElement('canvas');
  }
  const thumb = reusableThumbCanvas;
  thumb.width = tw;
  thumb.height = th;
  const ctx = thumb.getContext('2d');
  ctx.clearRect(0, 0, tw, th);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(sourceCanvas, 0, 0, sw, sh, 0, 0, tw, th);
  const blob = await canvasToBlob(thumb, 'image/jpeg', 0.84);
  return blob;
}

/**
 * Step A of 100% Silent still capture: immediately snapshots live <video> onto an owned canvas
 * and generates a tiny thumbnail blob so the next shutter press isn't blocked on JPEG encoding or IndexedDB writes.
 * NEVER uses ImageCapture.takePhoto() so Japanese/Korean carrier OS shutter sound is never triggered.
 */
export async function grabSilentPhotoFrame({
  videoEl,
  targetAspect,
  digitalZoom = 1.0,
  filterId = 'original',
  evOffset = 0,
  mirror = false,
  formatPreset = 'jpeg98',
  aspectLabel = '4:3',
  tuning = DEFAULT_COLOR_TUNING,
  smartEnhance = false,
  night = null, // { frames, level, onProgress } のときナイトモードで重ねる
  sceneStats = null,
  ispRenderer = null,
  isDemoMode = false,
  isBurst = false,
  bestShot = false,
}) {
  const vw = videoEl.videoWidth || 1440;
  const vh = videoEl.videoHeight || 1920;
  const cropRect = computeCropRect(vw, vh, targetAspect, digitalZoom);
  const { sx, sy, sw, sh } = cropRect;

  const preset = IMAGE_FORMAT_PRESETS[formatPreset] || IMAGE_FORMAT_PRESETS.jpeg98;
  const filterPreset = getFilterById(filterId);
  const uniforms = computeIspUniforms({
    recipe: filterPreset.recipe,
    evOffset,
    tuning,
    smartEnhance,
    sceneStats,
  });

  const useNight = Boolean(night && night.frames > 1 && !isBurst && !isDemoMode);
  const pureIdentity = isIdentityUniforms(uniforms);

  const snapshotCanvas = document.createElement('canvas');
  snapshotCanvas.width = sw;
  snapshotCanvas.height = sh;
  const snapCtx = snapshotCanvas.getContext('2d', { willReadFrequently: !pureIdentity && !ispRenderer });

  let srcCanvas = null;
  let framesUsed = 1;
  let rendered = false;

  // ベストショット選択: 直後の数フレームから最もブレの少ない1枚を元画像にする
  // （連写・デモ・マルチフレーム合成のときは使わない）
  let bestFrame = null;
  let frameSource = videoEl;
  let frameW = vw;
  let frameH = vh;
  let frameRect = cropRect;
  const useBestShot = Boolean(bestShot && !isBurst && !isDemoMode && !useNight);

  try {
    if (useBestShot) {
      bestFrame = await pickSharpestFrame(videoEl, cropRect).catch(() => null);
      if (bestFrame) {
        frameSource = bestFrame.bitmap;
        frameW = sw;
        frameH = sh;
        frameRect = { sx: 0, sy: 0, sw, sh };
      }
    }

    if (!useNight && pureIdentity) {
      // Fastest native pass-through path: zero WebGL upload, zero pixel processing, exact hardware colors
      snapCtx.imageSmoothingEnabled = true;
      snapCtx.imageSmoothingQuality = 'high';
      if (mirror) {
        snapCtx.translate(sw, 0);
        snapCtx.scale(-1, 1);
      }
      snapCtx.drawImage(frameSource, frameRect.sx, frameRect.sy, sw, sh, 0, 0, sw, sh);
      rendered = true;
    } else if (
      !useNight &&
      ispRenderer &&
      ispRenderer.canRenderDimensions(frameW, frameH) &&
      ispRenderer.canRenderDimensions(sw, sh)
    ) {
      // Fast single-frame GPU path: render directly from <video> and copy out so ispRenderer stays free
      const ok = ispRenderer.render({
        source: frameSource,
        srcWidth: frameW,
        srcHeight: frameH,
        outWidth: sw,
        outHeight: sh,
        cropRect: frameRect,
        mirror,
        uniforms,
        skipSharpen: false,
      });
      if (ok) {
        snapCtx.drawImage(ispRenderer.canvas, 0, 0, sw, sh);
        rendered = true;
      }
    }

    if (!rendered) {
      if (useNight) {
        const merged = await captureNightSource({
          videoEl,
          cropRect,
          frames: night.frames,
          level: night.level,
          onProgress: night.onProgress,
        });
        srcCanvas = merged.canvas;
        framesUsed = merged.framesUsed;

        if (ispRenderer && ispRenderer.canRenderDimensions(sw, sh)) {
          const ok = ispRenderer.render({
            source: srcCanvas,
            srcWidth: sw,
            srcHeight: sh,
            outWidth: sw,
            outHeight: sh,
            cropRect: { sx: 0, sy: 0, sw, sh },
            mirror,
            uniforms,
            skipSharpen: false,
          });
          if (ok) {
            snapCtx.drawImage(ispRenderer.canvas, 0, 0, sw, sh);
            rendered = true;
          }
        }
      }

      if (!rendered) {
        const source = srcCanvas || frameSource;
        const srcRect = srcCanvas ? { sx: 0, sy: 0, sw, sh } : frameRect;
        applyCpuIspToCanvas(snapCtx, source, srcRect, sw, sh, mirror, uniforms);
      }
    }

    const thumbBlob = await createThumbnailBlob(snapshotCanvas, 280);
    const createdAt = Date.now();

    return {
      snapshotCanvas,
      thumbBlob,
      meta: {
        id: `photo_${createdAt}_${Math.random().toString(36).slice(2, 8)}`,
        width: sw,
        height: sh,
        createdAt,
        preset,
        filterId,
        aspectLabel,
        smartEnhance: Boolean(smartEnhance),
        framesUsed,
        night: useNight,
        bestShotFrames: bestFrame ? bestFrame.frames : 0,
      },
    };
  } catch (err) {
    snapshotCanvas.width = 0;
    snapshotCanvas.height = 0;
    throw err;
  } finally {
    if (srcCanvas) {
      srcCanvas.width = 0;
      srcCanvas.height = 0;
    }
    bestFrame?.bitmap?.close?.();
  }
}

/**
 * Step B of 100% Silent still capture: encodes snapshotCanvas to JPEG/PNG Blob (with EXIF DateTimeOriginal),
 * builds the media record, and releases snapshotCanvas memory.
 */
export async function encodeSilentPhotoFrame(captured) {
  const { snapshotCanvas, thumbBlob, meta } = captured;
  try {
    let blob;
    try {
      blob = await canvasToBlob(snapshotCanvas, meta.preset.mime, meta.preset.quality);
    } catch {
      blob = await canvasToBlob(snapshotCanvas, 'image/jpeg', 0.95);
    }

    if (blob.type === 'image/jpeg') {
      blob = await injectJpegExif(blob, meta.createdAt);
    }

    const actualExt = blob.type === 'image/png' ? 'png' : 'jpg';
    return {
      id: meta.id,
      type: 'photo',
      mimeType: blob.type || meta.preset.mime,
      filename: makeTimestampFilename(actualExt),
      width: meta.width,
      height: meta.height,
      size: blob.size,
      createdAt: meta.createdAt,
      filterId: meta.filterId,
      aspectRatio: meta.aspectLabel,
      colorSpace: 'srgb',
      enhanced: meta.smartEnhance,
      framesUsed: meta.framesUsed,
      night: Boolean(meta.night),
      bestShotFrames: meta.bestShotFrames || 0,
      savedToPhotos: false,
      blob,
      thumbBlob,
    };
  } finally {
    if (snapshotCanvas) {
      snapshotCanvas.width = 0;
      snapshotCanvas.height = 0;
    }
  }
}

export async function captureSilentPhoto(opts) {
  const captured = await grabSilentPhotoFrame(opts);
  return encodeSilentPhotoFrame(captured);
}

export function pickBestVideoMimeType() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'video/mp4;codecs=avc1.640032,mp4a.40.2',
    'video/mp4;codecs=avc1.640028,mp4a.40.2',
    'video/mp4;codecs=avc1.4d4028,mp4a.40.2',
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=avc1.640032',
    'video/mp4;codecs=avc1.640028',
    'video/mp4;codecs=avc1.4d4028',
    'video/mp4;codecs=avc1.42E01E',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  for (const type of candidates) {
    if (MediaRecorder.isTypeSupported(type)) {
      return type;
    }
  }
  return '';
}

export class VideoRecorderController {
  constructor() {
    this.recorder = null;
    this.chunks = [];
    this.recording = false;
    this.startTime = 0;
    this._timerInterval = null;
    this._canvas = null;
    this._rafId = null;
    this._canvasStream = null;
    this._audioStream = null;
    this._thumbBlob = null;
    this._meta = null;
    this._liveParams = null;
  }

  isRecording() {
    return this.recording;
  }

  async start({
    videoEl,
    baseStream,
    targetAspect,
    digitalZoom = 1.0,
    filterId = 'original',
    evOffset = 0,
    mirror = false,
    aspectLabel = '16:9',
    recordAudio = false,
    tuning = DEFAULT_COLOR_TUNING,
    smartEnhance = false,
    getSceneStats = null,
    ispRenderer = null,
    onTick,
  }) {
    if (this.recording) return;
    if (typeof MediaRecorder === 'undefined') {
      throw new Error('このブラウザでは動画録画がサポートされていません');
    }

    const vw = videoEl.videoWidth || 1440;
    const vh = videoEl.videoHeight || 1920;
    const { sx, sy, sw, sh } = computeCropRect(vw, vh, targetAspect, digitalZoom);

    // Cap video stream edge at 1920px and enforce even dimensions for H.264/VP9 compatibility
    const scale = Math.min(1, 1920 / Math.max(sw, sh));
    const dw = Math.max(2, Math.floor((sw * scale) / 2) * 2);
    const dh = Math.max(2, Math.floor((sh * scale) / 2) * 2);

    const canvas = document.createElement('canvas');
    canvas.width = dw;
    canvas.height = dh;
    this._canvas = canvas;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    this._liveParams = {
      targetAspect,
      digitalZoom,
      filterId,
      evOffset,
      mirror,
      tuning: { ...DEFAULT_COLOR_TUNING, ...(tuning || {}) },
      smartEnhance: Boolean(smartEnhance),
    };

    const initialSceneStats = typeof getSceneStats === 'function' ? getSceneStats() : null;
    drawFilteredToCanvas(
      ctx,
      videoEl,
      sx,
      sy,
      sw,
      sh,
      dw,
      dh,
      filterId,
      evOffset,
      mirror,
      {
        tuning: this._liveParams.tuning,
        smartEnhance: this._liveParams.smartEnhance,
        sceneStats: initialSceneStats,
        renderer: ispRenderer,
        skipSharpen: true,
      }
    );
    this._thumbBlob = await createThumbnailBlob(canvas, 280);

    const renderLoop = () => {
      if (!this.recording) return;
      const vwNow = videoEl.videoWidth || vw;
      const vhNow = videoEl.videoHeight || vh;
      const p = this._liveParams;
      const rect = computeCropRect(vwNow, vhNow, p.targetAspect, p.digitalZoom);
      const sceneStats = typeof getSceneStats === 'function' ? getSceneStats() : null;

      drawFilteredToCanvas(
        ctx,
        videoEl,
        rect.sx,
        rect.sy,
        rect.sw,
        rect.sh,
        dw,
        dh,
        p.filterId,
        p.evOffset,
        p.mirror,
        {
          tuning: p.tuning,
          smartEnhance: p.smartEnhance,
          sceneStats,
          renderer: ispRenderer,
          skipSharpen: true,
        }
      );
      this._rafId = requestAnimationFrame(renderLoop);
    };

    const t = this._liveParams.tuning;
    const hasToneAdjust = t.temperature !== 0 || t.vibrance !== 0 || t.tone !== 0;

    let outputStream;
    const needsCanvasPipeline =
      Boolean(smartEnhance) ||
      filterId !== 'original' ||
      hasToneAdjust ||
      Math.abs(evOffset) > 0.01 ||
      mirror ||
      digitalZoom > 1.01 ||
      Math.abs(vw / vh - (targetAspect || vw / vh)) > 0.03 ||
      !baseStream;

    if (needsCanvasPipeline && typeof canvas.captureStream === 'function') {
      this._canvasStream = canvas.captureStream(30);
      outputStream = new MediaStream(this._canvasStream.getVideoTracks());
      this.recording = true;
      this._rafId = requestAnimationFrame(renderLoop);
    } else {
      outputStream = new MediaStream(baseStream.getVideoTracks());
      this.recording = true;
    }

    if (recordAudio && navigator.mediaDevices?.getUserMedia) {
      try {
        this._audioStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        this._audioStream.getAudioTracks().forEach((tr) => outputStream.addTrack(tr));
      } catch {
        // Proceed silently if mic permission denied
      }
    }

    const mimeType = pickBestVideoMimeType();
    const options = { videoBitsPerSecond: 12_000_000 };
    if (mimeType) options.mimeType = mimeType;

    this.chunks = [];
    try {
      try {
        this.recorder = new MediaRecorder(outputStream, options);
      } catch {
        this.recorder = new MediaRecorder(outputStream, mimeType ? { mimeType } : undefined);
      }
    } catch (err) {
      // 録画を始められなかったときは「録画中」のまま固まらないように後片付けする
      this._abortStart();
      throw err;
    }

    this.recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        this.chunks.push(ev.data);
      }
    };

    this._meta = {
      width: dw,
      height: dh,
      filterId,
      aspectLabel,
      colorSpace: 'srgb',
      enhanced: Boolean(smartEnhance),
      mimeType: this.recorder.mimeType || mimeType || 'video/webm',
    };

    this.startTime = Date.now();
    try {
      this.recorder.start(500);
    } catch (err) {
      this._abortStart();
      throw err;
    }

    if (typeof onTick === 'function') {
      onTick(0);
      this._timerInterval = setInterval(() => {
        onTick(Date.now() - this.startTime);
      }, 250);
    }
  }

  _abortStart() {
    this.recording = false;
    if (this._rafId) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    if (this._canvasStream) {
      this._canvasStream.getTracks().forEach((t) => t.stop());
      this._canvasStream = null;
    }
    if (this._audioStream) {
      this._audioStream.getTracks().forEach((t) => t.stop());
      this._audioStream = null;
    }
    if (this._canvas) {
      this._canvas.width = 0;
      this._canvas.height = 0;
      this._canvas = null;
    }
    this.recorder = null;
    this.chunks = [];
    this._thumbBlob = null;
    this._liveParams = null;
  }

  updateLiveParams(params) {
    if (this._liveParams && params) {
      if (params.tuning) {
        this._liveParams.tuning = { ...this._liveParams.tuning, ...params.tuning };
      }
      const { tuning: _ignored, ...rest } = params;
      Object.assign(this._liveParams, rest);
    }
  }

  async stop() {
    if (!this.recording || !this.recorder) return null;
    this.recording = false;

    if (this._timerInterval) {
      clearInterval(this._timerInterval);
      this._timerInterval = null;
    }
    if (this._rafId) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }

    const durationMs = Math.max(500, Date.now() - this.startTime);

    await new Promise((resolve) => {
      if (this.recorder.state === 'inactive') {
        resolve();
        return;
      }
      this.recorder.addEventListener('stop', resolve, { once: true });
      try {
        this.recorder.stop();
      } catch {
        resolve();
      }
    });

    if (this._canvasStream) {
      this._canvasStream.getTracks().forEach((t) => t.stop());
      this._canvasStream = null;
    }
    if (this._audioStream) {
      this._audioStream.getTracks().forEach((t) => t.stop());
      this._audioStream = null;
    }

    const rawMime = this._meta?.mimeType || 'video/webm';
    const blob = new Blob(this.chunks, { type: rawMime });
    const ext = rawMime.includes('mp4') ? 'mp4' : 'webm';
    const createdAt = Date.now();

    const record = {
      id: `video_${createdAt}_${Math.random().toString(36).slice(2, 8)}`,
      type: 'video',
      mimeType: blob.type || rawMime,
      filename: makeTimestampFilename(ext),
      width: this._meta?.width || 1280,
      height: this._meta?.height || 720,
      size: blob.size,
      durationMs,
      createdAt,
      filterId: this._meta?.filterId || 'original',
      aspectRatio: this._meta?.aspectLabel || '16:9',
      colorSpace: 'srgb',
      enhanced: Boolean(this._meta?.enhanced),
      savedToPhotos: false,
      blob,
      thumbBlob: this._thumbBlob,
    };

    if (this._canvas) {
      this._canvas.width = 0;
      this._canvas.height = 0;
      this._canvas = null;
    }
    this.recorder = null;
    this.chunks = [];
    this._thumbBlob = null;
    this._liveParams = null;

    return record;
  }
}
