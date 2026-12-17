/**
 * ClaimVision 交互演示 —— 把 src/dip.js 的纯函数接到页面上。
 *
 * 设计原则：
 *   1. 不重复实现算法，页面只负责「取像素 → 调函数 → 画回来」；
 *   2. 每个中间结果按需计算并缓存，首屏只跑主流水线；
 *   3. 所有耗时用 performance.now() 记录，直接展示在流水线里。
 */

import * as dip from './dip.js';

/**
 * 处理分辨率：默认按**原图**逐像素进算法。
 * 只有长边超过 3000 的超大照片才等比缩小——4000×3000 的 12MP 原图跑完整条流水线约 1.5 s、
 * 单份灰度约 48 MB，再大在低端手机上容易把标签页拖崩。
 */
const MAX_WORK_SIDE = 3000;

/** 两种质检对象的说明文案（切模式时同步到界面） */
const MODE_INFO = {
  document: {
    tip: '按<strong>文字笔画</strong>标准判定：模糊阈值 75、要求票据铺满取景框，并自动纠偏 + 白底居中。',
    upload: '上传本地单证',
    camHint: '将单证置于画面中央，系统正实时评估亮度与清晰度…',
  },
  damage: {
    tip: '按<strong>材质纹理</strong>标准判定：模糊阈值放宽到 45，不判倾斜与占幅、不做白底居中，只看对焦 / 亮度 / 反光遮挡，避免把车身、金属这类天然少纹理的画面误判成模糊。',
    upload: '上传本地损伤照',
    camHint: '将损伤部位置于画面中央，系统正实时评估对焦与补光情况…',
  },
};

/** 演示样图：按质检对象分成两套，切换模式时整行替换 */
const SAMPLES_BY_MODE = {
  document: [
    { file: 'samples/ok.jpg', name: '正常单证', expect: '合格' },
    { file: 'samples/skew.jpg', name: '拍歪 6°', expect: '倾斜' },
    { file: 'samples/blur.jpg', name: '失焦模糊', expect: '模糊' },
    { file: 'samples/stripes.jpg', name: '拍屏条纹', expect: '条纹' },
  ],
  damage: [
    { file: 'samples/damage.jpg', name: '设备损伤特写', expect: '划痕裂纹' },
  ],
};

const samplesOf = (mode) => SAMPLES_BY_MODE[mode] || SAMPLES_BY_MODE.document;

const $ = (id) => document.getElementById(id);

const state = {
  gray: null,
  name: '',
  mode: 'document',   // 'document' 凭据/单证 | 'damage' 设备/车损
  fromSample: false,  // 当前图是否来自演示样图（切模式时决定换样图还是原地重跑）
  srcSize: null,      // 文件本身的原始像素尺寸（用于如实标注是否缩放过）
  result: null,
  showing: 'result',
  views: new Map(),
};

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

const tick = () => new Promise((r) => setTimeout(r, 0));

function setBusy(on, text) {
  const box = $('busy');
  if (text) $('busy-text').textContent = text;
  box.classList.toggle('on', !!on);
}

function showNotice(html) {
  const n = $('notice');
  if (!html) { n.classList.remove('on'); return; }
  n.innerHTML = html;
  n.classList.add('on');
}

function timed(steps, label, fn) {
  const t0 = performance.now();
  const out = fn();
  const ms = performance.now() - t0;
  steps.push({ label, ms });
  return out;
}

function skipped(steps, label) {
  steps.push({ label, ms: 0, skip: true });
}

/* ------------------------------------------------------------------ */
/* 画布                                                                */
/* ------------------------------------------------------------------ */

/** 把 {w,h,d} 画到 canvas 上；kind='binary' 时走二值化着色 */
function paint(canvas, kind, img) {
  canvas.width = img.w;
  canvas.height = img.h;
  const ctx = canvas.getContext('2d');
  const id = kind === 'binary' ? dip.imageDataFromBinary(img) : dip.imageDataFromGray(img);
  ctx.putImageData(new ImageData(new Uint8ClampedArray(id.data), id.width, id.height), 0, 0);
  return ctx;
}

function drawBoxes(ctx, boxes, color = '#b9904a') {
  if (!boxes || !boxes.length) return;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(1.5, Math.round(ctx.canvas.width / 420));
  for (const b of boxes) {
    ctx.strokeRect(b.x, b.y, b.w, b.h);
  }
  ctx.restore();
}

function drawMarks(ctx, marks) {
  if (!marks || !marks.length) return;
  const r = Math.max(9, Math.round(ctx.canvas.width / 22));
  ctx.save();
  ctx.strokeStyle = '#c0392b';
  ctx.lineWidth = 2;
  for (const m of marks) {
    ctx.beginPath();
    ctx.arc(m.x, m.y, r, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
}

function drawIssueRegions(ctx, regions) {
  if (!regions || !regions.length) return;
  const palette = {
    BLUR: '#d93025',
    DARK: '#e37400',
    GLARE: '#b9904a',
  };
  ctx.save();
  const lw = Math.max(2, Math.round(ctx.canvas.width / 320));
  const fs = Math.max(12, Math.round(ctx.canvas.width / 52));
  ctx.font = `600 ${fs}px "PingFang SC", "Microsoft YaHei", sans-serif`;
  for (const reg of regions) {
    const color = palette[reg.type] || '#d93025';
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.setLineDash([6, 4]);
    ctx.strokeRect(reg.x + 2, reg.y + 2, Math.max(10, reg.w - 4), Math.max(10, reg.h - 4));
    ctx.setLineDash([]);
    const padX = 6, padY = 4;
    const tw = ctx.measureText(reg.label).width;
    ctx.fillStyle = color;
    ctx.fillRect(reg.x + 2, reg.y + 2, tw + padX * 2, fs + padY * 2);
    ctx.fillStyle = '#fff';
    ctx.fillText(reg.label, reg.x + 2 + padX, reg.y + 2 + fs + 1);
  }
  ctx.restore();
}

/* ------------------------------------------------------------------ */
/* 彩色保真：几何与增强沿用同一套参数，只在亮度上做增强、保留色度        */
/* ------------------------------------------------------------------ */

function paintColor(canvas, color) {
  canvas.width = color.w;
  canvas.height = color.h;
  const ctx = canvas.getContext('2d');
  const id = new ImageData(new Uint8ClampedArray(color.d), color.w, color.h);
  ctx.putImageData(id, 0, 0);
  return ctx;
}

function resizeColorTo(color, w, h) {
  if (color.w === w && color.h === h) return { w, h, d: new Uint8ClampedArray(color.d) };
  const c0 = document.createElement('canvas');
  c0.width = color.w;
  c0.height = color.h;
  c0.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(color.d), color.w, color.h), 0, 0);
  const c1 = document.createElement('canvas');
  c1.width = w;
  c1.height = h;
  const x1 = c1.getContext('2d');
  x1.imageSmoothingEnabled = true;
  x1.imageSmoothingQuality = 'high';
  x1.drawImage(c0, 0, 0, w, h);
  const id = x1.getImageData(0, 0, w, h);
  return { w, h, d: id.data };
}

