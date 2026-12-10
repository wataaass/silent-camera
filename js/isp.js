export const DEFAULT_COLOR_TUNING = {
  temperature: 0, // -100 .. +100
  vibrance: 0,    // -50 .. +50
  tone: 0,        // -50 .. +50
  sharpness: 35,  // 0 .. 100
};

export function clamp(v, min, max) {
  if (!Number.isFinite(v)) return min;
  return v < min ? min : v > max ? max : v;
}

let cachedP3Support = null;

export function supportsDisplayP3Canvas() {
  if (cachedP3Support !== null) return cachedP3Support;
  try {
    const c = document.createElement('canvas');
    c.width = 1;
    c.height = 1;
    const ctx = c.getContext('2d', { colorSpace: 'display-p3' });
    cachedP3Support = Boolean(ctx && ctx.getContextAttributes?.()?.colorSpace === 'display-p3');
  } catch {
    cachedP3Support = false;
  }
  return cachedP3Support;
}

const IDENTITY_SCENE_STATS = {
  autoBlack: 0,
  autoShadow: 0,
  autoHighlight: 0,
  autoContrast: 0,
  awbGain: [1, 1, 1],
};

const NEUTRAL_BASELINE_STATS = {
  autoBlack: 0,
  autoShadow: 0,
  autoHighlight: 0.08,
  autoContrast: 0.04,
  awbGain: [1, 1, 1],
};

function cloneStats(stats) {
  return {
    autoBlack: stats.autoBlack,
    autoShadow: stats.autoShadow,
    autoHighlight: stats.autoHighlight,
    autoContrast: stats.autoContrast,
    awbGain: [stats.awbGain[0], stats.awbGain[1], stats.awbGain[2]],
  };
}

export class SceneAnalyzer {
  constructor() {
    this._canvas = null;
    this._ctx = null;
    this._lastAnalyzeTime = 0;
    this._hasAnalyzed = false;
    this._stats = cloneStats(NEUTRAL_BASELINE_STATS);
    this._target = cloneStats(NEUTRAL_BASELINE_STATS);
  }

  _ensureContext() {
    if (this._ctx) return this._ctx;
    if (typeof document === 'undefined') return null;
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 64;
    this._canvas = canvas;
    this._ctx = canvas.getContext('2d', { willReadFrequently: true });
    return this._ctx;
  }

  analyzeRaw(sourceEl) {
    const ctx = this._ensureContext();
    if (!ctx || !sourceEl) return cloneStats(NEUTRAL_BASELINE_STATS);

    const sw = sourceEl.videoWidth || sourceEl.width || 0;
    const sh = sourceEl.videoHeight || sourceEl.height || 0;
    if (sw <= 0 || sh <= 0) return cloneStats(NEUTRAL_BASELINE_STATS);

    try {
      ctx.drawImage(sourceEl, 0, 0, sw, sh, 0, 0, 64, 64);
      const data = ctx.getImageData(0, 0, 64, 64).data;
      const total = 4096;
      const hist = new Uint16Array(256);

      let darkCount = 0;
      let brightCount = 0;
      let neutralCount = 0;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;

      for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const y = Math.min(255, Math.max(0, Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b)));
        hist[y] += 1;

        if (y < 50) darkCount += 1;
        else if (y > 230) brightCount += 1;

        if (y >= 35 && y <= 235) {
          const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
          const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
          if (maxC - minC < 75) {
            neutralCount += 1;
            sumR += r;
            sumG += g;
            sumB += b;
          }
        }
      }

      const target02 = total * 0.02;
      const target50 = total * 0.5;
      const target98 = total * 0.98;
      let cum = 0;
      let p02 = 0;
      let p50 = 0.5;
      let p98 = 1;
      let got02 = false;
      let got50 = false;

      for (let b = 0; b < 256; b++) {
        cum += hist[b];
        if (!got02 && cum >= target02) {
          p02 = b / 255;
          got02 = true;
        }
        if (!got50 && cum >= target50) {
          p50 = b / 255;
          got50 = true;
        }
        if (cum >= target98) {
          p98 = b / 255;
          break;
        }
      }

      const darkFrac = darkCount / total;
      const brightFrac = brightCount / total;
      const range = p98 - p02;

      const autoBlack =
        p02 > 0.04 && range < 0.85 ? clamp((p02 - 0.025) * 0.55, 0, 0.075) : 0;

      let autoShadow = 0.03;
      if (darkFrac > 0.2 && p50 < 0.5) {
        autoShadow += clamp((0.5 - p50) * 0.55 + (darkFrac - 0.2) * 0.22, 0, 0.26);
      }
      if (darkFrac > 0.14 && brightFrac > 0.04) {
        autoShadow = Math.max(autoShadow, 0.12);
      }
      autoShadow = clamp(autoShadow, 0, 0.3);

      const autoHighlight = clamp(
        0.08 + Math.max(0, p98 - 0.84) * 1.3 + brightFrac * 0.75,
        0.08,
        0.38
      );

      const autoContrast =
        range < 0.72 ? clamp(0.06 + (0.72 - range) * 0.28, 0.06, 0.16) : 0.05;

      let awbGain = [1, 1, 1];
      if (neutralCount >= 490) {
        const avgR = sumR / neutralCount;
        const avgG = sumG / neutralCount;
        const avgB = sumB / neutralCount;
        const avg = (avgR + avgG + avgB) / 3;
        const gR = clamp(1 + (avg / Math.max(avgR, 1) - 1) * 0.38, 0.91, 1.09);
        const gG = clamp(1 + (avg / Math.max(avgG, 1) - 1) * 0.38, 0.91, 1.09);
        const gB = clamp(1 + (avg / Math.max(avgB, 1) - 1) * 0.38, 0.91, 1.09);
        const lumaNorm = Math.max(0.5, 0.2126 * gR + 0.7152 * gG + 0.0722 * gB);
        awbGain = [gR / lumaNorm, gG / lumaNorm, gB / lumaNorm];
      }

