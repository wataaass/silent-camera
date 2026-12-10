export const FILTERS = [
  { id: 'original', name: 'オリジナル', css: '' },
  { id: 'vivid', name: 'ビビッド', css: 'saturate(1.32) contrast(1.08)' },
  { id: 'warm', name: '暖かい', css: 'sepia(0.18) saturate(1.18) contrast(1.04) brightness(1.02)' },
  { id: 'cool', name: 'クール', css: 'hue-rotate(-8deg) saturate(1.08) contrast(1.05) brightness(1.02)' },
  { id: 'dramatic', name: 'ドラマチック', css: 'contrast(1.26) saturate(0.84) brightness(0.95)' },
  { id: 'mono', name: 'モノ', css: 'grayscale(1) contrast(1.08)' },
  { id: 'noir', name: 'ノワール', css: 'grayscale(1) contrast(1.38) brightness(0.92)' },
];

export function getFilterById(filterId) {
  return FILTERS.find((f) => f.id === filterId) || FILTERS[0];
}

export function buildCssFilter(filterId, evOffset = 0) {
  const preset = getFilterById(filterId);
  const parts = [];
  if (preset.css) parts.push(preset.css);
  if (Math.abs(evOffset) > 0.01) {
    const brightness = Math.max(0.35, Math.min(2.2, Math.pow(2, evOffset * 0.35)));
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
    // Pure red (255,0,0) under grayscale(1) becomes ~ (54,54,54)
    cachedCanvasFilterSupport = Math.abs(data[0] - data[1]) < 6 && data[0] < 200;
  } catch {
    cachedCanvasFilterSupport = false;
  }
  return cachedCanvasFilterSupport;
}

const FILTER_PARAMS = {
  original: { saturate: 1, contrast: 1, brightness: 1, sepia: 0, grayscale: 0, hueRotate: 0 },
  vivid: { saturate: 1.32, contrast: 1.08, brightness: 1, sepia: 0, grayscale: 0, hueRotate: 0 },
  warm: { saturate: 1.18, contrast: 1.04, brightness: 1.02, sepia: 0.18, grayscale: 0, hueRotate: 0 },
  cool: { saturate: 1.08, contrast: 1.05, brightness: 1.02, sepia: 0, grayscale: 0, hueRotate: -8 },
  dramatic: { saturate: 0.84, contrast: 1.26, brightness: 0.95, sepia: 0, grayscale: 0, hueRotate: 0 },
  mono: { saturate: 1, contrast: 1.08, brightness: 1, sepia: 0, grayscale: 1, hueRotate: 0 },
  noir: { saturate: 1, contrast: 1.38, brightness: 0.92, sepia: 0, grayscale: 1, hueRotate: 0 },
};

function applyPixelFilter(imageData, filterId, evOffset) {
  const params = { ...(FILTER_PARAMS[filterId] || FILTER_PARAMS.original) };
  if (Math.abs(evOffset) > 0.01) {
    params.brightness *= Math.max(0.35, Math.min(2.2, Math.pow(2, evOffset * 0.35)));
  }

  const d = imageData.data;
  const len = d.length;
  const { saturate, contrast, brightness, sepia, grayscale, hueRotate } = params;

  const hasHue = hueRotate !== 0;
  const angle = (hueRotate * Math.PI) / 180;
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);

  // Hue rotation matrix coefficients (SVG/CSS spec)
  const h00 = 0.213 + cosA * 0.787 - sinA * 0.213;
  const h01 = 0.715 - cosA * 0.715 - sinA * 0.715;
  const h02 = 0.072 - cosA * 0.072 + sinA * 0.928;
  const h10 = 0.213 - cosA * 0.213 + sinA * 0.143;
  const h11 = 0.715 + cosA * 0.285 + sinA * 0.140;
  const h12 = 0.072 - cosA * 0.072 - sinA * 0.283;
  const h20 = 0.213 - cosA * 0.213 - sinA * 0.787;
  const h21 = 0.715 - cosA * 0.715 + sinA * 0.715;
  const h22 = 0.072 + cosA * 0.928 + sinA * 0.072;

  const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);

  for (let i = 0; i < len; i += 4) {
    let r = d[i];
    let g = d[i + 1];
    let b = d[i + 2];

    if (sepia > 0) {
      const sr = r * 0.393 + g * 0.769 + b * 0.189;
      const sg = r * 0.349 + g * 0.686 + b * 0.168;
      const sb = r * 0.272 + g * 0.534 + b * 0.131;
      r = r * (1 - sepia) + sr * sepia;
      g = g * (1 - sepia) + sg * sepia;
      b = b * (1 - sepia) + sb * sepia;
    }

    if (hasHue) {
      const nr = r * h00 + g * h01 + b * h02;
      const ng = r * h10 + g * h11 + b * h12;
      const nb = r * h20 + g * h21 + b * h22;
      r = nr;
      g = ng;
      b = nb;
    }

    if (grayscale > 0) {
      const lum = r * 0.2126 + g * 0.7152 + b * 0.0722;
      r = r * (1 - grayscale) + lum * grayscale;
      g = g * (1 - grayscale) + lum * grayscale;
      b = b * (1 - grayscale) + lum * grayscale;
    }

    if (saturate !== 1) {
      const lum = r * 0.2126 + g * 0.7152 + b * 0.0722;
      r = lum + (r - lum) * saturate;
      g = lum + (g - lum) * saturate;
      b = lum + (b - lum) * saturate;
    }

    if (contrast !== 1) {
      r = (r - 128) * contrast + 128;
      g = (g - 128) * contrast + 128;
      b = (b - 128) * contrast + 128;
    }

    if (brightness !== 1) {
      r *= brightness;
      g *= brightness;
      b *= brightness;
    }

    d[i] = clamp(r);
    d[i + 1] = clamp(g);
    d[i + 2] = clamp(b);
  }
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
  mirror = false
) {
  const cssFilter = buildCssFilter(filterId, evOffset);
  const needsEffect = Boolean(cssFilter);
  const useNative = needsEffect && supportsCanvasFilter();

  ctx.save();
  if (useNative) {
    ctx.filter = cssFilter;
  } else {
    ctx.filter = 'none';
  }

  if (mirror) {
    ctx.translate(dw, 0);
    ctx.scale(-1, 1);
  }

  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, dw, dh);
  ctx.restore();
  ctx.filter = 'none';

  if (needsEffect && !useNative) {
    const imgData = ctx.getImageData(0, 0, dw, dh);
    applyPixelFilter(imgData, filterId, evOffset);
    ctx.putImageData(imgData, 0, 0);
  }
}
