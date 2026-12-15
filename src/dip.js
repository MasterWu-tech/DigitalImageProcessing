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

/** USM 锐化：g + amount × (g − 高斯模糊(g))，对付扫描件发虚、笔画粘连 */
export function unsharpMask(g, amount = 1, sigma = 1.2) {
  const b = gaussianBlur(g, sigma);
  const d = new Float32Array(g.w * g.h);
  for (let i = 0; i < d.length; i++) d[i] = clamp255(g.d[i] + amount * (g.d[i] - b.d[i]));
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

/** 处理成 800 长边后再算指标，保证不同分辨率照片之间可比 */
export function qcMetrics(g, { mode = 'document' } = {}) {
  const s = resizeGray(g, 800);
  const n = s.w * s.h;
  let mean = 0, sq = 0, dark = 0, bright = 0;
  for (let i = 0; i < n; i++) {
    const v = s.d[i];
    mean += v; sq += v * v;
    if (v < 25) dark++;
    if (v > 245) bright++;
  }
  mean /= n;
  const std = Math.sqrt(Math.max(0, sq / n - mean * mean));
  const lap = laplacianMag(s);
  let lm = 0;
  for (let i = 0; i < lap.d.length; i++) lm += lap.d[i];
  lm /= n;
  let lv = 0;
  for (let i = 0; i < lap.d.length; i++) { const t = lap.d[i] - lm; lv += t * t; }
  lv /= n;

  const t = otsuThreshold(s);
  const ink = binarize(s, t);
  let inkCount = 0;
  for (let i = 0; i < ink.d.length; i++) inkCount += ink.d[i];

  const sk = estimateSkew(s);
  // 「票据占画面比」只对单证有意义：损伤照本来就该把损处拍满整屏，没有白纸边界
  let docAreaRatio = 1;
  if (mode === 'document') {
    const doc = findDocumentBox(s);
    docAreaRatio = doc.found
      ? (doc.areaRatio !== undefined ? doc.areaRatio : (doc.box.w * doc.box.h) / (s.w * s.h))
      : 1;
  }

  return {
    blurVar: lv,          // 拉普拉斯方差：越小越糊
    mean, std,
    darkRatio: dark / n,
    brightRatio: bright / n,
    inkRatio: inkCount / n,
    docAreaRatio,
    otsu: t,
    skew: sk.angle,
    skewConfidence: sk.confidence,
    width: g.w, height: g.h,
  };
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

  if (!damage && Math.abs(m.skew) > 0.6) {
    const sev = Math.abs(m.skew) > 4 ? '一般' : '轻微';
    score -= Math.abs(m.skew) > 4 ? 20 : Math.abs(m.skew) > 1.5 ? 10 : 4;
    issues.push({ code: 'SKEW', level: sev, text: `文档倾斜约 ${m.skew.toFixed(1)}°，未完全摆正` });
  }

  if (!damage && m.docAreaRatio !== undefined && m.docAreaRatio < 0.82) {
    const pct = (m.docAreaRatio * 100).toFixed(0);
    const sev = m.docAreaRatio < 0.55 ? '一般' : '轻微';
    score -= m.docAreaRatio < 0.55 ? 18 : 8;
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
  if (lightSpread > lightT) {
    score -= 8;
    issues.push({
      code: 'UNEVEN_LIGHT', level: '轻微',
      text: damage
        ? `画面明暗不均（明暗差 ${lightSpread.toFixed(0)}），阴影处损伤可能看不清`
        : `画面光照不均（明暗差 ${lightSpread.toFixed(0)}），存在局部阴影`,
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
 * Hough 直线检测（只搜索接近水平/垂直的角度范围，对应单证的四条纸边）。
 * 返回按票数从高到低排序的峰值 [ { theta(度), rho, votes } ]。
 */
function houghPeaks(edges, fromDeg, toDeg, minVotes) {
  const { w, h, d } = edges;
  const maxRho = Math.ceil(Math.hypot(w, h)) + 2;
  const bins = 2 * maxRho + 1;
  const thetas = [];
  for (let t = fromDeg; t <= toDeg + 1e-9; t += 0.5) thetas.push((t * Math.PI) / 180);
  const cosT = new Float64Array(thetas.length);
  const sinT = new Float64Array(thetas.length);
  for (let k = 0; k < thetas.length; k++) { cosT[k] = Math.cos(thetas[k]); sinT[k] = Math.sin(thetas[k]); }
  const acc = new Int32Array(thetas.length * bins);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!d[y * w + x]) continue;
      for (let k = 0; k < thetas.length; k++) {
        acc[k * bins + Math.round(x * cosT[k] + y * sinT[k]) + maxRho]++;
      }
    }
  }
  const peaks = [];
  for (let k = 0; k < thetas.length; k++) {
    const off = k * bins;
    for (let r = 1; r < bins - 1; r++) {
      const v = acc[off + r];
      if (v >= minVotes && v >= acc[off + r - 1] && v >= acc[off + r + 1]) {
        peaks.push({ theta: (thetas[k] * 180) / Math.PI, rho: r - maxRho, votes: v });
      }
    }
  }
  peaks.sort((a, b) => b.votes - a.votes);
  return peaks;
}

/** 直线在画面中部的交点坐标（用于去重）：近水平线取 y，近垂直线取 x */
function lineMidCoord(p, w, h) {
  const th = (p.theta * Math.PI) / 180;
  if (Math.abs(Math.sin(th)) >= Math.abs(Math.cos(th))) {
    return { horiz: true, v: (p.rho - (w / 2) * Math.cos(th)) / Math.sin(th) };
  }
  return { horiz: false, v: (p.rho - (h / 2) * Math.sin(th)) / Math.cos(th) };
}

/** 两条 Hough 直线的交点 */
function lineIntersect(a, b, w, h) {
  const t1 = (a.theta * Math.PI) / 180, t2 = (b.theta * Math.PI) / 180;
  const c1 = Math.cos(t1), s1 = Math.sin(t1), c2 = Math.cos(t2), s2 = Math.sin(t2);
  const det = c1 * s2 - c2 * s1;
  if (Math.abs(det) < 1e-6) return null;
  const x = (a.rho * s2 - b.rho * s1) / det;
  const y = (c1 * b.rho - c2 * a.rho) / det;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

/** 点相对 Hough 直线的参数 t（沿直线方向的分量，原点为 rho*(cosθ, sinθ)） */
function lineProjT(pt, p) {
  const th = (p.theta * Math.PI) / 180;
  const c = Math.cos(th), s = Math.sin(th);
  return (pt.x - p.rho * c) * -s + (pt.y - p.rho * s) * c;
}

/** 沿一条直线找方向梯度的最长连续支撑段：返回段的 t 区间与长度 */
function longestSupportRun(gx, gy, p, w, h, horiz, tau) {
  const th = (p.theta * Math.PI) / 180;
  const c = Math.cos(th), s = Math.sin(th);
  const dx = -s, dy = c;
  const g = horiz ? gy : gx;
  const maxRho = Math.ceil(Math.hypot(w, h)) + 2;
  let tMin = -maxRho, tMax = maxRho;
  if (Math.abs(dx) > 1e-6) {
    const ta = (0 - p.rho * c) / dx, tb = (w - 1 - p.rho * c) / dx;
    tMin = Math.max(tMin, Math.min(ta, tb)); tMax = Math.min(tMax, Math.max(ta, tb));
  } else if (p.rho * c < 0 || p.rho * c >= w) return { len: 0, t0: 0, t1: 0 };
  if (Math.abs(dy) > 1e-6) {
    const ta = (0 - p.rho * s) / dy, tb = (h - 1 - p.rho * s) / dy;
    tMin = Math.max(tMin, Math.min(ta, tb)); tMax = Math.min(tMax, Math.max(ta, tb));
  } else if (p.rho * s < 0 || p.rho * s >= h) return { len: 0, t0: 0, t1: 0 };
  if (tMax - tMin < 8) return { len: 0, t0: 0, t1: 0 };
  let best = 0, bestStart = 0, bestEnd = 0;
  let start = null, end = 0, miss = 0;
  for (let t = Math.ceil(tMin / 2) * 2; t <= tMax; t += 2) {
    const x = p.rho * c + t * dx, y = p.rho * s + t * dy;
    let hit = false;
    for (let k = -2; k <= 2 && !hit; k++) {
      const xx = Math.round(x + c * k), yy = Math.round(y + s * k);
      if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      if (Math.abs(g[yy * w + xx]) >= tau) hit = true;
    }
    if (hit) { if (start === null) start = t; end = t; miss = 0; }
    else if (start !== null) {
      miss++;
      if (miss > 2) {
        if (end - start > best) { best = end - start; bestStart = start; bestEnd = end; }
        start = null; miss = 0;
      }
    }
  }
  if (start !== null && end - start > best) { best = end - start; bestStart = start; bestEnd = end; }
  return { len: best, t0: bestStart, t1: bestEnd };
}

/**
 * 边缘直线定位单张单证：Canny + Hough 找近水平/垂直纸边（强边），
 * 再用方向梯度最长连续段补充弱纸边；四条直线围成四边形后，
 * 用「四边支撑覆盖率 + 直线是否穿出角点（连续段溢出）+ T 型交点遮挡票数」判断
 * 这条边是不是一张完整纸的边，优先选没有被其他边截断（最上层、无遮挡）的四边形，
 * 面积用鞋带公式（支持倾斜/透视），而不是把相互重叠的多张纸的外接矩形算成一张。
 * 对满幅扫描件（四周没有桌面背景）会返回 null，交给 Otsu 亮区兜底。
 */
function findEdgeSheetBox(s, cap = 0.95) {
  const { w, h, d } = s;
  const t = otsuThreshold(s);
  const edges = canny(s, 20, 50, 1.2);
  const blur = gaussianBlur(s, 1.0);
  const { gx, gy } = sobel(blur);
  const TAU = 10;
  const minVotes = Math.max(8, Math.round(0.12 * Math.min(w, h)));

  // 候选直线：强边（Canny+Hough）与弱边（方向梯度最长连续段）两条来源
  const collect = (peaks, horiz, limit) => {
    const out = [];
    for (const p of peaks) {
      const m = lineMidCoord(p, w, h);
      if (m.horiz !== horiz) continue;
      const ext = horiz ? h : w;
      if (m.v < ext * 0.025 || m.v > ext * 0.975) continue;
      if (out.some((q) => Math.abs(q.v - m.v) <= 4)) continue;
      out.push({ v: m.v, p });
      if (out.length >= limit) break;
    }
    return out;
  };
  const hs = collect(houghPeaks(edges, 78, 102, minVotes), true, 10);
  const vsAll = [...houghPeaks(edges, -12, 12, minVotes), ...houghPeaks(edges, 168, 180, minVotes)];
  const vs = collect(vsAll, false, 10);

  // 弱纸边补充：纸色与背景接近时 Canny 检不出整条边，但方向梯度仍有连续段。
  // 只补连续段足够长的线，避免把文字/表格的零碎梯度大量引入。
  const addWeakLines = (list, horiz, limit) => {
    const ext = horiz ? w : h;
    const across = horiz ? h : w;
    const g = horiz ? gy : gx;
    const peaks = [];
    for (let i = 2; i < across - 2; i++) {
      let best = 0, start = -1, end = 0, miss = 0;
      for (let j = 0; j < ext; j++) {
        let hit = false;
        for (let k = -2; k <= 2 && !hit; k++) {
          const ii = i + k;
          if (ii < 0 || ii >= across) continue;
          const idx = horiz ? ii * w + j : j * w + ii;
          if (Math.abs(g[idx]) >= TAU) hit = true;
        }
        if (hit) { if (start < 0) start = j; end = j; miss = 0; }
        else if (start >= 0) {
          miss++;
          if (miss > 2) { if (end - start > best) best = end - start; start = -1; miss = 0; }
        }
      }
      if (start >= 0 && end - start > best) best = end - start;
      if (best >= 0.5 * ext) peaks.push({ v: i, len: best });
    }
    peaks.sort((a, b) => b.len - a.len);
    for (const pk of peaks) {
      if (list.length >= limit) break;
      if (pk.v < across * 0.025 || pk.v > across * 0.975) continue;
      if (list.some((q) => Math.abs(q.v - pk.v) <= 4)) continue;
      list.push({ v: pk.v, p: horiz ? { theta: 90, rho: pk.v } : { theta: 0, rho: pk.v } });
    }
  };
  addWeakLines(hs, true, 14);
  addWeakLines(vs, false, 14);

  // 每条直线的连续支撑段（用于判断它在哪里被截断），以及遮挡票数
  const attachRun = (q, horiz) => {
    q.run = longestSupportRun(gx, gy, q.p, w, h, horiz, TAU);
    q.front = 0;
    q.behind = 0;
  };
  for (const q of hs) attachRun(q, true);
  for (const q of vs) attachRun(q, false);

  // T 型交点：一条线在另一条线的中部终止 → 终止的那条属于下层（被遮住），穿过的那条属于上层
  for (const hline of hs) {
    if (!hline.run.len) continue;
    for (const vline of vs) {
      if (!vline.run.len) continue;
      const c = lineIntersect(hline.p, vline.p, w, h);
      if (!c || c.x < -2 || c.y < -2 || c.x > w + 2 || c.y > h + 2) continue;
      const tH = lineProjT(c, hline.p), tV = lineProjT(c, vline.p);
      if (tH < hline.run.t0 - 3 || tH > hline.run.t1 + 3) continue;
      if (tV < vline.run.t0 - 3 || tV > vline.run.t1 + 3) continue;
      const endH = Math.min(Math.abs(tH - hline.run.t0), Math.abs(tH - hline.run.t1)) <= 6;
      const endV = Math.min(Math.abs(tV - vline.run.t0), Math.abs(tV - vline.run.t1)) <= 6;
      if (endH && !endV) { vline.front++; hline.behind++; }
      else if (endV && !endH) { hline.front++; vline.behind++; }
    }
  }

  // 亮像素与灰度和的积分图：常数时间判断候选框内部亮面/墨迹比例
  const W1 = w + 1;
  const pref = new Int32Array(W1 * (h + 1));
  const prefSum = new Float64Array(W1 * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowB = 0, rowS = 0;
    for (let x = 0; x < w; x++) {
      const v = d[y * w + x];
      if (v > t) rowB++;
      rowS += v;
      pref[(y + 1) * W1 + x + 1] = pref[y * W1 + x + 1] + rowB;
      prefSum[(y + 1) * W1 + x + 1] = prefSum[y * W1 + x + 1] + rowS;
    }
  }
  const rectStat = (x0, y0, x1, y1) => {
    const ax = Math.max(0, Math.min(w, Math.floor(x0))), bx = Math.max(0, Math.min(w, Math.ceil(x1)));
    const ay = Math.max(0, Math.min(h, Math.floor(y0))), by = Math.max(0, Math.min(h, Math.ceil(y1)));
    if (bx <= ax || by <= ay) return { area: 0, bright: 0, sum: 0 };
    const bright = pref[by * W1 + bx] - pref[ay * W1 + bx] - pref[by * W1 + ax] + pref[ay * W1 + ax];
    const sum = prefSum[by * W1 + bx] - prefSum[ay * W1 + bx] - prefSum[by * W1 + ax] + prefSum[ay * W1 + ax];
    return { area: (bx - ax) * (by - ay), bright, sum };
  };

  // 枚举所有由两条近水平线 + 两条近垂直线围成的候选四边形，按外接框面积从大到小检验
  const cands = [];
  const seen = new Set();
  for (const ha of hs) {
    for (const hb of hs) {
      if (ha === hb) continue;
      const y0 = Math.min(ha.v, hb.v), y1 = Math.max(ha.v, hb.v);
      if (y1 - y0 < 0.15 * h) continue;
      for (const va of vs) {
        for (const vb of vs) {
          if (va === vb) continue;
          const x0 = Math.min(va.v, vb.v), x1 = Math.max(va.v, vb.v);
          if (x1 - x0 < 0.15 * w) continue;
          const af = ((x1 - x0) * (y1 - y0)) / (w * h);
          if (af < 0.15 || af > 0.95) continue;
          const key = [Math.round(x0 / 4), Math.round(y0 / 4), Math.round(x1 / 4), Math.round(y1 / 4)].join(',');
          if (seen.has(key)) continue;
          seen.add(key);
          cands.push({ ha, hb, va, vb, x0, y0, x1, y1, af });
        }
      }
    }
  }
  cands.sort((a, b) => b.af - a.af);

  const band = 5;
  let bestClean = null, bestAny = null;

  for (const cd of cands) {
    const { y0, y1, x0, x1 } = cd;
    const topLine = cd.ha.v < cd.hb.v ? cd.ha : cd.hb;
    const botLine = cd.ha.v < cd.hb.v ? cd.hb : cd.ha;
    const leftLine = cd.va.v < cd.vb.v ? cd.va : cd.vb;
    const rightLine = cd.va.v < cd.vb.v ? cd.vb : cd.va;

    // 1) 框内大部分是亮纸面，且有内容墨迹（排除纯白桌面/白墙）
    const st = rectStat(x0, y0, x1, y1);
    if (!st.area || st.bright / st.area < 0.5) continue;
    const inkf = 1 - st.bright / st.area;
    if (inkf < 0.004 || inkf > 0.35) continue;
    const inMean = st.sum / st.area;

    // 2) 四条边外侧 5px 带：真纸边至少有一侧贴着深色桌面，且上下边外侧不能仍是亮纸
    const sideStats = (xa, xb, ya, yb) => {
      let dark = 0, sum = 0, n = 0;
      for (let y = Math.max(0, ya); y < Math.min(h, yb); y += 2) {
        for (let x = Math.max(0, xa); x < Math.min(w, xb); x += 2) {
          const v = d[y * w + x];
          sum += v;
          if (v < t) dark++;
          n++;
        }
      }
      return { darkRatio: n ? dark / n : 0, mean: n ? sum / n : 255 };
    };
    const sTop = sideStats(Math.round(x0), Math.round(x1), Math.round(y0) - band, Math.round(y0));
    const sBot = sideStats(Math.round(x0), Math.round(x1), Math.round(y1), Math.round(y1) + band);
    const sLeft = sideStats(Math.round(x0) - band, Math.round(x0), Math.round(y0), Math.round(y1));
    const sRight = sideStats(Math.round(x1), Math.round(x1) + band, Math.round(y0), Math.round(y1));
    const maxDark = Math.max(sTop.darkRatio, sBot.darkRatio, sLeft.darkRatio, sRight.darkRatio);
    if (maxDark < 0.6) continue;
    // 上/下边若是纸内表格横线，外侧仍是同一张纸：外侧与紧贴内侧的窄带亮度几乎一样；
    // 真纸边（贴着桌面或垫在下面的另一张纸）则内外有亮度台阶或阴影带。不能简单用“外侧更亮就拒绝”，
    // 因为上层纸上文字多时，框内均值会被文字拉低，反而低于外侧干净的下层纸。
    const sBotIn = sideStats(Math.round(x0), Math.round(x1), Math.round(y1) - band, Math.round(y1));
    const sTopIn = sideStats(Math.round(x0), Math.round(x1), Math.round(y0), Math.round(y0) + band);
    if (y1 < h * 0.92 && sBot.darkRatio < 0.3 && Math.abs(sBot.mean - sBotIn.mean) < 6) continue;
    if (y0 > h * 0.08 && sTop.darkRatio < 0.3 && Math.abs(sTop.mean - sTopIn.mean) < 6) continue;

    // 3) 四条直线求交得到四边形（支持倾斜/透视），面积用鞋带公式
    const cTL = lineIntersect(topLine.p, leftLine.p, w, h);
    const cTR = lineIntersect(topLine.p, rightLine.p, w, h);
    const cBR = lineIntersect(botLine.p, rightLine.p, w, h);
    const cBL = lineIntersect(botLine.p, leftLine.p, w, h);
    if (!cTL || !cTR || !cBR || !cBL) continue;
    let qx0 = Math.min(cTL.x, cTR.x, cBR.x, cBL.x);
    let qx1 = Math.max(cTL.x, cTR.x, cBR.x, cBL.x);
    let qy0 = Math.min(cTL.y, cTR.y, cBR.y, cBL.y);
    let qy1 = Math.max(cTL.y, cTR.y, cBR.y, cBL.y);
    if (qx0 < -4 || qy0 < -4 || qx1 > w + 4 || qy1 > h + 4) continue;
    qx0 = Math.max(0, qx0); qy0 = Math.max(0, qy0);
    qx1 = Math.min(w, qx1); qy1 = Math.min(h, qy1);
    const qw = qx1 - qx0, qh = qy1 - qy0;
    if (qw < 0.15 * w || qh < 0.15 * h) continue;

    // 4) 四个角都应是亮纸面（允许 1 个角被阴影/遮挡）
    const cornerBright = (cx, cy) => {
      let sum = 0, cnt = 0;
      const xa = Math.max(0, Math.round(cx)), ya = Math.max(0, Math.round(cy));
      for (let yy = ya; yy < Math.min(h, ya + 6); yy++) {
        for (let xx = xa; xx < Math.min(w, xa + 6); xx++) { sum += d[yy * w + xx]; cnt++; }
      }
      return cnt ? sum / cnt > t : false;
    };
    const brightCorners =
      (cornerBright(qx0, qy0) ? 1 : 0) +
      (cornerBright(qx1 - 6, qy0) ? 1 : 0) +
      (cornerBright(qx0, qy1 - 6) ? 1 : 0) +
      (cornerBright(qx1 - 6, qy1 - 6) ? 1 : 0);
    if (brightCorners < 3) continue;

    const polyArea = Math.abs(
      cTL.x * cTR.y - cTR.x * cTL.y +
      cTR.x * cBR.y - cBR.x * cTR.y +
      cBR.x * cBL.y - cBL.x * cBR.y +
      cBL.x * cTL.y - cTL.x * cBL.y
    ) / 2;
    const areaRatio = polyArea / (w * h);
    if (areaRatio < 0.15 || areaRatio > 0.95) continue;

    // 5) 四条边的支撑覆盖率 + 连续段不应穿出角点太远 + 遮挡票数
    const sideEval = (line, p1, p2, horiz) => {
      const segLen = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      if (segLen < 4) return { cov: 0, over: 0 };
      const n = Math.max(8, Math.round(segLen / 2));
      const g = horiz ? gy : gx;
      let hit = 0;
      for (let i = 0; i < n; i++) {
        const tt = (i + 0.5) / n;
        const x = p1.x + (p2.x - p1.x) * tt, y = p1.y + (p2.y - p1.y) * tt;
        let ok = false;
        for (let k = -2; k <= 2 && !ok; k++) {
          const xx = Math.round(x + (horiz ? 0 : k)), yy = Math.round(y + (horiz ? k : 0));
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          if (Math.abs(g[yy * w + xx]) >= TAU) ok = true;
        }
        if (ok) hit++;
      }
      let over = 0;
      if (line.run.len > 0) {
        const t1 = lineProjT(p1, line.p), t2 = lineProjT(p2, line.p);
        const lo = Math.min(t1, t2), hi = Math.max(t1, t2);
        over = Math.max(lo - line.run.t0, line.run.t1 - hi, 0);
      }
      return { cov: hit / n, over, segLen };
    };
    const sides = [
      sideEval(topLine, cTL, cTR, true),
      sideEval(rightLine, cTR, cBR, false),
      sideEval(botLine, cBR, cBL, true),
      sideEval(leftLine, cBL, cTL, false),
    ];
    if (sides.some((sd) => sd.cov < 0.4)) continue;
    let clean = true, behind = 0, front = 0;
    for (const sd of sides) {
      if (sd.over > Math.max(9, 0.13 * sd.segLen)) clean = false;
    }
    for (const ln of [topLine, botLine, leftLine, rightLine]) {
      behind += ln.behind;
      front += ln.front;
    }
    if (behind > 0) clean = false;

    const res = { x: qx0, y: qy0, w: qw, h: qh, areaRatio, clean, behind, front };
    if (clean) {
      if (!bestClean || res.areaRatio > bestClean.areaRatio) bestClean = res;
    } else if (!bestAny || res.areaRatio > bestAny.areaRatio) {
      bestAny = res;
    }
  }
  return bestClean || bestAny;
}

/**
 * 叠纸边缘裁剪：当主单证旁垫着另一张白纸（如左/右侧露出底纸）时，
 * 亮度阈值会把两张纸合并成一个大亮区；这里利用 Canny + Hough 直线检测
 * 找出贯穿纸高的纸边接缝，若外侧窄条几乎无正文墨迹（或明显更暗），则从接缝处裁掉底纸。
 */
function trimOverlappingPaperSeams(s, box, t) {
  const { w, h, d } = s;
  let { x: bx, y: by, w: bw, h: bh } = box;
  const edges = canny(s, 18, 45, 1.2);

  const regionStats = (x0, y0, x1, y1) => {
    let ink = 0, sum = 0, cnt = 0;
    for (let y = Math.max(0, y0); y < Math.min(h, y1); y += 2) {
      for (let x = Math.max(0, x0); x < Math.min(w, x1); x += 2) {
        const v = d[y * w + x];
        sum += v;
        if (v <= t) ink++;
        cnt++;
      }
    }
    return { inkRatio: cnt ? ink / cnt : 0, mean: cnt ? sum / cnt : 255 };
  };

  // 1) 垂直纸边接缝（拆掉左/右侧桌面或外露底纸）
  const vMinVotes = Math.max(10, Math.round(bh * 0.22));
  const vPeaks = [...houghPeaks(edges, -8, 8, vMinVotes), ...houghPeaks(edges, 172, 180, vMinVotes)];
  let bestLeft = bx;
  let bestRight = bx + bw;

  for (const p of vPeaks) {
    const m = lineMidCoord(p, w, h);
    if (m.horiz) continue;
    const vx = Math.round(m.v);
    // 左侧窄条接缝
    if (vx > bx + bw * 0.04 && vx < bx + bw * 0.38) {
      const outer = regionStats(bx, by, vx - 2, by + bh);
      const inner = regionStats(vx + 2, by, bx + bw, by + bh);
      if (outer.mean < inner.mean - 14 || outer.inkRatio < 0.03) {
        if (vx > bestLeft) bestLeft = vx;
      }
    }
    // 右侧窄条接缝
    if (vx > bx + bw * 0.62 && vx < bx + bw * 0.96) {
      const outer = regionStats(vx + 2, by, bx + bw, by + bh);
      const inner = regionStats(bx, by, vx - 2, by + bh);
      if (outer.mean < inner.mean - 14 || outer.inkRatio < 0.03) {
        if (vx < bestRight) bestRight = vx;
      }
    }
  }
  if (bestRight - bestLeft >= bw * 0.45) {
    bx = bestLeft;
    bw = bestRight - bestLeft;
  }

  // 2) 水平纸边接缝：仅当外侧明显更暗（真正是阴影/底纸/桌面）才裁，避免把单证内部的表格横线当成底边截掉注脚
  const hMinVotes = Math.max(12, Math.round(bw * 0.38));
  const hPeaks = houghPeaks(edges, 82, 98, hMinVotes);
  let bestTop = by;
  let bestBottom = by + bh;

  for (const p of hPeaks) {
    const m = lineMidCoord(p, w, h);
    if (!m.horiz) continue;
    const vy = Math.round(m.v);
    if (vy > by + bh * 0.04 && vy < by + bh * 0.25) {
      const outer = regionStats(bx, by, bx + bw, vy - 2);
      const inner = regionStats(bx, vy + 2, bx + bw, by + bh);
      if (outer.mean < inner.mean - 22) {
        if (vy > bestTop) bestTop = vy;
      }
    }
    if (vy > by + bh * 0.75 && vy < by + bh * 0.96) {
      const outer = regionStats(bx, vy + 2, bx + bw, by + bh);
      const inner = regionStats(bx, by, bx + bw, vy - 2);
      if (outer.mean < inner.mean - 22) {
        if (vy < bestBottom) bestBottom = vy;
      }
    }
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
 * 再用 Canny + Hough 直线拆掉叠纸接缝并找单张纸边矩形，避免把上下两张纸算成一个边界。
 */
export function findDocumentBox(g) {
  const s = resizeGray(g, 400);
  const t = otsuThreshold(s);
  const bright = new Uint8Array(s.w * s.h);
  for (let i = 0; i < bright.length; i++) bright[i] = s.d[i] > t ? 1 : 0;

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
  const baseRatio = found ? areaRatio : 1;
  const scale = g.w / s.w;

  // 亮区包围盒占比过高（>70%）时，用纸边直线找单张单证；找到明显更小的完整纸边矩形就采用它
  if (baseRatio > 0.7) {
    const quad = findEdgeSheetBox(s);
    if (quad && quad.areaRatio < baseRatio * 0.88) {
      return {
        found: true,
        areaRatio: quad.areaRatio,
        box: {
          x: Math.max(0, Math.round(quad.x * scale)),
          y: Math.max(0, Math.round(quad.y * scale)),
          w: Math.min(g.w - Math.max(0, Math.round(quad.x * scale)), Math.round(quad.w * scale)),
          h: Math.min(g.h - Math.max(0, Math.round(quad.y * scale)), Math.round(quad.h * scale)),
        },
      };
    }
  }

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
export function centerDocument(g, pad = 20) {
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
  if ((box.w * box.h) / (g.w * g.h) < 0.65) {
    return { img: cloneGray(g), shifted: false, box, geom: baseGeom };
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
  const cw = Math.floor(s.w / cols);
  const ch = Math.floor(s.h / rows);
  const cells = [];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x0 = c * cw;
      const y0 = r * ch;
      const x1 = c === cols - 1 ? s.w : x0 + cw;
      const y1 = r === rows - 1 ? s.h : y0 + ch;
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
export function buildActionableFeedback(metrics, localQC, { centered = false, mode = 'document' } = {}) {
  const damage = mode === 'damage';
  const tips = [];
  const blurRegs = localQC.issueRegions.filter((r) => r.type === 'BLUR');
  const darkRegs = localQC.issueRegions.filter((r) => r.type === 'DARK');
  const glareRegs = localQC.issueRegions.filter((r) => r.type === 'GLARE');
  const blurT = damage ? 45 : 75;
  const darkT = damage ? 60 : 85;
  const brightT = damage ? 215 : 200;
  const glareT = damage ? 0.12 : 0.15;
  const spreadT = damage ? 55 : 38;

  if (!damage && metrics.docAreaRatio !== undefined && metrics.docAreaRatio < 0.82) {
    tips.push({
      kind: 'warn',
      text: `【构图占比】票据仅占整张画面的 ${(metrics.docAreaRatio * 100).toFixed(0)}%，建议靠近单证拍摄，让票据尽量铺满取景框减少桌面干扰。`,
    });
  }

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

  if (metrics.mean < darkT || darkRegs.length >= 2 || (localQC.lightSpread || 0) > spreadT) {
    const names = [...new Set(darkRegs.map((r) => r.name))].slice(0, 3).join('、');
    tips.push({
      kind: 'warn',
      text: damage
        ? `【补光建议】${names ? `「${names}」区域` : '画面'}偏暗，地库/夜间拍摄易丢失凹陷细节，建议开补光灯或用车灯照亮后再拍。`
        : `【补光建议】${names ? `「${names}」区域` : '画面'}存在阴影或光线偏暗，建议调亮环境灯光，或避开手机/手部投下的阴影（系统已温和弱化阴影）。`,
    });
  }

  if (metrics.mean > brightT || metrics.brightRatio > glareT || glareRegs.length) {
    const names = [...new Set(glareRegs.map((r) => r.name))].slice(0, 3).join('、');
    tips.push({
      kind: 'warn',
      text: damage
        ? `【避反光】${names ? `「${names}」区域` : '局部'}有反光/过曝，车漆高光会盖住划痕，建议换个角度让光线斜着入射，避免正对光源。`
        : `【避光建议】${names ? `「${names}」区域` : '局部'}存在反光或过曝，建议调暗台灯或微调手机拍摄角度避开镜面反光。`,
    });
  }

  if (!damage && (Math.abs(metrics.skew) > 1.2 || centered)) {
    tips.push({ kind: 'info', text: `【空间校正】检测到单证倾斜 ${metrics.skew.toFixed(1)}°${centered ? '且偏离中心' : ''}，系统已通过空间变换为您自动转正并居中。` });
  }

  if (!tips.length) {
    tips.push({
      kind: 'ok',
      text: damage
        ? '【拍摄良好】对焦、光照与反光控制都合格，损伤部位细节清晰，可直接入档。'
        : '【拍摄良好】当前光照均匀、占幅充足且文字清晰端正，无需调整即可直接入档。',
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
  lines.push(`| 清晰度（拉普拉斯方差） | ${m.blurVar.toFixed(1)} | < 55 判为模糊 |`);
  lines.push(`| 亮度均值 | ${m.mean.toFixed(1)} | < 70 偏暗，> 205 过曝 |`);
  lines.push(`| 对比度（标准差） | ${m.std.toFixed(1)} | < 28 偏低 |`);
  lines.push(`| 倾斜角 | ${m.skew.toFixed(1)}° | 投影方差法估计 |`);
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
