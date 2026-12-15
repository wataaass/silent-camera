/**
 * 書類の台形補正
 *
 * - detectDocumentQuad: 写真から書類の四隅を探す（輪郭の直線を Hough 変換で見つけ、
 *   4本の組み合わせのうち、辺に沿って輪郭がよく続き、内側が明るい大きい四角形を選ぶ。
 *   そのあと大きめの画像で角の近くの縁をたどり直し、紙の縁が少し曲がっていても角を合わせる）
 * - warpDocument: 四隅を長方形に引き伸ばし、真上から撮ったような画像にする
 *
 * どちらも端末の中だけで計算し、モデルのダウンロードは要らない。
 */

const DETECT_EDGE = 384; // 検出に使う縮小画像の長辺

/** 四隅を 左上・右上・右下・左下 の順にそろえる */
export function orderCorners(points) {
  const pts = points.map((p) => ({ x: p.x, y: p.y }));
  const cx = pts.reduce((s, p) => s + p.x, 0) / 4;
  const cy = pts.reduce((s, p) => s + p.y, 0) / 4;
  pts.sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  // atan2 の順は 左上→右上→右下→左下（画面座標は y が下向き）になるが、始まりをそろえる
  let start = 0;
  let best = Infinity;
  pts.forEach((p, i) => {
    const v = p.x + p.y;
    if (v < best) {
      best = v;
      start = i;
    }
  });
  return [0, 1, 2, 3].map((k) => pts[(start + k) % 4]);
}

function polygonArea(q) {
  let a = 0;
  for (let i = 0; i < q.length; i += 1) {
    const p = q[i];
    const n = q[(i + 1) % q.length];
    a += p.x * n.y - n.x * p.y;
  }
  return Math.abs(a) / 2;
}

function isConvex(q) {
  let sign = 0;
  for (let i = 0; i < 4; i += 1) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const c = q[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-9) return false;
    const s = Math.sign(cross);
    if (!sign) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

function intersect(l1, l2) {
  // 直線は x*cos + y*sin = rho
  const det = l1.c * l2.s - l1.s * l2.c;
  if (Math.abs(det) < 1e-6) return null;
  return {
    x: (l1.rho * l2.s - l2.rho * l1.s) / det,
    y: (l1.c * l2.rho - l2.c * l1.rho) / det,
  };
}

/** 明るさの画像を作り、細い黒い文字を消してからぼかす（r は文字を消す太さ） */
function cleanGray(rgba, w, h, r = 2) {
  const gray = new Float32Array(w * h);
  for (let i = 0, j = 0; i < gray.length; i += 1, j += 4) {
    gray[i] = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2];
  }
  // 文字や木目の細かい輪郭を弱めるため、2回ぼかす
  const tmp = new Float32Array(w * h);
  const blur = (src, dst, r) => {
    for (let y = 0; y < h; y += 1) {
      let acc = 0;
      for (let x = -r; x <= r; x += 1) acc += src[y * w + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x += 1) {
        tmp[y * w + x] = acc / (2 * r + 1);
        acc += src[y * w + Math.min(w - 1, x + r + 1)] - src[y * w + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < w; x += 1) {
      let acc = 0;
      for (let y = -r; y <= r; y += 1) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y += 1) {
        dst[y * w + x] = acc / (2 * r + 1);
        acc += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
      }
    }
  };
  // 白い紙の上の細い黒い文字を消す。紙の縁の輪郭だけが残りやすくなる
  // 横 → 縦の順に、幅 2r+1 の窓の最大（pickMax）か最小を取る。行ごと・列ごとに1次元の配列で計算する
  const line = new Float32Array(Math.max(w, h));
  const lineOut = new Float32Array(Math.max(w, h));
  const pass1d = (n, pickMax) => {
    for (let i = 0; i < n; i += 1) {
      const lo = i - r < 0 ? 0 : i - r;
      const hi = i + r > n - 1 ? n - 1 : i + r;
      let m = line[lo];
      if (pickMax) {
        for (let k = lo + 1; k <= hi; k += 1) if (line[k] > m) m = line[k];
      } else {
        for (let k = lo + 1; k <= hi; k += 1) if (line[k] < m) m = line[k];
      }
      lineOut[i] = m;
    }
  };
  const rankFilter = (src, pickMax) => {
    for (let y = 0; y < h; y += 1) {
      const o = y * w;
      for (let x = 0; x < w; x += 1) line[x] = src[o + x];
      pass1d(w, pickMax);
      for (let x = 0; x < w; x += 1) src[o + x] = lineOut[x];
    }
    for (let x = 0; x < w; x += 1) {
      for (let y = 0; y < h; y += 1) line[y] = src[y * w + x];
      pass1d(h, pickMax);
      for (let y = 0; y < h; y += 1) src[y * w + x] = lineOut[y];
    }
  };
  // 明るいほうへ広げてから同じだけ縮める（クロージング）。紙の縁の位置は動かない
  rankFilter(gray, true);
  rankFilter(gray, false);
  blur(gray, gray, 1);
  blur(gray, gray, 1);
  return gray;
}

/** 縮小した画像から、ぼかした明るさと輪郭（勾配の強さと向き）を作る */
function edgeMap(rgba, w, h) {
  const gray = cleanGray(rgba, w, h, 2);

  const mag = new Float32Array(w * h);
  const ang = new Float32Array(w * h);
  // 縮小した画像の縁は、外の透明な部分と混ざって暗くなり、偽の輪郭が出るので使わない
  for (let y = 3; y < h - 3; y += 1) {
    for (let x = 3; x < w - 3; x += 1) {
      const i = y * w + x;
      const gx =
        gray[i - w + 1] + 2 * gray[i + 1] + gray[i + w + 1] - gray[i - w - 1] - 2 * gray[i - 1] - gray[i + w - 1];
      const gy =
        gray[i + w - 1] + 2 * gray[i + w] + gray[i + w + 1] - gray[i - w - 1] - 2 * gray[i - w] - gray[i - w + 1];
      mag[i] = Math.hypot(gx, gy);
      ang[i] = Math.atan2(gy, gx);
    }
  }
  // 輪郭を1画素の線に細らせる（勾配の向きに沿って極大の点だけ残す）
  const thin = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const i = y * w + x;
      const m = mag[i];
      if (!m) continue;
      const dx = Math.round(Math.cos(ang[i]));
      const dy = Math.round(Math.sin(ang[i]));
      if (m >= mag[i + dy * w + dx] && m > mag[i - dy * w - dx]) thin[i] = m;
    }
  }
  // 強い輪郭だけ残す（細らせた点の上位 30% かつ一定以上）
  // 極大点だけを、勾配の比較に使い終えた作業領域に詰めて数値順に並べる。
  let count = 0;
  for (let i = 0; i < thin.length; i += 1) {
    if (thin[i] > 0) mag[count++] = thin[i];
  }
  const sorted = mag.subarray(0, count).sort();
  const thr = Math.max(10, count ? sorted[Math.floor(count * 0.7)] : 0);
  const edge = new Uint8Array(w * h);
  for (let i = 0; i < thin.length; i += 1) if (thin[i] >= thr) edge[i] = 1;
  // 横向きの線・縦向きの線の輪郭までの距離（少し曲がった縁でも、近くに輪郭があれば辺として数える）
  const edgeH = new Uint8Array(w * h);
  const edgeV = new Uint8Array(w * h);
  for (let i = 0; i < edge.length; i += 1) {
    if (!edge[i]) continue;
    const sn = Math.abs(Math.sin(ang[i]));
    const cs = Math.abs(Math.cos(ang[i]));
    if (sn >= 0.38) edgeH[i] = 1;
    if (cs >= 0.38) edgeV[i] = 1;
  }
  return { edge, ang, gray, distH: distanceMap(edgeH, w, h), distV: distanceMap(edgeV, w, h) };
}

