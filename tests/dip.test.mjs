/**
 * 算法单元测试 —— 不需要装任何依赖，直接 `node --test tests/`
 *
 * 这里刻意只测「数学性质」而不是「像素级快照」：
 *   快照测试一改算法就全红，反而让人不敢改；测性质才能安心重构。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import * as dip from '../src/dip.js';

/** 造一张灰度图：fn(x, y) → 0~255 */
function make(w, h, fn) {
  const d = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d[y * w + x] = fn(x, y);
  return { w, h, d };
}

const mean = (g) => {
  let s = 0;
  for (let i = 0; i < g.d.length; i++) s += g.d[i];
  return s / g.d.length;
};

test('灰度化用感知加权（纯红 → 76）', () => {
  const id = { width: 2, height: 1, data: new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255]) };
  const g = dip.grayFromImageData(id);
  assert.ok(Math.abs(g.d[0] - 76.245) < 0.01);
  assert.ok(Math.abs(g.d[1] - 149.685) < 0.01);
});

test('缩小时不放大，放大时会改变尺寸', () => {
  const g = make(100, 50, () => 128);
  assert.equal(dip.resizeGray(g, 800).w, 100);
  const r = dip.resizeGray(g, 50);
  assert.equal(r.w, 50);
  assert.equal(r.h, 25);
});

test('中值滤波能干掉椒盐噪声，同时保住矩形边', () => {
  const w = 40, h = 40;
  const g = make(w, h, (x, y) => (x >= 10 && x < 30 && y >= 10 && y < 30 ? 60 : 210));
  g.d[20 * w + 20] = 255; // 白点
  g.d[12 * w + 12] = 0;   // 黑点
  const m = dip.medianBlur(g, 1);
  assert.equal(m.d[20 * w + 20], 60);
  assert.equal(m.d[12 * w + 12], 60);
  assert.equal(m.d[2 * w + 2], 210);
});

test('高斯滤波保持整体亮度（能量守恒）', () => {
  const g = make(64, 64, (x, y) => 40 + x * 2 + y);
  const b = dip.gaussianBlur(g, 1.5);
  assert.ok(Math.abs(mean(b) - mean(g)) < 0.6);
});

test('Otsu 在双峰图上把阈值落在两峰之间', () => {
  const g = make(64, 64, (x) => (x < 32 ? 50 : 200));
  const t = dip.otsuThreshold(g);
  assert.ok(t >= 50 && t < 200, `阈值应落在 [50,200)，实际 ${t}`);
  const b = dip.binarize(g, t);
  let ink = 0;
  for (let i = 0; i < b.d.length; i++) ink += b.d[i];
  assert.equal(ink, 32 * 64); // 只有左半边算墨迹
});

test('直方图均衡后动态范围接近满格', () => {
  const g = make(64, 64, (x) => 100 + Math.round(x * 0.5)); // 100~132，很灰
  const e = dip.histEqualize(g);
  let lo = 255, hi = 0;
  for (let i = 0; i < e.d.length; i++) { lo = Math.min(lo, e.d[i]); hi = Math.max(hi, e.d[i]); }
  assert.equal(lo, 0);
  assert.equal(hi, 255);
});

test('旋转 0° 是恒等变换，旋转 90° 不改画布尺寸', () => {
  const g = make(32, 24, (x, y) => (x * 3 + y) % 256);
  const same = dip.rotateGray(g, 0);
  for (let i = 0; i < g.d.length; i++) assert.ok(Math.abs(same.d[i] - g.d[i]) < 1e-3);
  const r = dip.rotateGray(g, 90);
  assert.equal(r.w, 32);
  assert.equal(r.h, 24);
});

test('投影方差法能把 4° 的倾斜找回来，而且修正后更平', () => {
  // 5 条水平墨条
  const g = make(320, 240, (x, y) => (y % 40 < 6 ? 0 : 255));
  const tilted = dip.rotateGray(g, 4);
  const est = dip.estimateSkew(tilted);
  assert.ok(Math.abs(Math.abs(est.angle) - 4) < 0.8, `估计角应约 4°，实际 ${est.angle}`);

  const fixed = dip.rotateGray(tilted, est.angle);
  const after = dip.estimateSkew(fixed);
  assert.ok(Math.abs(after.angle) < 0.5, `修正后残余角应接近 0，实际 ${after.angle}`);

  // 行投影的方差：转正后应该更大（文本行更"扎堆"）
  const profVar = (img) => {
    const b = dip.binarize(img, dip.otsuThreshold(img));
    const p = dip.rowProfile(b);
    const m = p.reduce((a, v) => a + v, 0) / p.length;
    return p.reduce((a, v) => a + (v - m) ** 2, 0) / p.length;
  };
  assert.ok(profVar(fixed) > profVar(tilted));
});