function rotateColor(color, deg, fill = 255) {
  const { w, h } = color;
  const src = color.d;
  const out = new Uint8ClampedArray(w * h * 4);
  const rad = (deg * Math.PI) / 180;
  const ca = Math.cos(rad), sa = Math.sin(rad);
  const cx = (w - 1) / 2, cy = (h - 1) / 2;
  const at = (x, y, ch) => (x < 0 || y < 0 || x >= w || y >= h ? fill : src[(y * w + x) * 4 + ch]);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - cx, dy = y - cy;
      const sx = ca * dx + sa * dy + cx;
      const sy = -sa * dx + ca * dy + cy;
      const di = (y * w + x) * 4;
      if (sx < -0.5 || sy < -0.5 || sx > w - 0.5 || sy > h - 0.5) {
        out[di] = fill; out[di + 1] = fill; out[di + 2] = fill; out[di + 3] = 255;
      } else {
        const x0 = Math.floor(sx), y0 = Math.floor(sy);
        const tx = sx - x0, ty = sy - y0;
        for (let ch = 0; ch < 3; ch++) {
          const a = at(x0, y0, ch), b = at(x0 + 1, y0, ch);
          const c = at(x0, y0 + 1, ch), e = at(x0 + 1, y0 + 1, ch);
          out[di + ch] = Math.round((a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + e * tx) * ty);
        }
        out[di + 3] = 255;
      }
    }
  }
  return { w, h, d: out };
}

function centerColor(color, geom) {
  const { x0, y0, cw, ch, padL, padT, nw, nh } = geom;
  const src = color.d;
  const out = new Uint8ClampedArray(nw * nh * 4);
  for (let i = 0; i < out.length; i++) out[i] = 255;
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const sx = x0 + x, sy = y0 + y;
      if (sx < 0 || sy < 0 || sx >= color.w || sy >= color.h) continue;
      const si = (sy * color.w + sx) * 4;
      const di = ((y + padT) * nw + (x + padL)) * 4;
      out[di] = src[si]; out[di + 1] = src[si + 1]; out[di + 2] = src[si + 2]; out[di + 3] = 255;
    }
  }
  return { w: nw, h: nh, d: out };
}

/** 按亮度增量把灰度增强结果映射回彩色：out = color * (enhanced / before)，保留色相 */
function ratioColor(color, beforeGray, afterGray) {
  const n = afterGray.w * afterGray.h;
  const src = color.d;
  const out = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    const b = beforeGray.d[i];
    const a = afterGray.d[i];
    let k = a / (b > 1 ? b : 1);
    if (k > 2.2) k = 2.2; else if (k < 0.25) k = 0.25;
    const j = i * 4;
    out[j] = Math.round(src[j] * k);
    out[j + 1] = Math.round(src[j + 1] * k);
    out[j + 2] = Math.round(src[j + 2] * k);
    out[j + 3] = 255;
  }
  return { w: afterGray.w, h: afterGray.h, d: out };
}

/* ------------------------------------------------------------------ */
/* 读图                                                                */
/* ------------------------------------------------------------------ */

/**
 * 读图。
 *
 * 手机拍的原图常见 4000×3000（12 MP），getImageData 一次要占近 48 MB。
 * 为了尽量保住原图细节，这里只在超过 MAX_LOAD_SIDE 时才缩放，一般照片都是原样读进来，
 * 后面的 analyze() 也按原分辨率跑算法；返回的 w/h 是**原始尺寸**，
 * 用来在页面上如实标注"原始 4000×3000 / 处理 4000×3000"。
 *
 * EXIF 方向不用自己处理：现代浏览器解码 <img> 时就已按 from-image 摆正，
 * 再 drawImage 到 canvas 得到的就是正向像素。
 *
 * 同时返回彩色像素（color）：算法仍在灰度域跑，输出用亮度增量映射回彩色，
 * 页面上的「原始输入 / 预处理输出」因此保持彩色。
 */
const MAX_LOAD_SIDE = MAX_WORK_SIDE;

async function imageToGray(url) {
  const img = new Image();
  img.decoding = 'async';
  img.src = url;
  if (img.decode) {
    await img.decode();
  } else {
    await new Promise((res, rej) => {
      img.onload = res;
      img.onerror = () => rej(new Error('图片解码失败，格式可能不受支持'));
    });
  }
  const w0 = img.naturalWidth || img.width;
  const h0 = img.naturalHeight || img.height;
  if (!w0 || !h0) throw new Error('图片尺寸为 0，文件可能已损坏');

  const scale = Math.min(1, MAX_LOAD_SIDE / Math.max(w0, h0));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w0 * scale));
  c.height = Math.max(1, Math.round(h0 * scale));
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, c.width, c.height);
  const idata = ctx.getImageData(0, 0, c.width, c.height);
  const gray = dip.grayFromImageData(idata);
  return { gray, color: { w: c.width, h: c.height, d: idata.data }, w: w0, h: h0 };
}

/* ------------------------------------------------------------------ */
/* 竖条纹检测：列均值剖面 + 周期搜索                                    */
/* ------------------------------------------------------------------ */

/**
 * 为什么不用整幅 2D 频谱：demo 样图里的竖条纹周期只有约 7 px（1400 宽的原图下），
 * 缩到 256×256 做 FFT 时会被混叠抹掉，频谱上根本看不到。
 *
 * 为什么只用列方向：文档的文本行本身就是行方向的周期结构，
 * 用行剖面会对所有单证都误报；列方向几乎没有天然的周期结构。
 *
 * 做法：整幅图按列求均值 → 减掉 31 邻域滑动均值去趋势 → Hann 窗 →
 *       在周期 4~120 px 上扫描，取最大分量与平均分量之比。
 */
function stripeScore(g) {
  const { w, h } = g;

  const prof = new Float64Array(w);
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let y = 0; y < h; y++) s += g.d[y * w + x];
    prof[x] = s / h;
  }

  const win = 31;
  const det = new Float64Array(w);
  for (let x = 0; x < w; x++) {
    let s = 0;
    let n = 0;
    for (let k = x - win; k <= x + win; k++) {
      if (k >= 0 && k < w) { s += prof[k]; n++; }
    }
    det[x] = prof[x] - s / n;
  }

  const pad = win;
  const n = w - 2 * pad;
  if (n < 64) return { score: 0, period: 0 };

  const sig = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    sig[i] = det[pad + i] * hann;
  }

  let maxAmp = 0;
  let maxPeriod = 0;
  let sum = 0;
  let cnt = 0;

  for (let P = 4; P <= 120; P += 0.25) {
    const w0 = (2 * Math.PI) / P;
    const c0 = Math.cos(w0);
    const s0 = Math.sin(w0);
    let c = 1;
    let s = 0;
    let re = 0;
    let im = 0;
    for (let i = 0; i < n; i++) {
      const v = sig[i];
      re += v * c;
      im -= v * s;
      const nc = c * c0 - s * s0;
      s = s * c0 + c * s0;
      c = nc;
    }
    const amp = Math.hypot(re, im);
    sum += amp;
    cnt++;
    if (amp > maxAmp) { maxAmp = amp; maxPeriod = P; }
  }

  return { score: maxAmp / (sum / cnt + 1e-9), period: maxPeriod };
}

const STRIPE_THRESHOLD = 8;

