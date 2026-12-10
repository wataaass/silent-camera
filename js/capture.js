import { drawFilteredToCanvas, getFilterById } from './filters.js';
import {
  DEFAULT_COLOR_TUNING,
  applyCpuIspToCanvas,
  captureDenoisedSource,
  computeIspUniforms,
  isIdentityUniforms,
} from './isp.js';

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

export async function createThumbnailBlob(sourceCanvas, maxEdge = 280) {
  const sw = sourceCanvas.width;
  const sh = sourceCanvas.height;
  const scale = Math.min(1, maxEdge / Math.max(sw, sh));
  const tw = Math.max(1, Math.round(sw * scale));
  const th = Math.max(1, Math.round(sh * scale));

  const thumb = document.createElement('canvas');
  thumb.width = tw;
  thumb.height = th;
  const ctx = thumb.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(sourceCanvas, 0, 0, sw, sh, 0, 0, tw, th);
  const blob = await canvasToBlob(thumb, 'image/jpeg', 0.84);
  thumb.width = 0;
  thumb.height = 0;
  return blob;
}

/**
 * 100% Silent still capture: draws directly from live high-res <video> stream onto <canvas>.
 * NEVER uses ImageCapture.takePhoto() so Japanese/Korean carrier OS shutter sound is never triggered.
 */
export async function captureSilentPhoto({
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
  multiFrame = false,
  sceneStats = null,
  ispRenderer = null,
  isDemoMode = false,
  isBurst = false,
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

  const useMultiFrame = Boolean(multiFrame && !isBurst && !isDemoMode);
  const pureIdentity = isIdentityUniforms(uniforms);

  let outputCanvas = null;
  let directCanvas = null;
  let srcCanvas = null;
  let fallbackCanvas = null;
  let framesUsed = 1;

  try {
    if (!useMultiFrame && pureIdentity) {
      // Fastest native pass-through path: zero WebGL upload, zero pixel processing, exact hardware colors
      directCanvas = document.createElement('canvas');
      directCanvas.width = sw;
      directCanvas.height = sh;
      const ctx = directCanvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      if (mirror) {
        ctx.translate(sw, 0);
        ctx.scale(-1, 1);
      }
      ctx.drawImage(videoEl, sx, sy, sw, sh, 0, 0, sw, sh);
      outputCanvas = directCanvas;
    } else if (
      !useMultiFrame &&
      ispRenderer &&
      ispRenderer.canRenderDimensions(vw, vh) &&
      ispRenderer.canRenderDimensions(sw, sh)
    ) {
      // Fast single-frame GPU path: render directly from <video> without intermediate 2D copy
      const ok = ispRenderer.render({
        source: videoEl,
        srcWidth: vw,
        srcHeight: vh,
        outWidth: sw,
        outHeight: sh,
        cropRect,
        mirror,
        uniforms,
        skipSharpen: false,
      });
      if (ok) {
        outputCanvas = ispRenderer.canvas;
      }
    }

    if (!outputCanvas) {
      if (useMultiFrame) {
        const denoised = await captureDenoisedSource({
          videoEl,
          cropRect,
          multiFrame: true,
        });
        srcCanvas = denoised.canvas;
        framesUsed = denoised.framesUsed;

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
            outputCanvas = ispRenderer.canvas;
          }
        }
      }

      if (!outputCanvas) {
        fallbackCanvas = document.createElement('canvas');
        fallbackCanvas.width = sw;
        fallbackCanvas.height = sh;
        const ctx = fallbackCanvas.getContext('2d', { willReadFrequently: !pureIdentity });
        const source = srcCanvas || videoEl;
        const srcRect = srcCanvas ? { sx: 0, sy: 0, sw, sh } : cropRect;
        applyCpuIspToCanvas(ctx, source, srcRect, sw, sh, mirror, uniforms);
        outputCanvas = fallbackCanvas;
      }
    }

    let blob;
    try {
      blob = await canvasToBlob(outputCanvas, preset.mime, preset.quality);
    } catch {
      blob = await canvasToBlob(outputCanvas, 'image/jpeg', 0.95);
    }

    const thumbBlob = await createThumbnailBlob(outputCanvas, 280);
    const actualExt = blob.type === 'image/png' ? 'png' : 'jpg';
    const createdAt = Date.now();

    return {
      id: `photo_${createdAt}_${Math.random().toString(36).slice(2, 8)}`,
      type: 'photo',
      mimeType: blob.type || preset.mime,
      filename: makeTimestampFilename(actualExt),
      width: sw,
      height: sh,
      size: blob.size,
      createdAt,
      filterId,
      aspectRatio: aspectLabel,
      colorSpace: 'srgb',
      enhanced: Boolean(smartEnhance),
      framesUsed,
      blob,
      thumbBlob,
    };
  } finally {
    if (directCanvas) {
      directCanvas.width = 0;
      directCanvas.height = 0;
    }
    if (srcCanvas) {
      srcCanvas.width = 0;
      srcCanvas.height = 0;
    }
    if (fallbackCanvas) {
      fallbackCanvas.width = 0;
      fallbackCanvas.height = 0;
    }
  }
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
      this.recorder = new MediaRecorder(outputStream, options);
    } catch {
      this.recorder = new MediaRecorder(outputStream, mimeType ? { mimeType } : undefined);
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
    this.recorder.start(500);

    if (typeof onTick === 'function') {
      onTick(0);
      this._timerInterval = setInterval(() => {
        onTick(Date.now() - this.startTime);
      }, 250);
    }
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