/** 輪郭の点までのおおよその距離（2回なめる面取り距離） */
function distanceMap(mask, w, h) {
  const d = new Float32Array(w * h);
  const BIG = 1e4;
  for (let i = 0; i < d.length; i += 1) d[i] = mask[i] ? 0 : BIG;
  const D = Math.SQRT2;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      let v = d[i];
      if (x > 0 && d[i - 1] + 1 < v) v = d[i - 1] + 1;
      if (y > 0) {
        if (d[i - w] + 1 < v) v = d[i - w] + 1;
        if (x > 0 && d[i - w - 1] + D < v) v = d[i - w - 1] + D;
        if (x < w - 1 && d[i - w + 1] + D < v) v = d[i - w + 1] + D;
      }
      d[i] = v;
    }
  }
  for (let y = h - 1; y >= 0; y -= 1) {
    for (let x = w - 1; x >= 0; x -= 1) {
      const i = y * w + x;
      let v = d[i];
      if (x < w - 1 && d[i + 1] + 1 < v) v = d[i + 1] + 1;
      if (y < h - 1) {
        if (d[i + w] + 1 < v) v = d[i + w] + 1;
        if (x < w - 1 && d[i + w + 1] + D < v) v = d[i + w + 1] + D;
        if (x > 0 && d[i + w - 1] + D < v) v = d[i + w - 1] + D;
      }
      d[i] = v;
    }
  }
  return d;
}