test('FFT 正反变换能还原图像', () => {
  const g = make(64, 64, (x, y) => 128 + 60 * Math.sin((x / 64) * Math.PI * 2) * Math.cos((y / 64) * Math.PI * 2));
  const F = dip.fft2(g, 64);
  const back = dip.ifft2(F);
  let err = 0;
  for (let i = 0; i < back.d.length; i++) err += Math.abs(back.d[i] - g.d[i]);
  assert.ok(err / back.d.length < 0.01, `平均误差应接近 0，实际 ${err / back.d.length}`);
});

test('低通滤波削弱高频，陷波能清掉一对对称频率', () => {
  // 周期 8 的对角条纹：高频分量很足
  const g = make(64, 64, (x, y) => ((x + y) % 8 < 2 ? 40 : 210));
  const F = dip.fft2(g, 64);

  const sd = (img) => {
    const m = mean(img);
    let v = 0;
    for (let i = 0; i < img.d.length; i++) v += (img.d[i] - m) ** 2;
    return Math.sqrt(v / img.d.length);
  };
  const before = sd(dip.ifft2(F));

  const lp = dip.lowpassFilter(F, 0.1, 2);
  const afterLP = sd(dip.ifft2(lp));
  assert.ok(afterLP < before * 0.35, `低通后对比度应大降：${before.toFixed(1)} → ${afterLP.toFixed(1)}`);

  // 把剩下最亮的那个频率点打掉，对比度继续下降
  const top = dip.topFrequencies(lp, 1, 4)[0];
  const nf = dip.notchFilter(lp, top.x, top.y, 3);
  const afterNotch = sd(dip.ifft2(nf));
  assert.ok(afterNotch <= afterLP + 1e-6);
});

test('连通域能数清两块，并给出外接框', () => {
  const g = make(60, 40, (x, y) => {
    if (x >= 5 && x < 15 && y >= 5 && y < 15) return 0;
    if (x >= 30 && x < 55 && y >= 20 && y < 35) return 0;
    return 255;
  });
  const b = dip.binarize(g, 128);
  const { comps } = dip.connectedComponents(b, 4);
  assert.equal(comps.length, 2);
  assert.equal(comps[0].area, 25 * 15); // 按面积降序
  assert.deepEqual([comps[1].x, comps[1].y, comps[1].w, comps[1].h], [5, 5, 10, 10]);
});

test('Canny 在阶跃边上只留下一条细边', () => {
  const g = make(80, 80, (x) => (x < 40 ? 30 : 220));
  const e = dip.canny(g, 30, 80, 1.2);
  let n = 0, minX = 999, maxX = -1;
  for (let y = 0; y < e.h; y++) {
    for (let x = 0; x < e.w; x++) {
      if (e.d[y * e.w + x]) { n++; minX = Math.min(minX, x); maxX = Math.max(maxX, x); }
    }
  }
  assert.ok(n > 50, '应有足够多的边缘点');
  assert.ok(minX >= 37 && maxX <= 42, `边缘应贴在 x=40 附近，实际 ${minX}~${maxX}`);
});

test('质检：纯色图判不合格，棋盘图判合格', () => {
  const flat = make(200, 200, () => 128);
  const a1 = dip.assessQuality(dip.qcMetrics(flat));
  assert.ok(a1.score < 65, `纯色图分数应偏低，实际 ${a1.score}`);
  assert.ok(a1.issues.some((i) => i.code === 'BLUR'));

  const chess = make(200, 200, (x, y) => ((x >> 3) + (y >> 3)) % 2 ? 20 : 235);
  const a2 = dip.assessQuality(dip.qcMetrics(chess));
  assert.ok(a2.score > a1.score, '棋盘图应比纯色图分数高');
});

