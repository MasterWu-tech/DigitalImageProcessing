"""
生成演示用的合成理赔单证图片。

为什么要自己造图：理赔单证涉及身份证号、车牌、银行账号等敏感信息，
不能拿真实材料做课程 demo。这里用 Pillow 画一张「看着像回事」的假单证，
再人为加上 4 种典型质量问题，正好对应 4 个课程章节要处理的情况：

  ok.png       轻微倾斜 + 一点点噪声      → 基准
  skew.png     倾斜 4.2° + 不均匀光照      → 空域变换（纠偏、裁边）
  blur.png     高斯模糊 3.2 + 噪声         → 滤波增强（去噪、锐化）
  stripes.png  周期性竖条纹（摩尔纹/扫描纹）→ 变换增强（频域陷波）
  damage.jpg   设备背板裂纹/划痕特写（供「设备 / 车损」模式）→ 局部质检

运行： python tools/make_samples.py
"""

from __future__ import annotations

import math
import os
import random

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(os.path.dirname(HERE), "samples")

W, H = 1400, 1000
SS = 2  # 超采样倍数，缩回去之后字边更平滑

FONT_CANDIDATES = [
    r"C:\Windows\Fonts\msyh.ttc",
    r"C:\Windows\Fonts\msyhbd.ttc",
    r"C:\Windows\Fonts\simhei.ttf",
    r"C:\Windows\Fonts\simsun.ttc",
]
FONT_BOLD = [p for p in FONT_CANDIDATES if "bd" in p.lower() or "hei" in p.lower()]


def load_font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    paths = FONT_BOLD if bold else FONT_CANDIDATES
    for p in paths + FONT_CANDIDATES:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except OSError:
                continue
    return ImageFont.load_default()


