/**
 * dip.js —— 数字图像处理算法内核（纯函数，无 DOM 依赖）
 *
 * 数据约定：
 *   灰度图 Gray = { w, h, d }   d 为 Float32Array，取值 0(黑) ~ 255(白)
 *   二值图 Binary = { w, h, d }  d 为 Uint8Array，取值 0 或 1（1 = 前景/墨迹）
 *
 * 所有函数都不修改入参，返回新对象 —— 方便在网页里把每一步的中间结果都留下来，
 * 做成「处理流水线」的可视化；也方便单独写单元测试（tests/dip.test.mjs）。
 *
 * 对应课程章节：
 *   § 空域变换    rotateGray / cropGray / resizeGray / contentBox
 *   § 变换增强    fft2 / ifft2 / lowpassFilter / notchFilter / histEqualize
 *   § 滤波增强    gaussianBlur / medianBlur / unsharpMask / laplacianMag
 *   § 图像分割    otsuThreshold / binarize / sobel / canny / connectedComponents
 *   § 保险应用    qcMetrics / assessQuality / detectNumberLines / redactRects
 */

/** 倾斜估计的最低置信度：低于此值时投影方差峰值只是噪声（文字侧躺/无文字），不纠偏也不扣分 */
export const SKEW_CONF_MIN = 0.08;

/* ------------------------------------------------------------------ */
/* 0. 基础工具                                                         */
/* ------------------------------------------------------------------ */

export function cloneGray(g) {
  return { w: g.w, h: g.h, d: Float32Array.from(g.d) };
}

export function clamp255(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

/** RGB(A) ImageData → 灰度图（加权平均，人眼亮度感知权重） */
export function grayFromImageData(id) {
  const w = id.width, h = id.height;
  const src = id.data;
  const d = new Float32Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    d[i] = 0.299 * src[p] + 0.587 * src[p + 1] + 0.114 * src[p + 2];
  }
  return { w, h, d };
}

/** 灰度图 → RGBA（可直接 putImageData） */
export function imageDataFromGray(g) {
  const out = new Uint8ClampedArray(g.w * g.h * 4);
  for (let i = 0, p = 0; i < g.w * g.h; i++, p += 4) {
    const v = clamp255(g.d[i]);
    out[p] = out[p + 1] = out[p + 2] = v;
    out[p + 3] = 255;
  }
  return { width: g.w, height: g.h, data: out };
}

/** 二值(0/1) → 灰度显示图（1 → 黑，用于纸张上的墨迹） */
export function imageDataFromBinary(b, { invert = false } = {}) {
  const out = new Uint8ClampedArray(b.w * b.h * 4);
  for (let i = 0, p = 0; i < b.w * b.h; i++, p += 4) {
    const on = b.d[i] > 0;
    const v = (on !== invert) ? 0 : 255;
    out[p] = out[p + 1] = out[p + 2] = v;
    out[p + 3] = 255;
  }
  return { width: b.w, height: b.h, data: out };
}

/** 等比缩放（双线性），把长边限制在 maxSide 以内 */
export function resizeGray(g, maxSide) {
  const long = Math.max(g.w, g.h);
  if (long <= maxSide) return cloneGray(g);
  const s = maxSide / long;
  return resizeGrayTo(g, Math.max(1, Math.round(g.w * s)), Math.max(1, Math.round(g.h * s)));
}

export function resizeGrayTo(g, w, h) {
  const d = new Float32Array(w * h);
  const sx = g.w / w, sy = g.h / h;
  for (let y = 0; y < h; y++) {
    const fy = Math.min(g.h - 1, Math.max(0, (y + 0.5) * sy - 0.5));
    const y0 = Math.floor(fy), ty = fy - y0;
    const y1 = Math.min(g.h - 1, y0 + 1);
    for (let x = 0; x < w; x++) {
      const fx = Math.min(g.w - 1, Math.max(0, (x + 0.5) * sx - 0.5));
      const x0 = Math.floor(fx), tx = fx - x0;
      const x1 = Math.min(g.w - 1, x0 + 1);
      const a = g.d[y0 * g.w + x0], b = g.d[y0 * g.w + x1];
      const c = g.d[y1 * g.w + x0], e = g.d[y1 * g.w + x1];
      d[y * w + x] = (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + e * tx) * ty;
    }
  }
  return { w, h, d };
}

/* ------------------------------------------------------------------ */
/* 1. 空域变换：旋转 / 裁剪                                         */
/* ------------------------------------------------------------------ */

/**
 * 任意角度旋转（逆时针为正，与 PIL.Image.rotate 同向），双线性插值。
 * 画布尺寸保持不变，四周用 fill 填充（默认白）—— 所以旋转后需要「自动裁边」。
 */
export function rotateGray(g, deg, fill = 255) {
  const w = g.w, h = g.h;
  const d = new Float32Array(w * h);
  const rad = (deg * Math.PI) / 180;
  const ca = Math.cos(rad), sa = Math.sin(rad);
  const cx = (w - 1) / 2, cy = (h - 1) / 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // 目标坐标 → 源坐标（反向映射，避免空洞）
      const dx = x - cx, dy = y - cy;
      const sx = ca * dx + sa * dy + cx;
      const sy = -sa * dx + ca * dy + cy;
      let v;
      if (sx < -0.5 || sy < -0.5 || sx > w - 0.5 || sy > h - 0.5) {
        v = fill;
      } else {
        v = bilinear(g, sx, sy, fill);
      }
      d[y * w + x] = v;
    }
  }
  return { w, h, d };
}

function bilinear(g, fx, fy, fill) {
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const tx = fx - x0, ty = fy - y0;
  const at = (x, y) => (x < 0 || y < 0 || x >= g.w || y >= g.h ? fill : g.d[y * g.w + x]);
  const a = at(x0, y0), b = at(x0 + 1, y0), c = at(x0, y0 + 1), e = at(x0 + 1, y0 + 1);
  return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + e * tx) * ty;
}

export function cropGray(g, box) {
  const x0 = Math.max(0, Math.round(box.x));
  const y0 = Math.max(0, Math.round(box.y));
  const x1 = Math.min(g.w, Math.round(box.x + box.w));
  const y1 = Math.min(g.h, Math.round(box.y + box.h));
  const w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0);
  const d = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) d[y * w + x] = g.d[(y0 + y) * g.w + (x0 + x)];
  }
  return { w, h, d };
}

/** 自动裁边：找出所有「墨迹」的外接矩形，向四周留 pad 像素 */
export function contentBox(binary, pad = 8) {
  let minX = binary.w, minY = binary.h, maxX = -1, maxY = -1;
  for (let y = 0; y < binary.h; y++) {
    for (let x = 0; x < binary.w; x++) {
      if (binary.d[y * binary.w + x]) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return { x: 0, y: 0, w: binary.w, h: binary.h };
  minX = Math.max(0, minX - pad); minY = Math.max(0, minY - pad);
  maxX = Math.min(binary.w - 1, maxX + pad); maxY = Math.min(binary.h - 1, maxY + pad);
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/* ------------------------------------------------------------------ */
/* 2. 点运算 / 变换增强：直方图均衡                                     */
/* ------------------------------------------------------------------ */

export function histogram(g) {
  const h = new Float64Array(256);
  for (let i = 0; i < g.d.length; i++) {
    const v = g.d[i] | 0;
    h[v < 0 ? 0 : v > 255 ? 255 : v]++;
  }
  return h;
}

/** 直方图均衡（累积分布函数映射）—— 对付逆光、灰蒙蒙的理赔照片 */
export function histEqualize(g) {
  const n = g.w * g.h;
  const hist = histogram(g);
  const cdf = new Float64Array(256);
  let acc = 0, cdfMin = -1;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    cdf[i] = acc;
    if (cdfMin < 0 && hist[i] > 0) cdfMin = acc;
  }
  const denom = n - cdfMin;
  const lut = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    lut[i] = denom <= 0 ? i : Math.round(((cdf[i] - cdfMin) / denom) * 255);
  }
  const d = new Float32Array(n);
  for (let i = 0; i < n; i++) d[i] = lut[g.d[i] | 0];
  return { w: g.w, h: g.h, d };
}

/** 线性拉伸（按百分位截断），比均衡温和，适合留证据原貌的理赔影像 */
export function linearStretch(g, lowPct = 1, highPct = 99) {
  const hist = histogram(g);
  const n = g.w * g.h;
  let lo = 0, hi = 255, acc = 0;
  for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= (n * lowPct) / 100) { lo = i; break; } }
  acc = 0;
  for (let i = 255; i >= 0; i--) { acc += hist[i]; if (acc >= (n * highPct) / 100) { hi = i; break; } }
  if (hi <= lo) return cloneGray(g);
  const d = new Float32Array(n);
  for (let i = 0; i < n; i++) d[i] = clamp255(((g.d[i] - lo) / (hi - lo)) * 255);
  return { w: g.w, h: g.h, d };
}

/* ------------------------------------------------------------------ */
/* 3. 滤波增强                                                         */
/* ------------------------------------------------------------------ */

function gaussianKernel(sigma) {
  const r = Math.max(1, Math.ceil(sigma * 3));
  const k = new Float32Array(2 * r + 1);
  let s = 0;
  for (let i = -r; i <= r; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    k[i + r] = v; s += v;
  }
  for (let i = 0; i < k.length; i++) k[i] /= s;
  return { k, r };
}

/** 高斯滤波（可分离卷积，O(n·r) 而不是 O(n·r²)） */
export function gaussianBlur(g, sigma = 1.5) {
  if (sigma <= 0.01) return cloneGray(g);
  const { k, r } = gaussianKernel(sigma);
  const { w, h } = g;
  const tmp = new Float32Array(w * h);
  // 水平
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let i = -r; i <= r; i++) {
        const xx = x + i < 0 ? 0 : x + i >= w ? w - 1 : x + i;
        s += k[i + r] * g.d[y * w + xx];
      }
      tmp[y * w + x] = s;
    }
  }
  // 垂直
  const d = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let i = -r; i <= r; i++) {
        const yy = y + i < 0 ? 0 : y + i >= h ? h - 1 : y + i;
        s += k[i + r] * tmp[yy * w + x];
      }
      d[y * w + x] = s;
    }
  }
  return { w, h, d };
}