function houghLines(edge, ang, w, h) {
  const thetaSteps = 180;
  const diag = Math.ceil(Math.hypot(w, h));
  const rhoSize = diag * 2 + 1;
  const acc = new Float32Array(thetaSteps * rhoSize);
  const cos = new Float32Array(thetaSteps);
  const sin = new Float32Array(thetaSteps);
  for (let t = 0; t < thetaSteps; t += 1) {
    cos[t] = Math.cos((t * Math.PI) / thetaSteps);
    sin[t] = Math.sin((t * Math.PI) / thetaSteps);
  }
  const spread = 5; // 勾配の向き ±5° の直線だけに投票する
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      if (!edge[i]) continue;
      let deg = Math.round((ang[i] * 180) / Math.PI);
      deg = ((deg % 180) + 180) % 180;
      for (let d = -spread; d <= spread; d += 1) {
        const t = (deg + d + thetaSteps) % thetaSteps;
        const rho = Math.round(x * cos[t] + y * sin[t]) + diag;
        acc[t * rhoSize + rho] += 1;
      }
    }
  }
  // 斜めの線は、画素の段差で票が隣の ρ の升に割れる。前後の升と合わせて山を見る
  // 山を拾う（近くの山は1本にまとめる）。平滑化した票はここで直接計算する。
  const minVotes = Math.min(w, h) * 0.2;
  const peaks = [];
  for (let t = 0; t < thetaSteps; t += 1) {
    for (let r = 1; r < rhoSize - 1; r += 1) {
      const o = t * rhoSize + r;
      const v = acc[o - 1] + acc[o] + acc[o + 1];
      if (v >= minVotes) peaks.push({ t, r, v });
    }
  }
  peaks.sort((a, b) => b.v - a.v);
  const lines = [];
  for (const p of peaks) {
    if (lines.length >= 20) break;
    const near = lines.some((l) => {
      let dt = Math.abs(l.t - p.t);
      let dr = Math.abs(l.r - p.r);
      if (dt > thetaSteps / 2) {
        dt = thetaSteps - dt;
        dr = Math.abs(l.r - diag + (p.r - diag)); // θ が一周したときは ρ の符号が逆
      }
      return dt <= 6 && dr <= Math.min(w, h) * 0.04;
    });
    if (!near) lines.push(p);
  }
  return lines.map((p) => {
    const theta = (p.t * Math.PI) / thetaSteps;
    return { theta, c: Math.cos(theta), s: Math.sin(theta), rho: p.r - diag, votes: p.v };
  });
}

/** 辺の帯の太さ（縮小画像の画素）。紙の縁が少し曲がっていても帯に入るようにする */
function sideBand(len) {
  return Math.max(3, Math.round(len * 0.035));
}

/**
 * 辺に沿って輪郭がどれだけ続いているか（0〜1）。辺の近く（帯の中）にある輪郭も、少し割り引いて数える。
 * 辺の半分以上が写真の外か縁の上なら null（書類が写真からはみ出している）
 */
function sideSupport(a, b, dist, w, h) {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  const n = Math.max(8, Math.round(len / 2));
  const band = sideBand(len);
  let sum = 0;
  let inside = 0;
  for (let k = 1; k < n; k += 1) {
    const x = Math.round(a.x + ((b.x - a.x) * k) / n);
    const y = Math.round(a.y + ((b.y - a.y) * k) / n);
    if (x < 3 || y < 3 || x >= w - 3 || y >= h - 3) continue;
    inside += 1;
    const d = dist[y * w + x];
    if (d <= 1.5) sum += 1;
    else if (d <= band) sum += 1 - (0.7 * (d - 1.5)) / Math.max(1, band - 1.5);
  }
  if (inside < (n - 1) * 0.5) return null;
  return sum / inside;
}

/**
 * 写真の縁に沿った辺の点。書類が本当に写真からはみ出しているなら、写真の縁のすぐ内側も紙の地の明るさになる
 */
function borderSupport(a, b, gray, w, h, level) {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  const n = Math.max(8, Math.round(len / 3));
  const tol = Math.max(8, level * 0.05);
  let good = 0;
  for (let k = 1; k < n; k += 1) {
    const x = Math.min(w - 5, Math.max(4, Math.round(a.x + ((b.x - a.x) * k) / n)));
    const y = Math.min(h - 5, Math.max(4, Math.round(a.y + ((b.y - a.y) * k) / n)));
    if (Math.abs(gray[y * w + x] - level) <= tol) good += 1;
  }
  return 0.2 + 0.5 * (good / (n - 1));
}

/** 四角形の中の明るさの中央値（文字は消してあるので、紙の地の明るさになる） */
function interiorLevel(q, gray, w, h) {
  const vals = [];
  for (let i = 1; i < 10; i += 1) {
    for (let j = 1; j < 10; j += 1) {
      const u = i / 10;
      const v = j / 10;
      const x = (1 - v) * ((1 - u) * q[0].x + u * q[1].x) + v * ((1 - u) * q[3].x + u * q[2].x);
      const y = (1 - v) * ((1 - u) * q[0].y + u * q[1].y) + v * ((1 - u) * q[3].y + u * q[2].y);
      const xi = Math.round(x);
      const yi = Math.round(y);
      if (xi >= 0 && yi >= 0 && xi < w && yi < h) vals.push(gray[yi * w + xi]);
    }
  }
  vals.sort((a, b) => a - b);
  return vals.length ? vals[vals.length >> 1] : 128;
}

