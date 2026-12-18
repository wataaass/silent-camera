const RESOLUTION_PRESETS = {
  max: { width: 2560, height: 1920, frameRate: 30, label: 'HQ' },
  hd: { width: 1920, height: 1440, frameRate: 30, label: 'HD' },
  ultra: { width: 4032, height: 3024, frameRate: 30, label: '4K' },
  std: { width: 1280, height: 960, frameRate: 30, label: 'SD' },
};

export class CameraController {
  constructor(videoEl) {
    this.videoEl = videoEl;
    this.stream = null;
    this.track = null;
    this.capabilities = {};
    this.settings = {};

    this.facingMode = 'environment';
    this.resolutionPreset = 'max';
    this.preferredDeviceId = '';
    this.rearCameras = [];

    this.zoom = 1.0;
    this.minZoom = 1.0;
    this.hardwareZoom = 1.0;
    this.digitalZoom = 1.0;
    this.hardwareZoomRange = null; // { min, max, step }

    this.exposureRange = null; // { min, max, step }
    this.evOffset = 0;
    this.torchEnabled = false;
    this.torchSupported = false;
    this.aeAfLocked = false;

    this._afReturnTimer = null;
    this._onTrackEnded = null;
    this._onCamerasReady = null;
  }

  setOnTrackEnded(cb) {
    this._onTrackEnded = typeof cb === 'function' ? cb : null;
  }

  setOnCamerasReady(cb) {
    this._onCamerasReady = typeof cb === 'function' ? cb : null;
  }

  isStreamHealthy() {
    return Boolean(
      this.stream &&
        this.stream.active &&
        this.track &&
        this.track.readyState === 'live' &&
        !this.track.muted
    );
  }

  getStream() {
    return this.stream;
  }

  getTrack() {
    return this.track;
  }

  getDigitalZoom() {
    return this.digitalZoom;
  }

  getMinZoom() {
    return this.minZoom;
  }

  getVideoDimensions() {
    const w = this.videoEl?.videoWidth || this.settings.width || 1440;
    const h = this.videoEl?.videoHeight || this.settings.height || 1920;
    return { width: w, height: h };
  }

  getDiagnostics() {
    const { width, height } = this.getVideoDimensions();
    return {
      width,
      height,
      frameRate: Math.round(this.settings.frameRate || 30),
      minZoom: this.minZoom,
      maxHwZoom: this.hardwareZoomRange?.max ?? 1.0,
      torchSupported: this.torchSupported,
      hasHardwareEv: Boolean(this.exposureRange),
      label: this.track?.label || '',
    };
  }