/** 中值滤波：专门消灭椒盐噪声（手机拍的票据上一粒粒白点/黑点） */
export function medianBlur(g, radius = 1) {
  const { w, h } = g;
  const r = Math.max(1, Math.min(3, Math.round(radius)));
  const d = new Float32Array(w * h);
  const size = (2 * r + 1) * (2 * r + 1);
  const buf = new Int32Array(size);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let n = 0;
      for (let j = -r; j <= r; j++) {
        const yy = Math.min(h - 1, Math.max(0, y + j));
        for (let i = -r; i <= r; i++) {
          const xx = Math.min(w - 1, Math.max(0, x + i));
          // 插入排序到有序缓冲
          const v = g.d[yy * w + xx] | 0;
          let p = n++;
          while (p > 0 && buf[p - 1] > v) { buf[p] = buf[p - 1]; p--; }
          buf[p] = v;
        }
      }
      d[y * w + x] = buf[(n - 1) >> 1];
    }
  }
  return { w, h, d };
}

/** 卷积（用于拉普拉斯等小核） */
export function convolve(g, kernel, r) {
  const { w, h } = g;
  const d = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let j = -r; j <= r; j++) {
        const yy = Math.min(h - 1, Math.max(0, y + j));
        for (let i = -r; i <= r; i++) {
          const xx = Math.min(w - 1, Math.max(0, x + i));
          s += kernel[(j + r) * (2 * r + 1) + (i + r)] * g.d[yy * w + xx];
        }
      }
      d[y * w + x] = s;
    }
  }
  return { w, h, d };
}

/** 拉普拉斯响应绝对值（边缘强度，也用于「清晰度」评价） */
export function laplacianMag(g) {
  const k = new Float32Array([0, 1, 0, 1, -4, 1, 0, 1, 0]);
  const r = convolve(g, k, 1);
  const d = new Float32Array(g.w * g.h);
  for (let i = 0; i < d.length; i++) d[i] = Math.abs(r.d[i]);
  return { w: g.w, h: g.h, d };
}

/**
 * USM 锐化：g + amount × (g − 高斯模糊(g))，对付扫描件发虚、笔画粘连。
 * threshold > 0 时只强化「与高斯模糊差异超过 threshold」的像素，平坦纸面不放大噪声。
 */
export function unsharpMask(g, amount = 1, sigma = 1.2, threshold = 0) {
  const b = gaussianBlur(g, sigma);
  const d = new Float32Array(g.w * g.h);
  for (let i = 0; i < d.length; i++) {
    const delta = g.d[i] - b.d[i];
    d[i] = threshold > 0 && Math.abs(delta) <= threshold
      ? g.d[i]
      : clamp255(g.d[i] + amount * delta);
  }
  return { w: g.w, h: g.h, d };
}

/** 拉普拉斯锐化（课程里常见的 g − k∇²g） */
export function laplacianSharpen(g, k = 1) {
  const lap = laplacianMag(g); // |∇²| 不适合做减法，这里重新算带符号的
  const kk = new Float32Array([0, 1, 0, 1, -4, 1, 0, 1, 0]);
  const r = convolve(g, kk, 1);
  const d = new Float32Array(g.w * g.h);
  for (let i = 0; i < d.length; i++) d[i] = clamp255(g.d[i] - k * r.d[i]);
  void lap;
  return { w: g.w, h: g.h, d };
}

/* ------------------------------------------------------------------ */
/* 4. 图像分割                                                         */
/* ------------------------------------------------------------------ */

export function otsuThreshold(g) {
  const hist = histogram(g);
  const n = g.w * g.h;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, bestVar = -1;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = n - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > bestVar) { bestVar = between; best = t; }
  }
  return best;
}

/** 二值化：返回 {w,h,d}，d 为 0/1，1 表示「比阈值暗」= 墨迹 */
export function binarize(g, threshold) {
  const d = new Uint8Array(g.w * g.h);
  for (let i = 0; i < d.length; i++) d[i] = g.d[i] <= threshold ? 1 : 0;
  return { w: g.w, h: g.h, d };
}

export function sobel(g) {
  const { w, h } = g;
  const gx = new Float32Array(w * h), gy = new Float32Array(w * h);
  const mag = new Float32Array(w * h);
  const px = (x, y) => g.d[Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = px(x - 1, y - 1), b = px(x, y - 1), c = px(x + 1, y - 1);
      const dd = px(x - 1, y), f = px(x + 1, y);
      const gg = px(x - 1, y + 1), hh = px(x, y + 1), ii = px(x + 1, y + 1);
      const vx = (c + 2 * f + ii) - (a + 2 * dd + gg);
      const vy = (gg + 2 * hh + ii) - (a + 2 * b + c);
      gx[y * w + x] = vx; gy[y * w + x] = vy;
      mag[y * w + x] = Math.hypot(vx, vy);
    }
  }
  return { gx, gy, mag };
}

/** Sobel 梯度幅值图（自动缩放到 0~255 便于显示） */
export function sobelImage(g) {
  const { mag } = sobel(g);
  let mx = 1;
  for (let i = 0; i < mag.length; i++) if (mag[i] > mx) mx = mag[i];
  const d = new Float32Array(g.w * g.h);
  for (let i = 0; i < d.length; i++) d[i] = (mag[i] / mx) * 255;
  return { w: g.w, h: g.h, d };
}

/**
 * Canny 边缘检测：高斯平滑 → Sobel → 非极大值抑制 → 双阈值 + 滞后跟随
 * low/high 为 0~255 的阈值（内部按幅值最大值归一化）
 */
export function canny(g, low = 40, high = 100, sigma = 1.2) {
  const s = gaussianBlur(g, sigma);
  const { gx, gy, mag } = sobel(s);
  const { w, h } = s;
  let mx = 1;
  for (let i = 0; i < mag.length; i++) if (mag[i] > mx) mx = mag[i];
  const norm = new Float32Array(w * h);
  for (let i = 0; i < norm.length; i++) norm[i] = (mag[i] / mx) * 255;

  // 1) 非极大值抑制：沿梯度方向只保留脊线
  const nms = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const ang = Math.atan2(gy[i], gx[i]);
      let deg = (ang * 180) / Math.PI;
      if (deg < 0) deg += 180;
      let a, b;
      if (deg < 22.5 || deg >= 157.5) { a = norm[i - 1]; b = norm[i + 1]; }
      else if (deg < 67.5) { a = norm[i - w - 1]; b = norm[i + w + 1]; }
      else if (deg < 112.5) { a = norm[i - w]; b = norm[i + w]; }
      else { a = norm[i - w + 1]; b = norm[i + w - 1]; }
      nms[i] = norm[i] >= a && norm[i] >= b ? norm[i] : 0;
    }
  }

  // 2) 双阈值 + 滞后
  const out = new Uint8Array(w * h);
  const stack = [];
  for (let i = 0; i < nms.length; i++) {
    if (nms[i] >= high) { out[i] = 1; stack.push(i); }
  }
  while (stack.length) {
    const i = stack.pop();
    const x = i % w, y = (i / w) | 0;
    for (let j = -1; j <= 1; j++) {
      for (let k = -1; k <= 1; k++) {
        const xx = x + k, yy = y + j;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const ii = yy * w + xx;
        if (!out[ii] && nms[ii] >= low) { out[ii] = 1; stack.push(ii); }
      }
    }
  }
  return { w, h, d: out };
}

/**
 * 连通域标记（8 邻域，迭代式栈，避免递归爆栈）
 * 返回 { labels: Int32Array(0 = 背景), comps: [{label, area, x, y, w, h}] }
 */
export function connectedComponents(binary, minArea = 1) {
  const { w, h, d } = binary;
  const labels = new Int32Array(w * h);
  const comps = [];
  const stack = new Int32Array(w * h);
  let next = 0;
  for (let i = 0; i < d.length; i++) {
    if (!d[i] || labels[i]) continue;
    next++;
    let sp = 0;
    stack[sp++] = i;
    labels[i] = next;
    let area = 0, minX = w, minY = h, maxX = -1, maxY = -1;
    while (sp) {
      const p = stack[--sp];
      const x = p % w, y = (p / w) | 0;
      area++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      for (let j = -1; j <= 1; j++) {
        const yy = y + j;
        if (yy < 0 || yy >= h) continue;
        for (let k = -1; k <= 1; k++) {
          const xx = x + k;
          if (xx < 0 || xx >= w) continue;
          const q = yy * w + xx;
          if (d[q] && !labels[q]) { labels[q] = next; stack[sp++] = q; }
        }
      }
    }
    if (area >= minArea) {
      comps.push({ label: next, area, x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 });
    }
  }
  comps.sort((a, b) => b.area - a.area);
  return { labels, comps };
}

/** 行投影（每行墨迹像素数）—— 找文本行、判断倾斜都要用 */
export function rowProfile(binary) {
  const p = new Float32Array(binary.h);
  for (let y = 0; y < binary.h; y++) {
    let s = 0;
    for (let x = 0; x < binary.w; x++) if (binary.d[y * binary.w + x]) s++;
    p[y] = s;
  }
  return p;
}

/** 由行投影切出「文本行」带状区域 */
export function textLines(binary, minInk = 4) {
  const p = rowProfile(binary);
  const lines = [];
  let start = -1;
  for (let y = 0; y < p.length; y++) {
    if (p[y] >= minInk && start < 0) start = y;
    else if (p[y] < minInk && start >= 0) { lines.push({ y0: start, y1: y - 1 }); start = -1; }
  }
  if (start >= 0) lines.push({ y0: start, y1: p.length - 1 });
  for (const l of lines) {
    let ink = 0;
    for (let y = l.y0; y <= l.y1; y++) ink += p[y];
    l.ink = ink;
    l.h = l.y1 - l.y0 + 1;
  }
  return lines;
}

/* ------------------------------------------------------------------ */
/* 5. 倾斜角估计（投影方差法）                                          */
/* ------------------------------------------------------------------ */