/**
 * 辺のすぐ内側が紙の地と同じ明るさで、すぐ外側がそれと違う点の割合。
 * 木目や机の模様の線を、紙の縁と取り違えないために使う。q は時計回り
 */
function sideContrast(a, b, gray, w, h, level) {
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  // 時計回りの四角形では、辺の向きを右に90°回した向きが内側（画面座標は y が下向き）
  const nx = -(b.y - a.y) / len;
  const ny = (b.x - a.x) / len;
  const off = sideBand(len) + 2;
  const n = Math.max(8, Math.round(len / 3));
  const tol = Math.max(12, level * 0.22);
  const gap = Math.max(5, level * 0.03);
  let good = 0;
  let count = 0;
  for (let k = 1; k < n; k += 1) {
    const x = a.x + ((b.x - a.x) * k) / n;
    const y = a.y + ((b.y - a.y) * k) / n;
    const xi = Math.round(x + nx * off);
    const yi = Math.round(y + ny * off);
    const xo = Math.round(x - nx * off);
    const yo = Math.round(y - ny * off);
    if (xo < 0 || yo < 0 || xo >= w || yo >= h || xi < 0 || yi < 0 || xi >= w || yi >= h) continue;
    count += 1;
    const gi = gray[yi * w + xi];
    const go = gray[yo * w + xo];
    // 書類はふつう、まわりより明るい。暗い四角形（影・スマホなど）より明るい四角形を選ぶ
    if (Math.abs(gi - level) < tol) {
      if (gi - go > gap) good += 1;
      else if (go - gi > gap) good += 0.4;
    } else if (gi < level && gi > level * 0.45 && gi - go > gap * 1.5 && gi / Math.max(1, go) > 1.15) {
      // 影の中の縁：紙も机も暗くなるが、紙のほうが明るいことは変わらない
      good += 0.7;
    }
  }
  if (count < (n - 1) * 0.5) return null; // 写真の縁に沿った辺は外側が無い
  return good / count;
}

/** 選んだ四角形の各辺を、近くの輪郭の点に当てはめ直して、升目の粗さによるずれを減らす */
function refineQuad(q, edge, w, h) {
  const lines = q.map((a, n) => {
    const b = q[(n + 1) % 4];
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const ux = (b.x - a.x) / len;
    const uy = (b.y - a.y) / len;
    const pts = [];
    const x0 = Math.max(3, Math.floor(Math.min(a.x, b.x) - 3));
    const x1 = Math.min(w - 4, Math.ceil(Math.max(a.x, b.x) + 3));
    const y0 = Math.max(3, Math.floor(Math.min(a.y, b.y) - 3));
    const y1 = Math.min(h - 4, Math.ceil(Math.max(a.y, b.y) + 3));
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        if (!edge[y * w + x]) continue;
        const dx = x - a.x;
        const dy = y - a.y;
        const along = dx * ux + dy * uy;
        const off = Math.abs(dx * uy - dy * ux);
        if (off <= 2 && along > len * 0.05 && along < len * 0.95) pts.push([x, y]);
      }
    }
    if (pts.length < Math.max(10, len * 0.3)) return { px: a.x, py: a.y, dx: ux, dy: uy };
    // 主成分で直線を当てはめる
    let mx = 0;
    let my = 0;
    pts.forEach(([x, y]) => {
      mx += x;
      my += y;
    });
    mx /= pts.length;
    my /= pts.length;
    let sxx = 0;
    let sxy = 0;
    let syy = 0;
    pts.forEach(([x, y]) => {
      sxx += (x - mx) ** 2;
      sxy += (x - mx) * (y - my);
      syy += (y - my) ** 2;
    });
    const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    let dx = Math.cos(ang);
    let dy = Math.sin(ang);
    if (dx * ux + dy * uy < 0) {
      dx = -dx;
      dy = -dy;
    }
    // 元の向きから大きくずれたら当てはめを使わない
    if (dx * ux + dy * uy < Math.cos((4 * Math.PI) / 180)) return { px: a.x, py: a.y, dx: ux, dy: uy };
    return { px: mx, py: my, dx, dy };
  });
  const out = [];
  for (let n = 0; n < 4; n += 1) {
    const l1 = lines[(n + 3) % 4];
    const l2 = lines[n];
    const det = l1.dx * l2.dy - l1.dy * l2.dx;
    if (Math.abs(det) < 1e-6) return q;
    const t = ((l2.px - l1.px) * l2.dy - (l2.py - l1.py) * l2.dx) / det;
    out.push({ x: l1.px + l1.dx * t, y: l1.py + l1.dy * t });
  }
  // 当てはめ直しで角が大きく動いたら（別の線に引っ張られたら）元のままにする
  if (out.some((p, i) => Math.hypot(p.x - q[i].x, p.y - q[i].y) > 6)) return q;
  return out;
}

const REFINE_EDGE = 1024; // 角を詰め直すときに使う画像の長辺