  stopCamera() {
    if (this._afReturnTimer) {
      clearTimeout(this._afReturnTimer);
      this._afReturnTimer = null;
    }
    this.torchEnabled = false;
    if (this.stream) {
      this.stream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {
          // ignore
        }
      });
      this.stream = null;
    }
    this.track = null;
    this.capabilities = {};
    this.settings = {};
    this.minZoom = 1.0;
    this.hardwareZoomRange = null;
    this.exposureRange = null;
    this.torchSupported = false;
    this.aeAfLocked = false;
    if (this.videoEl) {
      this.videoEl.srcObject = null;
    }
  }

  async _consumeEarlyCamera({ facingMode, resolutionPreset, deviceId }) {
    if (typeof window === 'undefined') return { stream: null, error: null };
    const early = window.__quietCamEarlyCamera;
    window.__quietCamEarlyCamera = null;
    if (!early) return { stream: null, error: null };

    const stopStream = (s) => {
      if (!s) return;
      try {
        s.getTracks().forEach((t) => {
          try {
            t.stop();
          } catch {
            // ignore
          }
        });
      } catch {
        // ignore
      }
    };

    const matches =
      !deviceId &&
      early.facingMode === facingMode &&
      early.resolutionPreset === resolutionPreset;

    if (!matches) {
      early.consumed = 'abandoned';
      if (early.stream) {
        stopStream(early.stream);
        early.stream = null;
      }
      return { stream: null, error: null };
    }

    early.consumed = true;
    if (!early.done && early.promise) {
      try {
        await early.promise;
      } catch {
        // ignore; error captured on entry
      }
    }

    if (early.stream) {
      const stream = early.stream;
      early.stream = null;
      return { stream, error: null };
    }
    return { stream: null, error: early.error || null };
  }

  async startCamera({ facingMode, resolutionPreset, deviceId } = {}) {
    if (facingMode) this.facingMode = facingMode;
    if (resolutionPreset) this.resolutionPreset = resolutionPreset;
    if (deviceId !== undefined) this.preferredDeviceId = deviceId;

    this.stopCamera();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const err = new Error('このブラウザではカメラAPIが利用できません（HTTPS環境が必要です）。');
      err.code = 'UNSUPPORTED';
      throw err;
    }

    const preset = RESOLUTION_PRESETS[this.resolutionPreset] || RESOLUTION_PRESETS.max;

    let stream = null;
    const early = await this._consumeEarlyCamera({
      facingMode: this.facingMode,
      resolutionPreset: this.resolutionPreset,
      deviceId: this.preferredDeviceId,
    });

    if (early.stream) {
      const earlyTrack = early.stream.getVideoTracks?.()[0];
      if (early.stream.active && earlyTrack && earlyTrack.readyState === 'live') {
        stream = early.stream;
      } else {
        early.stream.getTracks?.().forEach((t) => {
          try {
            t.stop();
          } catch {
            // ignore
          }
        });
      }
    }

    if (!stream && early.error) {
      const errName = early.error.name || '';
      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
        throw early.error;
      }
    }

    if (!stream) {
      const videoConstraints = {
        width: { ideal: preset.width },
        height: { ideal: preset.height },
        frameRate: { ideal: preset.frameRate },
      };

      if (this.preferredDeviceId && this.facingMode === 'environment') {
        videoConstraints.deviceId = { exact: this.preferredDeviceId };
      } else {
        videoConstraints.facingMode = { ideal: this.facingMode };
      }

      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: videoConstraints,
          audio: false,
        });
      } catch (firstErr) {
        try {
          const fallbackVideo = {
            width: { ideal: preset.width },
            height: { ideal: preset.height },
            frameRate: { ideal: preset.frameRate },
            facingMode: { ideal: this.facingMode },
          };
          if (this.preferredDeviceId) {
            this.preferredDeviceId = '';
          }
          stream = await navigator.mediaDevices.getUserMedia({
            video: fallbackVideo,
            audio: false,
          });
        } catch {
          if (this.preferredDeviceId) {
            this.preferredDeviceId = '';
          }
          try {
            stream = await navigator.mediaDevices.getUserMedia({
              video: { facingMode: { ideal: this.facingMode } },
              audio: false,
            });
          } catch {
            throw firstErr;
          }
        }
      }
    }

    this.stream = stream;
    this.track = stream.getVideoTracks()[0] || null;
    const boundTrack = this.track;

    if (boundTrack) {
      boundTrack.addEventListener(
        'ended',
        () => {
          if (this.track === boundTrack) {
            this._onTrackEnded?.();
          }
        },
        { once: true }
      );
    }

    this.videoEl.muted = true;
    this.videoEl.playsInline = true;
    this.videoEl.autoplay = true;
    this.videoEl.srcObject = stream;

    await this._waitForVideoReady();

    if (boundTrack && this.track === boundTrack) {
      this._readTrackCapabilitiesSync();
      this._applyTrackOptimizationsAsync(boundTrack).catch(() => {});
    }

    this._refreshAvailableCameras().catch(() => {});
    const clampedInitialZoom = Math.max(this.minZoom, Math.min(8.0, this.zoom));
    await this.setZoom(clampedInitialZoom);

    return {
      width: this.videoEl.videoWidth,
      height: this.videoEl.videoHeight,
      minZoom: this.minZoom,
      torchSupported: this.torchSupported,
      rearCameras: this.rearCameras,
    };
  }

  async _waitForVideoReady() {
    const playPromise = this.videoEl.play().catch(() => {});
    if (this.videoEl.readyState < 1) {
      await new Promise((resolve) => {
        let settled = false;
        let timerId = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (timerId) clearTimeout(timerId);
          this.videoEl.removeEventListener('loadedmetadata', finish);
          this.videoEl.removeEventListener('loadeddata', finish);
          this.videoEl.removeEventListener('playing', finish);
          resolve();
        };
        this.videoEl.addEventListener('loadedmetadata', finish, { once: true });
        this.videoEl.addEventListener('loadeddata', finish, { once: true });
        this.videoEl.addEventListener('playing', finish, { once: true });
        timerId = setTimeout(finish, 2500);
      });
    }
    await playPromise;
  }

  async _waitForResizeSettle(prevW, prevH) {
    if (this.videoEl.videoWidth !== prevW || this.videoEl.videoHeight !== prevH) return;
    await new Promise((resolve) => {
      const onResize = () => {
        this.videoEl.removeEventListener('resize', onResize);
        resolve();
      };
      this.videoEl.addEventListener('resize', onResize, { once: true });
      setTimeout(() => {
        this.videoEl.removeEventListener('resize', onResize);
        resolve();
      }, 400);
    });
  }

  _readTrackCapabilitiesSync() {
    if (!this.track) return;
    try {
      this.capabilities = typeof this.track.getCapabilities === 'function' ? this.track.getCapabilities() : {};
    } catch {
      this.capabilities = {};
    }

    try {
      this.settings = typeof this.track.getSettings === 'function' ? this.track.getSettings() : {};
    } catch {
      this.settings = {};
    }

    if (this.capabilities.zoom && typeof this.capabilities.zoom.max === 'number') {
      const min = this.capabilities.zoom.min ?? 1;
      const max = this.capabilities.zoom.max;
      if (max > min) {
        this.hardwareZoomRange = {
          min,
          max,
          step: this.capabilities.zoom.step || 0.1,
        };
        this.minZoom = Math.min(1.0, Math.max(0.5, min));
      } else {
        this.hardwareZoomRange = null;
        this.minZoom = 1.0;
      }
    } else {
      this.hardwareZoomRange = null;
      this.minZoom = 1.0;
    }

    this.hardwareZoom = typeof this.settings.zoom === 'number' ? this.settings.zoom : 1.0;

    if (this.capabilities.exposureCompensation && typeof this.capabilities.exposureCompensation.max === 'number') {
      this.exposureRange = {
        min: this.capabilities.exposureCompensation.min ?? -2,
        max: this.capabilities.exposureCompensation.max ?? 2,
        step: this.capabilities.exposureCompensation.step || 0.25,
      };
    } else {
      this.exposureRange = null;
    }

    this.torchSupported = Boolean(this.capabilities.torch);
  }

  async _applyTrackOptimizationsAsync(boundTrack) {
    if (!boundTrack || this.track !== boundTrack || boundTrack.readyState !== 'live') return;

    const supportsNoResize =
      Array.isArray(this.capabilities.resizeMode) && this.capabilities.resizeMode.includes('none');

    // Push sensor to absolute maximum resolution only when user explicitly chooses 'ultra' (4K)
    if (
      this.resolutionPreset === 'ultra' &&
      this.capabilities.width?.max &&
      this.capabilities.height?.max
    ) {
      const curW = this.videoEl.videoWidth || this.settings.width || 0;
      const curH = this.videoEl.videoHeight || this.settings.height || 0;
      const capMaxW = this.capabilities.width.max;
      const capMaxH = this.capabilities.height.max;
      const isPortrait = curH > curW;
      const targetW = isPortrait && capMaxW > capMaxH ? capMaxH : capMaxW;
      const targetH = isPortrait && capMaxW > capMaxH ? capMaxW : capMaxH;

      if (targetW > curW || targetH > curH) {
        const upgradeConstraints = {
          width: { ideal: targetW },
          height: { ideal: targetH },
        };
        if (supportsNoResize) {
          upgradeConstraints.resizeMode = 'none';
        }
        try {
          await boundTrack.applyConstraints(upgradeConstraints);
          if (this.track !== boundTrack) return;
          await this._waitForResizeSettle(curW, curH);
          if (this.track !== boundTrack) return;
          this.settings = boundTrack.getSettings?.() || this.settings;
        } catch {
          if (this.track !== boundTrack) return;
          if (targetW !== capMaxW || targetH !== capMaxH) {
            try {
              await boundTrack.applyConstraints({
                width: { ideal: capMaxW },
                height: { ideal: capMaxH },
              });
              if (this.track !== boundTrack) return;
              await this._waitForResizeSettle(curW, curH);
              if (this.track !== boundTrack) return;
              this.settings = boundTrack.getSettings?.() || this.settings;
            } catch {
              // Keep current active stream
            }
          }
        }
      }
    }

    if (this.track !== boundTrack || boundTrack.readyState !== 'live') return;

    // Batch continuous AF / AE / AWB and resizeMode='none' into a single applyConstraints call
    const combinedAdvanced = {};
    if (Array.isArray(this.capabilities.focusMode) && this.capabilities.focusMode.includes('continuous')) {
      combinedAdvanced.focusMode = 'continuous';
    }
    if (Array.isArray(this.capabilities.exposureMode) && this.capabilities.exposureMode.includes('continuous')) {
      combinedAdvanced.exposureMode = 'continuous';
    }
    if (
      Array.isArray(this.capabilities.whiteBalanceMode) &&
      this.capabilities.whiteBalanceMode.includes('continuous')
    ) {
      combinedAdvanced.whiteBalanceMode = 'continuous';
    }

    const batchConstraints = {};
    if (supportsNoResize && this.settings.resizeMode !== 'none') {
      batchConstraints.resizeMode = 'none';
    }
    if (Object.keys(combinedAdvanced).length > 0) {
      batchConstraints.advanced = [combinedAdvanced];
    }
    if (Object.keys(batchConstraints).length > 0) {
      try {
        await boundTrack.applyConstraints(batchConstraints);
      } catch {
        if (this.track !== boundTrack) return;
        if (batchConstraints.advanced) {
          try {
            await boundTrack.applyConstraints({ advanced: [combinedAdvanced] });
          } catch {
            // Ignore unsupported ISP hints
          }
        }
      }
    }

    if (this.track !== boundTrack) return;
    try {
      this.settings = boundTrack.getSettings?.() || this.settings;
    } catch {
      // keep previous settings
    }
  }

  async _refreshAvailableCameras() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const videos = devices.filter((d) => d.kind === 'videoinput');
      const rear = videos.filter((d) => !/front|user|前面|イン/i.test(d.label || ''));
      this.rearCameras = rear.length ? rear : videos;
      this._onCamerasReady?.(this.rearCameras);
    } catch {
      this.rearCameras = [];
    }
  }

  async setZoom(targetZoom) {
    const minZ = this.minZoom || 1.0;
    const clamped = Math.max(minZ, Math.min(8.0, Number(targetZoom) || 1.0));
    this.zoom = clamped;

    if (this.hardwareZoomRange && this.track) {
      const hwTarget = Math.max(
        this.hardwareZoomRange.min,
        Math.min(this.hardwareZoomRange.max, clamped)
      );
      const currentHw = typeof this.settings?.zoom === 'number' ? this.settings.zoom : this.hardwareZoom;
      if (Math.abs(hwTarget - currentHw) < 0.02) {
        this.hardwareZoom = hwTarget;
        this.digitalZoom = Math.max(1.0, clamped / Math.max(0.1, hwTarget));
        return { zoom: this.zoom, digitalZoom: this.digitalZoom, hardwareZoom: this.hardwareZoom };
      }
      try {
        await this.track.applyConstraints({ advanced: [{ zoom: hwTarget }] });
        if (this.settings) this.settings.zoom = hwTarget;
        this.hardwareZoom = hwTarget;
        this.digitalZoom = Math.max(1.0, clamped / Math.max(0.1, hwTarget));
        return { zoom: this.zoom, digitalZoom: this.digitalZoom, hardwareZoom: this.hardwareZoom };
      } catch {
        // Fallback to digital zoom if hardware zoom rejects
      }
    }

    this.hardwareZoom = 1.0;
    this.digitalZoom = Math.max(1.0, clamped);
    return { zoom: this.zoom, digitalZoom: this.digitalZoom, hardwareZoom: 1.0 };
  }

  async setFocusPoint(normX, normY, { mirror = false } = {}) {
    if (!this.track) return false;
    if (this._afReturnTimer) {
      clearTimeout(this._afReturnTimer);
      this._afReturnTimer = null;
    }

    const rawX = mirror ? 1.0 - normX : normX;
    const x = Math.max(0.05, Math.min(0.95, rawX));
    const y = Math.max(0.05, Math.min(0.95, normY));
    const advanced = [];
    let usedSingleShot = false;

    if (this.capabilities.pointsOfInterest) {
      advanced.push({ pointsOfInterest: [{ x, y }] });
    }
    if (Array.isArray(this.capabilities.focusMode)) {
      if (this.capabilities.focusMode.includes('single-shot')) {
        advanced.push({ focusMode: 'single-shot' });
        usedSingleShot = true;
      } else if (this.capabilities.focusMode.includes('continuous')) {
        advanced.push({ focusMode: 'continuous' });
      }
    }
    if (!advanced.length) return false;
    try {
      await this.track.applyConstraints({ advanced });
      if (
        usedSingleShot &&
        !this.aeAfLocked &&
        Array.isArray(this.capabilities.focusMode) &&
        this.capabilities.focusMode.includes('continuous')
      ) {
        this._afReturnTimer = setTimeout(async () => {
          this._afReturnTimer = null;
          if (!this.aeAfLocked && this.track?.readyState === 'live') {
            try {
              await this.track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
            } catch {
              // ignore
            }
          }
        }, 3200);
      }
      return true;
    } catch {
      return false;
    }
  }

  async setExposureCompensation(evOffset) {
    const clampedEv = Math.max(-2.0, Math.min(2.0, Number(evOffset) || 0));
    this.evOffset = clampedEv;
    let appliedHardware = false;

    if (this.track && this.exposureRange) {
      const hwVal = Math.max(
        this.exposureRange.min,
        Math.min(this.exposureRange.max, clampedEv)
      );
      try {
        await this.track.applyConstraints({ advanced: [{ exposureCompensation: hwVal }] });
        appliedHardware = true;
      } catch {
        appliedHardware = false;
      }
    }

    return {
      evOffset: this.evOffset,
      visualEv: appliedHardware ? 0 : this.evOffset,
      appliedHardware,
    };
  }

  async setAeAfLock(locked) {
    if (this._afReturnTimer) {
      clearTimeout(this._afReturnTimer);
      this._afReturnTimer = null;
    }
    this.aeAfLocked = Boolean(locked);
    if (!this.track) return this.aeAfLocked;

    const advanced = [];
    const targetMode = this.aeAfLocked ? 'manual' : 'continuous';
    if (Array.isArray(this.capabilities.exposureMode) && this.capabilities.exposureMode.includes(targetMode)) {
      advanced.push({ exposureMode: targetMode });
    }
    if (Array.isArray(this.capabilities.focusMode) && this.capabilities.focusMode.includes(targetMode)) {
      advanced.push({ focusMode: targetMode });
    }
    if (
      Array.isArray(this.capabilities.whiteBalanceMode) &&
      this.capabilities.whiteBalanceMode.includes(targetMode)
    ) {
      advanced.push({ whiteBalanceMode: targetMode });
    }

    if (advanced.length) {
      try {
        await this.track.applyConstraints({ advanced });
      } catch {
        // UI state still locks tap-to-focus visually
      }
    }
    return this.aeAfLocked;
  }

  async setTorch(enabled) {
    if (!this.track || !this.torchSupported) {
      this.torchEnabled = false;
      return false;
    }
    try {
      await this.track.applyConstraints({ advanced: [{ torch: Boolean(enabled) }] });
      this.torchEnabled = Boolean(enabled);
      return true;
    } catch {
      this.torchEnabled = false;
      return false;
    }
  }
}