/** 把灰度图降采样到固定宽度，加快角度搜索 */
function shrinkForSkew(g, targetW = 600) {
  if (g.w <= targetW) return g;
  const s = targetW / g.w;
  return resizeGrayTo(g, targetW, Math.max(1, Math.round(g.h * s)));
}

/**
 * 投影方差法估倾斜角：
 * 对候选角度 θ，把每个墨迹像素投影到行轴 y' = y·cosθ − x·sinθ，
 * 文本行越水平，行投影的方差越大 —— 取方差最大者为最优角。
 * 返回「修正角」，即 rotateGray(g, 返回值) 能把文档转正。
 */
export function estimateSkew(g, maxDeg = 8) {
  const s = shrinkForSkew(g);
  const t = otsuThreshold(s);
  const ink = binarize(s, t);
  const pts = [];
  for (let y = 0; y < ink.h; y++) {
    for (let x = 0; x < ink.w; x++) if (ink.d[y * ink.w + x]) pts.push(x, y);
  }
  const n = pts.length / 2;
  if (n < 50) return { angle: 0, confidence: 0, coarse: 0 };

  const scoreAt = (deg) => {
    const rad = (deg * Math.PI) / 180;
    const ca = Math.cos(rad), sa = Math.sin(rad);
    const hist = new Float32Array(ink.h + ink.w);
    const off = ink.w;
    for (let i = 0; i < pts.length; i += 2) {
      const yr = Math.round(pts[i + 1] * ca - pts[i] * sa) + off;
      if (yr >= 0 && yr < hist.length) hist[yr]++;
    }
    let mean = 0;
    for (let i = 0; i < hist.length; i++) mean += hist[i];
    mean /= hist.length;
    let v = 0;
    for (let i = 0; i < hist.length; i++) { const t2 = hist[i] - mean; v += t2 * t2; }
    return v;
  };

  let coarse = 0, best = -1;
  for (let d = -maxDeg; d <= maxDeg + 1e-9; d += 0.5) {
    const v = scoreAt(d);
    if (v > best) { best = v; coarse = d; }
  }
  let fine = coarse, bestFine = -1;
  for (let d = coarse - 0.6; d <= coarse + 0.6 + 1e-9; d += 0.1) {
    const v = scoreAt(d);
    if (v > bestFine) { bestFine = v; fine = d; }
  }
  // 零假设置信度：修正角是否真的比「不修正」明显更好
  const v0 = scoreAt(0);
  const confidence = Math.max(0, Math.min(1, (bestFine - v0) / (bestFine + 1e-6)));
  return { angle: -fine, coarse: -coarse, confidence };
}

/* ------------------------------------------------------------------ */
/* 6. 频域：FFT / 滤波 / 反变换                                        */
/* ------------------------------------------------------------------ */

function cfft(re, im, inverse) {
  const n = re.length;
  // 位反转置换
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (sign * 2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cwr = 1, cwi = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cwr - im[i + k + len / 2] * cwi;
        const vi = re[i + k + len / 2] * cwi + im[i + k + len / 2] * cwr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const nwr = cwr * wr - cwi * wi;
        cwi = cwr * wi + cwi * wr;
        cwr = nwr;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

/**
 * 对 size×size 的灰度块做二维 FFT。
 * 返回 { size, re, im }（未移位的频谱）以及 { mag } 用于显示的对数幅度谱。
 */
export function fft2(gray, size = 256) {
  const src = resizeGrayTo(gray, size, size);
  const re = new Float64Array(size * size);
  const im = new Float64Array(size * size);
  for (let i = 0; i < size * size; i++) re[i] = src.d[i];
  // 行变换
  const rr = new Float64Array(size), ri = new Float64Array(size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) { rr[x] = re[y * size + x]; ri[x] = im[y * size + x]; }
    cfft(rr, ri, false);
    for (let x = 0; x < size; x++) { re[y * size + x] = rr[x]; im[y * size + x] = ri[x]; }
  }
  // 列变换
  for (let x = 0; x < size; x++) {
    for (let y = 0; y < size; y++) { rr[y] = re[y * size + x]; ri[y] = im[y * size + x]; }
    cfft(rr, ri, false);
    for (let y = 0; y < size; y++) { re[y * size + x] = rr[y]; im[y * size + x] = ri[y]; }
  }
  return { size, re, im };
}

/** 对数幅度谱，已移位（低频在中心），归一化到 0~255 */
export function spectrumImage(F) {
  const { size, re, im } = F;
  const d = new Float32Array(size * size);
  let mx = 1e-9;
  const half = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const v = Math.log(1 + Math.hypot(re[y * size + x], im[y * size + x]));
      d[y * size + x] = v;
      if (v > mx) mx = v;
    }
  }
  // 移位并归一化
  const out = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sy = (y + half) % size, sx = (x + half) % size;
      out[y * size + x] = (d[sy * size + sx] / mx) * 255;
    }
  }
  return { w: size, h: size, d: out };
}

/** 巴特沃斯低通（在未移位频谱上做，用环形距离，天然不用移位） */
export function lowpassFilter(F, cutoff = 0.25, order = 2) {
  const { size, re, im } = F;
  const outRe = Float64Array.from(re), outIm = Float64Array.from(im);
  const half = size / 2;
  const d0 = Math.max(1, cutoff * half);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dy = Math.min(y, size - y), dx = Math.min(x, size - x);
      const dist = Math.hypot(dx, dy);
      const h = 1 / (1 + Math.pow(dist / d0, 2 * order));
      const i = y * size + x;
      outRe[i] *= h; outIm[i] *= h;
    }
  }
  return { size, re: outRe, im: outIm };
}

/** 陷波（Notch）滤波：干掉一对周期性条纹对应的亮点 */
export function notchFilter(F, ux, uy, radius = 4) {
  const { size, re, im } = F;
  const outRe = Float64Array.from(re), outIm = Float64Array.from(im);
  const kill = (cx, cy) => {
    for (let y = -radius; y <= radius; y++) {
      for (let x = -radius; x <= radius; x++) {
        if (Math.hypot(x, y) > radius) continue;
        const yy = (cy + y + size) % size, xx = (cx + x + size) % size;
        const i = yy * size + xx;
        outRe[i] = 0; outIm[i] = 0;
      }
    }
  };
  kill(ux, uy);
  kill(size - ux, size - uy);
  return { size, re: outRe, im: outIm };
}

/** 反变换回 256×256 灰度图 */
export function ifft2(F) {
  const { size } = F;
  const re = Float64Array.from(F.re), im = Float64Array.from(F.im);
  const rr = new Float64Array(size), ri = new Float64Array(size);
  for (let x = 0; x < size; x++) {
    for (let y = 0; y < size; y++) { rr[y] = re[y * size + x]; ri[y] = im[y * size + x]; }
    cfft(rr, ri, true);
    for (let y = 0; y < size; y++) { re[y * size + x] = rr[y]; im[y * size + x] = ri[y]; }
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) { rr[x] = re[y * size + x]; ri[x] = im[y * size + x]; }
    cfft(rr, ri, true);
    for (let x = 0; x < size; x++) { re[y * size + x] = rr[x]; im[y * size + x] = ri[x]; }
  }
  const d = new Float32Array(size * size);
  for (let i = 0; i < d.length; i++) d[i] = clamp255(re[i]);
  return { w: size, h: size, d };
}

/** 频谱上最亮的 N 个「非中心」点 —— 自动找条纹对应的频率 */
export function topFrequencies(F, n = 3, minRadius = 6) {
  const { size, re, im } = F;
  const half = size / 2;
  const cand = [];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dy = Math.min(y, size - y), dx = Math.min(x, size - x);
      if (Math.hypot(dx, dy) < minRadius) continue; // 跳过直流与低频
      if (y > half) continue;                        // 只取一半（陷波成对消除）
      const m = Math.hypot(re[y * size + x], im[y * size + x]);
      cand.push({ x, y, mag: m });
    }
  }
  cand.sort((a, b) => b.mag - a.mag);
  return cand.slice(0, n);
}

/* ------------------------------------------------------------------ */
/* 7. 保险应用层：质检、号码行定位、脱敏                                */
/* ------------------------------------------------------------------ */

/** 直方图分位数（0~1），用来估计纸面亮度而忽略占比很小的墨迹 */
function histPercentile(hist, total, p) {
  let acc = 0;
  const need = total * p;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= need) return i;
  }
  return 255;
}

/**
 * 阴影面积占「有效单证面积」的比例：
 * 把有效区域分成 8×6 区块，每块用 85% 分位数代表该块纸面亮度（自动忽略占比很小的文字墨迹），
 * 再与整块有效区域的 90% 分位数（纸面基准亮度）比较；低于基准 82% 的区块记作阴影区块。
 * 面积按区块面积加权，分母就是有效单证区域面积——这样桌面/背景不会被误算成阴影。
 */
function estimateShadowArea(region) {
  const { w, h, d } = region;
  if (w < 8 || h < 8) return 0;
  const cols = 8, rows = 6;
  const allHist = new Int32Array(256);
  for (let i = 0; i < d.length; i++) allHist[Math.max(0, Math.min(255, Math.round(d[i])))]++;
  const globalPaper = histPercentile(allHist, d.length, 0.90);
  if (globalPaper <= 0) return 0;
  let shadowArea = 0, total = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x0 = Math.floor((c * w) / cols), x1 = Math.floor(((c + 1) * w) / cols);
      const y0 = Math.floor((r * h) / rows), y1 = Math.floor(((r + 1) * h) / rows);
      const hist = new Int32Array(256);
      let n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          hist[Math.max(0, Math.min(255, Math.round(d[y * w + x])))]++;
          n++;
        }
      }
      if (!n) continue;
      total += n;
      const paper = histPercentile(hist, n, 0.85);
      if (paper < globalPaper * 0.82) shadowArea += n;
    }
  }
  return total ? shadowArea / total : 0;
}

/** 投影曲线的变异系数平方：越大说明「行/列」间墨迹分布越不均匀（文本行的特征） */
function profileCv2(profile) {
  const n = profile.length;
  if (!n) return 0;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += profile[i];
  mean /= n;
  if (mean <= 0) return 0;
  let v = 0;
  for (let i = 0; i < n; i++) { const t = profile[i] - mean; v += t * t; }
  return (v / n) / (mean * mean);
}