      return { autoBlack, autoShadow, autoHighlight, autoContrast, awbGain };
    } catch {
      return cloneStats(NEUTRAL_BASELINE_STATS);
    }
  }

  _lerpToward(target, alpha) {
    const s = this._stats;
    s.autoBlack += (target.autoBlack - s.autoBlack) * alpha;
    s.autoShadow += (target.autoShadow - s.autoShadow) * alpha;
    s.autoHighlight += (target.autoHighlight - s.autoHighlight) * alpha;
    s.autoContrast += (target.autoContrast - s.autoContrast) * alpha;
    s.awbGain[0] += (target.awbGain[0] - s.awbGain[0]) * alpha;
    s.awbGain[1] += (target.awbGain[1] - s.awbGain[1]) * alpha;
    s.awbGain[2] += (target.awbGain[2] - s.awbGain[2]) * alpha;
  }

  smoothAnalyze(sourceEl, { smartEnhance = true, locked = false, now = performance.now() } = {}) {
    if (!smartEnhance) {
      this._lerpToward(IDENTITY_SCENE_STATS, 0.28);
      return cloneStats(this._stats);
    }
    if (locked && this._hasAnalyzed) {
      return cloneStats(this._stats);
    }
    if (!this._hasAnalyzed || now - this._lastAnalyzeTime >= 180) {
      this._target = this.analyzeRaw(sourceEl);
      this._lastAnalyzeTime = now;
      if (!this._hasAnalyzed) {
        this._stats = cloneStats(this._target);
        this._hasAnalyzed = true;
        return cloneStats(this._stats);
      }
    }
    this._lerpToward(this._target, 0.18);
    return cloneStats(this._stats);
  }

  analyzeImmediate(sourceEl, { smartEnhance = true, locked = false } = {}) {
    if (!smartEnhance) {
      return cloneStats(IDENTITY_SCENE_STATS);
    }
    if (locked && this._hasAnalyzed) {
      return cloneStats(this._stats);
    }
    const raw = this.analyzeRaw(sourceEl);
    this._target = cloneStats(raw);
    this._stats = cloneStats(raw);
    this._hasAnalyzed = true;
    this._lastAnalyzeTime = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return raw;
  }
}

export function computeIspUniforms({
  recipe = {},
  evOffset = 0,
  tuning = DEFAULT_COLOR_TUNING,
  smartEnhance = true,
  sceneStats = null,
} = {}) {
  const t = { ...DEFAULT_COLOR_TUNING, ...(tuning || {}) };
  const stats = smartEnhance ? sceneStats || NEUTRAL_BASELINE_STATS : IDENTITY_SCENE_STATS;

  const tempFromTuning = clamp((Number(t.temperature) || 0) / 100, -1, 1) * 0.75;
  const temp = clamp((recipe.temperature || 0) + tempFromTuning, -1.2, 1.2);
  const tint = clamp(recipe.tint || 0, -0.5, 0.5);

  const vibranceFromTuning = clamp((Number(t.vibrance) || 0) / 50, -1, 1) * 0.45;
  const vibrance = clamp((recipe.vibrance || 0) + vibranceFromTuning, -0.65, 0.85);
  const saturation = clamp(recipe.saturation ?? 1.0, 0, 1.8);

  const toneNorm = clamp((Number(t.tone) || 0) / 50, -1, 1);
  const toneShadow = toneNorm >= 0 ? toneNorm * 0.24 : toneNorm * 0.16;
  const toneHighlight = toneNorm > 0 ? toneNorm * 0.18 : 0;
  const toneRoll = toneNorm > 0 ? toneNorm * 0.15 : 0;
  const toneContrast = toneNorm < 0 ? -toneNorm * 0.14 : -toneNorm * 0.04;

  const shadowLift = clamp(
    (recipe.shadowLift || 0) + (smartEnhance ? stats.autoShadow : 0) + toneShadow,
    -0.35,
    0.48
  );
  const highlightRec = clamp(
    (recipe.highlightRec || 0) + (smartEnhance ? stats.autoHighlight : 0) + toneHighlight,
    0,
    0.65
  );
  const highlightRoll = clamp(
    (recipe.highlightRoll ?? 0.08) + (smartEnhance ? 0.12 : 0) + toneRoll,
    0,
    0.6
  );
  const blackPoint = clamp(
    (recipe.blackPoint || 0) + (smartEnhance ? stats.autoBlack : 0),
    0,
    0.12
  );
  const contrast = clamp(
    (recipe.contrast || 0) + (smartEnhance ? stats.autoContrast : 0) + toneContrast,
    -0.35,
    0.65
  );
  const fade = clamp(recipe.fade || 0, 0, 0.12);

  const mono = clamp(recipe.mono || 0, 0, 1);
  const monoWeights =
    Array.isArray(recipe.monoWeights) && recipe.monoWeights.length === 3
      ? [
          clamp(Number(recipe.monoWeights[0]) || 0, 0, 1),
          clamp(Number(recipe.monoWeights[1]) || 0, 0, 1),
          clamp(Number(recipe.monoWeights[2]) || 0, 0, 1),
        ]
      : [0.299, 0.587, 0.114];

  const shadowTint =
    Array.isArray(recipe.shadowTint) && recipe.shadowTint.length === 3
      ? [
          clamp(Number(recipe.shadowTint[0]) || 0, -0.15, 0.15),
          clamp(Number(recipe.shadowTint[1]) || 0, -0.15, 0.15),
          clamp(Number(recipe.shadowTint[2]) || 0, -0.15, 0.15),
        ]
      : [0, 0, 0];

  const highlightTint =
    Array.isArray(recipe.highlightTint) && recipe.highlightTint.length === 3
      ? [
          clamp(Number(recipe.highlightTint[0]) || 0, -0.15, 0.15),
          clamp(Number(recipe.highlightTint[1]) || 0, -0.15, 0.15),
          clamp(Number(recipe.highlightTint[2]) || 0, -0.15, 0.15),
        ]
      : [0, 0, 0];

  const vignette = clamp(recipe.vignette || 0, 0, 0.5);

  const sharpInput = t.sharpness === undefined || t.sharpness === null ? 35 : Number(t.sharpness);
  const sharpNorm = clamp(sharpInput / 100, 0, 1);
  const sharpness = clamp(sharpNorm * 0.9 + (recipe.sharpnessBoost || 0), 0, 1.1);

  const ev = clamp(Number(evOffset) || 0, -2.5, 2.5);
  const awbGain =
    smartEnhance && Array.isArray(stats.awbGain) && stats.awbGain.length === 3
      ? [
          clamp(Number(stats.awbGain[0]) || 1, 0.85, 1.15),
          clamp(Number(stats.awbGain[1]) || 1, 0.85, 1.15),
          clamp(Number(stats.awbGain[2]) || 1, 0.85, 1.15),
        ]
      : [1, 1, 1];

  return {
    ev,
    temp,
    tint,
    vibrance,
    saturation,
    shadowLift,
    highlightRec,
    highlightRoll,
    blackPoint,
    contrast,
    fade,
    mono,
    monoWeights,
    shadowTint,
    highlightTint,
    vignette,
    sharpness,
    awbGain,
  };
}