test('号码行定位能找到等宽字符组成的行', () => {
  const W = 800, H = 600;
  const g = make(W, H, (x, y) => {
    for (let i = 0; i < 12; i++) {
      const x0 = 40 + i * 26;
      if (x >= x0 && x < x0 + 14 && y >= 200 && y < 224) return 20;
    }
    if (y >= 380 && y < 404 && x >= 40 && x < 600) return 20; // 一整块，不像号码串
    return 245;
  });
  const rows = dip.detectNumberLines(g);
  assert.ok(rows.length >= 1, '应至少找到一行');
  assert.ok(Math.abs(rows[0].y - 200) < 8, `行位置应约 200，实际 ${rows[0].y}`);
  assert.ok(rows.every((r) => Math.abs(r.y - 200) < 8), '不该把整块文字误判成号码串');
});

test('脱敏把指定区域涂成深色，且不影响区域外', () => {
  const g = make(50, 50, () => 240);
  const out = dip.redactRects(g, [{ x: 10, y: 10, w: 20, h: 8 }], 'block');
  assert.equal(out.d[12 * 50 + 12], 32);
  assert.equal(out.d[2 * 50 + 2], 240);
});

test('质检报告包含结论与关键指标', () => {
  const m = { blurVar: 120.4, mean: 150.2, std: 60.1, darkRatio: 0.02, brightRatio: 0.01, inkRatio: 0.3, otsu: 130, skew: 0.3, width: 1400, height: 1000 };
  const a = dip.assessQuality(m);
  const md = dip.buildReportMarkdown({ metrics: m, assessment: a, steps: ['灰度化'], fileName: 'ok.jpg' });
  assert.ok(md.includes('理赔影像质检报告'));
  assert.ok(md.includes(a.level));
  assert.ok(md.includes('120.4'));
});

test('脉冲噪声估计：干净文字图接近 0，含椒盐噪声图显著升高', () => {
  const clean = make(80, 80, (x, y) => (y % 16 < 3 && x > 10 && x < 70 ? 20 : 240));
  assert.ok(dip.estimateImpulseNoise(clean).ratio < 0.005);

  const noisy = dip.cloneGray(clean);
  for (let i = 0; i < noisy.d.length; i += 23) noisy.d[i] = i % 2 ? 255 : 0;
  assert.ok(dip.estimateImpulseNoise(noisy).ratio > 0.015);
});

test('空间居中变换：保留原画布尺寸，把偏移的单证裁切后居中（不缩小画布）', () => {
  const g = make(200, 150, (x, y) => (x >= 30 && x < 195 && y >= 20 && y < 145 ? 235 : 30));
  const res = dip.centerDocument(g, 10);
  assert.equal(res.shifted, true);
  assert.equal(res.img.w, g.w);
  assert.equal(res.img.h, g.h);
  assert.equal(res.img.d[0], 255, '原桌面区域应被白底填充');
  assert.ok(res.img.d[75 * 200 + 100] > 200, '主体应落在画布中央');
});

test('主体占幅不足 65% 时不做居中裁切，且几何参数保持整幅（彩色层不会错位重影）', () => {
  const g = make(400, 300, (x, y) => (x >= 80 && x < 320 && y >= 60 && y < 240 ? 235 : 40));
  const res = dip.centerDocument(g, 20);
  assert.equal(res.shifted, false);
  assert.equal(res.geom.x0, 0);
  assert.equal(res.geom.y0, 0);
  assert.equal(res.geom.cw, g.w);
  assert.equal(res.geom.ch, g.h);
  assert.equal(res.geom.nw, g.w);
  assert.equal(res.geom.nh, g.h);
});

test('纠偏后单证占幅掉到 65% 以下时，force 选项仍做白底居中裁切', () => {
  const g = make(400, 300, (x, y) => (x >= 80 && x < 320 && y >= 60 && y < 240 ? 235 : 40));
  const res = dip.centerDocument(g, 20, { force: true });
  assert.equal(res.shifted, true);
  assert.ok(res.geom.cw < g.w, '应按单证框裁切');
  assert.equal(res.geom.nw, g.w);
  assert.equal(res.img.w, g.w);
  assert.equal(res.img.d[0], 255, '单证框外应填充白底');
});

test('局部网格质检：能定位局部暗区且不把空白纸面误报模糊', () => {
  const g = make(240, 180, (x, y) => {
    if (x < 60 && y < 60) return 35; // 左上偏暗
    return 240; // 其余为空白纸面
  });
  const local = dip.analyzeLocalQuality(g, 4, 3);
  assert.ok(local.issueRegions.some((r) => r.type === 'DARK' && r.name === '左上'));
  assert.ok(!local.issueRegions.some((r) => r.type === 'BLUR'));
});