/**
 * 处理成 800 长边后再算指标，保证不同分辨率照片之间可比。
 * 凭据（document）模式下所有质量指标都只在「有效单证区域」上统计：
 * 桌面、背景、叠在下面的底纸淡边不进入均值/对比度/清晰度/阴影/墨迹的分母，
 * 阴影面积同样以有效单证面积作为分母；损伤（damage）模式没有白纸边界，按整幅画面统计。
 */
export function qcMetrics(g, { mode = 'document' } = {}) {
  const s = resizeGray(g, 800);
  let docAreaRatio = 1;
  let docBox = null;
  let region = s;
  if (mode === 'document') {
    const doc = findDocumentBox(s);
    if (doc.found) {
      docAreaRatio = doc.areaRatio !== undefined ? doc.areaRatio : (doc.box.w * doc.box.h) / (s.w * s.h);
      const bx = Math.max(0, Math.min(s.w - 2, Math.floor(doc.box.x)));
      const by = Math.max(0, Math.min(s.h - 2, Math.floor(doc.box.y)));
      const ex = Math.max(bx + 1, Math.min(s.w, Math.round(doc.box.x + doc.box.w)));
      const ey = Math.max(by + 1, Math.min(s.h, Math.round(doc.box.y + doc.box.h)));
      const bw = ex - bx, bh = ey - by;
      if (bw * bh < s.w * s.h * 0.97 && bw > 20 && bh > 20) {
        region = cropGray(s, { x: bx, y: by, w: bw, h: bh });
        const scale = g.w / s.w;
        docBox = { x: bx * scale, y: by * scale, w: bw * scale, h: bh * scale };
      }
    }
  }

  const n = region.w * region.h;
  const d = region.d;
  let mean = 0, sq = 0, dark = 0, bright = 0;
  for (let i = 0; i < n; i++) {
    const v = d[i];
    mean += v; sq += v * v;
    if (v < 25) dark++;
    if (v > 245) bright++;
  }
  mean /= n;
  const std = Math.sqrt(Math.max(0, sq / n - mean * mean));
  const lap = laplacianMag(region);
  let lm = 0;
  for (let i = 0; i < lap.d.length; i++) lm += lap.d[i];
  lm /= n;
  let lv = 0;
  for (let i = 0; i < lap.d.length; i++) { const t = lap.d[i] - lm; lv += t * t; }
  lv /= n;

  const t = otsuThreshold(region);
  const ink = binarize(region, t);
  let inkCount = 0;
  for (let i = 0; i < ink.d.length; i++) inkCount += ink.d[i];

  // 文字方向粗判：正常横排文字的行投影起伏大（行间有空白），
  // 文字侧躺 90° 时行投影变平、列投影反而出现文本行间隔。只比较行/列投影
  // 的变异系数，开销只是一次 O(像素) 统计。
  const rowProf = rowProfile(ink);
  const colProf = new Float32Array(ink.w);
  for (let y = 0; y < ink.h; y++) {
    for (let x = 0; x < ink.w; x++) if (ink.d[y * ink.w + x]) colProf[x]++;
  }
  const rowCv2 = profileCv2(rowProf);
  const colCv2 = profileCv2(colProf);
  const sideways = inkCount > 0 && colCv2 > 0.12 && rowCv2 < colCv2 * 0.75;

  // 倾斜角要在整幅图上估计：裁到单证区域后，斜放的纸边/桌面内容被裁掉，
  // 侧躺单证的 8° 左右纸面倾斜会退化成一个假「0°」。
  const sk = estimateSkew(s);
  const shadowAreaRatio = estimateShadowArea(region);

  return {
    blurVar: lv,          // 拉普拉斯方差：越小越糊
    mean, std,
    sharpRatio: std > 0 ? lv / (std * std) : 0, // 归一化清晰度：blurVar / std²，避免文字密度影响
    darkRatio: dark / n,
    brightRatio: bright / n,
    inkRatio: inkCount / n,
    docAreaRatio,
    shadowAreaRatio,      // 阴影区块面积 / 有效单证区域面积
    otsu: t,
    skew: sk.angle,
    skewConfidence: sk.confidence,
    sideways,             // 文字疑似侧躺 90°（大角度旋转，投影法无法估角）
    width: g.w, height: g.h,
    docBox,
  };
}

/** 是否需要字迹/细节锐化：失焦阈值，或文字「轻度发软」时按归一化清晰度触发（仅凭据模式） */
export function needsTextSharpen(m, mode = 'document') {
  if (mode === 'damage') return m.blurVar < 45;
  if (m.blurVar < 75) return true;
  if ((m.inkRatio ?? 0) <= 0.02) return false;
  const ratio = m.sharpRatio ?? (m.std > 0 ? m.blurVar / (m.std * m.std) : 0);
  return ratio < 0.8 && m.blurVar < 2000;
}

/**
 * 把指标翻译成「理赔影像质量结论」。
 * 阈值是经验值，写在 README 里有说明；真实业务里应拿标注数据来调。
 *
 * mode 决定用哪一套标准——这是两种完全不同的拍摄对象：
 *   document 单证票据：看的是「文字笔画能不能读」，靠高频笔画能量，
 *     所以对模糊、倾斜、占幅、墨量都严格，因为歪一点、糊一点就影响 OCR。
 *   damage 设备/车损：看的是「损伤细节能不能看清」，材质本身纹理弱、
 *     画面常偏暗（地库、夜间），也没有白纸边界，所以：
 *     · 模糊阈值大幅放宽（45 而不是 75），只拦「真的对不上焦」的片子；
 *     · 不判倾斜、不判占幅、不判墨量、不要求对比度——这些指标在损伤照上无意义；
 *     · 只保留真正会影响定损判断的：失焦、过暗、反光遮挡。
 */
