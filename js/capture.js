import { drawFilteredToCanvas } from './filters.js';

export const IMAGE_FORMAT_PRESETS = {
  jpeg98: { id: 'jpeg98', mime: 'image/jpeg', quality: 0.98, ext: 'jpg', shortLabel: 'JPEG' },
  png: { id: 'png', mime: 'image/png', quality: undefined, ext: 'png', shortLabel: 'PNG' },
  jpeg90: { id: 'jpeg90', mime: 'image/jpeg', quality: 0.90, ext: 'jpg', shortLabel: 'JPEG' },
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
  ctx.drawImage(sourceCanvas, 0, 0, sw, sh, 0, 0, tw, th);
  return canvasToBlob(thumb, 'image/jpeg', 0.82);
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
}) {
  const vw = videoEl.videoWidth || 1440;
  const vh = videoEl.videoHeight || 1920;
  const { sx, sy, sw, sh } = computeCropRect(vw, vh, targetAspect, digitalZoom);

  const preset = IMAGE_FORMAT_PRESETS[formatPreset] || IMAGE_FORMAT_PRESETS.jpeg98;
  const canvas = document.createElement('canvas');
  canvas.width = sw;
  canvas.height = sh;
  const ctx = canvas.getContext('2d', { willReadFrequently: false });

  drawFilteredToCanvas(ctx, videoEl, sx, sy, sw, sh, sw, sh, filterId, evOffset, mirror);

  let blob;
  try {
    blob = await canvasToBlob(canvas, preset.mime, preset.quality);
  } catch {
    blob = await canvasToBlob(canvas, 'image/jpeg', 0.95);
  }

  const thumbBlob = await createThumbnailBlob(canvas, 280);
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
    blob,
    thumbBlob,
  };
}

export function pickBestVideoMimeType() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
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

    // Capture crisp first frame immediately for thumbnail
    drawFilteredToCanvas(ctx, videoEl, sx, sy, sw, sh, dw, dh, filterId, evOffset, mirror);
    this._thumbBlob = await createThumbnailBlob(canvas, 280);

    // Keep live state reference if user adjusts zoom/filter during recording via getter callbacks
    this._getRenderParams = () => ({
      sx,
      sy,
      sw,
      sh,
      filterId,
      evOffset,
      mirror,
    });

    const renderLoop = () => {
      if (!this.recording) return;
      const vwNow = videoEl.videoWidth || vw;
      const vhNow = videoEl.videoHeight || vh;
      const rect = computeCropRect(
        vwNow,
        vhNow,
        this._liveParams?.targetAspect ?? targetAspect,
        this._liveParams?.digitalZoom ?? digitalZoom
      );
      drawFilteredToCanvas(
        ctx,
        videoEl,
        rect.sx,
        rect.sy,
        rect.sw,
        rect.sh,
        dw,
        dh,
        this._liveParams?.filterId ?? filterId,
        this._liveParams?.evOffset ?? evOffset,
        this._liveParams?.mirror ?? mirror
      );
      this._rafId = requestAnimationFrame(renderLoop);
    };

    this._liveParams = { targetAspect, digitalZoom, filterId, evOffset, mirror };

    let outputStream;
    const needsCanvasPipeline =
      filterId !== 'original' ||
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
        this._audioStream.getAudioTracks().forEach((t) => outputStream.addTrack(t));
      } catch {
        // Proceed silently if mic permission denied
      }
    }

    const mimeType = pickBestVideoMimeType();
    const options = { videoBitsPerSecond: 8_000_000 };
    if (mimeType) options.mimeType = mimeType;

    this.chunks = [];
    this.recorder = new MediaRecorder(outputStream, options);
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
    if (this._liveParams) {
      Object.assign(this._liveParams, params);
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
      blob,
      thumbBlob: this._thumbBlob,
    };

    this.recorder = null;
    this.chunks = [];
    this._thumbBlob = null;
    this._canvas = null;

    return record;
  }
}
