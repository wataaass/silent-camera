const RESOLUTION_PRESETS = {
  max: { width: 4032, height: 3024, frameRate: 30, label: '4K' },
  hd: { width: 1920, height: 1080, frameRate: 30, label: 'HD' },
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
    this.hardwareZoom = 1.0;
    this.digitalZoom = 1.0;
    this.hardwareZoomRange = null; // { min, max, step }

    this.exposureRange = null; // { min, max, step }
    this.evOffset = 0;
    this.torchEnabled = false;
    this.torchSupported = false;
    this.aeAfLocked = false;

    this.isDemoMode = false;
    this._demoRaf = null;
    this._demoCanvas = null;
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

  getVideoDimensions() {
    const w = this.videoEl.videoWidth || this.settings.width || 1440;
    const h = this.videoEl.videoHeight || this.settings.height || 1920;
    return { width: w, height: h };
  }

  stopCamera() {
    if (this._demoRaf) {
      cancelAnimationFrame(this._demoRaf);
      this._demoRaf = null;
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
    this.hardwareZoomRange = null;
    this.exposureRange = null;
    this.torchSupported = false;
    this.aeAfLocked = false;
    if (this.videoEl) {
      this.videoEl.srcObject = null;
    }
  }

  async startCamera({ facingMode, resolutionPreset, deviceId, demo = false } = {}) {
    if (facingMode) this.facingMode = facingMode;
    if (resolutionPreset) this.resolutionPreset = resolutionPreset;
    if (deviceId !== undefined) this.preferredDeviceId = deviceId;

    this.stopCamera();

    if (demo) {
      return this.startDemoStream();
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const err = new Error('このブラウザではカメラAPIが利用できません（HTTPS環境が必要です）。');
      err.code = 'UNSUPPORTED';
      throw err;
    }

    this.isDemoMode = false;
    const preset = RESOLUTION_PRESETS[this.resolutionPreset] || RESOLUTION_PRESETS.max;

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

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraints,
        audio: false,
      });
    } catch (firstErr) {
      // Graceful fallback without deviceId or high-res ideal if constrained
      if (this.preferredDeviceId) {
        this.preferredDeviceId = '';
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: this.facingMode } },
          audio: false,
        });
      } else {
        throw firstErr;
      }
    }

    this.stream = stream;
    this.track = stream.getVideoTracks()[0] || null;
    this.videoEl.muted = true;
    this.videoEl.playsInline = true;
    this.videoEl.autoplay = true;
    this.videoEl.srcObject = stream;

    await this._waitForVideoReady();

    if (this.track) {
      await this._probeAndUpgradeTrack();
    }

    await this._refreshAvailableCameras();
    await this.setZoom(this.zoom);

    return {
      isDemoMode: false,
      width: this.videoEl.videoWidth,
      height: this.videoEl.videoHeight,
      torchSupported: this.torchSupported,
      rearCameras: this.rearCameras,
    };
  }

  async _waitForVideoReady() {
    if (this.videoEl.readyState < 1) {
      await new Promise((resolve) => {
        const onReady = () => {
          this.videoEl.removeEventListener('loadedmetadata', onReady);
          resolve();
        };
        this.videoEl.addEventListener('loadedmetadata', onReady, { once: true });
        setTimeout(resolve, 2500);
      });
    }
    try {
      await this.videoEl.play();
    } catch {
      // Autoplay might settle cleanly on user interaction
    }
  }

  async _probeAndUpgradeTrack() {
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

    // Push sensor to maximum resolution in 'max' mode
    if (
      this.resolutionPreset === 'max' &&
      this.capabilities.width?.max &&
      this.capabilities.height?.max
    ) {
      const curW = this.settings.width || this.videoEl.videoWidth || 0;
      const curH = this.settings.height || this.videoEl.videoHeight || 0;
      const maxW = this.capabilities.width.max;
      const maxH = this.capabilities.height.max;

      if (maxW > curW || maxH > curH) {
        try {
          await this.track.applyConstraints({
            width: { ideal: maxW },
            height: { ideal: maxH },
          });
          this.settings = this.track.getSettings?.() || this.settings;
        } catch {
          // Some mobile browsers reject post-start resolution upgrades; keep current stream
        }
      }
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
      }
    }

    if (this.capabilities.exposureCompensation && typeof this.capabilities.exposureCompensation.max === 'number') {
      this.exposureRange = {
        min: this.capabilities.exposureCompensation.min ?? -2,
        max: this.capabilities.exposureCompensation.max ?? 2,
        step: this.capabilities.exposureCompensation.step || 0.25,
      };
    }

    this.torchSupported = Boolean(this.capabilities.torch);
  }

  async _refreshAvailableCameras() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const videos = devices.filter((d) => d.kind === 'videoinput');
      const rear = videos.filter((d) => !/front|user|前面|イン/i.test(d.label || ''));
      this.rearCameras = rear.length ? rear : videos;
    } catch {
      this.rearCameras = [];
    }
  }

  async setZoom(targetZoom) {
    const clamped = Math.max(1.0, Math.min(8.0, Number(targetZoom) || 1.0));
    this.zoom = clamped;

    if (this.hardwareZoomRange && this.track && !this.isDemoMode) {
      const hwTarget = Math.max(
        this.hardwareZoomRange.min,
        Math.min(this.hardwareZoomRange.max, clamped)
      );
      try {
        await this.track.applyConstraints({ advanced: [{ zoom: hwTarget }] });
        this.hardwareZoom = hwTarget;
        this.digitalZoom = clamped / hwTarget;
        return { zoom: this.zoom, digitalZoom: this.digitalZoom, hardwareZoom: this.hardwareZoom };
      } catch {
        // Fallback to digital zoom if hardware zoom rejects
      }
    }

    this.hardwareZoom = 1.0;
    this.digitalZoom = clamped;
    return { zoom: this.zoom, digitalZoom: this.digitalZoom, hardwareZoom: 1.0 };
  }

  async setFocusPoint(normX, normY) {
    if (!this.track || this.isDemoMode) return false;
    const x = Math.max(0.05, Math.min(0.95, normX));
    const y = Math.max(0.05, Math.min(0.95, normY));
    const advanced = [];

    if (this.capabilities.pointsOfInterest) {
      advanced.push({ pointsOfInterest: [{ x, y }] });
    }
    if (Array.isArray(this.capabilities.focusMode)) {
      if (this.capabilities.focusMode.includes('single-shot')) {
        advanced.push({ focusMode: 'single-shot' });
      } else if (this.capabilities.focusMode.includes('continuous')) {
        advanced.push({ focusMode: 'continuous' });
      }
    }
    if (!advanced.length) return false;
    try {
      await this.track.applyConstraints({ advanced });
      return true;
    } catch {
      return false;
    }
  }

  async setExposureCompensation(evOffset) {
    const clampedEv = Math.max(-2.0, Math.min(2.0, Number(evOffset) || 0));
    this.evOffset = clampedEv;
    let appliedHardware = false;

    if (this.track && this.exposureRange && !this.isDemoMode) {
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
    this.aeAfLocked = Boolean(locked);
    if (!this.track || this.isDemoMode) return this.aeAfLocked;

    const advanced = [];
    const targetMode = this.aeAfLocked ? 'manual' : 'continuous';
    if (Array.isArray(this.capabilities.exposureMode) && this.capabilities.exposureMode.includes(targetMode)) {
      advanced.push({ exposureMode: targetMode });
    }
    if (Array.isArray(this.capabilities.focusMode) && this.capabilities.focusMode.includes(targetMode)) {
      advanced.push({ focusMode: targetMode });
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
    if (!this.track || !this.torchSupported || this.isDemoMode) {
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

  async startDemoStream() {
    this.stopCamera();
    this.isDemoMode = true;

    const canvas = document.createElement('canvas');
    canvas.width = 1440;
    canvas.height = 1920;
    this._demoCanvas = canvas;
    const ctx = canvas.getContext('2d');

    const bokehOrbs = Array.from({ length: 18 }, (_, i) => ({
      x: ((i * 197) % 1300) + 70,
      y: ((i * 263) % 1050) + 180,
      r: 22 + (i % 5) * 18,
      speed: 0.4 + (i % 4) * 0.22,
      phase: i * 1.1,
      warm: i % 3 !== 0,
    }));

    const drawFrame = (now) => {
      const t = (now || performance.now()) * 0.001;
      const w = canvas.width;
      const h = canvas.height;

      // Sky gradient (twilight golden-hour to deep midnight sapphire)
      const sky = ctx.createLinearGradient(0, 0, 0, h * 0.68);
      sky.addColorStop(0, '#091326');
      sky.addColorStop(0.38, '#1b3158');
      sky.addColorStop(0.72, '#624869');
      sky.addColorStop(0.92, '#d17b54');
      sky.addColorStop(1, '#f5ba6c');
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, w, h);

      // Subtle glowing horizon sun / moon aura
      const sunX = w * (this.facingMode === 'user' ? 0.34 : 0.62) + Math.sin(t * 0.25) * 18;
      const sunY = h * 0.56;
      const sunGlow = ctx.createRadialGradient(sunX, sunY, 16, sunX, sunY, 390);
      sunGlow.addColorStop(0, 'rgba(255, 240, 200, 0.95)');
      sunGlow.addColorStop(0.18, 'rgba(255, 198, 120, 0.55)');
      sunGlow.addColorStop(0.55, 'rgba(235, 120, 90, 0.18)');
      sunGlow.addColorStop(1, 'rgba(235, 120, 90, 0)');
      ctx.fillStyle = sunGlow;
      ctx.fillRect(0, 0, w, h);

      // Distant soft layered mountain silhouettes
      ctx.fillStyle = '#18243b';
      ctx.beginPath();
      ctx.moveTo(0, h * 0.66);
      ctx.lineTo(w * 0.2, h * 0.54);
      ctx.lineTo(w * 0.44, h * 0.61);
      ctx.lineTo(w * 0.72, h * 0.51);
      ctx.lineTo(w, h * 0.60);
      ctx.lineTo(w, h * 0.72);
      ctx.lineTo(0, h * 0.72);
      ctx.closePath();
      ctx.fill();

      // Foreground architectural skyline silhouette
      ctx.fillStyle = '#0c111d';
      const towers = [
        [40, 0.56, 110],
        [170, 0.48, 120],
        [310, 0.58, 95],
        [430, 0.44, 140],
        [595, 0.53, 105],
        [810, 0.46, 150],
        [985, 0.54, 115],
        [1130, 0.42, 130],
        [1285, 0.51, 125],
      ];
      const baseLine = h * 0.67;
      for (const [tx, topRatio, tw] of towers) {
        const ty = h * topRatio;
        ctx.fillRect(tx, ty, tw, baseLine - ty);
        // Subtle warm architectural window lights
        ctx.fillStyle = 'rgba(255, 224, 150, 0.58)';
        for (let wy = ty + 28; wy < baseLine - 28; wy += 32) {
          for (let wx = tx + 16; wx < tx + tw - 18; wx += 26) {
            if (((wx * 13 + wy * 7) % 11) > 4) {
              ctx.fillRect(wx, wy, 10, 14);
            }
          }
        }
        ctx.fillStyle = '#0c111d';
      }

      // Reflective harbor water in bottom third
      const water = ctx.createLinearGradient(0, baseLine, 0, h);
      water.addColorStop(0, '#10182b');
      water.addColorStop(0.5, '#0b101d');
      water.addColorStop(1, '#06080f');
      ctx.fillStyle = water;
      ctx.fillRect(0, baseLine, w, h - baseLine);

      // Gentle sun reflection shimmer across water
      for (let i = 0; i < 24; i++) {
        const ry = baseLine + 16 + i * 24;
        const spread = 50 + i * 9;
        const rx = sunX - spread * 0.5 + Math.sin(t * 1.4 + i * 0.7) * 14;
        ctx.fillStyle = `rgba(255, 206, 136, ${Math.max(0.05, 0.34 - i * 0.012)})`;
        ctx.fillRect(rx, ry, spread, 5);
      }

      // Soft floating bokeh circles for optical depth testing
      for (const orb of bokehOrbs) {
        const ox = orb.x + Math.sin(t * orb.speed + orb.phase) * 28;
        const oy = orb.y + Math.cos(t * orb.speed * 0.8 + orb.phase) * 22;
        ctx.beginPath();
        ctx.arc(ox, oy, orb.r, 0, Math.PI * 2);
        ctx.fillStyle = orb.warm ? 'rgba(255, 214, 130, 0.14)' : 'rgba(130, 200, 255, 0.12)';
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = orb.warm ? 'rgba(255, 230, 170, 0.22)' : 'rgba(170, 220, 255, 0.18)';
        ctx.stroke();
      }

      // Subtle foreground botanical/subject focal centerpiece
      const centerX = w * 0.5;
      const centerY = h * 0.65;
      ctx.save();
      ctx.translate(centerX, centerY);
      ctx.rotate(Math.sin(t * 0.5) * 0.02);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.24)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(0, -140, 110, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();

      // Subtle live stamp at top margin so it never collides with bottom zoom pills
      ctx.fillStyle = 'rgba(255, 255, 255, 0.28)';
      ctx.font = '600 20px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(
        this.facingMode === 'user' ? 'STUDIO DEMO · FRONT CAM' : 'STUDIO DEMO · 48MP LENS',
        w * 0.5,
        52
      );

      this._demoRaf = requestAnimationFrame(drawFrame);
    };

    drawFrame(performance.now());

    this.stream = canvas.captureStream(30);
    this.track = this.stream.getVideoTracks()[0] || null;
    this.videoEl.muted = true;
    this.videoEl.playsInline = true;
    this.videoEl.autoplay = true;
    this.videoEl.srcObject = this.stream;
    await this._waitForVideoReady();

    this.torchSupported = false;
    this.hardwareZoomRange = null;
    this.exposureRange = null;
    await this.setZoom(this.zoom);

    return {
      isDemoMode: true,
      width: canvas.width,
      height: canvas.height,
      torchSupported: false,
      rearCameras: [],
    };
  }
}