export function assessQuality(m, localIssueCount = 0, lightSpread = 0, { mode = 'document' } = {}) {
  const damage = mode === 'damage';
  const issues = [];
  let score = 100;

  const blurT = damage ? 45 : 75;
  const blurHard = damage ? 22 : 35;
  if (m.blurVar < blurT) {
    const sev = m.blurVar < blurHard ? '严重' : '一般';
    if (damage) score -= m.blurVar < blurHard ? 32 : 16;
    else score -= m.blurVar < blurHard ? 45 : 22;
    issues.push({
      code: 'BLUR',
      level: sev,
      text: damage
        ? `画面细节偏软（锐度 ${m.blurVar.toFixed(1)} < ${blurT}），损伤纹理可能看不清，建议重新对焦到损伤部位`
        : `图像清晰度偏低（${m.blurVar.toFixed(1)} < ${blurT}），文字笔画发虚，建议重新对焦`,
    });
  }

  // 文字侧躺 90°：投影方差法只会在 ±8° 内找角，大角度旋转必须先单独识别，
  // 否则会被当成「置信度低所以不处理」，高分放过。
  if (!damage && m.sideways) {
    score -= 20;
    issues.push({
      code: 'SIDEWAYS', level: '一般',
      text: '画面中的文字呈竖向（疑似拍摄时旋转了 90°），请把纸张摆正后重新拍摄，或先旋转照片再上传',
    });
  }

  // 倾斜角只有在估计「有把握」时才参与判定：文字被转 90°、或纸面几乎无文字时，
  // 投影方差法给出的角度只是噪声（置信度 < 0.08），不能据此扣分/纠偏。
  if (!damage && !m.sideways && Math.abs(m.skew) > 0.6 && (m.skewConfidence ?? 1) >= SKEW_CONF_MIN) {
    const sev = Math.abs(m.skew) > 4 ? '一般' : '轻微';
    score -= Math.abs(m.skew) > 4 ? 20 : Math.abs(m.skew) > 1.5 ? 10 : 4;
    issues.push({ code: 'SKEW', level: sev, text: `文档倾斜约 ${m.skew.toFixed(1)}°，未完全摆正` });
  }

  // 占幅分三档扣分：<85% 起就开始扣（桌面上留白也是拍摄缺陷），<65%、<45% 逐档加重
  if (!damage && m.docAreaRatio !== undefined && m.docAreaRatio < 0.85) {
    const pct = (m.docAreaRatio * 100).toFixed(0);
    const sev = m.docAreaRatio < 0.65 ? '一般' : '轻微';
    score -= m.docAreaRatio < 0.45 ? 20 : m.docAreaRatio < 0.65 ? 14 : 10;
    issues.push({ code: 'DOC_SMALL', level: sev, text: `票据占整张图片比例偏小（约 ${pct}%），四周含多余桌面背景` });
  }

  const darkT = damage ? 60 : 85;
  const brightT = damage ? 215 : 200;
  if (m.mean < darkT) {
    score -= damage ? 15 : 20;
    issues.push({
      code: 'DARK', level: '一般',
      text: damage
        ? `画面偏暗（均值 ${m.mean.toFixed(0)} < ${darkT}），地库/夜间建议开补光灯或用车灯补光后再拍`
        : `整体偏暗（均值 ${m.mean.toFixed(0)} < ${darkT}），建议调亮环境灯光`,
    });
  }
  if (m.mean > brightT) {
    score -= damage ? 12 : 20;
    issues.push({
      code: 'BRIGHT', level: '一般',
      text: damage
        ? `画面过曝（均值 ${m.mean.toFixed(0)} > ${brightT}），损伤细节可能被高光吃掉`
        : `整体过曝（均值 ${m.mean.toFixed(0)} > ${brightT}），浅色字迹可能丢失`,
    });
  }

  if (!damage && m.std < 35) { score -= 12; issues.push({ code: 'CONTRAST', level: '轻微', text: `对比度偏低（标准差 ${m.std.toFixed(0)} < 35），建议做对比度增强` }); }

  if (!damage && m.darkRatio > 0.08) { score -= 12; issues.push({ code: 'DARK_BG', level: '轻微', text: `存在较大暗部或桌面背景（占 ${(m.darkRatio * 100).toFixed(1)}%），建议将单证铺平居中` }); }

  const lightT = damage ? 55 : 38;
  const shadowArea = m.shadowAreaRatio ?? 0;
  let lightPenalty = 0;
  if (shadowArea > 0.30) lightPenalty = 8;
  else if (shadowArea > 0.15) lightPenalty = 6;
  else if (shadowArea > 0.05) lightPenalty = 3;
  if (lightSpread > lightT) lightPenalty = Math.max(lightPenalty, 8);
  if (lightPenalty > 0) {
    score -= lightPenalty;
    issues.push({
      code: 'UNEVEN_LIGHT', level: '轻微',
      text: damage
        ? `画面明暗不均（明暗差 ${lightSpread.toFixed(0)}），阴影处损伤可能看不清`
        : (shadowArea > 0.05
          ? `画面光照不均（明暗差 ${lightSpread.toFixed(0)}，阴影面积占有效单证 ${(shadowArea * 100).toFixed(1)}%），存在局部阴影`
          : `画面光照不均（明暗差 ${lightSpread.toFixed(0)}），存在局部阴影`),
    });
  }

  const glareT = damage ? 0.12 : 0.15;
  if (m.brightRatio > glareT) {
    score -= 10;
    issues.push({
      code: 'GLARE', level: '轻微',
      text: damage
        ? `存在反光/过曝区域（占 ${(m.brightRatio * 100).toFixed(1)}%），可能遮住划痕，建议换个角度避开反光`
        : `存在反光/过曝区域（占 ${(m.brightRatio * 100).toFixed(1)}%）`,
    });
  }

  if (!damage && m.inkRatio < 0.01) { score -= 15; issues.push({ code: 'EMPTY', level: '一般', text: '有效内容过少，可能未拍到单证主体' }); }

  if (localIssueCount > 0) {
    score -= Math.min(18, localIssueCount * 6);
    issues.push({
      code: 'LOCAL', level: '轻微',
      text: damage
        ? `检出 ${localIssueCount} 处细节偏软/偏暗/反光的区块（见图上虚线框）`
        : `检出 ${localIssueCount} 处局部异常区块（见图上虚线框标注）`,
    });
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const level = score >= 85 ? '合格' : score >= 65 ? '可用（需预处理）' : '不合格（建议重拍）';
  return { score, level, issues, mode };
}

/**
 * 号码行定位（启发式，不是 OCR）：
 * 先按行投影切出文本行，再在行内做连通域；身份证号/银行卡号/保单号这类
 * 「一串等宽的字符」表现为：连通域数量多、宽度/间距比较均匀。
 */
export function detectNumberLines(g, { maxLines = 3 } = {}) {
  const s = resizeGray(g, 1400);
  const t = otsuThreshold(s);
  const ink = binarize(s, t);
  const lines = textLines(ink, Math.max(3, Math.round(s.w * 0.004)));
  const cands = [];
  for (const line of lines) {
    if (line.h < 5 || line.h > Math.max(36, s.h * 0.10)) continue;
    const band = { w: s.w, h: line.h, d: new Uint8Array(s.w * line.h) };
    for (let y = 0; y < line.h; y++) {
      for (let x = 0; x < s.w; x++) band.d[y * s.w + x] = ink.d[(line.y0 + y) * s.w + x];
    }
    const { comps } = connectedComponents(band, 3);
    const glyphs = comps
      .filter((c) => c.h >= line.h * 0.3 && c.h <= line.h * 1.05 && c.w <= line.h * 1.8 && c.area >= 5)
      .sort((a, b) => a.x - b.x);
    if (glyphs.length < 6) continue;

    const medOf = (arr) => { const v = arr.slice().sort((a, b) => a - b); return v[v.length >> 1] || 1; };
    let medW = medOf(glyphs.map((c) => c.w));

    // 在一行里找「最长的一段等宽字符」—— 号码串的特征是字宽接近、字距均匀
    let bestRun = [], run = [glyphs[0]];
    for (let i = 1; i < glyphs.length; i++) {
      const prev = run[run.length - 1], cur = glyphs[i];
      const gap = cur.x - (prev.x + prev.w);
      const sameSize = cur.w >= medW * 0.5 && cur.w <= medW * 1.8;
      if (gap <= medW * 1.25 && sameSize) run.push(cur);
      else { if (run.length > bestRun.length) bestRun = run; run = [cur]; }
    }
    if (run.length > bestRun.length) bestRun = run;
    if (bestRun.length < 6) continue;

    const ws = bestRun.map((c) => c.w);
    medW = medOf(ws);
    let dev = 0;
    for (const wv of ws) dev += Math.abs(wv - medW) / medW;
    const cv = dev / ws.length;
    if (cv > 0.55) continue;              // 宽窄差异太大，更像正文而不是号码串

    const x0 = bestRun[0].x, x1 = bestRun[bestRun.length - 1].x + bestRun[bestRun.length - 1].w;
    const pad = Math.round(line.h * 0.25);
    cands.push({
      x: Math.max(0, x0 - pad), y: line.y0, w: x1 - x0 + pad * 2, h: line.h,
      glyphs: bestRun.length, widthCV: cv,
      confidence: Math.max(0, Math.min(1, (bestRun.length / 22) * (1 - cv))),
      scale: g.w / s.w,
    });
  }
  cands.sort((a, b) => b.confidence - a.confidence);
  return cands.slice(0, maxLines).map((c) => ({
    x: Math.round(c.x * c.scale),
    y: Math.round(c.y * c.scale),
    w: Math.round(c.w * c.scale),
    h: Math.round(c.h * c.scale),
    confidence: c.confidence,
    glyphs: c.glyphs,
  }));
}

/** 马赛克 / 涂黑：脱敏用（理赔材料里的身份证号、银行卡号不能原样外传） */
export function redactRects(g, rects, mode = 'block', block = 14) {
  const out = cloneGray(g);
  for (const r of rects) {
    const x0 = Math.max(0, Math.round(r.x)), y0 = Math.max(0, Math.round(r.y));
    const x1 = Math.min(g.w, Math.round(r.x + r.w)), y1 = Math.min(g.h, Math.round(r.y + r.h));
    if (mode === 'block') {
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) out.d[y * g.w + x] = 32;
    } else {
      for (let by = y0; by < y1; by += block) {
        for (let bx = x0; bx < x1; bx += block) {
          let s = 0, n = 0;
          for (let y = by; y < Math.min(y1, by + block); y++)
            for (let x = bx; x < Math.min(x1, bx + block); x++) { s += out.d[y * g.w + x]; n++; }
          const v = n ? s / n : 128;
          for (let y = by; y < Math.min(y1, by + block); y++)
            for (let x = bx; x < Math.min(x1, bx + block); x++) out.d[y * g.w + x] = v;
        }
      }
    }
  }
  return out;
}

/**
 * 估计椒盐（脉冲）噪声比例：
 * 抽样检查像素是否同时「显著高于或低于」上下左右 4 邻域，避免对干净文本图误做中值滤波导致笔画变糊。
 */
export function estimateImpulseNoise(g, diffThresh = 42) {
  const { w, h, d } = g;
  if (w < 4 || h < 4) return { ratio: 0 };
  const step = w * h > 300000 ? 2 : 1;
  let total = 0;
  let noisy = 0;
  for (let y = 1; y < h - 1; y += step) {
    for (let x = 1; x < w - 1; x += step) {
      const i = y * w + x;
      const v = d[i];
      const a = d[i - 1], b = d[i + 1], c = d[i - w], e = d[i + w];
      const mn = Math.min(a, b, c, e);
      const mx = Math.max(a, b, c, e);
      if ((v - mx > diffThresh) || (mn - v > diffThresh)) noisy++;
      total++;
    }
  }
  return { ratio: total ? noisy / total : 0 };
}
/**
 * 叠纸边缘裁剪：当主单证旁垫着另一张白纸（例如左侧露出底纸）时，
 * Otsu 亮区会把两张纸合并成一个大亮区。这里用「列/行方向的阶跃一致性」找贯穿纸高的
 * 纸边接缝（纯灰度剖面，不跑 Canny/Hough，毫秒级）：外侧窄条几乎没有正文墨迹、
 * 且与内侧有一档明暗差时，沿接缝裁掉底纸。纸被画框裁断（贴到画面边缘）时不做裁剪。
 */