/* ------------------------------------------------------------------ */
/* 主流水线                                                            */
/* ------------------------------------------------------------------ */

async function analyze(gray, name, { autoModal = false } = {}) {
  setBusy(true, '读取图像…');
  await tick();

  const mode = state.mode;
  const damage = mode === 'damage';

  try {
    const steps = [];

    // 原图直接进算法，只有超大照片才等比缩小
    const needResize = Math.max(gray.w, gray.h) > MAX_WORK_SIDE;
    const work = needResize
      ? timed(steps, `读取并缩放到 ${MAX_WORK_SIDE} 长边（超大原图）`, () => dip.resizeGray(gray, MAX_WORK_SIDE))
      : timed(steps, `按原图分辨率 ${gray.w} × ${gray.h} 直接处理（不缩放）`, () => gray);

    // 彩色容器：与 work 同尺寸，算法仍只读取灰度 work，这里只负责最终展示
    const colorWork = state.color
      ? (state.color.w === work.w && state.color.h === work.h
        ? state.color
        : resizeColorTo(state.color, work.w, work.h))
      : null;
    let colorFixed = colorWork;

    await tick();
    setBusy(true, '计算全局与局部质检指标…');
    const metrics = timed(
      steps,
      damage ? '质检指标：对焦锐度 / 曝光 / 反光占比' : '质检指标：清晰度 / 曝光 / 对比度 / 倾斜角 / 占幅比 / 阴影面积',
      () => dip.qcMetrics(work, { mode }),
    );
    const localQC = timed(steps, '局部网格质检（定位模糊 / 暗部 / 反光区）', () => dip.analyzeLocalQuality(work, 4, 3, { mode }));
    const assess = dip.assessQuality(metrics, localQC.issueRegions.length, localQC.lightSpread, { mode });

    await tick();
    setBusy(true, damage ? '增强损伤细节…' : '几何纠偏与空间居中…');
    let fixed = work;
    let centered = false;

    if (damage) {
      // 车损、设备照没有「正」可言，也不该裁掉周围环境——现场关系本身就是证据
      skipped(steps, '几何纠偏：损伤照无正方向，跳过');
      skipped(steps, '空间居中：损伤照保留原始构图，跳过');
    } else {
      // 置信度太低（文字侧躺/纸面几乎无字）时角度只是噪声，宁可不转也不转歪；
      // 文字整体侧躺时仍先按纸面倾角扶正纸张（不做 90° 翻正，横竖方向无法判断）。
      if (Math.abs(metrics.skew) >= 0.5 && metrics.skewConfidence >= dip.SKEW_CONF_MIN) {
        const note = metrics.sideways ? '，文字仍侧躺 90° 需手动转正' : '';
        fixed = timed(steps, `几何纠偏 ${metrics.skew.toFixed(1)}°${note}（双线性旋转）`, () => dip.rotateGray(work, metrics.skew));
        if (colorFixed) colorFixed = rotateColor(colorFixed, metrics.skew);
      } else if (metrics.sideways) {
        skipped(steps, '几何纠偏：检测到文字侧躺 90°，未自动旋转（横竖方向未知），请转正后重拍或重新上传');
      } else {
        skipped(steps, metrics.skewConfidence < dip.SKEW_CONF_MIN
          ? `几何纠偏：倾斜估计置信度 ${metrics.skewConfidence.toFixed(2)} 过低（文字可能侧躺），跳过`
          : '几何纠偏：倾斜可忽略，跳过');
      }

      // 纠偏前已确认单证占幅 ≥65% 时，即使旋转后重新定位面积掉到 65% 以下
      // 也继续做白底居中（单证2这类倾斜侧躺照，白底纠偏后的观感更干净）。
      const centeredRes = timed(steps, '空间变换：主体定位与居中裁切', () => dip.centerDocument(fixed, 20, {
        force: metrics.docAreaRatio >= 0.65,
      }));
      fixed = centeredRes.img;
      if (colorFixed) colorFixed = centerColor(colorFixed, centeredRes.geom);
      centered = centeredRes.shifted;
      if (!centered) {
        steps[steps.length - 1].skip = true;
        steps[steps.length - 1].label = metrics.docAreaRatio < 0.65
          ? '空间居中：主体占幅不足 65%，保留原始构图（避免白边与主体缩小）'
          : '空间居中：主体已居中，无需裁切';
      }
    }

    await tick();
    setBusy(true, '去噪与增强…');
    const noise = dip.estimateImpulseNoise(fixed);
    const noiseRatio = noise.ratio;
    let out = fixed;
    if (noise.ratio > 0.008) {
      out = timed(steps, `中值滤波（检出 ${(noise.ratio * 100).toFixed(1)}% 脉冲噪点）`, () => dip.medianBlur(fixed, 1));
    } else {
      skipped(steps, '中值滤波：画面无明显椒盐噪点，跳过以保细节');
    }

    const blurT = damage ? 45 : 75;
    if (dip.needsTextSharpen(metrics, mode)) {
      const sharpenLabel = metrics.blurVar < blurT
        ? 'USM 锐化（适度补偿失焦）'
        : 'USM 字迹边缘增强（轻度发软，按归一化清晰度触发）';
      out = timed(steps, sharpenLabel, () => dip.unsharpMask(out, 0.6, 1.0, 4));
    } else {
      skipped(steps, 'USM 锐化：清晰度达阈值，跳过');
    }

    const contrastT = damage ? 20 : 35;
    if (metrics.std < contrastT) {
      out = timed(steps, '线性拉伸（百分位 1–99，提升对比度）', () => dip.linearStretch(out, 1, 99));
    } else {
      skipped(steps, '线性拉伸：对比度达阈值，跳过');
    }

    // 单证看重「纸面平整」，用除法校正拉平阴影；损伤照保留原始明暗——
    // 阴影里的凹陷/划痕本来靠明暗层次体现，拉平反而丢细节，所以不自动去阴影。
    const shadowWanted = !damage && (localQC.lightSpread > 20 || metrics.darkRatio > 0.03);
    let shadowSkipped = false;
    if (shadowWanted) {
      // 阴影弱化本质是「把局部背景拉平到 232」：若画面里有大面积深色物体（设备、箱子、
      // 桌面），它的局部背景就是它自己，会被整体拉到近白 → 严重过曝。所以先算候选结果，
      // 检测「暗部被大幅提亮」或「接近纯白」的比例，超阈值就放弃校正、保留原始影调。
      const beforeShadow = out;
      const cand = timed(steps, '阴影弱化（中值背景估计 + 光照校正）', () => dip.softShadowRemove(out, 1));
      const nShadow = beforeShadow.d.length;
      let lifted = 0, clipped = 0, brightAfter = 0;
      for (let i = 0; i < nShadow; i++) {
        const a = cand.d[i], b = beforeShadow.d[i];
        if (a >= 250) clipped++;
        if (a >= 240) brightAfter++;
        // 只统计「本来就很暗、却被拉成近白」的像素：正常单证阴影里的纸面通常
        // 在 130 以上，不会被误计入；深色物体（书、箱子、设备）才会触发。
        if (b < 130 && a > 210) lifted++;
      }
      if (lifted / nShadow > 0.12 || clipped / nShadow > 0.15 || brightAfter / nShadow > 0.35) {
        const lastStep = steps[steps.length - 1];
        lastStep.skip = true;
        lastStep.label = '阴影弱化：校正会导致大面积暗部过曝，跳过以保留原始影调';
        shadowSkipped = true;
      } else {
        out = cand;
      }
    } else {
      skipped(steps, damage ? '阴影处理：损伤照保留原始明暗，跳过以免丢失细节' : '阴影处理：光照均匀，跳过');
    }

    await tick();
    let stripe = { score: 0, period: 0 };
    if (damage) {
      skipped(steps, '竖条纹检测：损伤照不判摩尔纹，跳过');
    } else {
      setBusy(true, '检测周期性条纹…');
      stripe = timed(steps, '竖条纹检测（列剖面周期搜索）', () => stripeScore(work));
    }

    // 提示系统需要“条纹 / 噪点 / 阴影是否跳过”这些后算出来的指标，所以放在它们之后
    const feedback = dip.buildActionableFeedback(metrics, localQC, { centered, mode, stripe, noiseRatio, shadowSkipped });

    await tick();
    let spec = null;
    if (damage) {
      skipped(steps, '频域分析：损伤照不展示频谱，跳过');
    } else {
      setBusy(true, '频域分析…');
      spec = timed(steps, '频域分析（256×256 FFT + 峰值检测）', () => {
        const F = dip.fft2(work, 256);
        return {
          F,
          spectrum: dip.spectrumImage(F),
          peaks: dip.topFrequencies(F, 2, 6),
        };
      });
    }

    // 输出彩色：几何已同步到 colorFixed，增强用「增强后/增强前」亮度比值回写 RGB
    let colorOut = colorFixed;
    if (colorFixed && out !== fixed && colorFixed.w === out.w && colorFixed.h === out.h) {
      colorOut = ratioColor(colorFixed, fixed, out);
    }

    state.result = {
      work, fixed, out, colorWork, colorOut,
      metrics, assess, steps, spec, stripe, localQC, feedback, centered, name, mode,
    };
    state.views.clear();

    renderAll();

    // 单证的「合格线」高（文字必须能读），损伤照只看能不能看清损处，没必要苛责构图
    const needModal = damage
      ? assess.score < 75 || localQC.issueRegions.length > 0
      : assess.score < 85 || localQC.issueRegions.length > 0 || metrics.docAreaRatio < 0.85;
    if (autoModal && needModal) {
      showQcModal(state.result);
    }
  } finally {
    setBusy(false);
  }
}