const VERTEX_SHADER_SRC = `
attribute vec2 aPos;
attribute vec2 aTexCoord;
uniform vec2 uUvOffset;
uniform vec2 uUvScale;
uniform float uMirror;
varying vec2 vTexUv;
varying vec2 vOutUv;

void main() {
  vOutUv = aTexCoord;
  float tx = mix(aTexCoord.x, 1.0 - aTexCoord.x, uMirror);
  vTexUv = uUvOffset + vec2(tx, aTexCoord.y) * uUvScale;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_SRC = `
precision highp float;

uniform sampler2D uTex;
uniform vec2 uTexelSize;
uniform vec2 uUvMin;
uniform vec2 uUvMax;

uniform float uSharpness;
uniform vec3 uAwbGain;
uniform float uTemp;
uniform float uTint;
uniform float uEv;
uniform float uHighlightRoll;
uniform float uBlackPoint;
uniform float uShadowLift;
uniform float uHighlightRec;
uniform float uContrast;
uniform float uFade;
uniform float uVibrance;
uniform float uSaturation;
uniform float uMono;
uniform vec3 uMonoWeights;
uniform vec3 uShadowTint;
uniform vec3 uHighlightTint;
uniform float uVignette;

varying vec2 vTexUv;
varying vec2 vOutUv;

const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

float getLuma(vec3 rgb) {
  return dot(rgb, LUMA);
}