function trimOverlappingPaperSeams(s, box, t) {
  const { w, h, d } = s;
  let { x: bx, y: by, w: bw, h: bh } = box;
  const regionStats = (x0, y0, x1, y1) => {
    let ink = 0, sum = 0, sum2 = 0, cnt = 0;
    for (let y = Math.max(0, y0); y < Math.min(h, y1); y += 2) {
      for (let x = Math.max(0, x0); x < Math.min(w, x1); x += 2) {
        const v = d[y * w + x];
        sum += v;
        sum2 += v * v;
        if (v <= t) ink++;
        cnt++;
      }
    }
    const mean = cnt ? sum / cnt : 255;
    const std = cnt ? Math.sqrt(Math.max(0, sum2 / cnt - mean * mean)) : 0;
    return { inkRatio: cnt ? ink / cnt : 0, mean, std };
  };

  // 列阶跃：x 处右侧 3px 与左侧 3px 的平均灰度差，以及 |差| > 4 的像素行占比
  const colStep = (x, ya, yb) => {
    let sum = 0, sup = 0, n = 0;
    for (let y = ya; y <= yb; y++) {
      let l = 0, r = 0;
      for (let k = 1; k <= 3; k++) { l += d[y * w + x - k]; r += d[y * w + x + k]; }
      const df = (r - l) / 3;
      sum += df;
      if (Math.abs(df) > 4) sup++;
      n++;
    }
    return { diff: n ? sum / n : 0, support: n ? sup / n : 0 };
  };
  // 行阶跃：y 处下侧 3px 与上侧 3px 的平均灰度差
  const rowStep = (y, xa, xb) => {
    let sum = 0, sup = 0, n = 0;
    for (let x = xa; x <= xb; x++) {
      let u = 0, dn = 0;
      for (let k = 1; k <= 3; k++) { u += d[(y - k) * w + x]; dn += d[(y + k) * w + x]; }
      const df = (dn - u) / 3;
      sum += df;
      if (Math.abs(df) > 4) sup++;
      n++;
    }
    return { diff: n ? sum / n : 0, support: n ? sup / n : 0 };
  };

  // 1) 垂直纸边接缝（拆掉左/右侧露出的底纸）：内侧（纸面）比外侧亮一档
  let bestLeft = bx;
  let bestRight = bx + bw;
  for (let x = Math.ceil(bx + bw * 0.04); x <= Math.floor(bx + bw * 0.42); x++) {
    const st = colStep(x, by, by + bh - 1);
    if (st.support < 0.55 || st.diff < 8) continue;
    const outer = regionStats(bx, by, x - 2, by + bh);
    const inner = regionStats(x + 3, by, bx + bw, by + bh);
    if (outer.inkRatio < 0.03 || outer.mean < inner.mean - 18) bestLeft = Math.max(bestLeft, x);
  }
  for (let x = Math.floor(bx + bw * 0.96); x >= Math.ceil(bx + bw * 0.62); x--) {
    const st = colStep(x, by, by + bh - 1);
    if (st.support < 0.55 || st.diff > -8) continue;
    const outer = regionStats(x + 3, by, bx + bw, by + bh);
    const inner = regionStats(bx, by, x - 2, by + bh);
    if (outer.inkRatio < 0.03 || outer.mean < inner.mean - 18) bestRight = Math.min(bestRight, x);
  }
  if (bestRight - bestLeft >= bw * 0.45) {
    bx = bestLeft;
    bw = bestRight - bestLeft;
  }

  // 2) 水平纸边接缝：外侧窄条完全没有正文、且明显更暗才裁，
  //    避免把单证内部表格横线或光照阴影边界当成底边截掉注脚
  let bestTop = by;
  let bestBottom = by + bh;
  for (let y = Math.ceil(by + bh * 0.04); y <= Math.floor(by + bh * 0.30); y++) {
    const st = rowStep(y, bx, bx + bw - 1);
    if (st.support < 0.55 || st.diff < 8) continue;
    const outer = regionStats(bx, by, bx + bw, y - 8);
    const inner = regionStats(bx, y + 3, bx + bw, by + bh);
    if (outer.inkRatio < 0.02 && outer.mean < inner.mean - 12) bestTop = Math.max(bestTop, y);
  }
  for (let y = Math.floor(by + bh * 0.96); y >= Math.ceil(by + bh * 0.45); y--) {
    const st = rowStep(y, bx, bx + bw - 1);
    if (st.support < 0.55 || st.diff > -8) continue;
    const outer = regionStats(bx, y + 8, bx + bw, by + bh);
    const inner = regionStats(bx, by, bx + bw, y - 2);
    const flatPaper = outer.inkRatio < 0.02 && outer.std < 5;
    if (flatPaper || (outer.inkRatio < 0.02 && outer.mean < inner.mean - 12)) bestBottom = Math.min(bestBottom, y);
  }
  if (bestBottom - bestTop >= bh * 0.45) {
    by = bestTop;
    bh = bestBottom - bestTop;
  }

  return { x: bx, y: by, w: bw, h: bh };
}

/**
 * 空间主体定位：先用 Otsu 亮区 + 行/列投影裁出亮纸包围盒；
 * 若这个包围盒占满大部分画面（多张纸叠在一起、或框住了多张纸的并集），
 * 先用投影/连通域定位亮纸区，再用灰度剖面接缝裁掉旁侧垫纸；
 * 若纸铺满取景框（四边都没有成片深色桌面），则不做定位，占幅比记 100%。
 */
export function findDocumentBox(g) {
  const s = resizeGray(g, 400);
  const t = otsuThreshold(s);
  const bright = new Uint8Array(s.w * s.h);
  for (let i = 0; i < bright.length; i++) bright[i] = s.d[i] > t ? 1 : 0;

  // 画面四边都看不到成片深色桌面（纸铺满取景框）时，不再找纸边：
  // 否则纸内的表格线/印刷边框会被当成纸边，占幅比反而被低估。
  const band = Math.max(2, Math.round(Math.min(s.w, s.h) * 0.05));
  const sideDarkRatio = (x0, y0, x1, y1) => {
    let dark = 0, cnt = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        if (s.d[y * s.w + x] < 85) dark++;
        cnt++;
      }
    }
    return cnt ? dark / cnt : 0;
  };
  const fillsFrame =
    sideDarkRatio(0, 0, band, s.h) < 0.4 &&
    sideDarkRatio(s.w - band, 0, s.w, s.h) < 0.4 &&
    sideDarkRatio(0, 0, s.w, band) < 0.4 &&
    sideDarkRatio(0, s.h - band, s.w, s.h) < 0.4;
  if (fillsFrame) return { found: false, box: { x: 0, y: 0, w: g.w, h: g.h } };

  // 先按行/列亮像素占比裁掉四边深色桌面区域（占比 < 55% 视为桌面背景）
  let x0 = 0, x1 = s.w - 1, y0 = 0, y1 = s.h - 1;
  const colRatio = (x) => {
    let c = 0;
    for (let y = 0; y < s.h; y++) c += bright[y * s.w + x];
    return c / s.h;
  };
  const rowRatio = (y) => {
    let c = 0;
    for (let x = 0; x < s.w; x++) c += bright[y * s.w + x];
    return c / s.w;
  };
  while (x0 < x1 && colRatio(x0) < 0.55) x0++;
  while (x1 > x0 && colRatio(x1) < 0.55) x1--;
  while (y0 < y1 && rowRatio(y0) < 0.55) y0++;
  while (y1 > y0 && rowRatio(y1) < 0.55) y1--;

  let bx = x0, by = y0, bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  // 若四边裁边幅度很小，再尝试用最大亮纸连通域定位
  if (bw * bh > s.w * s.h * 0.92) {
    const { comps } = connectedComponents({ w: s.w, h: s.h, d: bright }, Math.round(s.w * s.h * 0.08));
    if (comps.length) {
      const top = comps[0];
      const areaRatio = top.area / (s.w * s.h);
      if (areaRatio >= 0.15 && areaRatio <= 0.96) {
        bx = top.x; by = top.y; bw = top.w; bh = top.h;
      }
    }
  }

  // 用纸边接缝线拆掉左右/上下露出的垫纸
  const trimmed = trimOverlappingPaperSeams(s, { x: bx, y: by, w: bw, h: bh }, t);
  bx = trimmed.x; by = trimmed.y; bw = trimmed.w; bh = trimmed.h;

  const areaRatio = (bw * bh) / (s.w * s.h);
  const found = areaRatio >= 0.15 && areaRatio <= 0.97;
  const scale = g.w / s.w;

  if (!found) {
    return { found: false, box: { x: 0, y: 0, w: g.w, h: g.h } };
  }
  return {
    found: true,
    areaRatio,
    box: {
      x: Math.max(0, Math.round(bx * scale)),
      y: Math.max(0, Math.round(by * scale)),
      w: Math.min(g.w, Math.round(bw * scale)),
      h: Math.min(g.h, Math.round(bh * scale)),
    },
  };
}

/**
 * 空间居中变换：裁剪出主单证区域，并依据主体与墨迹中心将其居中放置到白底标准画布中央。
 */
export function centerDocument(g, pad = 20, { force = false } = {}) {
  const { found, box } = findDocumentBox(g);
  const cropped = found ? cropGray(g, box) : cloneGray(g);

  // 计算墨迹中心（用于把内容偏一侧的单证真正平移到画布中央）
  const th = otsuThreshold(cropped);
  const ink = binarize(cropped, th);
  const inkBox = contentBox(ink, 0);
  const inkCx = inkBox.x + inkBox.w / 2;
  const inkCy = inkBox.y + inkBox.h / 2;
  const dx = cropped.w / 2 - inkCx;
  const dy = cropped.h / 2 - inkCy;
  const inkOffset = Math.hypot(dx, dy) / Math.max(cropped.w, cropped.h);

  // 几何信息：供上层（例如保留彩色的 demo 输出）按同一套裁剪/补边参数变换彩色图
  const srcX0 = found ? Math.max(0, Math.round(box.x)) : 0;
  const srcY0 = found ? Math.max(0, Math.round(box.y)) : 0;
  const srcX1 = found ? Math.min(g.w, Math.round(box.x + box.w)) : g.w;
  const srcY1 = found ? Math.min(g.h, Math.round(box.y + box.h)) : g.h;
  const baseGeom = {
    x0: srcX0, y0: srcY0, cw: Math.max(1, srcX1 - srcX0), ch: Math.max(1, srcY1 - srcY0),
    padL: 0, padT: 0, nw: g.w, nh: g.h,
  };

  if (!found) {
    // 没定位到可靠单证区域时不做任何裁切/平移，保留原构图（避免误裁非单证照片）
    return { img: cloneGray(g), shifted: false, box, geom: baseGeom };
  }

  // 只有单证占到画面 65% 以上时才做「白底居中」：主体太小（书、箱子、桌面杂物等）
  // 裁切后四周全是白底，反而会让主体显得又白又小。
  // force=true 用于纠偏前已确认单证占幅达标、但旋转后白角让重新定位的面积掉到 65% 以下
  // 的情况：仍按白底居中裁切，保留用户喜欢的白底效果。
  if (!force && (box.w * box.h) / (g.w * g.h) < 0.65) {
    // 不裁切时图像保持整幅，几何参数也必须是整幅；否则彩色层按单证框裁切、
    // 灰度层保持整幅，合成时会出现轻微重影。
    return {
      img: cloneGray(g),
      shifted: false,
      box,
      geom: { x0: 0, y0: 0, cw: g.w, ch: g.h, padL: 0, padT: 0, nw: g.w, nh: g.h },
    };
  }

  // 画布始终保持原图尺寸：此前按墨迹偏移扩张画布（padL/R 最多 +2×offset），
  // 会把画布撑大、主体在画面里显得「缩小」；改为在原画布内平移裁切块。
  const nw = g.w;
  const nh = g.h;
  const padL = Math.max(0, Math.min(nw - cropped.w, Math.round((nw - cropped.w) / 2 + dx)));
  const padT = Math.max(0, Math.min(nh - cropped.h, Math.round((nh - cropped.h) / 2 + dy)));
  const d = new Float32Array(nw * nh);
  d.fill(255);
  for (let y = 0; y < cropped.h; y++) {
    for (let x = 0; x < cropped.w; x++) {
      const ty = y + padT, tx = x + padL;
      if (ty >= 0 && ty < nh && tx >= 0 && tx < nw) d[ty * nw + tx] = cropped.d[y * cropped.w + x];
    }
  }
  return {
    img: { w: nw, h: nh, d },
    shifted: true,
    box,
    geom: { x0: srcX0, y0: srcY0, cw: Math.max(1, srcX1 - srcX0), ch: Math.max(1, srcY1 - srcY0), padL, padT, nw, nh },
  };
}