test('温和阴影弱化：提亮阴影区同时保留非极端灰度细节', () => {
  const g = make(120, 80, (x) => (x < 40 ? 90 : 220));
  const out = dip.softShadowRemove(g, 0.55);
  assert.ok(out.d[40 * 120 + 10] > 125, '阴影区应明显提亮');
  assert.ok(out.d[40 * 120 + 10] < 225, '不应像极端二值化那样完全漂白');
});

test('票据占画面比例过小时不能得满分', () => {
  const m = { blurVar: 120, mean: 160, std: 55, darkRatio: 0.02, brightRatio: 0.01, inkRatio: 0.2, docAreaRatio: 0.6, otsu: 130, skew: 0.2, width: 1000, height: 800 };
  const a = dip.assessQuality(m, 0, 10);
  assert.ok(a.score < 100);
  assert.ok(a.issues.some((i) => i.code === 'DOC_SMALL'));
});

/* ---------------- 质检对象：单证 vs 设备/损伤 ---------------- */

test('损伤模式放宽清晰度标准：同一组低锐度指标不再判模糊', () => {
  const m = { blurVar: 55, mean: 150, std: 45, darkRatio: 0.05, brightRatio: 0.02, inkRatio: 0.1, docAreaRatio: 1, otsu: 128, skew: 6, width: 800, height: 600 };
  const doc = dip.assessQuality(m, 0, 10);
  const dmg = dip.assessQuality(m, 0, 10, { mode: 'damage' });
  assert.ok(doc.issues.some((i) => i.code === 'BLUR'), '单证模式应判模糊');
  assert.ok(!dmg.issues.some((i) => i.code === 'BLUR'), '损伤模式不应判模糊');
  assert.ok(dmg.score > doc.score, '损伤模式应给更高分');
});

test('提示系统：低置信度倾斜/低对比度/摩尔纹/噪点/阴影跳过都有对应建议', () => {
  const m = { blurVar: 300, mean: 150, std: 20, darkRatio: 0.02, brightRatio: 0.01, inkRatio: 0.06, docAreaRatio: 1, otsu: 128, skew: 8.6, skewConfidence: 0.02, width: 1280, height: 1706 };
  const local = { issueRegions: [], lightSpread: 10 };
  const tips = dip.buildActionableFeedback(m, local, { stripe: { score: 12, period: 5 }, noiseRatio: 0.02, shadowSkipped: true });
  const text = tips.map((t) => t.text).join('\n');
  assert.match(text, /拍摄方向/);
  assert.match(text, /对比度/);
  assert.match(text, /拍屏条纹|摩尔纹/);
  assert.match(text, /画面噪点/);
  assert.match(text, /阴影未自动校正/);
});

test('提示系统：合格单证给出“拍摄良好”和“存图提示”两条非警告建议', () => {
  const m = { blurVar: 500, mean: 160, std: 45, darkRatio: 0.02, brightRatio: 0.01, inkRatio: 0.08, docAreaRatio: 1, otsu: 128, skew: 0.2, skewConfidence: 0.3, width: 1400, height: 1000 };
  const tips = dip.buildActionableFeedback(m, { issueRegions: [], lightSpread: 10 });
  assert.equal(tips.length, 2);
  assert.equal(tips[0].kind, 'ok');
  assert.match(tips[0].text, /拍摄良好/);
  assert.match(tips[1].text, /存图提示/);
});

test('损伤模式不因倾斜与占幅扣分', () => {
  const m = { blurVar: 200, mean: 150, std: 50, darkRatio: 0.05, brightRatio: 0.01, inkRatio: 0.1, docAreaRatio: 0.35, otsu: 128, skew: 8, width: 800, height: 600 };
  const doc = dip.assessQuality(m, 0, 10);
  const dmg = dip.assessQuality(m, 0, 10, { mode: 'damage' });
  assert.ok(!dmg.issues.some((i) => i.code === 'SKEW' || i.code === 'DOC_SMALL'));
  assert.equal(dmg.score, 100);
  assert.ok(doc.score < 100);
});