/* ------------------------------------------------------------------ */
/* 中间过程视图（按需计算并缓存）                                       */
/* ------------------------------------------------------------------ */

function viewDefs(r) {
  const defs = {
    issues: {
      label: '问题定位',
      build: () => ({
        kind: 'gray',
        img: r.work,
        issueRegions: r.localQC.issueRegions,
        hint: r.localQC.issueRegions.length
          ? `在 4×3 空间网格中共圈出 <b>${r.localQC.issueRegions.length}</b> 处局部异常（红=模糊、橙=偏暗、金=反光），可对照下方改进建议重拍。`
          : '4×3 空间网格未检出局部模糊、偏暗或反光区域，整体拍摄质量均匀。',
      }),
    },

    gray: {
      label: '灰度',
      build: () => ({
        kind: 'gray',
        img: r.work,
        hint: '按 <b>0.299R + 0.587G + 0.114B</b> 加权转灰度——人眼对绿色最敏感，直接取平均会让红色印章显得过暗。',
      }),
    },

    shadow: {
      label: '弱化阴影',
      build: () => ({
        kind: 'gray',
        img: dip.softShadowRemove(r.fixed, 1),
        hint: '先用中值滤波压掉细小文字笔画、只留下纸面亮度，再用轻量高斯估计光照背景并做除法校正，<b>完全拉平阴影</b>——保留纸张纹理与印章细节，不靠二值化漂白。',
      }),
    },

    binary: {
      label: '二值 Otsu',
      build: () => {
        const th = dip.otsuThreshold(r.work);
        const b = dip.binarize(r.work, th);
        return {
          kind: 'binary',
          img: b,
          hint: `Otsu 在直方图上找<b>类间方差最大</b>的阈值，自动定为 <b>${th}</b>。黑色为墨迹，白色为纸张——后续的连通域、文本行切分都基于这张图。`,
        };
      },
    },

    spectrum: {
      label: '频谱',
      build: () => {
        const size = r.spec.spectrum.w;
        const half = size / 2;
        // spectrumImage 做了象限移位：显示坐标 = 源坐标 - half
        const wrap = (v) => ((v % size) + size) % size;
        const marks = r.spec.peaks.map((p) => ({ x: wrap(p.x - half), y: wrap(p.y - half) }));
        const hasStripe = r.stripe.score >= STRIPE_THRESHOLD;
        return {
          kind: 'gray',
          img: r.spec.spectrum,
          marks,
          hint: `对数幅度谱，低频在中心，红圈是自动找到的<b>最亮非中心分量</b>。${
            hasStripe
              ? `这张图有周期约 <b>${r.stripe.period.toFixed(1)} px</b> 的竖条纹——周期太短，缩到 256×256 后被<b>混叠</b>抹掉了，所以频谱上反而看不出来。条纹判据改用列剖面（见右侧指标）。`
              : '没有检出周期性条纹（列剖面判据见右侧指标）。'
          }`,
        };
      },
    },

    edges: {
      label: '边缘 Canny',
      build: () => {
        const e = dip.canny(r.work, 40, 100, 1.2);
        return {
          kind: 'binary',
          img: e,
          hint: '高斯平滑 → Sobel 求梯度 → <b>非极大值抑制</b>把脊线细化到单像素 → 双阈值 + 滞后连接。白线是保留下的边缘，用于检查文字与纸张边界是否清晰；占幅比只在画面四周真的能看到桌面时才定位纸边，纸铺满取景框时不会把表格线当成纸边。',
        };
      },
    },

    comps: {
      label: '连通域',
      build: () => {
        const th = dip.otsuThreshold(r.work);
        const b = dip.binarize(r.work, th);
        const { comps } = dip.connectedComponents(b, 40);
        const top = comps.slice(0, 8);
        return {
          kind: 'binary',
          img: b,
          boxes: top,
          hint: `8 邻域标记出 <b>${comps.length}</b> 个连通域，金框标出面积最大的 ${top.length} 个。面积最大那个通常是表格框或印章，用它就能定位「单据主体在哪」。`,
        };
      },
    },

    notch: {
      label: '频域去条纹',
      build: () => {
        const peaks = r.spec.peaks;
        if (!peaks.length) {
          return { kind: 'gray', img: r.work, hint: '没找到明显的周期分量，无需陷波。' };
        }
        const filtered = dip.notchFilter(r.spec.F, peaks[0].x, peaks[0].y, 3);
        const back = dip.ifft2(filtered);
        return {
          kind: 'gray',
          img: back,
          hint: '把找出的那对<b>共轭对称亮点</b>清零，再逆变换回空间域。只掐掉一个频率，其余全部保留——这是频域滤波比空间域均值滤波更“精准”的地方。图会变成 256×256 的片段。',
        };
      },
    },

    redact: {
      label: '脱敏',
      build: () => {
        const rects = dip.detectNumberLines(r.work);
        const img = rects.length ? dip.redactRects(r.work, rects, 'block') : r.work;
        return {
          kind: 'gray',
          img,
          boxes: rects,
          hint: rects.length
            ? `定位到 <b>${rects.length}</b> 处「等宽字符串」（证件号、保单号这类），已涂黑。注意：这是几何启发式，<b>不是 OCR</b>，会有误判。`
            : '这一张没定位到符合「等宽字符串」特征的区域——可能是合成样图里没有长号码，也可能是启发式漏了。这正是它作为规则方法的局限。',
        };
      },
    },
  };

  if (r.mode === 'damage') {
    // 损伤照用不到单证那一套：没有文本行可切、不判摩尔纹、也不需要脱敏证件号，
    // 也不自动做阴影拉平（会抹掉凹陷/划痕的明暗层次）。
    delete defs.shadow;
    delete defs.binary;
    delete defs.spectrum;
    delete defs.notch;
    delete defs.comps;
    delete defs.redact;
  }

  return defs;
}