function regionName(r, c, rows, cols) {
  const v = r === 0 ? '上' : r === rows - 1 ? '下' : '中';
  const h = c === 0 ? '左' : c === cols - 1 ? '右' : '中';
  if (v === '中' && h === '中') return '中央';
  if (v === '中') return `${h}侧`;
  if (h === '中') return `中${v}`;
  return `${h}${v}`;
}

/**
 * 局部空间网格质检（创新反馈）：
 * 将图像划分为 cols×rows 网格，分别评估每个区块的清晰度、光照与反光，
 * 避免空白纸面误报模糊，并输出可直接在图上圈出的问题框与改进建议。
 */
export function analyzeLocalQuality(g, cols = 4, rows = 3, { mode = 'document' } = {}) {
  const damage = mode === 'damage';
  const s = resizeGray(g, 800);
  const scale = g.w / s.w;
  const lap = laplacianMag(s);
  // 凭据模式把 4×3 网格也铺在「有效单证区域」上（而不是整幅含桌面的画面），
  // 这样局部异常计数、明暗差都只反映单证本身；损伤照没有纸边，仍按整幅图分块。
  let gx = 0, gy = 0, gw = s.w, gh = s.h;
  if (!damage) {
    const doc = findDocumentBox(s);
    if (doc.found) {
      const bx = Math.max(0, Math.min(s.w - 2, Math.floor(doc.box.x)));
      const by = Math.max(0, Math.min(s.h - 2, Math.floor(doc.box.y)));
      const ex = Math.max(bx + 1, Math.min(s.w, Math.round(doc.box.x + doc.box.w)));
      const ey = Math.max(by + 1, Math.min(s.h, Math.round(doc.box.y + doc.box.h)));
      if (ex - bx > 20 && ey - by > 20) { gx = bx; gy = by; gw = ex - bx; gh = ey - by; }
    }
  }
  const cw = Math.floor(gw / cols);
  const ch = Math.floor(gh / rows);
  const cells = [];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x0 = gx + c * cw;
      const y0 = gy + r * ch;
      const x1 = c === cols - 1 ? gx + gw : x0 + cw;
      const y1 = r === rows - 1 ? gy + gh : y0 + ch;
      const n = (x1 - x0) * (y1 - y0);
      if (n <= 0) continue;

      let sum = 0, sq = 0, lSum = 0, lSq = 0, dark = 0, bright = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const idx = y * s.w + x;
          const v = s.d[idx];
          const lv = lap.d[idx];
          sum += v; sq += v * v;
          lSum += lv; lSq += lv * lv;
          if (v < 55) dark++;
          if (v > 244) bright++;
        }
      }
      const mean = sum / n;
      const std = Math.sqrt(Math.max(0, sq / n - mean * mean));
      const lMean = lSum / n;
      const blurVar = Math.max(0, lSq / n - lMean * lMean);
      cells.push({
        r, c, name: regionName(r, c, rows, cols),
        x: Math.round(x0 * scale), y: Math.round(y0 * scale),
        w: Math.round((x1 - x0) * scale), h: Math.round((y1 - y0) * scale),
        mean, std, blurVar,
        darkRatio: dark / n,
        brightRatio: bright / n,
      });
    }
  }

  // 损伤照的「清晰」是相对的：车漆、金属这类材质本身几乎没有高频纹理，
  // 用单证的绝对阈值会把整张图都判成模糊。这里取「有纹理区块的中位数」作基准，
  // 只有明显比同伴更软的区块才算对焦问题。
  let blurRef = 0;
  if (damage) {
    const tex = cells.filter((c) => c.std >= 8).map((c) => c.blurVar).sort((a, b) => a - b);
    blurRef = tex.length ? tex[Math.floor(tex.length / 2)] : 0;
  }

  const issueRegions = [];
  for (const cell of cells) {
    const { name, mean, std, blurVar, darkRatio, brightRatio } = cell;
    const box = { x: cell.x, y: cell.y, w: cell.w, h: cell.h, name };

    if (damage) {
      const limit = Math.max(2, blurRef * 0.55);
      // blurRef 太小说明整张图本来就没多少高频纹理（光滑车漆、纯色金属），
      // 这时候「局部糊」无从谈起，交给全局锐度阈值判断，不要乱圈框
      if (blurRef > 8 && std >= 8 && blurVar < limit) {
        issueRegions.push({ ...box, type: 'BLUR', label: `${name}偏软 (${blurVar.toFixed(0)})` });
      } else if (brightRatio > 0.30 && std < 45) {
        issueRegions.push({ ...box, type: 'GLARE', label: `${name}反光` });
      } else if (mean < 70 || darkRatio > 0.5) {
        issueRegions.push({ ...box, type: 'DARK', label: `${name}偏暗` });
      }
    } else {
      // 仅对包含文字/纹理的区域判模糊（std >= 12），避免空白纸张误报
      if (std >= 12 && blurVar < 52) {
        issueRegions.push({ ...box, type: 'BLUR', label: `${name}模糊 (${blurVar.toFixed(0)})` });
      } else if (mean < 95 || darkRatio > 0.35) {
        issueRegions.push({ ...box, type: 'DARK', label: `${name}偏暗` });
      } else if (brightRatio > 0.38 && std < 35) {
        issueRegions.push({ ...box, type: 'GLARE', label: `${name}过曝反光` });
      }
    }
  }

  let minMean = 255, maxMean = 0;
  for (const c of cells) {
    if (c.mean < minMean) minMean = c.mean;
    if (c.mean > maxMean) maxMean = c.mean;
  }
  return { cells, issueRegions, lightSpread: maxMean - minMean, blurRef };
}

/** 灰度中值滤波（窗口 2r+1），用来从纸面光照估计里压掉细小的文字笔画 */
function medianFilterGray(g, r) {
  const { w, h, d } = g;
  const o = new Float32Array(w * h);
  const win = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      win.length = 0;
      const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
      const x0 = Math.max(0, x - r), x1 = Math.min(w - 1, x + r);
      for (let yy = y0; yy <= y1; yy++) for (let xx = x0; xx <= x1; xx++) win.push(d[yy * w + xx]);
      win.sort((a, b) => a - b);
      o[y * w + x] = win[win.length >> 1];
    }
  }
  return { w, h, d: o };
}

/**
 * 阴影弱化 / 光照校正：
 * 在降采样图上先做中值滤波（压掉细小文字笔画、保留阴影边缘），再用轻量高斯
 * 平滑得到光照背景 B，按 I/B*232 除法校正拉平阴影，最后按 strength(0~1) 与原图
 * 融合（默认 1.0，阴影基本完全去除）。中值核刻意取小，才能跟上手机/手部投下的
 * 大块软阴影边界；核过大或取最大值会把阴影边缘外的亮纸面混进背景，留下残影。
 */
export function softShadowRemove(g, strength = 1, { radius = 3, bgSigma = 4 } = {}) {
  const small = resizeGray(g, 220);
  const bgSmall = gaussianBlur(medianFilterGray(small, radius), bgSigma);
  const bg = resizeGrayTo(bgSmall, g.w, g.h);
  const d = new Float32Array(g.w * g.h);
  const a = Math.max(0, Math.min(1, strength));
  for (let i = 0; i < d.length; i++) {
    const b = Math.max(30, bg.d[i]);
    const lit = clamp255((g.d[i] / b) * 232);
    d[i] = clamp255((1 - a) * g.d[i] + a * lit);
  }
  return { w: g.w, h: g.h, d };
}