test('倾斜估计置信度过低（文字侧躺）时不当作倾斜扣分', () => {
  const base = { blurVar: 200, mean: 150, std: 50, darkRatio: 0.05, brightRatio: 0.01, inkRatio: 0.1, docAreaRatio: 1, otsu: 128, skew: 8.6, width: 1280, height: 1706 };
  const low = dip.assessQuality({ ...base, skewConfidence: 0.02 }, 0, 10);
  const high = dip.assessQuality({ ...base, skewConfidence: 0.4 }, 0, 10);
  assert.ok(!low.issues.some((i) => i.code === 'SKEW'));
  assert.equal(low.score, 100);
  assert.ok(high.issues.some((i) => i.code === 'SKEW'));
  assert.ok(high.score < 100);
});

test('损伤模式下整图都缺纹理时不乱圈局部模糊框', () => {
  // 光滑正弦条纹（模拟车漆/金属的高光过渡）：每块纹理都很弱，组内没有"更软的一块"
  const g = make(240, 180, (x) => 128 + 40 * Math.sin((2 * Math.PI * x) / 120));
  const doc = dip.analyzeLocalQuality(g, 4, 3);
  const dmg = dip.analyzeLocalQuality(g, 4, 3, { mode: 'damage' });
  assert.ok(doc.issueRegions.some((r) => r.type === 'BLUR'), '单证模式用绝对阈值，会把低纹理误判为模糊');
  assert.ok(dmg.blurRef < 8, '整图高频能量极低时，纹理基准也很低');
  assert.ok(!dmg.issueRegions.some((r) => r.type === 'BLUR'), '损伤模式按相对锐度判断，不误报');
});

test('损伤反馈文案针对补光与反光，而不是票据构图', () => {
  const m = { blurVar: 30, mean: 55, std: 40, darkRatio: 0.4, brightRatio: 0.2, inkRatio: 0.1, docAreaRatio: 1, otsu: 100, skew: 3, width: 800, height: 600 };
  const local = { issueRegions: [], lightSpread: 60 };
  const tips = dip.buildActionableFeedback(m, local, { mode: 'damage' });
  const text = tips.map((t) => t.text).join('');
  assert.match(text, /补光灯|车灯/);
  assert.doesNotMatch(text, /票据仅占|占幅/);
});

test('两张纸叠拍时按纸边只框住上层单证，而不是把整片亮区算成一张', () => {
  // 600×400：上层纸亮 230 且带文字行完全在画面内；下层纸亮 205 铺到画面底边；
  // 两纸交界处有阴影带。旧算法把亮区并集铺满画面 → 占幅比 100%，
  // 新算法应当沿纸边直线只框住上层那张（480×260 ≈ 52% 画面）。
  const g = make(600, 400, (x, y) => {
    const top = x >= 60 && x < 540 && y >= 10 && y < 270;
    const shadow = x >= 60 && x < 540 && y >= 270 && y < 276;
    const lower = x >= 20 && x < 580 && y >= 240;
    if (shadow) return 120;
    if (top) {
      const row = Math.floor((y - 10) / 18);
      if (row < 10 && y % 18 >= 5 && y % 18 < 10 && x > 90 && x < 510) return 55;
      return 230;
    }
    if (lower) return 205;
    return 60;
  });
  const doc = dip.findDocumentBox(g);
  assert.equal(doc.found, true);
  const ratio = (doc.box.w * doc.box.h) / (g.w * g.h);
  assert.ok(ratio > 0.4 && ratio < 0.65, `占幅比应只算上层纸（${ratio.toFixed(3)}）`);
  assert.ok(Math.abs(doc.box.x - 60) < 12, '左边界应贴近上层纸左缘');
  assert.ok(doc.box.y < 30, '上边界应贴近上层纸上缘');
});

