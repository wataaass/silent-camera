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

    this.isDemoMode = false;
    this._demoRaf = null;
    this._demoCanvas = null;
    this._afReturnTimer = null;
    this._onTrackEnded = null;
  }

  setOnTrackEnded(cb) {
    this._onTrackEnded = typeof cb === 'function' ? cb : null;
  }

  isStreamHealthy() {
    if (this.isDemoMode) return true;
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
      isDemoMode: this.isDemoMode,
      label: this.track?.label || '',
    };
  }

  stopCamera() {
    if (this._afReturnTimer) {
      clearTimeout(this._afReturnTimer);
      this._afReturnTimer = null;
    }
    if (this._demoRaf) {
      cancelAnimationFrame(this._demoRaf);
      this._demoRaf = null;
    }
    if (this._demoCanvas) {
      this._demoCanvas.width = 0;
      this._demoCanvas.height = 0;
      this._demoCanvas = null;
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
      frameRate: { ideal: preset.frameRate, min: 24 },
      resizeMode: 'none',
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
      // Graceful fallback without deviceId, resizeMode, or min frameRate if browser rejects constraints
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

    this.stream = stream;
    this.track = stream.getVideoTracks()[0] || null;

    if (this.track) {
      const boundTrack = this.track;
      boundTrack.addEventListener(
        'ended',
        () => {
          if (this.track === boundTrack && !this.isDemoMode) {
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

    if (this.track) {
      await this._probeAndUpgradeTrack();
    }

    await this._refreshAvailableCameras();
    const clampedInitialZoom = Math.max(this.minZoom, Math.min(8.0, this.zoom));
    await this.setZoom(clampedInitialZoom);

    return {
      isDemoMode: false,
      width: this.videoEl.videoWidth,
      height: this.videoEl.videoHeight,
      minZoom: this.minZoom,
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
          await this.track.applyConstraints(upgradeConstraints);
          await this._waitForResizeSettle(curW, curH);
          this.settings = this.track.getSettings?.() || this.settings;
        } catch {
          if (targetW !== capMaxW || targetH !== capMaxH) {
            try {
              await this.track.applyConstraints({
                width: { ideal: capMaxW },
                height: { ideal: capMaxH },
              });
              await this._waitForResizeSettle(curW, curH);
              this.settings = this.track.getSettings?.() || this.settings;
            } catch {
              // Keep current active stream
            }
          }
        }
      }
    }

    // Batch continuous AF / AE / AWB into a single applyConstraints call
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
        await this.track.applyConstraints(batchConstraints);
      } catch {
        if (batchConstraints.advanced) {
          try {
            await this.track.applyConstraints({ advanced: [combinedAdvanced] });
          } catch {
            // Ignore unsupported ISP hints
          }
        }
      }
    }

    try {
      this.settings = this.track.getSettings?.() || this.settings;
    } catch {
      // keep previous settings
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
      }
    } else {
      this.minZoom = 1.0;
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
    const minZ = this.minZoom || 1.0;
    const clamped = Math.max(minZ, Math.min(8.0, Number(targetZoom) || 1.0));
    this.zoom = clamped;

    if (this.hardwareZoomRange && this.track && !this.isDemoMode) {
      const hwTarget = Math.max(
        this.hardwareZoomRange.min,
        Math.min(this.hardwareZoomRange.max, clamped)
      );
      try {
        await this.track.applyConstraints({ advanced: [{ zoom: hwTarget }] });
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
    if (!this.track || this.isDemoMode) return false;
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
    if (this._afReturnTimer) {
      clearTimeout(this._afReturnTimer);
      this._afReturnTimer = null;
    }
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
    this.minZoom = 1.0;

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

    const stars = Array.from({ length: 28 }, (_, i) => ({
      x: ((i * 313) % 1380) + 30,
      y: ((i * 179) % 420) + 40,
      r: 1.2 + (i % 3) * 0.9,
      phase: i * 0.85,
    }));

    const drawFrame = (now) => {
      const t = (now || performance.now()) * 0.001;
      const w = canvas.width;
      const h = canvas.height;

      // Sky gradient (twilight golden-hour to deep midnight sapphire)
      const sky = ctx.createLinearGradient(0, 0, 0, h * 0.68);
      sky.addColorStop(0, '#071124');
      sky.addColorStop(0.36, '#1a325c');
      sky.addColorStop(0.68, '#664a6d');
      sky.addColorStop(0.90, '#d27a52');
      sky.addColorStop(1, '#f8be6f');
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, w, h);

      // Subtle upper-sky starlight for shadow/noise & sharpening evaluation
      for (const st of stars) {
        const alpha = 0.25 + 0.3 * Math.sin(t * 1.1 + st.phase);
        ctx.fillStyle = `rgba(220, 236, 255, ${alpha.toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(st.x, st.y, st.r, 0, Math.PI * 2);
        ctx.fill();
      }

      // Subtle glowing horizon sun / moon aura
      const sunX = w * (this.facingMode === 'user' ? 0.34 : 0.62) + Math.sin(t * 0.25) * 18;
      const sunY = h * 0.56;
      const sunGlow = ctx.createRadialGradient(sunX, sunY, 16, sunX, sunY, 410);
      sunGlow.addColorStop(0, 'rgba(255, 246, 215, 0.98)');
      sunGlow.addColorStop(0.16, 'rgba(255, 200, 122, 0.62)');
      sunGlow.addColorStop(0.5, 'rgba(235, 118, 88, 0.2)');
      sunGlow.addColorStop(1, 'rgba(235, 118, 88, 0)');
      ctx.fillStyle = sunGlow;
      ctx.fillRect(0, 0, w, h);

      // Soft twilight cloud wisps catching warm horizon bounce
      for (let c = 0; c < 4; c++) {
        const cx = ((c * 390 + t * (8 + c * 2)) % (w + 400)) - 200;
        const cy = h * (0.28 + c * 0.06);
        const cloudGrad = ctx.createLinearGradient(cx - 180, cy, cx + 180, cy + 28);
        cloudGrad.addColorStop(0, 'rgba(255, 210, 165, 0)');
        cloudGrad.addColorStop(0.5, 'rgba(255, 198, 154, 0.16)');
        cloudGrad.addColorStop(1, 'rgba(255, 210, 165, 0)');
        ctx.fillStyle = cloudGrad;
        ctx.beginPath();
        ctx.ellipse(cx, cy, 210, 22 + c * 4, 0, 0, Math.PI * 2);
        ctx.fill();
      }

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

      // Foreground architectural skyline silhouette with fine detail & warm/cool lights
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
      for (let ti = 0; ti < towers.length; ti++) {
        const [tx, topRatio, tw] = towers[ti];
        const ty = h * topRatio;
        ctx.fillStyle = '#0e1422';
        ctx.fillRect(tx, ty, tw, baseLine - ty);

        // Crisp architectural roof edge & spire detail
        ctx.fillStyle = 'rgba(255, 215, 165, 0.24)';
        ctx.fillRect(tx, ty, tw, 3);
        if (ti % 2 === 1) {
          ctx.fillStyle = '#141d31';
          ctx.fillRect(tx + tw * 0.48, ty - 42, 4, 42);
          ctx.fillStyle = 'rgba(255, 110, 96, 0.85)';
          ctx.beginPath();
          ctx.arc(tx + tw * 0.48 + 2, ty - 44, 4, 0, Math.PI * 2);
          ctx.fill();
        }

        // Warm & cool interior window lights for vibrance & detail testing
        for (let wy = ty + 24; wy < baseLine - 24; wy += 28) {
          for (let wx = tx + 14; wx < tx + tw - 16; wx += 22) {
            const hash = (wx * 13 + wy * 7 + ti * 5) % 13;
            if (hash > 4) {
              ctx.fillStyle =
                hash === 12
                  ? 'rgba(130, 224, 255, 0.68)'
                  : hash === 11
                  ? 'rgba(255, 155, 110, 0.72)'
                  : 'rgba(255, 228, 162, 0.65)';
              ctx.fillRect(wx, wy, 10, 14);
            }
          }
        }
      }

      // Waterfront promenade railing (high-frequency detail line)
      ctx.fillStyle = '#151c2e';
      ctx.fillRect(0, baseLine - 6, w, 10);
      ctx.fillStyle = 'rgba(255, 210, 160, 0.22)';
      ctx.fillRect(0, baseLine - 6, w, 2);

      // Reflective harbor water in bottom third
      const water = ctx.createLinearGradient(0, baseLine, 0, h);
      water.addColorStop(0, '#121c33');
      water.addColorStop(0.5, '#0b1120');
      water.addColorStop(1, '#060911');
      ctx.fillStyle = water;
      ctx.fillRect(0, baseLine, w, h - baseLine);

      // Gentle sun reflection shimmer across water
      for (let i = 0; i < 26; i++) {
        const ry = baseLine + 16 + i * 22;
        const spread = 52 + i * 9;
        const rx = sunX - spread * 0.5 + Math.sin(t * 1.4 + i * 0.7) * 14;
        ctx.fillStyle = `rgba(255, 208, 138, ${Math.max(0.05, 0.36 - i * 0.012)})`;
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
        ctx.strokeStyle = orb.warm ? 'rgba(255, 230, 170, 0.24)' : 'rgba(170, 220, 255, 0.2)';
        ctx.stroke();
      }

      // Subtle foreground focal lens ring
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
      ctx.fillStyle = 'rgba(255, 255, 255, 0.3)';
      ctx.font = '600 20px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(
        this.facingMode === 'user' ? 'STUDIO DEMO · FRONT CAM' : 'STUDIO DEMO · PRO ISP LENS',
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
    await this.setZoom(Math.max(1.0, this.zoom));

    return {
      isDemoMode: true,
      width: canvas.width,
      height: canvas.height,
      minZoom: 1.0,
      torchSupported: false,
      rearCameras: [],
    };
  }
}