/** 根据全局指标与局部问题区块，生成可执行的拍摄改进建议（按 单证/损伤 给不同话术） */
export function buildActionableFeedback(metrics, localQC, opts = {}) {
  const { centered = false, mode = 'document', stripe = null, noiseRatio = 0, shadowSkipped = false } = opts;
  const damage = mode === 'damage';
  const issueRegions = localQC?.issueRegions ?? [];
  const tips = [];
  const blurRegs = issueRegions.filter((r) => r.type === 'BLUR');
  const darkRegs = issueRegions.filter((r) => r.type === 'DARK');
  const glareRegs = issueRegions.filter((r) => r.type === 'GLARE');
  const blurT = damage ? 45 : 75;
  const darkT = damage ? 60 : 85;
  const brightT = damage ? 215 : 200;
  const glareT = damage ? 0.12 : 0.15;
  const spreadT = damage ? 55 : 38;

  // 1. 构图占比：只对单证有意义（损伤照保留现场环境）
  if (!damage && metrics.docAreaRatio !== undefined && metrics.docAreaRatio < 0.85) {
    tips.push({
      kind: 'warn',
      text: `【构图占比】票据仅占整张画面的 ${(metrics.docAreaRatio * 100).toFixed(0)}%，四周有较多桌面背景，建议靠近单证拍摄，让票据尽量铺满取景框。`,
    });
  }

  // 2. 拍摄方向：文字侧躺或画面几乎无字时，倾斜估计置信度很低，不应自作主张纠偏
  if (!damage && metrics.sideways) {
    tips.push({
      kind: 'warn',
      text: '【拍摄方向】画面中的文字呈竖向，疑似拍照时旋转了 90°；系统未自动旋转（横竖方向不易判断），请把纸张摆正后重拍，或先旋转照片再上传。',
    });
  } else if (!damage && (metrics.skewConfidence ?? 1) < SKEW_CONF_MIN && Math.abs(metrics.skew) > 0.6) {
    tips.push({
      kind: 'info',
      text: `【拍摄方向】倾斜估计置信度仅 ${(metrics.skewConfidence ?? 0).toFixed(2)}，文字可能是竖着拍（侧躺）的或画面几乎没有文字，系统未做自动纠偏。建议把手机竖屏正对单证、让文字横向后再拍，或先在相册里把照片转正 90° 再上传。`,
    });
  }

  // 3. 清晰度：局部/整体失焦
  if (blurRegs.length) {
    const names = [...new Set(blurRegs.map((r) => r.name))].slice(0, 3).join('、');
    tips.push({
      kind: 'warn',
      text: damage
        ? `【局部对焦】「${names}」区域的细节比周围更软，可能有划痕/凹陷没拍清楚，建议点击屏幕对准损处重新对焦。`
        : `【局部对焦】图中「${names}」区域文字发虚，建议点击屏幕对准该区域重新对焦，保持手机稳定后再拍。`,
    });
  } else if (metrics.blurVar < blurT) {
    tips.push({
      kind: 'warn',
      text: damage
        ? '【对焦建议】整张照片锐度偏低，损伤纹理可能看不清，建议重新对准损伤部位对焦（必要时擦一下镜头）后再拍。'
        : '【全局失焦】整张照片清晰度未达高标准，建议稍微拉远手机或等待自动对焦完成后重拍。',
    });
  }

  // 4. 光照/阴影
  const shadowArea = metrics.shadowAreaRatio ?? 0;
  const shadowPresent = !damage && shadowArea > 0.05;
  if (metrics.mean < darkT || darkRegs.length >= 2 || (localQC?.lightSpread || 0) > spreadT || shadowPresent) {
    const names = [...new Set(darkRegs.map((r) => r.name))].slice(0, 3).join('、');
    const shadowNote = shadowPresent ? `（阴影面积约占有效单证 ${(shadowArea * 100).toFixed(1)}%）` : '';
    tips.push({
      kind: 'warn',
      text: damage
        ? `【补光建议】${names ? `「${names}」区域` : '画面'}偏暗，地库/夜间拍摄易丢失凹陷细节，建议开补光灯或用车灯照亮后再拍。`
        : `【补光建议】${names ? `「${names}」区域` : '画面'}存在阴影或光线偏暗${shadowNote}，建议调亮环境灯光，或避开手机/手部投下的阴影（系统已温和弱化阴影）。`,
    });
  }

  // 5. 过曝/反光
  if (metrics.mean > brightT || metrics.brightRatio > glareT || glareRegs.length) {
    const names = [...new Set(glareRegs.map((r) => r.name))].slice(0, 3).join('、');
    tips.push({
      kind: 'warn',
      text: damage
        ? `【避反光】${names ? `「${names}」区域` : '局部'}有反光/过曝，车漆高光会盖住划痕，建议换个角度让光线斜着入射，避免正对光源。`
        : `【避光建议】${names ? `「${names}」区域` : '局部'}存在反光或过曝，建议调暗台灯或微调手机拍摄角度避开镜面反光。`,
    });
  }

  // 6. 对比度偏低（灰蒙蒙）
  const contrastT = damage ? 20 : 35;
  if (metrics.std !== undefined && metrics.std < contrastT) {
    tips.push({
      kind: 'info',
      text: damage
        ? `【对比度】画面灰度标准差 ${metrics.std.toFixed(1)} 偏低，车漆/金属的明暗层次偏平，建议用侧光或补光灯增加明暗对比后再拍。`
        : `【对比度】画面整体偏灰（标准差 ${metrics.std.toFixed(1)} < ${contrastT}），建议用均匀自然光、避免镜头直对顶灯；系统已自动做线性拉伸增强。`,
    });
  }

  // 7. 周期条纹/摩尔纹（拍屏、网格介质）
  if (!damage && stripe && stripe.score >= 8) {
    tips.push({
      kind: 'warn',
      text: `【拍屏条纹】检出周期性竖条纹（峰值/均值 ${stripe.score.toFixed(1)} ≥ 8，周期约 ${stripe.period.toFixed(1)} px），多因对着屏幕/带网格介质拍摄产生摩尔纹；建议直接拍纸质原件，或稍微改变拍摄距离/角度避开屏幕像素网格。可在中间过程「频域去条纹」查看陷波滤波效果。`,
    });
  }

  // 8. 椒盐噪点
  if (noiseRatio > 0.008) {
    tips.push({
      kind: 'info',
      text: `【画面噪点】检出约 ${(noiseRatio * 100).toFixed(1)}% 的脉冲噪点，常见于暗光高感光度或镜头有灰尘；系统已用中值滤波去除，建议补光并擦净镜头后再拍。`,
    });
  }

  // 9. 有效内容过少
  if (!damage && metrics.inkRatio !== undefined && metrics.inkRatio < 0.01) {
    tips.push({
      kind: 'info',
      text: `【有效内容过少】画面墨迹仅占 ${(metrics.inkRatio * 100).toFixed(2)}%，可能拍到了空白面/背面、距离太远或光线过暗；建议确认单证正面，并靠近到文字清晰可读。`,
    });
  }

  // 10. 分辨率偏低
  const longSide = Math.max(metrics.width || 0, metrics.height || 0);
  if (longSide && longSide < 1000) {
    tips.push({
      kind: 'info',
      text: `【分辨率偏低】图像仅 ${metrics.width}×${metrics.height}，小字、印章或划痕细节可能不足；建议使用相机原图（不要用被聊天软件压缩过的图），或靠近一点拍摄。`,
    });
  }

  // 11. 阴影弱化被跳过（画面里有大面积深色物体，自动校正会过曝）
  if (!damage && shadowSkipped) {
    tips.push({
      kind: 'info',
      text: '【阴影未自动校正】这次自动去阴影会让大面积暗部过曝（画面里有深色物体或单证没铺满），已保留原始影调；建议把单证放在浅色、平坦、无遮挡的表面上拍摄。',
    });
  }

  // 12. 已做的几何校正
  if (!damage && ((Math.abs(metrics.skew) > 1.2 && (metrics.skewConfidence ?? 1) >= SKEW_CONF_MIN) || centered)) {
    tips.push({
      kind: 'info',
      text: `【空间校正】检测到单证倾斜 ${metrics.skew.toFixed(1)}°${centered ? '且偏离中心' : ''}，系统已通过空间变换为您自动转正并居中；下次拍摄时把手机与纸面保持平行可减少纠偏造成的边缘损失。`,
    });
  }

  // 13. 损伤照的补拍建议
  if (damage && tips.length) {
    tips.push({
      kind: 'info',
      text: '【补拍建议】先靠近到 20–40 cm 拍一张损伤特写，再退后拍一张包含周边车体/设备的整体照，两张一起存档更方便核对受损部位与范围。',
    });
  }

  if (!tips.length) {
    tips.push({
      kind: 'ok',
      text: damage
        ? '【拍摄良好】对焦、光照与反光控制都合格，损伤部位细节清晰，可直接入档。'
        : '【拍摄良好】当前光照均匀、占幅充足且文字清晰端正，无需调整即可直接入档。',
    });
    tips.push({
      kind: 'info',
      text: damage
        ? '【存图提示】建议同时保留带环境信息的整体照；上传前确认没有被聊天软件二次压缩。'
        : '【存图提示】保存时建议选「保存 PNG」保留无损增强结果；上传或转发前确认图片没有被聊天软件压缩。',
    });
  }
  return tips;
}

/* ------------------------------------------------------------------ */
/* 8. 质检报告（纯字符串生成，方便单测和导出）                          */
/* ------------------------------------------------------------------ */

export function buildReportMarkdown({ metrics, assessment, steps, fileName, redactions }) {
  const m = metrics, a = assessment;
  const lines = [];
  lines.push(`# 理赔影像质检报告`);
  lines.push('');
  lines.push(`- 文件：${fileName}`);
  lines.push(`- 尺寸：${m.width} × ${m.height}`);
  lines.push(`- 生成时间：${new Date().toLocaleString('zh-CN')}`);
  lines.push('');
  lines.push(`## 结论：${a.level}（${a.score} 分）`);
  lines.push('');
  lines.push('| 指标 | 数值 | 说明 |');
  lines.push('| --- | --- | --- |');
  lines.push(`| 清晰度（拉普拉斯方差） | ${m.blurVar.toFixed(1)} | < 75 判为模糊 |`);
  lines.push(`| 亮度均值 | ${m.mean.toFixed(1)} | < 85 偏暗，> 200 过曝 |`);
  lines.push(`| 对比度（标准差） | ${m.std.toFixed(1)} | < 35 偏低 |`);
  lines.push(`| 倾斜角 | ${m.skew.toFixed(1)}° | 置信度 ${(m.skewConfidence ?? 0).toFixed(2)}（低于 ${SKEW_CONF_MIN} 视为噪声，不采用） |`);
  lines.push(`| 票据占幅比 | ${((m.docAreaRatio ?? 1) * 100).toFixed(1)}% | < 85% 偏小，< 65% / < 45% 逐档加重 |`);
  lines.push(`| 阴影面积（占有效单证） | ${((m.shadowAreaRatio ?? 0) * 100).toFixed(1)}% | 8×6 区块纸面亮度低于基准 82% 计入 |`);
  lines.push(`| 暗部占比 | ${(m.darkRatio * 100).toFixed(1)}% | |`);
  lines.push(`| 过曝占比 | ${(m.brightRatio * 100).toFixed(1)}% | |`);
  lines.push(`| Otsu 阈值 | ${m.otsu} | 背景/墨迹分割点 |`);
  lines.push('');
  lines.push(`## 问题清单`);
  if (a.issues.length === 0) lines.push('- 未发现明显问题。');
  else for (const it of a.issues) lines.push(`- [${it.level}] ${it.text}`);
  lines.push('');
  if (steps && steps.length) {
    lines.push(`## 处理流水线`);
    for (const s of steps) lines.push(`- ${s}`);
  }
  if (redactions) {
    lines.push('');
    lines.push(`## 脱敏记录`);
    lines.push(`- 已遮蔽 ${redactions.length} 处疑似敏感区域${redactions.length ? `：${redactions.map((r) => `(${r.x},${r.y},${r.w}×${r.h})`).join(' ')}` : ''}`);
  }
  lines.push('');
  lines.push(`> 本报告由 ClaimVision 自动生成，指标为规则化经验阈值，仅供课程演示，不构成核保/理赔结论。`);
  return lines.join('\n');
}