void main() {
  vec2 uv = clamp(vTexUv, uUvMin, uUvMax);
  vec3 c = texture2D(uTex, uv).rgb;

  // Stage 2: Luma-only noise-cored CAS sharpening
  if (uSharpness > 0.005) {
    vec2 dx = vec2(uTexelSize.x, 0.0);
    vec2 dy = vec2(0.0, uTexelSize.y);
    float lc = getLuma(c);
    float lt = getLuma(texture2D(uTex, clamp(uv + dy, uUvMin, uUvMax)).rgb);
    float lb = getLuma(texture2D(uTex, clamp(uv - dy, uUvMin, uUvMax)).rgb);
    float ll = getLuma(texture2D(uTex, clamp(uv - dx, uUvMin, uUvMax)).rgb);
    float lr = getLuma(texture2D(uTex, clamp(uv + dx, uUvMin, uUvMax)).rgb);

    float minL = min(lc, min(min(lt, lb), min(ll, lr)));
    float maxL = max(lc, max(max(lt, lb), max(ll, lr)));
    float amp = sqrt(clamp(min(minL, 1.0 - maxL) / max(maxL, 0.001), 0.0, 1.0));
    float avgN = 0.25 * (lt + lb + ll + lr);
    float detail = lc - avgN;
    float coring = smoothstep(0.006, 0.022, abs(detail));
    float delta = clamp(detail * uSharpness * (0.45 + 0.75 * amp) * coring, -0.14, 0.14);
    c = clamp(c + vec3(delta), 0.0, 1.0);
  }

  // Stage 3: Perceptual AWB + optical Kelvin temperature & tint
  c *= uAwbGain;
  if (abs(uTemp) > 0.001 || abs(uTint) > 0.001) {
    float lumaBefore = getLuma(c);
    c.r *= 1.0 + uTemp * 0.16 + uTint * 0.06;
    c.g *= 1.0 + uTemp * 0.02 - uTint * 0.10;
    c.b *= 1.0 - uTemp * 0.18 + uTint * 0.06;
    float lumaAfter = max(getLuma(c), 0.0001);
    c *= mix(1.0, lumaBefore / lumaAfter, 0.75);
  }

  // Stage 4: Exposure + filmic highlight shoulder roll-off
  if (abs(uEv) > 0.001) {
    c *= pow(2.0, uEv * 0.55);
  }
  if (uHighlightRoll > 0.001) {
    float knee = 0.78;
    float headroom = 0.22;
    float stiffness = 1.0 + uHighlightRoll * 1.5;
    vec3 over = max(c - knee, vec3(0.0));
    vec3 rolled = knee + (over * headroom) / (over + headroom * stiffness);
    c = mix(c, rolled, step(vec3(knee), c));
  }
  c = clamp(c, 0.0, 1.0);

  // Stage 5: Black-point haze removal + shadow lift + highlight recovery
  if (uBlackPoint > 0.0001) {
    c = clamp((c - uBlackPoint) / max(1.0 - uBlackPoint, 0.001), 0.0, 1.0);
  }
  float y5 = getLuma(c);
  if (abs(uShadowLift) > 0.001) {
    float shadowMask = pow(clamp(1.0 - y5 * 1.35, 0.0, 1.0), 1.6);
    float addLift = max(uShadowLift, 0.0) * 0.05 * shadowMask * (1.0 - exp(-y5 * 18.0));
    c = clamp(c * (1.0 + uShadowLift * 0.85 * shadowMask) + addLift, 0.0, 1.0);
  }
  if (uHighlightRec > 0.001) {
    float y5b = getLuma(c);
    float hiMask = pow(clamp((y5b - 0.45) / 0.55, 0.0, 1.0), 1.5);
    c = clamp(c * (1.0 - uHighlightRec * 0.24 * hiMask), 0.0, 1.0);
  }

  // Stage 6: Smooth filmic S-curve contrast + matte fade
  if (abs(uContrast) > 0.001) {
    vec3 scurve = c * c * (3.0 - 2.0 * c);
    c = clamp(mix(c, scurve, clamp(uContrast * 1.25, -0.5, 0.95)), 0.0, 1.0);
  }
  if (uFade > 0.0001) {
    c = c * (1.0 - uFade) + uFade;
  }

  // Stage 7: Skin-tone-protected vibrance + saturation
  float y7 = getLuma(c);
  float maxC = max(c.r, max(c.g, c.b));
  float minC = min(c.r, min(c.g, c.b));
  float sat = maxC > 0.0001 ? (maxC - minC) / maxC : 0.0;
  float skinWeight =
    clamp((c.r - c.g) * 3.5, 0.0, 1.0) *
    clamp((c.g - c.b) * 3.5, 0.0, 1.0) *
    (1.0 - smoothstep(0.22, 0.65, abs(c.r - c.b)));
  float vibAmt = uVibrance * (1.0 - sat * 0.75) * (1.0 - skinWeight * 0.58);
  float totalSat = clamp(uSaturation + vibAmt, 0.0, 1.85);
  c = clamp(mix(vec3(y7), c, totalSat), 0.0, 1.0);

  // Stage 8: Silver-halide monochrome + 3-way split toning
  if (uMono > 0.001) {
    float bw = dot(c, uMonoWeights);
    c = mix(c, vec3(bw), uMono);
  }
  float y8 = getLuma(c);
  float sToneW = pow(clamp(1.0 - y8 * 1.4, 0.0, 1.0), 1.5);
  float hToneW = pow(clamp((y8 - 0.35) / 0.65, 0.0, 1.0), 1.4);
  c = clamp(c + uShadowTint * sToneW + uHighlightTint * hToneW, 0.0, 1.0);

  // Stage 9: Subtle optical vignette
  if (uVignette > 0.001) {
    vec2 d = vOutUv - vec2(0.5);
    float distSq = dot(d, d) * 2.0;
    c *= 1.0 - uVignette * smoothstep(0.25, 1.0, distSq);
  }

  gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}