def draw_base() -> Image.Image:
    """画一张干净的、没有任何质量问题的单证。"""
    w, h = W * SS, H * SS
    img = Image.new("RGB", (w, h), (246, 244, 238))
    dr = ImageDraw.Draw(img)

    ink = (38, 40, 44)
    faint = (120, 122, 126)
    navy = (20, 48, 79)

    f_title = load_font(44 * SS, bold=True)
    f_sub = load_font(24 * SS)
    f_label = load_font(24 * SS)
    f_value = load_font(26 * SS, bold=True)
    f_small = load_font(20 * SS)
    f_num = load_font(30 * SS, bold=True)

    # 顶部色带
    dr.rectangle([0, 0, w, 12 * SS], fill=navy)

    # LOGO 方块
    dr.rectangle([60 * SS, 60 * SS, 132 * SS, 132 * SS], fill=navy)
    dr.text((79 * SS, 74 * SS), "理", font=load_font(38 * SS, bold=True), fill=(246, 244, 238))

    dr.text((152 * SS, 58 * SS), "华安财产保险股份有限公司", font=f_title, fill=navy)
    dr.text((154 * SS, 112 * SS), "机动车辆保险  理赔申请单（客户联）", font=f_sub, fill=faint)

    dr.text((w - 470 * SS, 70 * SS), "单证编号  YD2024-11-00123", font=f_small, fill=ink)
    dr.text((w - 470 * SS, 104 * SS), "打印时间  2024-11-12 09:41", font=f_small, fill=faint)

    dr.line([60 * SS, 170 * SS, w - 60 * SS, 170 * SS], fill=navy, width=3 * SS)

    # 字段区：两列
    left = 60 * SS
    col2 = 760 * SS
    y = 210 * SS
    row = 62 * SS

    fields_left = [
        ("被保险人", "张*明"),
        ("身份证号", "110105199003074219"),
        ("联系电话", "138****6602"),
        ("车牌号码", "京A·8Z6K9"),
    ]
    fields_right = [
        ("保单号码", "PICC-1100-2024-8842"),
        ("报案编号", "BJ-2024-1102-0071"),
        ("出险日期", "2024-11-02 18:20"),
        ("事故类型", "单方事故 · 车辆受损"),
    ]

    for i, (k, v) in enumerate(fields_left):
        yy = y + i * row
        dr.text((left, yy), k, font=f_label, fill=faint)
        dr.text((left + 200 * SS, yy), v, font=f_value, fill=ink)
        dr.line([left + 196 * SS, yy + 46 * SS, left + 640 * SS, yy + 46 * SS], fill=(210, 206, 198), width=1 * SS)

    for i, (k, v) in enumerate(fields_right):
        yy = y + i * row
        dr.text((col2, yy), k, font=f_label, fill=faint)
        dr.text((col2 + 200 * SS, yy), v, font=f_value, fill=ink)
        dr.line([col2 + 196 * SS, yy + 46 * SS, col2 + 560 * SS, yy + 46 * SS], fill=(210, 206, 198), width=1 * SS)

    # 明细表
    ty = 488 * SS
    dr.rectangle([60 * SS, ty, w - 60 * SS, ty + 44 * SS], fill=(232, 228, 218))
    heads = [("费用项目", 80), ("金额（元）", 700), ("单据张数", 980), ("备注", 1180)]
    for name, x in heads:
        dr.text((x * SS, ty + 9 * SS), name, font=load_font(24 * SS, bold=True), fill=navy)

    rows = [
        ("车辆维修费", "8,420.00", "3", "4S 店定损"),
        ("施救服务费", "600.00", "1", ""),
        ("医疗费（人伤）", "3,460.00", "2", "门诊"),
        ("合计", "12,480.00", "6", "大写：壹万贰仟肆佰捌拾元整"),
    ]
    for i, (a, b, c, d) in enumerate(rows):
        yy = ty + 44 * SS + i * 56 * SS
        dr.line([60 * SS, yy + 56 * SS, w - 60 * SS, yy + 56 * SS], fill=(210, 206, 198), width=1 * SS)
        f = f_value if i < 3 else load_font(26 * SS, bold=True)
        dr.text((80 * SS, yy + 12 * SS), a, font=f, fill=ink)
        dr.text((700 * SS, yy + 12 * SS), b, font=f_num if i == 3 else f, fill=ink)
        dr.text((980 * SS, yy + 12 * SS), c, font=f, fill=ink)
        dr.text((1180 * SS, yy + 12 * SS), d, font=f_small, fill=faint)

    # 合计大写 + 声明
    dy = 800 * SS
    dr.text((60 * SS, dy), "合计金额（大写）：壹万贰仟肆佰捌拾元整", font=f_value, fill=ink)
    dr.text((60 * SS, dy + 46 * SS), "声明：以上信息由被保险人提供，如有不实，保险人有权拒赔。", font=f_small, fill=faint)

    # 签名与日期
    dr.text((60 * SS, dy + 110 * SS), "被保险人签字：张*明", font=f_small, fill=ink)
    dr.text((60 * SS, dy + 146 * SS), "受理日期：2024-11-12", font=f_small, fill=ink)

    # 条码（等宽竖条，顺便当「号码串」的视觉素材）
    bx, by = w - 620 * SS, dy + 96 * SS
    random.seed(7)
    x = bx
    while x < bx + 520 * SS:
        bw = random.choice([2, 2, 3, 4, 6]) * SS
        gap = random.choice([2, 3, 4]) * SS
        if random.random() < 0.62:
            dr.rectangle([x, by, x + bw, by + 96 * SS], fill=(30, 30, 32))
        x += bw + gap

    # 红色印章
    stamp = Image.new("RGBA", (300 * SS, 300 * SS), (0, 0, 0, 0))
    sd = ImageDraw.Draw(stamp)
    red = (200, 42, 42, 215)
    sd.ellipse([10 * SS, 10 * SS, 290 * SS, 290 * SS], outline=red, width=7 * SS)
    sd.ellipse([34 * SS, 34 * SS, 266 * SS, 266 * SS], outline=red, width=2 * SS)
    sd.text((72 * SS, 96 * SS), "理赔专用章", font=load_font(34 * SS, bold=True), fill=red)
    sd.text((96 * SS, 146 * SS), "2024.11.12", font=load_font(24 * SS), fill=red)
    stamp = stamp.rotate(-18, resample=Image.BICUBIC, expand=False)
    img.paste(stamp, (w - 420 * SS, 600 * SS), stamp)

    # 演示水印（斜排），避免看起来像真单证
    wm = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    wd = ImageDraw.Draw(wm)
    fwm = load_font(56 * SS, bold=True)
    for i in range(-2, 6):
        wd.text((i * 520 * SS, 360 * SS + i * 260 * SS), "演示样例 · 非真实单证", font=fwm, fill=(150, 150, 150, 40))
    img = Image.alpha_composite(img.convert("RGBA"), wm).convert("RGB")

    return img.resize((W, H), Image.LANCZOS)


def add_shading(img: Image.Image, strength: float, seed: int) -> Image.Image:
    """模拟手持拍照的不均匀光照（左下暗、右上亮）。"""
    rng = np.random.default_rng(seed)
    h, w = img.height, img.width
    yy, xx = np.mgrid[0:h, 0:w]
    g = 1.0 - strength * ((xx / w) * 0.6 + (yy / h) * 0.4)
    g = g + rng.normal(0, 0.006, (h, w))
    arr = np.asarray(img).astype(np.float32) * g[..., None]
    return Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))