/** 重みつき最小二乗で o = c0 + c1 t (+ c2 t^2) を当てはめる（外れた点は外しながら3回まで） */
function fitPoly(pts, quad) {
  let use = pts.slice();
  let coef = null;
  let res = [];
  for (let iter = 0; iter < 3; iter += 1) {
    if (use.length < 6) break;
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    let s3 = 0;
    let s4 = 0;
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    for (const p of use) {
      const t = p.t;
      const wv = p.wt;
      s0 += wv;
      s1 += wv * t;
      s2 += wv * t * t;
      s3 += wv * t * t * t;
      s4 += wv * t * t * t * t;
      b0 += wv * p.o;
      b1 += wv * t * p.o;
      b2 += wv * t * t * p.o;
    }
    if (quad) {
      const A = [s0, s1, s2, s1, s2, s3, s2, s3, s4];
      const det3 = (m) => m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
      const D = det3(A);
      if (Math.abs(D) < 1e-12) break;
      const bb = [b0, b1, b2];
      const col = (k) => A.map((v, i) => (i % 3 === k ? bb[Math.floor(i / 3)] : v));
      coef = [det3(col(0)) / D, det3(col(1)) / D, det3(col(2)) / D];
    } else {
      const D = s0 * s2 - s1 * s1;
      if (Math.abs(D) < 1e-12) break;
      coef = [(b0 * s2 - b1 * s1) / D, (s0 * b1 - s1 * b0) / D, 0];
    }
    res = use.map((p) => Math.abs(p.o - (coef[0] + coef[1] * p.t + coef[2] * p.t * p.t)));
    const sorted = res.slice().sort((x, y) => x - y);
    const lim = Math.max(1.5, sorted[sorted.length >> 1] * 3);
    const next = use.filter((_, i) => res[i] <= lim);
    if (next.length === use.length) break;
    use = next;
    res = res.filter((r) => r <= lim);
  }
  if (!coef) return null;
  const err = res.length ? res.reduce((x, y) => x + y, 0) / res.length : Infinity;
  return { coef, err, n: use.length };
}

/** 縁の点に放物線を当てはめる（紙の縁が少し曲がっていても、角のところの向きが分かる） */
function fitEdgeCurve(pts) {
  const quad = fitPoly(pts, true);
  return quad && quad.coef;
}

/**
 * 角の近くで、紙の縁を辺に直角な向きにたどり、縁の点に曲線を当てはめて角を詰め直す。
 * 紙の縁が少し曲がっていても、角のところの向きで交点を求めるので、角がずれにくい。
 * q と戻り値は元の画像の画素座標
 */