`;

export class WebGLIspRenderer {
  constructor(canvas = null, { wideColor = true, preserveDrawingBuffer = false } = {}) {
    this.canvas = canvas || (typeof document !== 'undefined' ? document.createElement('canvas') : null);
    this.wideColor = Boolean(wideColor);
    this.preserveDrawingBuffer = Boolean(preserveDrawingBuffer);
    this.gl = null;
    this.program = null;
    this.texture = null;
    this.vbo = null;
    this.uniformLocs = {};
    this.maxTextureSize = 2048;
    this.ok = false;

    if (this.canvas) {
      this._init();
    }
  }

  _init() {
    try {
      const opts = {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: false,
        preserveDrawingBuffer: this.preserveDrawingBuffer,
        powerPreference: 'high-performance',
      };
      const gl =
        this.canvas.getContext('webgl', opts) || this.canvas.getContext('experimental-webgl', opts);
      if (!gl) return;

      this.gl = gl;
      this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 2048;
      this.setWideColor(this.wideColor);

      const vs = this._compileShader(gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
      const fs = this._compileShader(gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
      if (!vs || !fs) return;

      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        gl.deleteProgram(prog);
        return;
      }

      gl.deleteShader(vs);
      gl.deleteShader(fs);
      this.program = prog;
      gl.useProgram(prog);

      // Interleaved quad: (x, y, u, v)
      const verts = new Float32Array([
        -1, -1, 0, 0,
         1, -1, 1, 0,
        -1,  1, 0, 1,
         1,  1, 1, 1,
      ]);
      const vbo = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
      this.vbo = vbo;

      const aPos = gl.getAttribLocation(prog, 'aPos');
      const aTexCoord = gl.getAttribLocation(prog, 'aTexCoord');
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 16, 0);
      gl.enableVertexAttribArray(aTexCoord);
      gl.vertexAttribPointer(aTexCoord, 2, gl.FLOAT, false, 16, 8);

      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      this.texture = tex;

      const names = [
        'uTex',
        'uUvOffset',
        'uUvScale',
        'uMirror',
        'uTexelSize',
        'uUvMin',
        'uUvMax',
        'uSharpness',
        'uAwbGain',
        'uTemp',
        'uTint',
        'uEv',
        'uHighlightRoll',
        'uBlackPoint',
        'uShadowLift',
        'uHighlightRec',
        'uContrast',
        'uFade',
        'uVibrance',
        'uSaturation',
        'uMono',
        'uMonoWeights',
        'uShadowTint',
        'uHighlightTint',
        'uVignette',
      ];
      for (const name of names) {
        this.uniformLocs[name] = gl.getUniformLocation(prog, name);
      }

      this.canvas.addEventListener(
        'webglcontextlost',
        (e) => {
          e.preventDefault();
          this.ok = false;
        },
        false
      );

      this.ok = true;
    } catch {
      this.ok = false;
    }
  }

  _compileShader(type, src) {
    const gl = this.gl;
    const shader = gl.createShader(type);
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  setWideColor(enabled) {
    this.wideColor = Boolean(enabled);
    if (!this.gl) return;
    const targetSpace = this.wideColor ? 'display-p3' : 'srgb';
    try {
      if ('drawingBufferColorSpace' in this.gl) {
        this.gl.drawingBufferColorSpace = targetSpace;
      }
      if ('unpackColorSpace' in this.gl) {
        this.gl.unpackColorSpace = targetSpace;
      }
    } catch {
      // Browser may only support srgb
    }
  }

  getActiveColorSpace() {
    try {
      return this.gl?.drawingBufferColorSpace === 'display-p3' ? 'display-p3' : 'srgb';
    } catch {
      return 'srgb';
    }
  }

  canRenderDimensions(w, h) {
    return this.ok && w > 0 && h > 0 && w <= this.maxTextureSize && h <= this.maxTextureSize;
  }

  render({
    source,
    srcWidth,
    srcHeight,
    outWidth,
    outHeight,
    cropRect,
    mirror = false,
    uniforms,
  }) {
    if (!this.ok || !this.gl || !source) return false;
    const sw = Math.max(1, srcWidth || source.videoWidth || source.width || 1);
    const sh = Math.max(1, srcHeight || source.videoHeight || source.height || 1);
    const ow = Math.max(2, Math.round(outWidth || sw));
    const oh = Math.max(2, Math.round(outHeight || sh));

    if (!this.canRenderDimensions(sw, sh) || !this.canRenderDimensions(ow, oh)) {
      return false;
    }

    const gl = this.gl;
    const rect = cropRect || { sx: 0, sy: 0, sw, sh };

    try {
      if (this.canvas.width !== ow || this.canvas.height !== oh) {
        this.canvas.width = ow;
        this.canvas.height = oh;
      }

      gl.viewport(0, 0, ow, oh);
      gl.useProgram(this.program);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);

      const u0 = clamp(rect.sx / sw, 0, 1);
      const uScale = clamp(rect.sw / sw, 0.0001, 1 - u0);
      const vBottom = clamp(1 - (rect.sy + rect.sh) / sh, 0, 1);
      const vScale = clamp(rect.sh / sh, 0.0001, 1 - vBottom);

      const locs = this.uniformLocs;
      gl.uniform1i(locs.uTex, 0);
      gl.uniform2f(locs.uUvOffset, u0, vBottom);
      gl.uniform2f(locs.uUvScale, uScale, vScale);
      gl.uniform1f(locs.uMirror, mirror ? 1.0 : 0.0);
      gl.uniform2f(locs.uTexelSize, 1.0 / sw, 1.0 / sh);
      gl.uniform2f(locs.uUvMin, u0 + 0.5 / sw, vBottom + 0.5 / sh);
      gl.uniform2f(locs.uUvMax, u0 + uScale - 0.5 / sw, vBottom + vScale - 0.5 / sh);

      const u = uniforms || computeIspUniforms();
      gl.uniform1f(locs.uSharpness, u.sharpness);
      gl.uniform3f(locs.uAwbGain, u.awbGain[0], u.awbGain[1], u.awbGain[2]);
      gl.uniform1f(locs.uTemp, u.temp);
      gl.uniform1f(locs.uTint, u.tint);
      gl.uniform1f(locs.uEv, u.ev);
      gl.uniform1f(locs.uHighlightRoll, u.highlightRoll);
      gl.uniform1f(locs.uBlackPoint, u.blackPoint);
      gl.uniform1f(locs.uShadowLift, u.shadowLift);
      gl.uniform1f(locs.uHighlightRec, u.highlightRec);
      gl.uniform1f(locs.uContrast, u.contrast);
      gl.uniform1f(locs.uFade, u.fade);
      gl.uniform1f(locs.uVibrance, u.vibrance);
      gl.uniform1f(locs.uSaturation, u.saturation);
      gl.uniform1f(locs.uMono, u.mono);
      gl.uniform3f(locs.uMonoWeights, u.monoWeights[0], u.monoWeights[1], u.monoWeights[2]);
      gl.uniform3f(locs.uShadowTint, u.shadowTint[0], u.shadowTint[1], u.shadowTint[2]);
      gl.uniform3f(locs.uHighlightTint, u.highlightTint[0], u.highlightTint[1], u.highlightTint[2]);
      gl.uniform1f(locs.uVignette, u.vignette);

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return true;
    } catch {
      return false;
    }
  }

  dispose() {
    if (!this.gl) return;
    try {
      if (this.texture) this.gl.deleteTexture(this.texture);
      if (this.vbo) this.gl.deleteBuffer(this.vbo);
      if (this.program) this.gl.deleteProgram(this.program);
    } catch {
      // ignore
    }
    this.ok = false;
  }
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function isIdentityUniforms(u) {
  return (
    u.sharpness <= 0.005 &&
    Math.abs(u.awbGain[0] - 1) < 0.001 &&
    Math.abs(u.awbGain[1] - 1) < 0.001 &&
    Math.abs(u.awbGain[2] - 1) < 0.001 &&
    Math.abs(u.temp) < 0.001 &&
    Math.abs(u.tint) < 0.001 &&
    Math.abs(u.ev) < 0.001 &&
    u.highlightRoll <= 0.001 &&
    u.blackPoint <= 0.0001 &&
    Math.abs(u.shadowLift) < 0.001 &&
    u.highlightRec <= 0.001 &&
    Math.abs(u.contrast) < 0.001 &&
    u.fade <= 0.0001 &&
    Math.abs(u.vibrance) < 0.001 &&
    Math.abs(u.saturation - 1) < 0.001 &&
    u.mono <= 0.001 &&
    Math.abs(u.shadowTint[0]) < 0.001 &&
    Math.abs(u.shadowTint[1]) < 0.001 &&
    Math.abs(u.shadowTint[2]) < 0.001 &&
    Math.abs(u.highlightTint[0]) < 0.001 &&
    Math.abs(u.highlightTint[1]) < 0.001 &&
    Math.abs(u.highlightTint[2]) < 0.001 &&
    u.vignette <= 0.001
  );
}

export function applyIspToImageData(imageData, uniforms, { skipSharpen = false } = {}) {
  const u = uniforms || computeIspUniforms();
  if (isIdentityUniforms(u)) return;

  const d = imageData.data;
  const width = imageData.width;
  const height = imageData.height;
  const totalPixels = width * height;

  // Stage 2: Optional 5-tap luma CAS sharpening
  if (!skipSharpen && u.sharpness > 0.005 && width >= 4 && height >= 4) {
    const luma = new Float32Array(totalPixels);
    for (let p = 0, i = 0; p < totalPixels; p++, i += 4) {
      luma[p] = (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255;
    }

    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const p = row + x;
        const lc = luma[p];
        const lt = luma[p - width];
        const lb = luma[p + width];
        const ll = luma[p - 1];
        const lr = luma[p + 1];

        const minL = Math.min(lc, lt, lb, ll, lr);
        const maxL = Math.max(lc, lt, lb, ll, lr);
        const amp = Math.sqrt(clamp(Math.min(minL, 1 - maxL) / Math.max(maxL, 0.001), 0, 1));
        const avgN = 0.25 * (lt + lb + ll + lr);
        const detail = lc - avgN;
        const coring = smoothstep(0.006, 0.022, Math.abs(detail));
        const delta = clamp(detail * u.sharpness * (0.45 + 0.75 * amp) * coring, -0.14, 0.14) * 255;

        const idx = p * 4;
        d[idx] = clamp(Math.round(d[idx] + delta), 0, 255);
        d[idx + 1] = clamp(Math.round(d[idx + 1] + delta), 0, 255);
        d[idx + 2] = clamp(Math.round(d[idx + 2] + delta), 0, 255);
      }
    }
  }

  const awbR = u.awbGain[0];
  const awbG = u.awbGain[1];
  const awbB = u.awbGain[2];
  const hasTemp = Math.abs(u.temp) > 0.001 || Math.abs(u.tint) > 0.001;
  const tempR = 1 + u.temp * 0.16 + u.tint * 0.06;
  const tempG = 1 + u.temp * 0.02 - u.tint * 0.1;
  const tempB = 1 - u.temp * 0.18 + u.tint * 0.06;

  const evGain = Math.abs(u.ev) > 0.001 ? Math.pow(2, u.ev * 0.55) : 1;
  const hasRoll = u.highlightRoll > 0.001;
  const rollDenomBase = 0.22 * (1 + u.highlightRoll * 1.5);
  const hasBlack = u.blackPoint > 0.0001;
  const blackInv = 1 / Math.max(1 - u.blackPoint, 0.001);
  const hasShadow = Math.abs(u.shadowLift) > 0.001;
  const hasHiRec = u.highlightRec > 0.001;
  const hasContrast = Math.abs(u.contrast) > 0.001;
  const contrastMix = clamp(u.contrast * 1.25, -0.5, 0.95);
  const hasFade = u.fade > 0.0001;
  const hasMono = u.mono > 0.001;
  const hasSplit =
    Math.abs(u.shadowTint[0]) > 0.0005 ||
    Math.abs(u.shadowTint[1]) > 0.0005 ||
    Math.abs(u.shadowTint[2]) > 0.0005 ||
    Math.abs(u.highlightTint[0]) > 0.0005 ||
    Math.abs(u.highlightTint[1]) > 0.0005 ||
    Math.abs(u.highlightTint[2]) > 0.0005;
  const hasVig = u.vignette > 0.001;

  for (let p = 0, i = 0; p < totalPixels; p++, i += 4) {
    let r = (d[i] / 255) * awbR;
    let g = (d[i + 1] / 255) * awbG;
    let b = (d[i + 2] / 255) * awbB;

    if (hasTemp) {
      const lumaBefore = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      r *= tempR;
      g *= tempG;
      b *= tempB;
      const lumaAfter = Math.max(0.2126 * r + 0.7152 * g + 0.0722 * b, 0.0001);
      const scale = 0.25 + 0.75 * (lumaBefore / lumaAfter);
      r *= scale;
      g *= scale;
      b *= scale;
    }

    if (evGain !== 1) {
      r *= evGain;
      g *= evGain;
      b *= evGain;
    }

    if (hasRoll) {
      if (r > 0.78) {
        const over = r - 0.78;
        r = 0.78 + (over * 0.22) / (over + rollDenomBase);
      }
      if (g > 0.78) {
        const over = g - 0.78;
        g = 0.78 + (over * 0.22) / (over + rollDenomBase);
      }
      if (b > 0.78) {
        const over = b - 0.78;
        b = 0.78 + (over * 0.22) / (over + rollDenomBase);
      }
    }

    r = clamp(r, 0, 1);
    g = clamp(g, 0, 1);
    b = clamp(b, 0, 1);

    if (hasBlack) {
      r = clamp((r - u.blackPoint) * blackInv, 0, 1);
      g = clamp((g - u.blackPoint) * blackInv, 0, 1);
      b = clamp((b - u.blackPoint) * blackInv, 0, 1);
    }

    if (hasShadow) {
      const y5 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const shadowMask = Math.pow(clamp(1 - y5 * 1.35, 0, 1), 1.6);
      const mul = 1 + u.shadowLift * 0.85 * shadowMask;
      const addLift =
        u.shadowLift > 0 ? u.shadowLift * 0.05 * shadowMask * (1 - Math.exp(-y5 * 18)) : 0;
      r = clamp(r * mul + addLift, 0, 1);
      g = clamp(g * mul + addLift, 0, 1);
      b = clamp(b * mul + addLift, 0, 1);
    }

    if (hasHiRec) {
      const y5b = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const hiMask = Math.pow(clamp((y5b - 0.45) / 0.55, 0, 1), 1.5);
      const mul = 1 - u.highlightRec * 0.24 * hiMask;
      r = clamp(r * mul, 0, 1);
      g = clamp(g * mul, 0, 1);
      b = clamp(b * mul, 0, 1);
    }

    if (hasContrast) {
      const sr = r * r * (3 - 2 * r);
      const sg = g * g * (3 - 2 * g);
      const sb = b * b * (3 - 2 * b);
      r = clamp(r + (sr - r) * contrastMix, 0, 1);
      g = clamp(g + (sg - g) * contrastMix, 0, 1);
      b = clamp(b + (sb - b) * contrastMix, 0, 1);
    }

    if (hasFade) {
      r = r * (1 - u.fade) + u.fade;
      g = g * (1 - u.fade) + u.fade;
      b = b * (1 - u.fade) + u.fade;
    }

    const y7 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
    const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
    const sat = maxC > 0.0001 ? (maxC - minC) / maxC : 0;
    const skinWeight =
      clamp((r - g) * 3.5, 0, 1) *
      clamp((g - b) * 3.5, 0, 1) *
      (1 - smoothstep(0.22, 0.65, Math.abs(r - b)));
    const vibAmt = u.vibrance * (1 - sat * 0.75) * (1 - skinWeight * 0.58);
    const totalSat = clamp(u.saturation + vibAmt, 0, 1.85);
    r = clamp(y7 + (r - y7) * totalSat, 0, 1);
    g = clamp(y7 + (g - y7) * totalSat, 0, 1);
    b = clamp(y7 + (b - y7) * totalSat, 0, 1);

    if (hasMono) {
      const bw = r * u.monoWeights[0] + g * u.monoWeights[1] + b * u.monoWeights[2];
      r = r + (bw - r) * u.mono;
      g = g + (bw - g) * u.mono;
      b = b + (bw - b) * u.mono;
    }

    if (hasSplit) {
      const y8 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const sToneW = Math.pow(clamp(1 - y8 * 1.4, 0, 1), 1.5);
      const hToneW = Math.pow(clamp((y8 - 0.35) / 0.65, 0, 1), 1.4);
      r = clamp(r + u.shadowTint[0] * sToneW + u.highlightTint[0] * hToneW, 0, 1);
      g = clamp(g + u.shadowTint[1] * sToneW + u.highlightTint[1] * hToneW, 0, 1);
      b = clamp(b + u.shadowTint[2] * sToneW + u.highlightTint[2] * hToneW, 0, 1);
    }

    if (hasVig) {
      const px = p % width;
      const py = (p - px) / width;
      const dx = px / Math.max(width - 1, 1) - 0.5;
      const dy = py / Math.max(height - 1, 1) - 0.5;
      const distSq = (dx * dx + dy * dy) * 2;
      const vig = 1 - u.vignette * smoothstep(0.25, 1, distSq);
      r *= vig;
      g *= vig;
      b *= vig;
    }

    d[i] = clamp(Math.round(r * 255), 0, 255);
    d[i + 1] = clamp(Math.round(g * 255), 0, 255);
    d[i + 2] = clamp(Math.round(b * 255), 0, 255);
  }
}

export function applyCpuIspToCanvas(
  ctx,
  source,
  cropRect,
  dw,
  dh,
  mirror = false,
  uniforms = null,
  { skipSharpen = false } = {}
) {
  const sw = source.videoWidth || source.width || dw;
  const sh = source.videoHeight || source.height || dh;
  const rect = cropRect || { sx: 0, sy: 0, sw, sh };

  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  if (mirror) {
    ctx.translate(dw, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(source, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, dw, dh);
  ctx.restore();

  const u = uniforms || computeIspUniforms();
  if (!isIdentityUniforms(u)) {
    const imgData = ctx.getImageData(0, 0, dw, dh);
    applyIspToImageData(imgData, u, { skipSharpen: skipSharpen || Math.min(dw, dh) < 100 });
    ctx.putImageData(imgData, 0, 0);
  }
}

export function waitNextVideoFrame(videoEl, timeoutMs = 85) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    if (videoEl && typeof videoEl.requestVideoFrameCallback === 'function') {
      videoEl.requestVideoFrameCallback(() => {
        clearTimeout(timer);
        finish();
      });
    } else if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        clearTimeout(timer);
        finish();
      });
    }
  });
}

function measureSharpnessScore(probeCtx, sourceCanvas) {
  const pw = 160;
  const ph = 120;
  probeCtx.drawImage(sourceCanvas, 0, 0, sourceCanvas.width, sourceCanvas.height, 0, 0, pw, ph);
  const d = probeCtx.getImageData(0, 0, pw, ph).data;
  const luma = new Float32Array(pw * ph);
  for (let p = 0, i = 0; p < pw * ph; p++, i += 4) {
    luma[p] = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
  }
  let energy = 0;
  for (let y = 12; y < ph - 12; y++) {
    const row = y * pw;
    for (let x = 16; x < pw - 16; x++) {
      const p = row + x;
      const lap = 4 * luma[p] - luma[p - 1] - luma[p + 1] - luma[p - pw] - luma[p + pw];
      energy += lap * lap;
    }
  }
  return energy;
}

export async function captureDenoisedSource({
  videoEl,
  cropRect,
  multiFrame = true,
  wideColor = true,
}) {
  const sw = Math.max(2, cropRect.sw);
  const sh = Math.max(2, cropRect.sh);
  const pixels = sw * sh;
  const useP3 = Boolean(wideColor && supportsDisplayP3Canvas());
  const colorSpace = useP3 ? 'display-p3' : 'srgb';
  const ctxOpts = useP3
    ? { colorSpace: 'display-p3', willReadFrequently: true }
    : { willReadFrequently: true };

  const frameCount = !multiFrame ? 1 : pixels <= 4_500_000 ? 3 : pixels <= 13_000_000 ? 2 : 1;

  const makeFrameCanvas = () => {
    const c = document.createElement('canvas');
    c.width = sw;
    c.height = sh;
    const ctx = c.getContext('2d', ctxOpts) || c.getContext('2d');
    ctx.drawImage(videoEl, cropRect.sx, cropRect.sy, sw, sh, 0, 0, sw, sh);
    return { canvas: c, ctx };
  };

  if (frameCount === 1) {
    const { canvas } = makeFrameCanvas();
    return { canvas, framesUsed: 1, denoised: false, colorSpace };
  }

  const probeCanvas = document.createElement('canvas');
  probeCanvas.width = 160;
  probeCanvas.height = 120;
  const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });

  const captured = [];
  try {
    for (let f = 0; f < frameCount; f++) {
      if (f > 0) {
        await waitNextVideoFrame(videoEl, 85);
      }
      const frame = makeFrameCanvas();
      const score = measureSharpnessScore(probeCtx, frame.canvas);
      captured.push({ ...frame, score });
    }

    let bestIdx = 0;
    for (let i = 1; i < captured.length; i++) {
      if (captured[i].score > captured[bestIdx].score) {
        bestIdx = i;
      }
    }

    const base = captured[bestIdx];
    const baseImg = base.ctx.getImageData(0, 0, sw, sh);
    const bd = baseImg.data;
    const totalBytes = bd.length;

    const accR = new Float32Array(totalBytes >> 2);
    const accG = new Float32Array(totalBytes >> 2);
    const accB = new Float32Array(totalBytes >> 2);
    const accW = new Float32Array(totalBytes >> 2);

    for (let p = 0, i = 0; i < totalBytes; p++, i += 4) {
      accR[p] = bd[i];
      accG[p] = bd[i + 1];
      accB[p] = bd[i + 2];
      accW[p] = 1.0;
    }

    for (let f = 0; f < captured.length; f++) {
      if (f === bestIdx) continue;
      const otherImg = captured[f].ctx.getImageData(0, 0, sw, sh);
      const od = otherImg.data;
      for (let p = 0, i = 0; i < totalBytes; p++, i += 4) {
        const diff =
          Math.abs(od[i] - bd[i]) +
          Math.abs(od[i + 1] - bd[i + 1]) +
          Math.abs(od[i + 2] - bd[i + 2]);
        if (diff < 42) {
          const t = 1 - diff / 42;
          const w = t * t;
          accR[p] += od[i] * w;
          accG[p] += od[i + 1] * w;
          accB[p] += od[i + 2] * w;
          accW[p] += w;
        }
      }
      captured[f].canvas.width = 0;
      captured[f].canvas.height = 0;
    }

    for (let p = 0, i = 0; i < totalBytes; p++, i += 4) {
      const invW = 1 / accW[p];
      bd[i] = clamp(Math.round(accR[p] * invW), 0, 255);
      bd[i + 1] = clamp(Math.round(accG[p] * invW), 0, 255);
      bd[i + 2] = clamp(Math.round(accB[p] * invW), 0, 255);
    }

    base.ctx.putImageData(baseImg, 0, 0);
    probeCanvas.width = 0;
    probeCanvas.height = 0;

    return {
      canvas: base.canvas,
      framesUsed: frameCount,
      denoised: true,
      colorSpace,
    };
  } catch {
    for (let i = 1; i < captured.length; i++) {
      captured[i].canvas.width = 0;
      captured[i].canvas.height = 0;
    }
    probeCanvas.width = 0;
    probeCanvas.height = 0;
    if (captured[0]) {
      return { canvas: captured[0].canvas, framesUsed: 1, denoised: false, colorSpace };
    }
    const { canvas } = makeFrameCanvas();
    return { canvas, framesUsed: 1, denoised: false, colorSpace };
  }
}