def add_noise(img: Image.Image, sigma: float, seed: int) -> Image.Image:
    rng = np.random.default_rng(seed)
    arr = np.asarray(img).astype(np.float32)
    arr += rng.normal(0, sigma, arr.shape)
    return Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))


def add_stripes(img: Image.Image, period: int = 7, amp: float = 0.055) -> Image.Image:
    """周期性竖条纹：频域上会在一对对称位置出现亮点，正好演示陷波滤波。"""
    arr = np.asarray(img).astype(np.float32)
    w = arr.shape[1]
    x = np.arange(w)
    mod = 1.0 + amp * np.sin(2 * math.pi * x / period)
    arr = arr * mod[None, :, None]
    return Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))


def save_jpg(img: Image.Image, name: str) -> None:
    """存成 JPEG：手机拍的理赔照片本来就是 JPEG，而且体积只有 PNG 的 1/8。"""
    p = os.path.join(OUT, name)
    img.save(p, quality=92, subsampling=1, optimize=True)
    print(f"{name:14s} {os.path.getsize(p) / 1024:8.1f} KB")


def make_damage() -> Image.Image:
    """生成「设备损伤特写」样图：深色设备背板 + 长裂纹 + 划痕 + 小凹坑。

    用于「设备 / 车损」模式：画面里没有单证，只有设备表面的划痕与裂纹，
    正好演示按材质纹理标准判定的局部质检。
    """
    rng = np.random.default_rng(20261215)
    yy, xx = np.mgrid[0:H, 0:W]
    bg = (186 + 14 * np.sin(xx / 620.0) + 10 * np.cos(yy / 480.0)
          + 5 * np.sin(xx * 1.1) * np.sin(yy * 0.9) + rng.normal(0, 13, (H, W)))
    bg = np.clip(bg, 0, 255)
    bg_rgb = np.stack([bg * 0.99, bg * 0.98, bg * 0.955], axis=-1).astype(np.uint8)
    canvas = Image.fromarray(bg_rgb, "RGB").convert("RGBA")

    dw, dh = 860, 760
    dev = Image.new("RGBA", (dw, dh), (0, 0, 0, 0))
    d = ImageDraw.Draw(dev)
    d.rounded_rectangle([0, 0, dw - 1, dh - 1], radius=64, fill=(38, 43, 52, 255))
    grad = np.zeros((dh, dw, 3), dtype=np.float32)
    gx = np.linspace(0, 1, dw)[None, :]
    gy = np.linspace(0, 1, dh)[:, None]
    base = 122 - 34 * (0.55 * gx + 0.45 * gy) + 16 * np.exp(-((gx - 0.25) ** 2 * 6 + (gy - 0.2) ** 2 * 6))
    base += 4 * np.sin(gx * 220) * np.sin(gy * 180) + rng.normal(0, 3.6, (dh, dw))
    grad[:, :, 0] = base * 0.96
    grad[:, :, 1] = base * 1.0
    grad[:, :, 2] = base * 1.08
    gim = Image.fromarray(np.clip(grad, 0, 255).astype(np.uint8), "RGB").convert("RGBA")
    mask = Image.new("L", (dw, dh), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, dw - 1, dh - 1], radius=64, fill=255)
    dev.paste(gim, (0, 0), mask)
    d = ImageDraw.Draw(dev)
    d.rounded_rectangle([0, 0, dw - 1, dh - 1], radius=64, outline=(150, 158, 170, 210), width=5)
    d.rounded_rectangle([6, 6, dw - 7, dh - 7], radius=58, outline=(20, 23, 28, 200), width=3)

    # 摄像头模组
    cx0, cy0 = 60, 60
    d.rounded_rectangle([cx0, cy0, cx0 + 250, cy0 + 250], radius=38,
                        fill=(22, 25, 31, 255), outline=(95, 104, 118, 230), width=4)
    for (lx, ly, lr) in [(cx0 + 78, cy0 + 80, 36), (cx0 + 172, cy0 + 80, 36), (cx0 + 125, cy0 + 172, 42)]:
        d.ellipse([lx - lr, ly - lr, lx + lr, ly + lr],
                  fill=(12, 14, 18, 255), outline=(70, 78, 92, 255), width=3)
        d.ellipse([lx - lr * 0.45, ly - lr * 0.45, lx + lr * 0.45, ly + lr * 0.45], fill=(28, 36, 52, 255))
        d.ellipse([lx - 10, ly - 12, lx + 4, ly - 2], fill=(150, 170, 200, 190))
    d.ellipse([cx0 + 190, cy0 + 168, cx0 + 226, cy0 + 204], fill=(225, 220, 200, 255))

    # 裂纹（主裂纹 + 分叉）
    crack_main = [(760, 30), (700, 130), (730, 205), (655, 292), (690, 380), (610, 470),
                  (640, 560), (560, 650), (585, 760)]
    crack_branches = [
        [(690, 380), (770, 430), (800, 520), (760, 610)],
        [(655, 292), (560, 250), (500, 300), (430, 285)],
        [(610, 470), (520, 520), (470, 600), (400, 640)],
    ]

    def stroke(pts, width=5):
        d.line(pts, fill=(14, 16, 20, 255), width=width + 4, joint="curve")
        d.line([(p[0] + 1, p[1] + 1) for p in pts], fill=(232, 240, 252, 255),
               width=max(2, width - 1), joint="curve")

    stroke(crack_main, width=5)
    for br in crack_branches:
        stroke(br, width=3)
    for _ in range(46):
        idx = int(rng.integers(1, len(crack_main) - 1))
        px, py = crack_main[idx]
        length = int(rng.integers(10, 42))
        ang = rng.uniform(0, 2 * np.pi)
        d.line([(px, py), (int(px + length * np.cos(ang)), int(py + length * np.sin(ang)))],
               fill=(224, 232, 246, 235), width=2)

    # 划痕
    for _ in range(16):
        x0 = int(rng.integers(90, dw - 240))
        y0 = int(rng.integers(340, dh - 80))
        length = int(rng.integers(70, 330))
        ang = rng.uniform(-0.55, 0.55)
        x1 = int(np.clip(x0 + length * np.cos(ang), 20, dw - 20))
        y1 = int(np.clip(y0 + length * np.sin(ang), 20, dh - 20))
        d.line([(x0, y0), (x1, y1)], fill=(26, 29, 35, 230), width=4)
        d.line([(x0 - 1, y0 - 1), (x1 - 1, y1 - 1)], fill=(185, 194, 210, 235), width=2)

    # 小凹坑
    for (dx_, dy_, rx, ry) in [(560, 700, 46, 26), (330, 560, 30, 18)]:
        d.ellipse([dx_ - rx, dy_ - ry, dx_ + rx, dy_ + ry], fill=(16, 18, 22, 255))
        d.ellipse([dx_ - rx * 0.8, dy_ - ry * 0.8, dx_ + rx * 0.2, dy_ - ry * 0.1], fill=(120, 128, 140, 120))
        d.arc([dx_ - rx, dy_ - ry, dx_ + rx, dy_ + ry], 20, 150, fill=(210, 218, 230, 200), width=3)

    dev = dev.filter(ImageFilter.GaussianBlur(0.5))
    rot = dev.rotate(-6.5, resample=Image.BICUBIC, expand=True)
    canvas.alpha_composite(rot, ((W - rot.width) // 2 + 30, (H - rot.height) // 2 + 10))
    return canvas.convert("RGB").filter(ImageFilter.GaussianBlur(0.35))


def main() -> None:
    os.makedirs(OUT, exist_ok=True)
    base = draw_base()

    # 1) 基准：几乎端正，轻微噪声
    img = base.rotate(0.4, resample=Image.BICUBIC, fillcolor=(246, 244, 238))
    img = add_shading(img, 0.08, 1)
    img = add_noise(img, 2.5, 2)
    save_jpg(img.filter(ImageFilter.GaussianBlur(0.4)), "ok.jpg")

    # 2) 倾斜 + 不均匀光照
    img = base.rotate(4.2, resample=Image.BICUBIC, fillcolor=(246, 244, 238))
    img = add_shading(img, 0.30, 3)
    img = add_noise(img, 3.2, 4)
    save_jpg(img, "skew.jpg")

    # 3) 模糊（失焦）
    img = base.rotate(0.8, resample=Image.BICUBIC, fillcolor=(246, 244, 238))
    img = add_shading(img, 0.12, 5)
    img = add_noise(img, 3.0, 6)
    save_jpg(img.filter(ImageFilter.GaussianBlur(3.2)), "blur.jpg")

    # 4) 周期条纹
    img = base.rotate(0.6, resample=Image.BICUBIC, fillcolor=(246, 244, 238))
    img = add_stripes(img, period=7, amp=0.06)
    img = add_noise(img, 2.2, 7)
    save_jpg(img, "stripes.jpg")

    # 5) 设备损伤特写（供「设备 / 车损」模式演示）
    save_jpg(make_damage(), "damage.jpg")

    for stale in ("ok_raw.png", "ok.png", "skew.png", "blur.png", "stripes.png"):
        p = os.path.join(OUT, stale)
        if os.path.exists(p):
            os.remove(p)


if __name__ == "__main__":
    main()