function refineCorners(source, q) {
  const W = source.width;
  const H = source.height;
  const k = Math.min(1, REFINE_EDGE / Math.max(W, H));
  const w = Math.max(16, Math.round(W * k));
  const h = Math.max(16, Math.round(H * k));
  const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, w, h);
  const gray = cleanGray(ctx.getImageData(0, 0, w, h).data, w, h, Math.max(2, Math.round(w / 300)));
  const at = (x, y) => {
    if (x < 0 || y < 0 || x > w - 1.001 || y > h - 1.001) return NaN;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const i = y0 * w + x0;
    return (gray[i] * (1 - fx) + gray[i + 1] * fx) * (1 - fy) + (gray[i + w] * (1 - fx) + gray[i + w + 1] * fx) * fy;
  };
  const sx = w / W;
  const sy = h / H;
  let cur = q.map((p) => ({ x: p.x * sx, y: p.y * sy }));
  const scale0 = Math.max(w, h) / DETECT_EDGE;

  // 1回目は広い帯で探し、2回目・3回目は前の結果のまわりを細かく探す
  const BANDS = [0.06, 0.025, 0.012];
  for (let pass = 0; pass < BANDS.length; pass += 1) {
    // 各辺の両端について、角のところの接線（点と向き）を求める
    const tangents = cur.map((a, n) => {
      const b = cur[(n + 1) % 4];
      const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const ux = (b.x - a.x) / len;
      const uy = (b.y - a.y) / len;
      const nx = -uy; // 内側
      const ny = ux;
      const band = Math.max(5, len * BANDS[pass]) + (pass === 0 ? 4 : 0);
      // 紙は内側と外側のどちらが明るいか、どれくらい差があるか
      const diffs = [];
      for (let t = 0.1; t < 0.95; t += 0.05) {
        const px = a.x + ux * len * t;
        const py = a.y + uy * len * t;
        const gi = at(px + nx * (band + 4), py + ny * (band + 4));
        const go = at(Math.min(w - 1.01, Math.max(0, px - nx * (band + 4))), Math.min(h - 1.01, Math.max(0, py - ny * (band + 4))));
        if (!Number.isNaN(gi)) diffs.push(gi - go);
      }
      if (diffs.length < 6) return null; // 写真の外にはみ出した辺はそのまま
      // 差の大きいほう半分で向きと大きさを決める（辺の一部が写真の外で、差が出ない所があってもよいように）
      diffs.sort((x, y) => Math.abs(x) - Math.abs(y));
      const upper = diffs.slice(diffs.length >> 1);
      const pol = upper.reduce((x, y) => x + y, 0) >= 0 ? 1 : -1;
      // 紙と外側の明るさの差（これより極端に大きい段差は、影・ペン・物のふちとみなして避ける）
      const E = Math.max(4, Math.abs(diffs[Math.floor(diffs.length * 0.6)]));
      const R = 4;
      const ends = [0, 1].map((end) => {
        const pts = [];
        let tried = 0;
        const step = Math.max(1.5, len / 120);
        const span = Math.ceil(band) + R + 1;
        const prof = new Float32Array(span * 2 + 1);
        for (let d = len * 0.03; d <= len * 0.45; d += step) {
          const t = end === 0 ? d : len - d;
          const px = a.x + ux * t;
          const py = a.y + uy * t;
          tried += 1;
          let ok = true;
          for (let o = -span; o <= span; o += 1) {
            // 写真の外は、いちばん近い縁の明るさで埋める（縁の近くの角も詰め直せるように）
            const qx = Math.min(w - 1.01, Math.max(0, px + nx * o));
            const qy = Math.min(h - 1.01, Math.max(0, py + ny * o));
            if (o === Math.ceil(band) && (qx !== px + nx * o || qy !== py + ny * o)) {
              ok = false; // 帯の内側の端まで写真の外 ＝ この辺りは写っていない
              break;
            }
            prof[o + span] = at(qx, qy);
          }
          if (!ok) continue;
          // o の位置の段差 ＝ 内側 R 画素の平均 − 外側 R 画素の平均
          const stepAt = (o) => {
            let si = 0;
            let so = 0;
            for (let r = 1; r <= R; r += 1) {
              si += prof[o + r + span];
              so += prof[o - r + span];
            }
            return (pol * (si - so)) / R;
          };
          const score = (S) => (S < 0.35 * E ? 0 : S <= 2.5 * E ? S : Math.max(0, 5 * E - S));
          let bestO = 0;
          let bestV = 0;
          const B = Math.floor(band);
          const sc = new Float32Array(2 * B + 1);
          for (let o = -B; o <= B; o += 1) {
            const v = score(stepAt(o));
            sc[o + B] = v;
            if (v > bestV) {
              bestV = v;
              bestO = o;
            }
          }
          if (!(bestV > 0)) continue;
          let off = bestO;
          const idx = bestO + B;
          if (idx > 0 && idx < sc.length - 1) {
            const l = sc[idx - 1];
            const r = sc[idx + 1];
            const den = l - 2 * bestV + r;
            if (den < 0) off += Math.max(-0.5, Math.min(0.5, (0.5 * (l - r)) / den));
          }
          pts.push({ t: d / len, o: off, wt: bestV });
        }
        if (pts.length < 8) return null;
        const c = fitEdgeCurve(pts);
        if (!c) return null;
        // 曲線に乗る点が少ないときは、別のものの縁を拾っているかもしれないので使わない
        const inl = pts.filter((p) => Math.abs(p.o - (c[0] + c[1] * p.t + c[2] * p.t * p.t)) <= 2).length;
        if (inl < tried * 0.5) return null;
        // 角（t=0）での点と向き。端からの距離 t は end ごとに逆向き
        const sgn = end === 0 ? 1 : -1;
        const cx = end === 0 ? a.x : b.x;
        const cy = end === 0 ? a.y : b.y;
        const dirx = sgn * ux * len + nx * c[1];
        const diry = sgn * uy * len + ny * c[1];
        return { px: cx + nx * c[0], py: cy + ny * c[0], dx: dirx, dy: diry };
      });
      return ends;
    });
    const next = cur.map((p, n) => {
      const prevSide = tangents[(n + 3) % 4];
      const side = tangents[n];
      // 角の近くの縁が写っていないときは、同じ辺のもう一方の端で求めた向きを延ばして使う
      const l1 = prevSide && (prevSide[1] || prevSide[0]);
      const l2 = side && (side[0] || side[1]);
      if (!l1 && !l2) return p;
      // 片方しか無いときは、もう片方は元の辺の向きを使う
      const fallbackLine = (m, end) => {
        const a = cur[m];
        const b = cur[(m + 1) % 4];
        return { px: end === 0 ? a.x : b.x, py: end === 0 ? a.y : b.y, dx: b.x - a.x, dy: b.y - a.y };
      };
      const L1 = l1 || fallbackLine((n + 3) % 4, 1);
      const L2 = l2 || fallbackLine(n, 0);
      const det = L1.dx * L2.dy - L1.dy * L2.dx;
      if (Math.abs(det) < 1e-6) return p;
      const t = ((L2.px - L1.px) * L2.dy - (L2.py - L1.py) * L2.dx) / det;
      const r = { x: L1.px + L1.dx * t, y: L1.py + L1.dy * t };
      const lim = (Math.max(5, Math.min(w, h) * BANDS[pass]) + 4) * (pass === 0 ? 2 : 1.5);
      return Math.hypot(r.x - p.x, r.y - p.y) > lim ? p : r;
    });
    cur = next;
  }
  return cur.map((p) => ({ x: p.x / sx, y: p.y / sy }));
}