function renderView(key) {
  const r = state.result;
  if (!r) return;

  const defs = viewDefs(r);
  const def = defs[key];
  if (!def) return;

  if (!state.views.has(key)) state.views.set(key, def.build());
  const v = state.views.get(key);

  const ctx = paint($('cv-mid'), v.kind, v.img);
  if (v.boxes) drawBoxes(ctx, v.boxes);
  if (v.marks) drawMarks(ctx, v.marks);
  if (v.issueRegions) drawIssueRegions(ctx, v.issueRegions);

  $('mid-hint').innerHTML = v.hint;

  for (const btn of $('tabs').querySelectorAll('.tab')) {
    btn.setAttribute('aria-selected', btn.dataset.key === key ? 'true' : 'false');
  }
}

function buildTabs() {
  const r = state.result;
  if (!r) return;
  const defs = viewDefs(r);
  const bar = $('tabs');
  bar.innerHTML = '';
  Object.entries(defs).forEach(([key, def], i) => {
    const b = document.createElement('button');
    b.className = 'tab';
    b.type = 'button';
    b.dataset.key = key;
    b.textContent = def.label;
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', i === 0 ? 'true' : 'false');
    b.addEventListener('click', () => renderView(key));
    bar.appendChild(b);
  });
}

/* ------------------------------------------------------------------ */
/* 渲染：结果图 / 结论 / 流水线                                         */
/* ------------------------------------------------------------------ */

function renderOut() {
  const r = state.result;
  if (!r) return;
  const isResult = state.showing === 'result';
  const img = isResult ? r.out : r.work;
  const colorImg = isResult ? r.colorOut : r.colorWork;
  if (colorImg) paintColor($('cv-out'), colorImg);
  else paint($('cv-out'), 'gray', img);
  $('toggle-out').textContent = isResult ? '看原图' : '看结果';
  $('out-hint').innerHTML = isResult
    ? (r.mode === 'damage'
      ? '流水线输出：中值去噪 →（按需）USM 锐化 / 线性拉伸（不纠偏、不裁白底、不做阴影拉平，保留原始彩色与明暗层次）。'
      : '流水线输出：纠偏 → 中值去噪 →（按需）USM 锐化 / 线性拉伸 / 阴影弱化，保留原始彩色。')
    : `未经处理的输入（${r.work.w} × ${r.work.h}，按原分辨率处理），方便左右对比。`;
}

function renderVerdict() {
  const { metrics: m, assess: a, stripe } = state.result;

  $('ring').style.setProperty('--p', String(a.score));
  $('score').textContent = String(a.score);

  const lv = $('level');
  lv.textContent = a.level;
  lv.dataset.lv = a.score >= 85 ? 'ok' : a.score >= 65 ? 'warn' : 'bad';

  const stripeFlag = stripe.score >= STRIPE_THRESHOLD;

  // dip.js 的 assessQuality 只覆盖模糊/曝光/对比度/倾斜/墨量，
  // 不含周期性条纹，所以这里单独补一条，并注明评分未计入——保持诚实。
  const issues = a.issues.slice();
  if (stripeFlag) {
    issues.unshift({
      level: '一般',
      text: `检出周期约 ${stripe.period.toFixed(1)} px 的竖条纹，笔画边缘发毛，会拉低 OCR 识别率（评分模型未计入此项）`,
    });
  }

  const ul = $('issues');
  ul.innerHTML = '';
  if (!issues.length) {
    const li = document.createElement('li');
    li.className = 'ok';
    li.textContent = '未发现明显问题，可以直接入档。';
    ul.appendChild(li);
  } else {
    for (const it of issues) {
      const li = document.createElement('li');
      li.dataset.sev = it.level;
      const sev = document.createElement('span');
      sev.className = 'sev';
      sev.textContent = it.level;
      const txt = document.createElement('span');
      txt.textContent = it.text;
      li.append(sev, txt);
      ul.appendChild(li);
    }
  }

  const r = state.result;
  const damage = r.mode === 'damage';
  const lqc = r.localQC || {};
  const spread = lqc.lightSpread ?? 0;

  const work = r.work;
  const processed = `${work.w} × ${work.h}`;
  const src = state.srcSize;
  const fullRes = !src || (src.w === work.w && src.h === work.h);

  const rows = damage
    ? [
      ['对焦锐度（拉普拉斯方差）', m.blurVar.toFixed(1), m.blurVar < 45 ? '< 45 判为偏软' : '≥ 45 合格'],
      ['亮度均值', m.mean.toFixed(1), m.mean < 60 ? '偏暗' : m.mean > 215 ? '过曝' : '正常'],
      ['反光 / 过曝占比', `${(m.brightRatio * 100).toFixed(1)}%`, m.brightRatio > 0.12 ? '可能遮挡划痕' : '正常'],
      ['明暗差（4×3 网格）', spread.toFixed(0), spread > 55 ? '光照不均' : '均匀'],
      ['纹理基准（区块中位数）', lqc.blurRef ? lqc.blurRef.toFixed(0) : '—', '低于其 55% 的区块判为偏软'],
      ['处理分辨率', processed, fullRes ? '原图逐像素' : '超出上限已缩放'],
    ]
    : [
      ['清晰度（拉普拉斯方差）', m.blurVar.toFixed(1), m.blurVar < 75 ? '< 75 判为模糊' : `≥ 75 合格（归一化 ${(m.sharpRatio ?? 0).toFixed(2)}）`],
      ['亮度均值', m.mean.toFixed(1), m.mean < 85 ? '偏暗' : m.mean > 200 ? '过曝' : '正常'],
      ['对比度（标准差）', m.std.toFixed(1), m.std < 35 ? '< 35 偏低' : '正常'],
      ['文字方向', m.sideways ? '侧躺 90°' : '正常横向', m.sideways ? '文字竖向，需旋转后重拍' : '文字横向排布'],
      ['倾斜角', `${m.skew.toFixed(1)}°`, m.sideways ? '文字侧躺，倾斜角未采用' : m.skewConfidence < dip.SKEW_CONF_MIN ? `置信度 ${m.skewConfidence.toFixed(2)}，过低未采用` : `置信度 ${m.skewConfidence.toFixed(2)}`],
      ['票据占画面比', `${((m.docAreaRatio ?? 1) * 100).toFixed(0)}%`, (m.docAreaRatio ?? 1) < 0.85 ? '< 85% 偏小' : '构图充足'],
      ['阴影面积（占有效单证）', `${((m.shadowAreaRatio ?? 0) * 100).toFixed(1)}%`, (m.shadowAreaRatio ?? 0) > 0.30 ? '> 30% 阴影明显' : (m.shadowAreaRatio ?? 0) > 0.05 ? '局部阴影' : '光照均匀'],
      ['明暗差（4×3 网格）', spread.toFixed(0), spread > 38 ? '光照不均' : '均匀'],
      ['墨迹占比', `${(m.inkRatio * 100).toFixed(1)}%`, m.inkRatio < 0.01 ? '有效内容过少' : '正常'],
      [
        '竖条纹（峰值/均值）',
        stripe.score.toFixed(1),
        stripeFlag ? `≥ ${STRIPE_THRESHOLD}，周期 ${stripe.period.toFixed(1)} px` : `< ${STRIPE_THRESHOLD}，无明显条纹`,
      ],
      ['处理分辨率', processed, fullRes ? '原图逐像素' : '超出上限已缩放'],
    ];

  const dl = $('metrics');
  dl.innerHTML = '';
  for (const [k, v, note] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    const em = document.createElement('em');
    em.textContent = note;
    dd.appendChild(em);
    dl.append(dt, dd);
  }

  const fb = $('feedback');
  if (fb && state.result.feedback) {
    fb.innerHTML = '';
    for (const tip of state.result.feedback) {
      const li = document.createElement('li');
      li.className = tip.kind;
      li.textContent = tip.text;
      fb.appendChild(li);
    }
  }
}

