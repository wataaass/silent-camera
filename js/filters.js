import {
  DEFAULT_COLOR_TUNING,
  applyCpuIspToCanvas,
  computeIspUniforms,
} from './isp.js';

export const FILTERS = [
  {
    id: 'original',
    name: '標準',
    css: '',
    recipe: {
      contrast: 0.04,
      vibrance: 0.06,
      highlightRoll: 0.08,
      sharpnessBoost: 0.0,
    },
  },
  {
    id: 'rich',
    name: 'リッチ',
    css: 'contrast(1.14) saturate(1.10)',
    recipe: {
      contrast: 0.18,
      shadowLift: -0.06,
      highlightRoll: 0.16,
      vibrance: 0.14,
      saturation: 1.04,
      sharpnessBoost: 0.05,
    },
  },
  {
    id: 'vivid',
    name: 'ビビッド',
    css: 'saturate(1.28) contrast(1.08)',
    recipe: {
      vibrance: 0.34,
      saturation: 1.08,
      contrast: 0.09,
      shadowLift: 0.04,
      highlightRoll: 0.12,
      sharpnessBoost: 0.04,
    },
  },
  {
    id: 'warm',
    name: '暖かい',
    css: 'sepia(0.14) saturate(1.16) contrast(1.05) brightness(1.02)',
    recipe: {
      temperature: 0.28,
      tint: -0.02,
      vibrance: 0.14,
      contrast: 0.05,
      highlightTint: [0.03, 0.015, -0.02],
      highlightRoll: 0.12,
    },
  },
  {
    id: 'cool',
    name: 'クール',
    css: 'hue-rotate(-8deg) saturate(1.08) contrast(1.06) brightness(1.01)',
    recipe: {
      temperature: -0.26,
      tint: 0.02,
      vibrance: 0.1,
      contrast: 0.07,
      shadowTint: [-0.015, 0.005, 0.03],
      highlightRoll: 0.1,
    },
  },
  {
    id: 'film',
    name: 'フィルム',
    css: 'contrast(1.08) saturate(0.95) sepia(0.08)',
    recipe: {
      fade: 0.035,
      contrast: 0.12,
      highlightRoll: 0.25,
      vibrance: 0.08,
      saturation: 0.95,
      shadowTint: [-0.012, 0.015, 0.018],
      highlightTint: [0.025, 0.018, -0.01],
      vignette: 0.1,
    },
  },
  {
    id: 'dramatic',
    name: 'ドラマチック',
    css: 'contrast(1.24) saturate(0.84) brightness(0.96)',
    recipe: {
      contrast: 0.26,
      shadowLift: -0.08,
      highlightRec: 0.12,
      highlightRoll: 0.18,
      saturation: 0.84,
      vibrance: 0.06,
      shadowTint: [-0.01, 0.0, 0.02],
      vignette: 0.16,
      sharpnessBoost: 0.06,
    },
  },
  {
    id: 'mono',
    name: 'モノ',
    css: 'grayscale(1) contrast(1.12)',
    recipe: {
      mono: 1.0,
      monoWeights: [0.34, 0.54, 0.12],
      contrast: 0.14,
      highlightRoll: 0.14,
      sharpnessBoost: 0.06,
    },
  },
  {
    id: 'noir',
    name: 'ノワール',
    css: 'grayscale(1) contrast(1.38) brightness(0.92)',
    recipe: {
      mono: 1.0,
      monoWeights: [0.38, 0.5, 0.12],
      contrast: 0.34,
      shadowLift: -0.1,
      highlightRoll: 0.18,
      vignette: 0.26,
      sharpnessBoost: 0.08,
    },
  },
];

export function getFilterById(filterId) {
  return FILTERS.find((f) => f.id === filterId) || FILTERS[0];
}

export function buildCssFilter(filterId, evOffset = 0, tuning = null) {
  const preset = getFilterById(filterId);
  const parts = [];
  if (preset.css) parts.push(preset.css);

  const t = { ...DEFAULT_COLOR_TUNING, ...(tuning || {}) };
  if (Math.abs(t.temperature) > 2) {
    if (t.temperature > 0) {
      parts.push(`sepia(${((t.temperature / 100) * 0.28).toFixed(3)})`);
    } else {
      parts.push(`hue-rotate(${((t.temperature / 100) * 14).toFixed(1)}deg)`);
    }
  }
  if (Math.abs(t.vibrance) > 2) {
    const sat = Math.max(0.55, Math.min(1.6, 1 + (t.vibrance / 50) * 0.35));
    parts.push(`saturate(${sat.toFixed(3)})`);
  }
  if (Math.abs(t.tone) > 2) {
    const con = Math.max(0.75, Math.min(1.35, 1 - (t.tone / 50) * 0.12));
    parts.push(`contrast(${con.toFixed(3)})`);
  }

  if (Math.abs(evOffset) > 0.01) {
    const brightness = Math.max(0.35, Math.min(2.2, Math.pow(2, evOffset * 0.42)));
    parts.push(`brightness(${brightness.toFixed(3)})`);
  }
  return parts.join(' ').trim();
}

let cachedCanvasFilterSupport = null;

export function supportsCanvasFilter() {
  if (cachedCanvasFilterSupport !== null) return cachedCanvasFilterSupport;
  try {
    const c = document.createElement('canvas');
    c.width = 2;
    c.height = 2;
    const ctx = c.getContext('2d');
    if (!ctx || !('filter' in ctx)) {
      cachedCanvasFilterSupport = false;
      return false;
    }
    ctx.filter = 'grayscale(1)';
    ctx.fillStyle = '#ff0000';
    ctx.fillRect(0, 0, 2, 2);
    const data = ctx.getImageData(0, 0, 1, 1).data;
    cachedCanvasFilterSupport = Math.abs(data[0] - data[1]) < 6 && data[0] < 200;
  } catch {
    cachedCanvasFilterSupport = false;
  }
  return cachedCanvasFilterSupport;
}

export function drawFilteredToCanvas(
  ctx,
  source,
  sx,
  sy,
  sw,
  sh,
  dw,
  dh,
  filterId = 'original',
  evOffset = 0,
  mirror = false,
  ispOptions = null
) {
  const preset = getFilterById(filterId);
  const uniforms = computeIspUniforms({
    recipe: preset.recipe,
    evOffset,
    tuning: ispOptions?.tuning,
    smartEnhance: ispOptions?.smartEnhance ?? true,
    sceneStats: ispOptions?.sceneStats ?? null,
  });

  const renderer = ispOptions?.renderer;
  const srcW = source.videoWidth || source.width || sw;
  const srcH = source.videoHeight || source.height || sh;
  if (renderer && renderer.canRenderDimensions(srcW, srcH) && renderer.canRenderDimensions(dw, dh)) {
    const ok = renderer.render({
      source,
      srcWidth: srcW,
      srcHeight: srcH,
      outWidth: dw,
      outHeight: dh,
      cropRect: { sx, sy, sw, sh },
      mirror,
      uniforms,
    });
    if (ok) {
      ctx.drawImage(renderer.canvas, 0, 0, dw, dh);
      return;
    }
  }

  applyCpuIspToCanvas(
    ctx,
    source,
    { sx, sy, sw, sh },
    dw,
    dh,
    mirror,
    uniforms,
    { skipSharpen: Boolean(ispOptions?.skipSharpen) }
  );
}