test('上层纸右/底贴边且左侧垫有下层纸时，仍能沿垂直接缝裁掉左侧垫纸', () => {
  // 600×400：上层纸从 x=110 铺到右边 x=590、底边 y=395；左侧 x=10..110 是垫在下面的白纸，
  // x=108..111 有一条垂直阴影接缝。应把左边界裁到 x≈110，而不是连同底纸一起框进 x=10。
  const g = make(600, 400, (x, y) => {
    const front = x >= 110 && x < 590 && y >= 15 && y < 395;
    const seam = x >= 107 && x < 111 && y >= 15 && y < 395;
    const back = x >= 10 && x < 110 && y >= 60 && y < 395;
    if (seam) return 115;
    if (front) {
      const row = Math.floor((y - 30) / 22);
      if (row >= 0 && row < 10 && y % 22 >= 6 && y % 22 < 11 && x > 140 && x < 550) return 50;
      return 232;
    }
    if (back) return 212;
    return 55;
  });
  const doc = dip.findDocumentBox(g);
  assert.equal(doc.found, true);
  assert.ok(doc.box.x >= 95 && doc.box.x <= 122, `左边界应裁到接缝 x≈110，实际 ${doc.box.x}`);
  const ratio = (doc.box.w * doc.box.h) / (g.w * g.h);
  assert.ok(ratio < 0.82, `裁掉左侧垫纸后占幅比应 < 0.82，实际 ${ratio.toFixed(3)}`);
});

test('表单底部的长横线不能当成纸边截掉注脚，且左上深色桌面与左下底纸应被一并裁掉', () => {
  // 600×400：上层表单 x=110..585, y=20..390，在 y=325 有一条长水平表格线，y=350..365 有注脚文字；
  // 左侧 x=0..110 上半部是深色桌面(50)，下半部是叠在下面的白纸(200)。
  const g = make(600, 400, (x, y) => {
    const front = x >= 110 && x < 585 && y >= 20 && y < 390;
    const seam = x >= 107 && x < 111 && y >= 20 && y < 390;
    const backPaper = x >= 0 && x < 110 && y >= 150 && y < 395;
    if (seam) return 110;
    if (front) {
      if (y >= 324 && y <= 326 && x > 130 && x < 560) return 45; // 底部长横线
      if (y >= 350 && y < 362 && x > 140 && x < 420 && x % 14 < 7) return 50; // 注脚文字
      if (y >= 70 && y < 290 && y % 28 < 6 && x > 140 && x < 540) return 55;
      return 232;
    }
    if (backPaper) return 195;
    return 50;
  });
  const doc = dip.findDocumentBox(g);
  assert.equal(doc.found, true);
  assert.ok(doc.box.x >= 95 && doc.box.x <= 122, `左侧桌面与底纸应被裁掉，实际 x=${doc.box.x}`);
  assert.ok(doc.box.y + doc.box.h >= 375, `底部注脚不能被表格横线截掉，实际 bottom=${doc.box.y + doc.box.h}`);
});

test('纸铺满取景框（四边无成片桌面，含左侧阴影）时不做纸边定位，不误报占幅偏小', () => {
  // 600×400：纸铺满整幅画面，左侧 1/3 有阴影（120），中间有表格横线与文字；
  // 不应把表格线当成纸边把占幅比裁小，更不应触发 DOC_SMALL。
  const g = make(600, 400, (x, y) => {
    if (y % 40 === 20 && x > 80 && x < 520) return 45;
    if (y % 18 >= 5 && y % 18 < 10 && x > 120 && x < 480 && y > 30) return 55;
    return x < 200 ? 120 : 230;
  });
  const doc = dip.findDocumentBox(g);
  assert.equal(doc.found, false, '纸铺满画面时不应当作找到“纸边矩形”去裁剪');
  const m = dip.qcMetrics(g);
  assert.equal(m.docAreaRatio, 1);
  const a = dip.assessQuality(m);
  assert.ok(!a.issues.some((it) => it.code === 'DOC_SMALL'), '满幅纸面不应报占幅偏小');
});

/* ---------------- 评分体系：指标只相对有效单证区域统计 ---------------- */

test('凭据模式只在有效单证区域统计指标：桌面不进入均值、暗部与 4×3 网格', () => {
  const g = make(400, 300, (x, y) => {
    const paper = x >= 50 && x < 350 && y >= 20 && y < 280;
    if (!paper) return 40; // 深色桌面
    const row = Math.floor((y - 20) / 24);
    if (row < 10 && y % 24 >= 7 && y % 24 < 12 && x > 65 && x < 335) return 60; // 文字行
    return 235;
  });
  const m = dip.qcMetrics(g);
  assert.ok(m.docAreaRatio > 0.5 && m.docAreaRatio < 0.75, `占幅比应只算纸张，实际 ${m.docAreaRatio}`);
  assert.ok(m.mean > 190, `均值应接近纸面亮度，而不是被桌面拉低，实际 ${m.mean.toFixed(1)}`);
  assert.ok(m.darkRatio < 0.01, `桌面暗部不应计入有效单证，实际 ${m.darkRatio}`);
  const lq = dip.analyzeLocalQuality(g, 4, 3);
  assert.ok(!lq.issueRegions.some((r) => r.type === 'DARK'), '4×3 网格只铺在单证内，不应把桌面判成暗区');
});