function renderSteps() {
  const { steps } = state.result;
  const ol = $('steps');
  ol.innerHTML = '';

  const maxMs = Math.max(1, ...steps.map((s) => s.ms));

  steps.forEach((s, i) => {
    const li = document.createElement('li');

    const idx = document.createElement('span');
    idx.className = 'idx';
    idx.textContent = String(i + 1).padStart(2, '0');

    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = s.label;

    const ms = document.createElement('span');
    ms.className = 'ms';
    ms.textContent = s.skip ? '跳过' : `${s.ms.toFixed(0)} ms`;

    li.append(idx, name, ms);

    if (!s.skip && s.ms > 0) {
      const bar = document.createElement('div');
      const pct = Math.max(2, Math.round((s.ms / maxMs) * 100));
      bar.className = 'bar';
      bar.style.width = `${pct}%`;
      bar.style.maxWidth = '100%';
      li.appendChild(bar);
    }

    ol.appendChild(li);
  });

  const totalEl = $('total-ms');
  if (totalEl) {
    const total = steps.reduce((acc, s) => acc + (s.ms || 0), 0);
    totalEl.textContent = `总耗时 ${total.toFixed(0)} ms`;
  }

  $('btn-report').disabled = false;
  $('btn-copy').disabled = false;
  const dlImg = $('btn-download-img');
  if (dlImg) dlImg.disabled = false;
  const openModal = $('btn-open-modal');
  if (openModal) openModal.disabled = false;
}

function showQcModal(r) {
  const dlg = $('qc-modal');
  if (!dlg) return;
  const a = r.assess;
  const good = r.mode === 'damage' ? 75 : 85;
  const pass = r.mode === 'damage' ? 55 : 65;
  $('modal-title').textContent = a.score >= good
    ? '拍摄质量良好'
    : a.score >= pass
      ? '拍摄有瑕疵，建议按提示微调'
      : '拍摄质量不达标，建议重拍';
  $('modal-score').textContent = `${a.score} 分`;
  const lv = $('modal-level');
  lv.textContent = a.level;
  lv.dataset.lv = a.score >= 85 ? 'ok' : a.score >= 65 ? 'warn' : 'bad';

  const ctx = paint($('cv-modal'), 'gray', r.work);
  if (r.localQC && r.localQC.issueRegions.length) {
    drawIssueRegions(ctx, r.localQC.issueRegions);
  }

  const ulIssues = $('modal-issues');
  ulIssues.innerHTML = '';
  if (!a.issues.length) {
    const li = document.createElement('li');
    li.className = 'ok';
    li.textContent = '未发现明显扣分项。';
    ulIssues.appendChild(li);
  } else {
    for (const it of a.issues) {
      const li = document.createElement('li');
      li.dataset.sev = it.level;
      const sev = document.createElement('span');
      sev.className = 'sev';
      sev.textContent = it.level;
      const txt = document.createElement('span');
      txt.textContent = it.text;
      li.append(sev, txt);
      ulIssues.appendChild(li);
    }
  }

  const ulFb = $('modal-feedback');
  ulFb.innerHTML = '';
  for (const tip of r.feedback) {
    const li = document.createElement('li');
    li.className = tip.kind;
    li.textContent = tip.text;
    ulFb.appendChild(li);
  }

  if (typeof dlg.showModal === 'function' && !dlg.open) dlg.showModal();
}