/**
 * 写真から書類の四隅を探す。
 * @returns {{ corners: {x:number,y:number}[], found: boolean, score: number }}
 *   corners は元の画像の画素座標（左上・右上・右下・左下）。見つからないときは少し内側の枠を返す
 */
export function detectDocumentQuad(source) {
  const W = source.width;
  const H = source.height;
  const fallback = {
    corners: [
      { x: W * 0.08, y: H * 0.08 },
      { x: W * 0.92, y: H * 0.08 },
      { x: W * 0.92, y: H * 0.92 },
      { x: W * 0.08, y: H * 0.92 },
    ],
    found: false,
    score: 0,
  };
  if (!W || !H) return fallback;
  const scale = Math.min(1, DETECT_EDGE / Math.max(W, H));
  const w = Math.max(16, Math.round(W * scale));
  const h = Math.max(16, Math.round(H * scale));
  const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);
  const { edge, ang, gray, distH, distV } = edgeMap(data, w, h);
  const lines = houghLines(edge, ang, w, h);

  // 写真の縁も候補に入れる（書類が写真いっぱい・はみ出しているとき）
  const border = [
    { theta: Math.PI / 2, rho: 0 },
    { theta: Math.PI / 2, rho: h - 1 },
    { theta: 0, rho: 0 },
    { theta: 0, rho: w - 1 },
  ].map((l) => ({ ...l, c: Math.cos(l.theta), s: Math.sin(l.theta), votes: 0, border: true }));

  // 横向きの線（法線が縦に近い）と縦向きの線に分ける
  const horiz = [];
  const vert = [];
  for (const l of [...lines, ...border]) {
    const deg = (l.theta * 180) / Math.PI;
    if (deg > 45 && deg < 135) horiz.push(l);
    else vert.push(l);
  }

  // 同じ縦横の直線の交点は、どの四角形の候補にも共通。
  const crossings = horiz.map((hLine) => vert.map((vLine) => intersect(hLine, vLine)));
  const imgArea = w * h;
  let best = null;
  for (let i = 0; i < horiz.length; i += 1) {
    for (let j = i + 1; j < horiz.length; j += 1) {
      for (let k = 0; k < vert.length; k += 1) {
        for (let m = k + 1; m < vert.length; m += 1) {
          const pts = [crossings[i][k], crossings[i][m], crossings[j][m], crossings[j][k]];
          if (pts.some((p) => !p || p.x < -0.1 * w || p.x > 1.1 * w || p.y < -0.1 * h || p.y > 1.1 * h)) continue;
          const q = orderCorners(pts);
          if (!isConvex(q)) continue;
          const area = polygonArea(q) / imgArea;
          if (area < 0.12) continue;
          // 細すぎる・ゆがみすぎる四角形は書類らしくない
          const sides = q.map((p, n) => Math.hypot(q[(n + 1) % 4].x - p.x, q[(n + 1) % 4].y - p.y));
          if (Math.min(...sides) < Math.min(w, h) * 0.15) continue;
          if (Math.min(sides[0], sides[2]) / Math.max(sides[0], sides[2]) < 0.35) continue;
          if (Math.min(sides[1], sides[3]) / Math.max(sides[1], sides[3]) < 0.35) continue;
          const borderCount =
            Number(Boolean(horiz[i].border)) + Number(Boolean(horiz[j].border)) +
            Number(Boolean(vert[k].border)) + Number(Boolean(vert[m].border));
          if (borderCount === 4) continue; // 写真の縁だけ ＝ 何も見つけていない
          const level = interiorLevel(q, gray, w, h);
          const sup = q.map((p, n) => {
            const b = q[(n + 1) % 4];
            const dist = Math.abs(b.x - p.x) >= Math.abs(b.y - p.y) ? distH : distV;
            const v = sideSupport(p, b, dist, w, h);
            return v === null ? borderSupport(p, b, gray, w, h, level) : v;
          });
          const s = 0.5 * Math.min(...sup) + 0.5 * (sup.reduce((a, b) => a + b, 0) / 4);
          const bright = q.map((p, n) => sideContrast(p, q[(n + 1) % 4], gray, w, h, level)).filter((v) => v !== null);
          const br = bright.length ? 0.5 * Math.min(...bright) + (0.5 * bright.reduce((a, b) => a + b, 0)) / bright.length : 0.3;
          const total = s * (0.4 + 0.6 * br) * (0.55 + 0.45 * Math.min(1, area / 0.6)) - borderCount * 0.04;
          if (!best || total > best.total) best = { q, total, s };
        }
      }
    }
  }
  if (!best || best.s < 0.45) return fallback;
  const clamp = (v, max) => Math.min(max, Math.max(0, v));
  const coarse = refineQuad(best.q, edge, w, h).map((p) => ({ x: p.x / scale, y: p.y / scale }));
  let refined = coarse;
  try {
    refined = refineCorners(source, coarse);
  } catch {
    refined = coarse;
  }
  return {
    corners: refined.map((p) => ({ x: clamp(p.x, W - 1), y: clamp(p.y, H - 1) })),
    found: true,
    score: best.s,
  };
}

