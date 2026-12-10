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
    recipe: {},
  },
  {
    id: 'rich',
    name: 'リッチ',
    css: 'contrast(1.12) saturate(1.08)',
    recipe: {
      contrast: 0.14,
      shadowLift: -0.04,
      vibrance: 0.12,
      saturation: 1.03,
      sharpnessBoost: 0.04,
    },
  },
  {
    id: 'vivid',
    name: 'ビビッド',
    css: 'saturate(1.22) contrast(1.06)',
    recipe: {
      vibrance: 0.26,
      saturation: 1.05,
      contrast: 0.07,
      shadowLift: 0.03,
      sharpnessBoost: 0.03,
    },
  },
  {
    id: 'warm',
    name: '暖かい',
    css: 'sepia(0.12) saturate(1.12) contrast(1.04)',
    recipe: {
      temperature: 0.24,
      tint: -0.02,
      vibrance: 0.12,
      contrast: 0.04,
      highlightTint: [0.022, 0.01, -0.015],
    },
  },
  {
    id: 'cool',
    name: 'クール',
    css: 'hue-rotate(-7deg) saturate(1.06) contrast(1.05)',
    recipe: {
      temperature: -0.22,
      tint: 0.02,
      vibrance: 0.09,
      contrast: 0.06,
      shadowTint: [-0.012, 0.004, 0.024],
    },
  },
  {
    id: 'film',
    name: 'フィルム',
    css: 'contrast(1.06) saturate(0.95) sepia(0.06)',
    recipe: {
      fade: 0.028,
      contrast: 0.1,
      vibrance: 0.07,
      saturation: 0.96,
      shadowTint: [-0.01, 0.012, 0.015],
      highlightTint: [0.02, 0.014, -0.008],
      vignette: 0.08,
    },
  },
  {
    id: 'dramatic',
    name: 'ドラマチック',
    css: 'contrast(1.20) saturate(0.86) brightness(0.97)',
    recipe: {
      contrast: 0.22,
      shadowLift: -0.06,
      highlightRec: 0.1,
      saturation: 0.86,
      vibrance: 0.05,
      shadowTint: [-0.008, 0.0, 0.016],
      vignette: 0.14,
      sharpnessBoost: 0.05,
    },
  },
  {
    id: 'mono',
    name: 'モノ',
    css: 'grayscale(1) contrast(1.10)',
    recipe: {
      mono: 1.0,
      monoWeights: [0.33, 0.55, 0.12],
      contrast: 0.12,
      sharpnessBoost: 0.05,
    },
  },
  {
    id: 'noir',
    name: 'ノワール',
    css: 'grayscale(1) contrast(1.34) brightness(0.94)',
    recipe: {
      mono: 1.0,
      monoWeights: [0.37, 0.51, 0.12],
      contrast: 0.3,
      shadowLift: -0.08,
      vignette: 0.24,
      sharpnessBoost: 0.07,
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
      parts.push(`sepia(${((t.temperature / 100) * 0.26).toFixed(3)})`);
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
    smartEnhance: ispOptions?.smartEnhance ?? false,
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
      skipSharpen: Boolean(ispOptions?.skipSharpen),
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