test('阴影面积按有效单证面积的比例统计，并写入评分问题说明', () => {
  const g = make(400, 300, (x, y) => {
    if (x < 130) return 120; // 左侧约 1/3 阴影纸面
    if (y % 20 >= 6 && y % 20 < 10 && x > 40 && x < 360) return 60;
    return 230;
  });
  const m = dip.qcMetrics(g);
  assert.equal(m.docAreaRatio, 1, '纸铺满画面时按整幅作为有效单证');
  assert.ok(m.shadowAreaRatio > 0.15 && m.shadowAreaRatio < 0.5, `阴影占比应在 15%~50%，实际 ${m.shadowAreaRatio}`);
  const lq = dip.analyzeLocalQuality(g, 4, 3);
  const a = dip.assessQuality(m, 0, lq.lightSpread);
  assert.ok(a.issues.some((i) => i.code === 'UNEVEN_LIGHT' && /阴影面积占有效单证/.test(i.text)), '问题说明应包含阴影面积占比');
});

test('占幅比从 85% 起就扣分：79% 判偏小，90% 不扣分', () => {
  const base = { blurVar: 300, mean: 150, std: 50, darkRatio: 0.01, brightRatio: 0.01, inkRatio: 0.1, otsu: 128, skew: 0.2, skewConfidence: 0.3, width: 1000, height: 800 };
  const small = dip.assessQuality({ ...base, docAreaRatio: 0.79 }, 0, 10);
  assert.ok(small.issues.some((i) => i.code === 'DOC_SMALL'), '79% 应报占幅偏小');
  assert.ok(small.score < 100);
  const enough = dip.assessQuality({ ...base, docAreaRatio: 0.9 }, 0, 10);
  assert.ok(!enough.issues.some((i) => i.code === 'DOC_SMALL'), '90% 不应报占幅偏小');
  assert.equal(enough.score, 100);
});

test('文字侧躺 90° 能被单独识别：既不当作倾斜噪声放过，也不会误报横排文档', () => {
  const upright = make(400, 300, (x, y) => (y % 30 >= 10 && y % 30 < 16 ? 50 : 230));
  const m0 = dip.qcMetrics(upright);
  assert.equal(m0.sideways, false, '横排文字不应判为侧躺');
  const m90 = dip.qcMetrics(dip.rotateGray(upright, 90));
  assert.equal(m90.sideways, true, '旋转 90° 后应识别为文字侧躺');
  const a = dip.assessQuality(m90, 0, 10);
  assert.ok(a.issues.some((i) => i.code === 'SIDEWAYS'), '侧躺应进入问题清单');
  assert.ok(a.score < 100, '侧躺应扣分');
  const tips = dip.buildActionableFeedback(m90, { issueRegions: [], lightSpread: 0 });
  assert.match(tips.map((t) => t.text).join(''), /侧躺|旋转了 90°/);
});

test('轻度发软时可按归一化清晰度触发字迹锐化；USM 阈值屏蔽不放大平坦纸面噪声', () => {
  assert.equal(dip.needsTextSharpen({ blurVar: 2898, std: 46.5, inkRatio: 0.06 }), false, '清晰文档不触发');
  assert.equal(dip.needsTextSharpen({ blurVar: 937, std: 39.1, inkRatio: 0.08 }), true, '轻度发软应触发');
  assert.equal(dip.needsTextSharpen({ blurVar: 725, std: 51.7, inkRatio: 0.1 }, 'damage'), false, '损伤照按独立阈值');
  const g = make(140, 40, (x) => (x >= 60 && x < 80 ? 40 : 220));
  const soft = dip.gaussianBlur(g, 1.2);
  const usm = dip.unsharpMask(soft, 0.6, 1.0, 4);
  assert.equal(usm.d[10], soft.d[10], '远离笔画的平坦纸面像素应保持原样');
  let changed = 0;
  for (let i = 0; i < usm.d.length; i++) if (Math.abs(usm.d[i] - soft.d[i]) > 0.01) changed++;
  assert.ok(changed > 0, '笔画边缘应被增强');
});
