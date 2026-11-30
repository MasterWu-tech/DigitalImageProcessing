# ClaimVision · 理赔影像质检工作台

> 用数字图像处理课上最基础的四块内容——**空域变换、变换增强、滤波增强、图像分割**——
> 解决保险理赔里的一个真问题：客户用手机拍来的单证照片，到底能不能用。

纯传统方法实现，**不含深度学习、不含任何模型、不联网**，全部在浏览器里跑。
配套课程：数字图像处理。作者：MasterWu-tech。

---

## 一、这个项目解决什么

理算员每天要收到大量手机拍摄的理赔单证（行驶证、发票、诊断证明、身份证）。
这些照片常见四类毛病，恰好对应课程四章：

| 照片的毛病 | 业务的后果 | 用哪一章解决 |
|---|---|---|
| 拍歪了、拍到桌面 | 人工反复调正、裁边 | 空域变换（几何变换） |
| 拍屏幕/扫描件的周期性条纹 | 字看不清，OCR 识别率暴跌 | 变换增强（频域滤波） |
| 噪点、失焦、灰蒙蒙 | 单号核对困难 | 滤波增强（去噪、锐化、直方图） |
| 背景杂乱、找不到关键区域 | 无法自动归档、无法脱敏 | 图像分割（阈值、边缘、连通域） |

产出物是一份**质检报告**：合格 / 可用（需预处理）/ 不合格（建议重拍）+ 问题清单 + 处理流水线 + 脱敏记录。

> 注意：本项目**不识别**文字内容。"疑似敏感区域"是几何启发式定位（行投影 + 连通域等宽性），
> 不是 OCR；需要读取内容时，把干净的图交给下游 OCR 引擎，这是工程上更合理的分工。

---

## 二、四章知识点对照

| 章节 | 本项目里的实现 | 对应函数（`src/dip.js`） |
|---|---|---|
| 灰度化 | 感知加权 0.299R+0.587G+0.114B | `grayFromImageData` |
| 空域变换 · 几何 | 投影方差法估角 + 双线性旋转 + 墨迹外接框裁边 | `estimateSkew` / `rotateGray` / `contentBox` / `cropGray` |
| 变换增强 · 频域 | 256×256 二维 FFT、对数幅度谱、巴特沃斯低通、陷波、逆变换 | `fft2` / `spectrumImage` / `lowpassFilter` / `notchFilter` / `ifft2` |
| 变换增强 · 空域 | 直方图均衡、百分位线性拉伸 | `histEqualize` / `linearStretch` |
| 滤波增强 | 可分离高斯、中值滤波、USM、拉普拉斯锐化 | `gaussianBlur` / `medianBlur` / `unsharpMask` |
| 图像分割 | Otsu 阈值、Sobel、Canny（NMS+滞后阈值）、8 邻域连通域、行投影切文本行 | `otsuThreshold` / `sobel` / `canny` / `connectedComponents` / `textLines` |
| 保险应用 | 影像质检评分、敏感区域定位、脱敏、质检报告 | `qcMetrics` / `assessQuality` / `detectNumberLines` / `redactRects` / `buildReportMarkdown` |

---

## 三、目录结构

```
claimvision/
├─ index.html              # 项目主页（GitHub Pages 入口）
├─ demo.html               # 交互演示：选图 → 跑完整流水线 → 出质检结论
├─ assets/
│  ├─ style.css            # 全局样式
│  └─ demo.css             # 演示页样式
├─ src/
│  ├─ dip.js               # 算法内核（纯函数，无 DOM 依赖）
│  └─ demo.js              # 演示页逻辑（只负责取像素、调函数、画回来）
├─ samples/                # 合成演示单证（非真实数据）
├─ tools/make_samples.py   # 合成样图的生成脚本
├─ tests/dip.test.mjs      # 算法单元测试（node --test）
└─ docs/                   # 路线图、知识点讲解稿
```

---

## 四、本地运行

项目零依赖，但**不能直接双击 `index.html`**：浏览器会以 `file://` 打开，
`fetch` 读不到 `samples/` 里的图片（CORS 限制）。起一个静态服务即可：

```bash
# 任选其一
python -m http.server 8080
npx serve .
```

然后打开 <http://localhost:8080>。

跑测试（需要 Node ≥ 18，同样零依赖）：

```bash
node --test tests/
```

---

## 五、Git 工作记录约定

这个仓库同时也是学习轨迹，所以：

1. **一个知识点一个 commit**，消息写清"改了什么、为什么"：
   - `feat(分割): Otsu 全局阈值 + 双峰图单测`
   - `fix(几何): 投影法角度符号反了，转了两倍`
2. `main` 永远可运行，实验走 `feat/xxx` 分支。
3. `docs/journal/YYYY-MM-DD.md` 记三行：今天做了什么 / 卡在哪 / 怎么解决。
4. 每完成一章打个 tag：`v0.1-滤波`、`v0.2-分割`。

提交前自检：

```bash
node --test tests/     # 测试必须绿
```

---

## 六、路线图

见 [docs/ROADMAP.md](docs/ROADMAP.md)。当前进度：

- [x] 算法内核 `src/dip.js`（四章全覆盖）
- [x] 16 项单元测试
- [x] 合成样图 4 张
- [x] 交互页面 `demo.html`（三栏对照 + 中间过程切换 + 每步耗时 + 竖条纹检测）
- [ ] 质检报告导出 / 脱敏交互（Markdown 导出已可用，脱敏仍是只读预览）
- [ ] 讲解文档与演示录屏

---

## 七、免责声明

- `samples/` 下的单证全部由 `tools/make_samples.py` **程序生成**，公司名、姓名、
  身份证号、车牌号均为虚构，图上带"演示样例·非真实单证"水印，不对应任何真实主体。
- 质检阈值为经验值，仅供课程演示，**不构成核保、理赔或法律结论**。
- 本项目不收集、不上传任何数据：所有计算都在你的浏览器本地完成。

## 八、许可

MIT