function renderSourceMeta(src) {
  const r = state.result;
  $('src-meta').textContent = `原始 ${src.w} × ${src.h}`;
  const same = r && r.work.w === src.w && r.work.h === src.h;
  const how = !r
    ? ''
    : same
      ? '按<b>原图分辨率</b>逐像素处理，未做任何缩放。'
      : `原图超过 ${MAX_WORK_SIDE} 长边，已等比缩到 ${r.work.w} × ${r.work.h} 后处理（超大照片的保底保护）。`;
  $('src-hint').innerHTML = `文件：<b>${escapeHtml(state.name)}</b>。${how}`;
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderAll() {
  const r = state.result;
  const srcCtx = r.colorWork ? paintColor($('cv-src'), r.colorWork) : paint($('cv-src'), 'gray', r.work);
  if (r.localQC && r.localQC.issueRegions.length) {
    drawIssueRegions(srcCtx, r.localQC.issueRegions);
  }
  renderOut();
  buildTabs();
  renderView('issues');
  renderVerdict();
  renderSteps();
}

/* ------------------------------------------------------------------ */
/* 报告                                                                */
/* ------------------------------------------------------------------ */

function makeReport() {
  const r = state.result;
  const stepLabels = r.steps.map((s) => (s.skip ? `${s.label}` : `${s.label} —— ${s.ms.toFixed(0)} ms`));

  let md = dip.buildReportMarkdown({
    metrics: r.metrics,
    assessment: r.assess,
    steps: stepLabels,
    fileName: r.name,
    redactions: [],
  });

  const modeLabel = r.mode === 'damage'
    ? '设备 / 车损现场照（材质纹理标准：模糊阈值 45，不判倾斜与占幅）'
    : '凭据 / 单证（文字笔画标准：模糊阈值 75，含倾斜与占幅判定）';
  md = md.replace('- 文件：', `- 质检对象：${modeLabel}\n- 文件：`);

  const src = state.srcSize;
  const resLine = src
    ? (src.w === r.work.w && src.h === r.work.h
      ? `原图 ${src.w} × ${src.h}，按原分辨率逐像素处理，未缩放`
      : `原图 ${src.w} × ${src.h}，超出 ${MAX_WORK_SIDE} 长边上限，处理时缩放到 ${r.work.w} × ${r.work.h}`)
    : `${r.work.w} × ${r.work.h}`;
  md = md.replace('- 尺寸：', `- 处理分辨率：${resLine}\n- 尺寸：`);

  if (r.mode !== 'damage' && r.stripe) {
    const ratio = r.stripe.score;
    md = md.replace(
      '## 处理流水线',
      `## 频域附加指标\n\n- 竖条纹检测（列剖面峰值/均值）= ${ratio.toFixed(1)}，周期 ${r.stripe.period.toFixed(1)} px（阈值 ${STRIPE_THRESHOLD}）\n\n## 处理流水线`,
    );
  }

  return md;
}

function download(name, text) {
  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

async function loadFromUrl(url, name, opts = {}) {
  showNotice('');
  try {
    const { gray, color, w, h } = await imageToGray(url);
    state.gray = gray;
    state.color = color;
    state.name = name;
    state.fromSample = !!opts.fromSample;
    state.srcSize = { w, h };
    const meta = { w, h };
    await analyze(gray, name, opts);
    renderSourceMeta(meta);
    setBusy(false);
  } catch (err) {
    setBusy(false);
    showNotice(
      `<b>读图失败。</b>如果你是把 <code>demo.html</code> 直接双击打开的（地址栏是 <code>file://</code>），浏览器会因为安全策略拒绝读取图片。` +
      `请在项目目录下执行 <code>python -m http.server 8080</code>，然后访问 <code>http://localhost:8080/demo.html</code>。<br><small>${escapeHtml(err.message)}</small>`,
    );
  }
}

/* ------------------------------------------------------------------ */
/* 质检对象：单证 / 损伤照（两套完全不同的判定标准）                    */
/* ------------------------------------------------------------------ */

function applyModeUI() {
  const info = MODE_INFO[state.mode];
  const damage = state.mode === 'damage';

  const seg = $('mode-seg');
  if (seg) {
    for (const b of seg.querySelectorAll('.seg-btn')) {
      const on = b.dataset.mode === state.mode;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    }
  }

  const tip = $('mode-tip');
  if (tip) tip.innerHTML = info.tip;

  const lbl = $('file-label');
  if (lbl) lbl.textContent = info.upload;

  // 两种模式都保留「演示样图」行：单证模式给四张单证样图，设备模式给损伤特写
  const samples = $('samples');
  if (samples) samples.hidden = false;
  const samplesLbl = $('samples-lbl');
  if (samplesLbl) samplesLbl.hidden = false;
  const damageHint = $('damage-hint');
  if (damageHint) damageHint.hidden = true;

  const camTip = $('cam-live-tip');
  if (camTip) camTip.textContent = info.camHint;

  // 首屏标题不随模式变化，统一为「报销单证/设备损伤图像质检与反馈」
  const title = $('hero-title');
  if (title) title.textContent = '报销单证/设备损伤图像质检与反馈';
  const lead = $('hero-lead');
  if (lead) {
    lead.textContent = damage
      ? '上传或拖入现场拍摄的车损 / 物损照片，自动完成对焦、曝光、反光与明暗差的量化质检，并按损伤类型给出重拍建议。'
      : '上传或拖入手机拍摄的单证照片，自动完成纠偏、去噪、对比度增强、条纹检测与质检评分。';
  }
}

/**
 * 切换质检对象。
 * 已经载入过图片就直接用新标准重跑一遍——用户能立刻看到同一张图在两套标准下的分数差异，
 * 这正是「设备照分数过低」那个问题的直观解释。
 */
function setMode(mode, { rerun = true } = {}) {
  if (mode !== 'document' && mode !== 'damage') return;
  const changed = state.mode !== mode;
  state.mode = mode;
  try { localStorage.setItem('claimvision.mode', mode); } catch { /* 隐私模式下忽略 */ }
  applyModeUI();
  renderSamples(mode);

  if (changed && rerun) {
    if (state.fromSample || !state.gray) {
      // 当前是演示样图（或还没加载图）：换成对应模式的默认样图
      const first = samplesOf(mode)[0];
      loadFromUrl(first.file, first.name, { fromSample: true });
      return;
    }
    // 用户自己上传/拍摄的图：保留图片，用新标准原地重跑，对比两套标准的分数差异
    for (const el of $('samples')?.querySelectorAll('.sample') || []) el.setAttribute('aria-pressed', 'false');
    analyze(state.gray, state.name, { autoModal: false }).then(() => {
      if (state.srcSize) renderSourceMeta(state.srcSize);
    });
  }
}

function setupMode() {
  const seg = $('mode-seg');
  if (seg) {
    seg.addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (btn) setMode(btn.dataset.mode);
    });
  }
  try {
    const saved = localStorage.getItem('claimvision.mode');
    if (saved === 'damage' || saved === 'document') state.mode = saved;
  } catch { /* 隐私模式下忽略 */ }
  applyModeUI();
}

function renderSamples(mode) {
  const box = $('samples');
  if (!box) return;
  box.innerHTML = '';
  samplesOf(mode).forEach((s, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sample';
    b.setAttribute('aria-pressed', i === 0 ? 'true' : 'false');
    b.innerHTML = `<img src="${s.file}" alt="" loading="lazy" /><span class="t"><b>${s.name}</b><small>预期：${s.expect}</small></span>`;
    b.addEventListener('click', async () => {
      for (const el of box.querySelectorAll('.sample')) el.setAttribute('aria-pressed', 'false');
      b.setAttribute('aria-pressed', 'true');
      setBusy(true, '读取样图…');
      await loadFromUrl(s.file, s.name, { fromSample: true });
    });
    box.appendChild(b);
  });
}

function setupSamples() {
  renderSamples(state.mode);
}

/* ---- 上传：按钮选文件 + 整页拖拽 ---- */

const IMAGE_EXT = /\.(jpe?g|png|webp|bmp|gif|avif)$/i;

async function acceptFile(f) {
  if (!f) return;
  const name = f.name || '上传的图片';

  if (/\.hei[cf]$/i.test(name)) {
    showNotice(
      '<b>HEIC 格式浏览器解不了。</b>iPhone 默认存 HEIC，先在「设置 → 相机 → 格式」改成「兼容性最佳」，' +
      '或把照片导出成 JPG 再上传。',
    );
    return;
  }
  if (!/^image\//.test(f.type || '') && !IMAGE_EXT.test(name)) {
    showNotice('<b>这不是图片文件。</b>请选择 JPG / PNG / WebP 格式的单证照片。');
    return;
  }

  for (const el of $('samples').querySelectorAll('.sample')) el.setAttribute('aria-pressed', 'false');
  const url = URL.createObjectURL(f);
  setBusy(true, '读取上传的图片…');
  try {
    await loadFromUrl(url, name, { autoModal: true });
  } finally {
    URL.revokeObjectURL(url);
  }
}