/** 8x8 の連立方程式を解く（ガウスの消去法） */
function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c += 1) {
    let piv = c;
    for (let r = c + 1; r < n; r += 1) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    [M[c], M[piv]] = [M[piv], M[c]];
    const d = M[c][c];
    if (Math.abs(d) < 1e-12) return null;
    for (let r = 0; r < n; r += 1) {
      if (r === c) continue;
      const f = M[r][c] / d;
      for (let k = c; k <= n; k += 1) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

/** 長方形 (0,0)-(w,h) の点を、四隅 q の中の点に移す射影変換 */
export function rectToQuadHomography(w, h, q) {
  const src = [
    [0, 0],
    [w, 0],
    [w, h],
    [0, h],
  ];
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i += 1) {
    const [x, y] = src[i];
    const { x: u, y: v } = q[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  const s = solve(A, b);
  return s ? [...s, 1] : null;
}

/** 補正後の長方形の大きさ（向かい合う辺の長いほう） */
export function outputSize(q, maxEdge) {
  const d = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
  let w = Math.max(d(q[0], q[1]), d(q[3], q[2]));
  let h = Math.max(d(q[0], q[3]), d(q[1], q[2]));
  const s = Math.min(1, maxEdge / Math.max(w, h));
  w = Math.max(1, Math.round(w * s));
  h = Math.max(1, Math.round(h * s));
  return { w, h };
}

/**
 * 四隅 corners（元画像の画素座標・左上から時計回り）を長方形に引き伸ばす。
 * @returns {HTMLCanvasElement|OffscreenCanvas}
 */
export function warpDocument(source, corners, { maxEdge = 3000 } = {}) {
  const q = orderCorners(corners);
  const { w, h } = outputSize(q, maxEdge);
  const Hm = rectToQuadHomography(w, h, q);
  if (!Hm) throw new Error('補正できませんでした');
  const SW = source.width;
  const SH = source.height;
  const makeCanvas = (cw, ch) =>
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(cw, ch)
      : Object.assign(document.createElement('canvas'), { width: cw, height: ch });
  const srcCanvas = makeCanvas(SW, SH);
  const sctx = srcCanvas.getContext('2d', { willReadFrequently: true });
  sctx.drawImage(source, 0, 0);
  const src = sctx.getImageData(0, 0, SW, SH).data;
  srcCanvas.width = 0;
  srcCanvas.height = 0;

  // 出来上がりは保存や縮小に使うので、画面の中ではふつうの canvas にする
  const out =
    typeof document !== 'undefined' ? Object.assign(document.createElement('canvas'), { width: w, height: h }) : makeCanvas(w, h);
  const octx = out.getContext('2d');
  const img = octx.createImageData(w, h);
  const dst = img.data;
  const [a, b, c, d, e, f, g, hh] = Hm;
  let o = 0;
  for (let y = 0; y < h; y += 1) {
    const yc = y + 0.5;
    for (let x = 0; x < w; x += 1) {
      const xc = x + 0.5;
      const den = g * xc + hh * yc + 1;
      let sx = (a * xc + b * yc + c) / den - 0.5;
      let sy = (d * xc + e * yc + f) / den - 0.5;
      if (sx < 0) sx = 0;
      else if (sx > SW - 1) sx = SW - 1;
      if (sy < 0) sy = 0;
      else if (sy > SH - 1) sy = SH - 1;
      const x0 = sx | 0;
      const y0 = sy | 0;
      const x1 = x0 + 1 < SW ? x0 + 1 : x0;
      const y1 = y0 + 1 < SH ? y0 + 1 : y0;
      const fx = sx - x0;
      const fy = sy - y0;
      const i00 = (y0 * SW + x0) * 4;
      const i10 = (y0 * SW + x1) * 4;
      const i01 = (y1 * SW + x0) * 4;
      const i11 = (y1 * SW + x1) * 4;
      for (let ch = 0; ch < 3; ch += 1) {
        const top = src[i00 + ch] + (src[i10 + ch] - src[i00 + ch]) * fx;
        const bot = src[i01 + ch] + (src[i11 + ch] - src[i01 + ch]) * fx;
        dst[o + ch] = top + (bot - top) * fy;
      }
      dst[o + 3] = 255;
      o += 4;
    }
  }
  octx.putImageData(img, 0, 0);
  return out;
}
