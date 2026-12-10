export class LevelController {
  constructor({ gridOverlayEl, horizonOverlayEl, horizonLineEl }) {
    this.gridOverlayEl = gridOverlayEl;
    this.horizonOverlayEl = horizonOverlayEl;
    this.horizonLineEl = horizonLineEl;

    this.gridEnabled = false;
    this.levelEnabled = false;
    this.listening = false;

    this.currentAngle = 0;
    this.wasLevel = false;
    this._onOrientation = this._handleOrientation.bind(this);
  }

  setGridEnabled(enabled) {
    this.gridEnabled = Boolean(enabled);
    if (this.gridOverlayEl) {
      this.gridOverlayEl.classList.toggle('is-visible', this.gridEnabled);
    }
  }

  async setLevelEnabled(enabled, { fromUserGesture = false } = {}) {
    this.levelEnabled = Boolean(enabled);

    if (!this.levelEnabled) {
      this._stopListening();
      if (this.horizonOverlayEl) {
        this.horizonOverlayEl.classList.remove('is-visible', 'is-level');
      }
      return true;
    }

    if (
      fromUserGesture &&
      typeof DeviceOrientationEvent !== 'undefined' &&
      typeof DeviceOrientationEvent.requestPermission === 'function'
    ) {
      try {
        const res = await DeviceOrientationEvent.requestPermission();
        if (res !== 'granted') {
          this.levelEnabled = false;
          return false;
        }
      } catch {
        // Proceed gracefully even if permission call is unsupported in desktop emulation
      }
    }

    this._startListening();
    if (this.horizonOverlayEl) {
      this.horizonOverlayEl.classList.add('is-visible');
      this._applyAngle(0);
    }
    return true;
  }

  _startListening() {
    if (this.listening || typeof window === 'undefined') return;
    window.addEventListener('deviceorientation', this._onOrientation, true);
    this.listening = true;
  }

  _stopListening() {
    if (!this.listening || typeof window === 'undefined') return;
    window.removeEventListener('deviceorientation', this._onOrientation, true);
    this.listening = false;
  }

  _handleOrientation(event) {
    if (!this.levelEnabled) return;
    const { beta, gamma } = event;
    if (typeof gamma !== 'number' || typeof beta !== 'number') return;

    // Detect orientation angle around device Z/horizon axis
    let rawAngle = 0;
    const screenAngle = window.screen?.orientation?.angle || window.orientation || 0;
    if (Math.abs(screenAngle) === 90) {
      rawAngle = screenAngle === 90 ? beta : -beta;
    } else {
      rawAngle = gamma;
    }

    // Clamp display range to [-30, 30] deg for smooth iOS-style viewfinder line
    const clamped = Math.max(-30, Math.min(30, rawAngle));
    this.currentAngle = this.currentAngle * 0.72 + clamped * 0.28;
    this._applyAngle(this.currentAngle);
  }

  _applyAngle(angle) {
    if (!this.horizonOverlayEl || !this.horizonLineEl) return;
    const isLevel = Math.abs(angle) <= 1.0;
    const displayDeg = isLevel ? 0 : -angle;

    this.horizonLineEl.style.transform = `rotate(${displayDeg.toFixed(2)}deg)`;
    this.horizonOverlayEl.classList.toggle('is-level', isLevel);

    if (isLevel && !this.wasLevel && typeof navigator !== 'undefined' && navigator.vibrate) {
      try {
        navigator.vibrate(8);
      } catch {
        // ignore
      }
    }
    this.wasLevel = isLevel;
  }
}