function setupDrop() {
  let depth = 0;
  const carriesFiles = (e) => Array.from((e.dataTransfer && e.dataTransfer.types) || []).includes('Files');

  window.addEventListener('dragenter', (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    depth++;
    document.body.classList.add('drop-active');
  });
  window.addEventListener('dragover', (e) => {
    if (carriesFiles(e)) e.preventDefault();   // 不拦 dragover，浏览器会直接打开这张图
  });
  window.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) document.body.classList.remove('drop-active');
  });
  window.addEventListener('drop', (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    depth = 0;
    document.body.classList.remove('drop-active');
    acceptFile(e.dataTransfer.files && e.dataTransfer.files[0]);
  });
}

/* ------------------------------------------------------------------ */
/* 本地摄像头实时采集（兼容手机前后摄与电脑摄像头）                     */
/* ------------------------------------------------------------------ */

const cam = {
  stream: null,
  facing: 'environment',
  timer: null,
};

function stopCamera() {
  if (cam.timer) { clearInterval(cam.timer); cam.timer = null; }
  if (cam.stream) {
    for (const t of cam.stream.getTracks()) t.stop();
    cam.stream = null;
  }
  const panel = $('cam-panel');
  if (panel) panel.hidden = true;
}

function sampleLiveFrame(video) {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return;
  const scale = Math.min(1, 320 / Math.max(vw, vh));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(vw * scale));
  c.height = Math.max(1, Math.round(vh * scale));
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, c.width, c.height);
  const g = dip.grayFromImageData(ctx.getImageData(0, 0, c.width, c.height));
  const damage = state.mode === 'damage';
  const m = dip.qcMetrics(g, { mode: state.mode });

  const badge = $('cam-live-badge');
  const tip = $('cam-live-tip');
  const darkT = damage ? 60 : 65;
  const brightT = damage ? 218 : 215;
  const blurT = damage ? 45 : 35;
  if (m.mean < darkT) {
    badge.textContent = '光线偏暗';
    tip.textContent = damage
      ? `当前亮度均值 ${m.mean.toFixed(0)} 偏暗，损伤细节会糊在阴影里，建议开补光灯或用车灯照亮。`
      : `当前亮度均值 ${m.mean.toFixed(0)} 偏暗，建议调亮环境灯光后再拍。`;
  } else if (m.mean > brightT) {
    badge.textContent = '画面过曝';
    tip.textContent = damage
      ? `当前亮度均值 ${m.mean.toFixed(0)} 过曝，高光会盖住划痕，建议换个角度避开反光。`
      : `当前亮度均值 ${m.mean.toFixed(0)} 过曝，请调暗灯光或避开反光。`;
  } else if (m.blurVar < blurT) {
    badge.textContent = '画面偏糊';
    tip.textContent = damage
      ? `实时锐度 ${m.blurVar.toFixed(0)}，请拿稳手机并对准损伤部位对焦。`
      : `实时清晰度 ${m.blurVar.toFixed(0)}，请拿稳手机并对准文字对焦。`;
  } else if (!damage && m.std < 35) {
    badge.textContent = '画面偏灰';
    tip.textContent = `实时对比度 ${m.std.toFixed(0)} 偏低，建议换到均匀自然光下，或避开镜头正对顶灯。`;
  } else {
    badge.textContent = `就绪 · ${damage ? '锐度' : '清晰度'} ${m.blurVar.toFixed(0)}`;
    tip.textContent = damage
      ? '对焦与补光良好，点击「拍照并质检」即可分析损伤照。'
      : '光线与清晰度良好，点击「拍照并质检」即可分析。';
  }
}

async function startCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showNotice('<b>当前浏览器或环境不支持摄像头调用。</b>请在 HTTPS 或 localhost 下使用现代浏览器打开。');
    return;
  }
  stopCamera();
  showNotice('');
  try {
    cam.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: cam.facing, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    const video = $('cam-video');
    video.srcObject = cam.stream;
    $('cam-panel').hidden = false;
    cam.timer = setInterval(() => sampleLiveFrame(video), 380);
  } catch (err) {
    showNotice(`<b>无法打开摄像头：</b>${escapeHtml(err.message || '请检查浏览器摄像头权限')}`);
  }
}

function setupCamera() {
  const btnCam = $('btn-cam');
  if (!btnCam) return;
  btnCam.addEventListener('click', startCamera);
  $('btn-cam-close').addEventListener('click', stopCamera);
  $('btn-cam-flip').addEventListener('click', () => {
    cam.facing = cam.facing === 'environment' ? 'user' : 'environment';
    startCamera();
  });
  $('btn-cam-snap').addEventListener('click', async () => {
    const video = $('cam-video');
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return;
    const c = document.createElement('canvas');
    c.width = vw;
    c.height = vh;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(video, 0, 0, vw, vh);
    const idata = ctx.getImageData(0, 0, vw, vh);
    const gray = dip.grayFromImageData(idata);
    stopCamera();
    for (const el of $('samples').querySelectorAll('.sample')) el.setAttribute('aria-pressed', 'false');
    state.gray = gray;
    state.fromSample = false;
    state.color = { w: vw, h: vh, d: idata.data };
    state.name = `摄像头采集-${cam.facing === 'user' ? '前置' : '后置'}-${state.mode === 'damage' ? '损伤照' : '单证'}`;
    state.srcSize = { w: vw, h: vh };
    await analyze(gray, state.name, { autoModal: true });
    renderSourceMeta({ w: vw, h: vh });
  });
}

function setupEvents() {
  const dlg = $('qc-modal');
  if (dlg) {
    $('btn-open-modal')?.addEventListener('click', () => {
      if (state.result) showQcModal(state.result);
    });
    $('btn-modal-close')?.addEventListener('click', () => dlg.close());
    $('btn-modal-ok')?.addEventListener('click', () => dlg.close());
    $('btn-modal-cam')?.addEventListener('click', () => {
      dlg.close();
      startCamera();
    });
    dlg.addEventListener('click', (e) => {
      if (e.target === dlg) dlg.close();
    });
  }

  $('toggle-out').addEventListener('click', () => {
    state.showing = state.showing === 'result' ? 'source' : 'result';
    renderOut();
  });

  $('file').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    acceptFile(f);
  });

  setupDrop();

  const dlImg = $('btn-download-img');
  if (dlImg) {
    dlImg.addEventListener('click', () => {
      if (!state.result) return;
      const a = document.createElement('a');
      a.href = $('cv-out').toDataURL('image/png');
      a.download = `预处理结果-${state.result.name}.png`;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => a.remove(), 200);
    });
  }

  $('btn-report').addEventListener('click', () => {
    if (!state.result) return;
    download(`质检报告-${state.result.name}.md`, makeReport());
  });

  $('btn-copy').addEventListener('click', async () => {
    if (!state.result) return;
    const text = makeReport();
    try {
      await navigator.clipboard.writeText(text);
      $('btn-copy').textContent = '已复制 ✓';
      setTimeout(() => { $('btn-copy').textContent = '复制报告文本'; }, 1600);
    } catch {
      download(`质检报告-${state.result.name}.md`, text);
    }
  });
}

setupMode();
setupSamples();
setupCamera();
setupEvents();
loadFromUrl(samplesOf(state.mode)[0].file, samplesOf(state.mode)[0].name, { fromSample: true });
