/**
 * 焊缝 ROI 融合增强（移植自 weld_enhancers.py 的 run_roi_hybrid_weld，参数取 PRESETS['weld_balanced']）。
 *
 * 纯计算模块，不依赖 DOM：在 Web Worker 里运行，也可直接在单测中调用。
 * 基础算子按 OpenCV 的行为实现（BORDER_REFLECT_101 边界、INTER_AREA / INTER_LINEAR 缩放、
 * bilateralFilter 的颜色权重查表、16-bit CLAHE 的裁剪与双线性插值），使结果与 Python 版对齐。
 *
 * 处理分两段，便于窗位/窗宽微调时复用：
 *   buildHybridReconstruction —— 去颗粒、引导滤波、中尺度细节放大，得到重建图（与微调无关，可缓存）
 *   renderHybridDisplay       —— 按微调后的窗口线性映射，叠加 CLAHE 与后置去颗粒，输出 8-bit 显示数据
 */

export interface Plane {
  data: Float32Array;
  width: number;
  height: number;
}

export interface RoiRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type ValueRange = [number, number];

export interface HybridWeldParams {
  bgKeep: number;
  detailGain: number;
  grainSuppress: number;
  noiseCoring: number;
  denoiseSigma: number;
  claheClip: number;
  claheMix: number;
  lowPct: number;
  highPct: number;
  excludeBg: boolean;
  /** 引导滤波半径（Python 版固定 30，预览缓冲上按缩放比例同步缩小） */
  guideRadius: number;
  /** 中尺度背景分离的高斯尺度（Python 版固定 22，预览时同步缩小） */
  midSigma: number;
  /**
   * 探测器边缘条修正（前端新增，Python 版无）：图像四边常有几像素宽的暗/亮条，
   * 大尺度平滑会把它拖进图像内部，形成约 30px 宽的饱和白色光晕。
   * 开启后滤波前先用相邻正常行/列替换边缘条，输出时再把边缘条自身的明暗差加回。
   */
  fixDetectorBorder: boolean;
}

/** PRESETS['weld_balanced']：实测锐利去颗粒预设（默认推荐）。 */
export const WELD_BALANCED_PARAMS: HybridWeldParams = {
  bgKeep: 0.25,
  detailGain: 2.3,
  grainSuppress: 1.0,
  noiseCoring: 0.0,
  denoiseSigma: 1.5,
  claheClip: 6.0,
  claheMix: 0.35,
  lowPct: 1.0,
  highPct: 99.0,
  excludeBg: true,
  guideRadius: 30,
  midSigma: 22,
  fixDetectorBorder: true,
};

/** PRESETS['weld_low_noise']：高噪底片强控噪（增强双边去颗粒、轻启门控、回调 CLAHE 斜率）。 */
export const WELD_LOW_NOISE_PARAMS: HybridWeldParams = {
  ...WELD_BALANCED_PARAMS,
  grainSuppress: 1.5,
  noiseCoring: 0.4,
  claheClip: 4.5,
};

export type WeldEnhancePreset = 'balanced' | 'lowNoise';

export function getPresetParams(preset: WeldEnhancePreset): HybridWeldParams {
  return preset === 'lowNoise' ? WELD_LOW_NOISE_PARAMS : WELD_BALANCED_PARAMS;
}

/** 拖动预览时使用的降采样缓冲长边上限（与 demo_integrate.py 一致）。 */
export const PREVIEW_MAX_SIDE = 900;

/** 分位数排序的样本上限：超出时等间隔抽样，避免对整幅大图排序。 */
const QUANTILE_SAMPLE_LIMIT = 2_000_000;

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function reflect101(i: number, n: number): number {
  if (n === 1) return 0;
  while (i < 0 || i >= n) {
    if (i < 0) i = -i;
    if (i >= n) i = 2 * n - 2 - i;
  }
  return i;
}

/** 将 ROI 裁剪到图像边界内；无效时返回 null（对应 clamp_roi）。 */
export function clampRoi(width: number, height: number, roi: RoiRect | null): RoiRect | null {
  if (!roi) return null;
  const x = Math.round(roi.x);
  const y = Math.round(roi.y);
  const rw = Math.round(roi.w);
  const rh = Math.round(roi.h);
  if (rw <= 0 || rh <= 0) return null;
  const x0 = Math.max(0, Math.min(width - 1, x));
  const y0 = Math.max(0, Math.min(height - 1, y));
  const x1 = Math.max(x0 + 1, Math.min(width, x + rw));
  const y1 = Math.max(y0 + 1, Math.min(height, y + rh));
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** 复制 ROI 区域为新平面；roi 为 null 时返回整幅图（对应 extract_roi_slice）。 */
export function extractRoi(plane: Plane, roi: RoiRect | null): Plane {
  if (!roi) return plane;
  const out = new Float32Array(roi.w * roi.h);
  for (let row = 0; row < roi.h; row += 1) {
    const start = (roi.y + row) * plane.width + roi.x;
    out.set(plane.data.subarray(start, start + roi.w), row * roi.w);
  }
  return { data: out, width: roi.w, height: roi.h };
}

/** numpy.percentile 的默认线性插值，sorted 须为升序。 */
function percentileSorted(sorted: Float32Array, pct: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  const pos = (pct / 100) * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(n - 1, lo + 1);
  const frac = pos - lo;
  return sorted[lo] + (sorted[hi] - sorted[lo]) * frac;
}

function sortedSample(values: Float32Array): Float32Array {
  if (values.length <= QUANTILE_SAMPLE_LIMIT) {
    return Float32Array.from(values).sort();
  }
  const stride = values.length / QUANTILE_SAMPLE_LIMIT;
  const sample = new Float32Array(QUANTILE_SAMPLE_LIMIT);
  for (let i = 0; i < QUANTILE_SAMPLE_LIMIT; i += 1) {
    sample[i] = values[Math.floor(i * stride)];
  }
  return sample.sort();
}

export function median(values: Float32Array): number {
  return percentileSorted(sortedSample(values), 50);
}

export interface RobustBounds {
  lo: number;
  hi: number;
  median: number;
  fgRatio: number;
}

/**
 * ROI 内鲁棒灰度上下界（对应 robust_roi_bounds）。
 * 框选区域混入接近最小值的黑色空气背景时自动剔除，但至少保留 15% 像素。
 */
export function robustRoiBounds(
  values: Float32Array,
  lowPct: number,
  highPct: number,
  excludeDarkBg: boolean,
  bgThresholdFrac: number,
  valueRange: ValueRange,
): RobustBounds {
  const [vmin, vmax] = valueRange;
  if (values.length === 0) {
    return { lo: vmin, hi: vmax, median: vmin, fgRatio: 1 };
  }
  const span = Math.max(1e-6, vmax - vmin);

  let fg = values;
  let fgRatio = 1;
  if (excludeDarkBg) {
    const darkThresh = vmin + bgThresholdFrac * span;
    let kept = 0;
    for (let i = 0; i < values.length; i += 1) {
      if (values[i] > darkThresh) kept += 1;
    }
    if (kept >= Math.max(16, Math.floor(0.15 * values.length)) && kept < values.length) {
      const filtered = new Float32Array(kept);
      let k = 0;
      for (let i = 0; i < values.length; i += 1) {
        if (values[i] > darkThresh) filtered[k++] = values[i];
      }
      fg = filtered;
      fgRatio = kept / values.length;
    }
  }

  const loP = Math.min(49, Math.max(0, lowPct));
  const hiP = Math.min(100, Math.max(51, highPct));
  const sorted = sortedSample(fg);
  let lo = percentileSorted(sorted, loP);
  let hi = percentileSorted(sorted, hiP);
  const med = percentileSorted(sorted, 50);

  if (hi - lo < 1e-4 * span) {
    // 极平坦 ROI：避免窗宽为零
    let mean = 0;
    for (let i = 0; i < fg.length; i += 1) mean += fg[i];
    mean /= fg.length;
    let variance = 0;
    for (let i = 0; i < fg.length; i += 1) {
      const d = fg[i] - mean;
      variance += d * d;
    }
    const std = Math.sqrt(variance / fg.length);
    const center = 0.5 * (lo + hi);
    const half = Math.max(1e-3 * span, std, span > 10 ? 1 : 0.01);
    lo = center - half;
    hi = center + half;
  }

  return { lo, hi, median: med, fgRatio };
}

/** 由上下界与余量计算 (WL, WW)，叠加手动微调（对应 bounds_to_wlww）。 */
export function boundsToWlww(
  lo: number,
  hi: number,
  margin: number,
  wlOffsetPct: number,
  wwScale: number,
): { wl: number; ww: number } {
  const baseW = Math.max(1e-5, hi - lo);
  const pad = baseW * margin;
  const loM = lo - pad;
  const hiM = hi + pad;
  let wl = 0.5 * (loM + hiM);
  let ww = Math.max(1e-5, hiM - loM);
  wl += (wlOffsetPct / 100) * ww;
  ww = Math.max(1e-5, ww * Math.max(0.05, wwScale));
  return { wl, ww };
}

/** 线性窗口映射到 [0, 1]（对应 apply_linear_window_norm）。 */
export function applyLinearWindowNorm(src: Float32Array, wl: number, ww: number): Float32Array {
  const wwSafe = Math.max(1e-6, ww);
  const lo = wl - 0.5 * wwSafe;
  const inv = 1 / wwSafe;
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i += 1) {
    const v = (src[i] - lo) * inv;
    out[i] = v < 0 ? 0 : v > 1 ? 1 : v;
  }
  return out;
}

/** 按位深推断原生灰度区间（与 weld_enhancers.py 的接入说明一致）。 */
export function inferValueRange(bitDepth: number, dataMin: number, dataMax: number): ValueRange {
  if (bitDepth <= 8 && dataMin >= 0 && dataMax <= 255) return [0, 255];
  if (dataMin >= 0) {
    if (dataMax <= 4095) return [0, 4095];
    if (dataMax <= 65535) return [0, 65535];
  }
  return [dataMin, Math.max(dataMax, dataMin + 1)];
}

// ---------------------------------------------------------------------------
// 缩放（INTER_AREA 降采样 / INTER_LINEAR 上采样，可分离实现）
// ---------------------------------------------------------------------------

interface AreaTab {
  start: Int32Array; // 每个目标坐标在权重表中的起始位置
  count: Int32Array;
  src: Int32Array;
  weight: Float32Array;
}

/** OpenCV computeResizeAreaTab：每个目标像素覆盖的源像素及其面积权重。 */
function buildAreaTab(ssize: number, dsize: number): AreaTab {
  const scale = ssize / dsize;
  const start = new Int32Array(dsize);
  const count = new Int32Array(dsize);
  const srcIdx: number[] = [];
  const weights: number[] = [];
  for (let dx = 0; dx < dsize; dx += 1) {
    const fsx1 = dx * scale;
    const fsx2 = fsx1 + scale;
    const cellWidth = Math.min(scale, ssize - fsx1);
    let sx1 = Math.ceil(fsx1);
    let sx2 = Math.floor(fsx2);
    sx2 = Math.min(sx2, ssize - 1);
    sx1 = Math.min(sx1, sx2);
    start[dx] = srcIdx.length;
    if (sx1 - fsx1 > 1e-3) {
      srcIdx.push(sx1 - 1);
      weights.push((sx1 - fsx1) / cellWidth);
    }
    for (let sx = sx1; sx < sx2; sx += 1) {
      srcIdx.push(sx);
      weights.push(1 / cellWidth);
    }
    if (fsx2 - sx2 > 1e-3) {
      srcIdx.push(sx2);
      weights.push(Math.min(Math.min(fsx2 - sx2, 1), cellWidth) / cellWidth);
    }
    count[dx] = srcIdx.length - start[dx];
  }
  return { start, count, src: Int32Array.from(srcIdx), weight: Float32Array.from(weights) };
}

export function resizeArea(plane: Plane, dw: number, dh: number): Plane {
  const { data, width: sw, height: sh } = plane;
  if (dw === sw && dh === sh) return plane;
  const xt = buildAreaTab(sw, dw);
  const yt = buildAreaTab(sh, dh);

  // 水平方向
  const tmp = new Float32Array(dw * sh);
  for (let y = 0; y < sh; y += 1) {
    const rowOff = y * sw;
    const outOff = y * dw;
    for (let dx = 0; dx < dw; dx += 1) {
      let acc = 0;
      const s = xt.start[dx];
      const e = s + xt.count[dx];
      for (let k = s; k < e; k += 1) acc += data[rowOff + xt.src[k]] * xt.weight[k];
      tmp[outOff + dx] = acc;
    }
  }
  // 垂直方向
  const out = new Float32Array(dw * dh);
  for (let dy = 0; dy < dh; dy += 1) {
    const outOff = dy * dw;
    const s = yt.start[dy];
    const e = s + yt.count[dy];
    for (let k = s; k < e; k += 1) {
      const w = yt.weight[k];
      const rowOff = yt.src[k] * dw;
      for (let x = 0; x < dw; x += 1) out[outOff + x] += tmp[rowOff + x] * w;
    }
  }
  return { data: out, width: dw, height: dh };
}

function buildLinearTab(ssize: number, dsize: number): { idx: Int32Array; frac: Float32Array } {
  const scale = ssize / dsize;
  const idx = new Int32Array(dsize);
  const frac = new Float32Array(dsize);
  for (let d = 0; d < dsize; d += 1) {
    let f = (d + 0.5) * scale - 0.5;
    let s = Math.floor(f);
    f -= s;
    if (s < 0) {
      f = 0;
      s = 0;
    }
    if (s >= ssize - 1) {
      f = 0;
      s = ssize - 1;
    }
    idx[d] = s;
    frac[d] = f;
  }
  return { idx, frac };
}

export function resizeLinear(plane: Plane, dw: number, dh: number): Plane {
  const { data, width: sw, height: sh } = plane;
  if (dw === sw && dh === sh) return plane;
  const xt = buildLinearTab(sw, dw);
  const yt = buildLinearTab(sh, dh);

  const tmp = new Float32Array(dw * sh);
  for (let y = 0; y < sh; y += 1) {
    const rowOff = y * sw;
    const outOff = y * dw;
    for (let x = 0; x < dw; x += 1) {
      const s = xt.idx[x];
      const f = xt.frac[x];
      const a = data[rowOff + s];
      tmp[outOff + x] = f === 0 ? a : a + (data[rowOff + s + 1] - a) * f;
    }
  }
  const out = new Float32Array(dw * dh);
  for (let y = 0; y < dh; y += 1) {
    const s = yt.idx[y];
    const f = yt.frac[y];
    const r0 = s * dw;
    const r1 = Math.min(s + 1, sh - 1) * dw;
    const outOff = y * dw;
    for (let x = 0; x < dw; x += 1) {
      const a = tmp[r0 + x];
      out[outOff + x] = f === 0 ? a : a + (tmp[r1 + x] - a) * f;
    }
  }
  return { data: out, width: dw, height: dh };
}

// ---------------------------------------------------------------------------
// 滤波算子
// ---------------------------------------------------------------------------

/** OpenCV getGaussianKernel（float 图像时 ksize = round(sigma*8+1)|1）。 */
function gaussianKernel(sigma: number): Float32Array {
  const ksize = Math.round(sigma * 8 + 1) | 1;
  const half = (ksize - 1) / 2;
  const kernel = new Float64Array(ksize);
  let sum = 0;
  for (let i = 0; i < ksize; i += 1) {
    const x = i - half;
    kernel[i] = Math.exp(-(x * x) / (2 * sigma * sigma));
    sum += kernel[i];
  }
  const out = new Float32Array(ksize);
  for (let i = 0; i < ksize; i += 1) out[i] = kernel[i] / sum;
  return out;
}

/** 对称核可分离卷积，边界 BORDER_REFLECT_101；利用核对称性把乘法减半。 */
function separableFilter(plane: Plane, kernel: Float32Array): Plane {
  const { data, width: w, height: h } = plane;
  const r = (kernel.length - 1) / 2;
  const k0 = kernel[r];

  const tmp = new Float32Array(w * h);
  const padded = new Float32Array(w + 2 * r);
  const xIndex = new Int32Array(w + 2 * r);
  for (let i = 0; i < w + 2 * r; i += 1) xIndex[i] = reflect101(i - r, w);
  for (let y = 0; y < h; y += 1) {
    const rowOff = y * w;
    for (let i = 0; i < w + 2 * r; i += 1) padded[i] = data[rowOff + xIndex[i]];
    for (let x = 0; x < w; x += 1) {
      const c = x + r;
      let acc = padded[c] * k0;
      for (let k = 1; k <= r; k += 1) acc += (padded[c - k] + padded[c + k]) * kernel[r + k];
      tmp[rowOff + x] = acc;
    }
  }

  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const outOff = y * w;
    for (let x = 0; x < w; x += 1) out[outOff + x] = tmp[outOff + x] * k0;
    for (let k = 1; k <= r; k += 1) {
      const kv = kernel[r + k];
      const upOff = reflect101(y - k, h) * w;
      const dnOff = reflect101(y + k, h) * w;
      for (let x = 0; x < w; x += 1) out[outOff + x] += (tmp[upOff + x] + tmp[dnOff + x]) * kv;
    }
  }
  return { data: out, width: w, height: h };
}

export function gaussianBlur(plane: Plane, sigma: number): Plane {
  return separableFilter(plane, gaussianKernel(sigma));
}

/** 大核高斯模糊：sigma 较大时先降采样再模糊后双线性上采样（对应 fast_gaussian_blur）。 */
export function fastGaussianBlur(plane: Plane, sigma: number): Plane {
  if (sigma <= 0.05) return plane;
  const { width: w, height: h } = plane;
  const minSide = Math.min(w, h);
  let scale = 1;
  if (sigma > 40 && minSide >= 256) scale = 4;
  else if (sigma > 15 && minSide >= 128) scale = 2;

  if (scale === 1) return gaussianBlur(plane, sigma);

  const sw = Math.max(8, Math.floor(w / scale));
  const sh = Math.max(8, Math.floor(h / scale));
  const small = resizeArea(plane, sw, sh);
  const blurred = gaussianBlur(small, sigma / scale);
  return resizeLinear(blurred, w, h);
}

/** 归一化盒式滤波，边界 BORDER_REFLECT_101（对应 cv2.boxFilter）。 */
export function boxFilter(plane: Plane, radius: number): Plane {
  const { data, width: w, height: h } = plane;
  const k = 2 * radius + 1;
  const inv = 1 / k;

  const tmp = new Float32Array(w * h);
  const xIndex = new Int32Array(w + 2 * radius);
  for (let i = 0; i < w + 2 * radius; i += 1) xIndex[i] = reflect101(i - radius, w);
  for (let y = 0; y < h; y += 1) {
    const rowOff = y * w;
    let acc = 0;
    for (let i = 0; i < k; i += 1) acc += data[rowOff + xIndex[i]];
    tmp[rowOff] = acc * inv;
    for (let x = 1; x < w; x += 1) {
      acc += data[rowOff + xIndex[x + k - 1]] - data[rowOff + xIndex[x - 1]];
      tmp[rowOff + x] = acc * inv;
    }
  }

  const out = new Float32Array(w * h);
  const colSum = new Float64Array(w);
  for (let i = -radius; i <= radius; i += 1) {
    const off = reflect101(i, h) * w;
    for (let x = 0; x < w; x += 1) colSum[x] += tmp[off + x];
  }
  for (let y = 0; y < h; y += 1) {
    const outOff = y * w;
    for (let x = 0; x < w; x += 1) out[outOff + x] = colSum[x] * inv;
    if (y + 1 < h) {
      const addOff = reflect101(y + radius + 1, h) * w;
      const subOff = reflect101(y - radius, h) * w;
      for (let x = 0; x < w; x += 1) colSum[x] += tmp[addOff + x] - tmp[subOff + x];
    }
  }
  return { data: out, width: w, height: h };
}

/** 快速保边引导滤波（对应 fast_guided_filter）。 */
export function fastGuidedFilter(
  guide: Plane,
  src: Plane,
  radius: number,
  eps: number,
  subsample: number,
): Plane {
  const r = Math.max(2, Math.trunc(radius));
  const { width: w, height: h } = guide;
  const sub = r >= 12 && Math.min(w, h) >= 128 ? Math.max(1, Math.trunc(subsample)) : 1;

  let I = guide;
  let p = src;
  let rs = r;
  if (sub > 1) {
    const sw = Math.max(8, Math.floor(w / sub));
    const sh = Math.max(8, Math.floor(h / sub));
    I = resizeArea(guide, sw, sh);
    p = guide === src ? I : resizeArea(src, sw, sh);
    rs = Math.max(1, Math.floor(r / sub));
  }

  const n = I.data.length;
  const II = new Float32Array(n);
  const Ip = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    II[i] = I.data[i] * I.data[i];
    Ip[i] = I.data[i] * p.data[i];
  }
  const meanI = boxFilter(I, rs).data;
  const meanP = p === I ? meanI : boxFilter(p, rs).data;
  const meanII = boxFilter({ data: II, width: I.width, height: I.height }, rs).data;
  const meanIp = boxFilter({ data: Ip, width: I.width, height: I.height }, rs).data;

  const epsSafe = Math.max(1e-6, eps);
  const a = new Float32Array(n);
  const b = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const varI = Math.max(0, meanII[i] - meanI[i] * meanI[i]);
    const covIp = meanIp[i] - meanI[i] * meanP[i];
    a[i] = covIp / (varI + epsSafe);
    b[i] = meanP[i] - a[i] * meanI[i];
  }
  let meanA = boxFilter({ data: a, width: I.width, height: I.height }, rs);
  let meanB = boxFilter({ data: b, width: I.width, height: I.height }, rs);
  if (sub > 1) {
    meanA = resizeLinear(meanA, w, h);
    meanB = resizeLinear(meanB, w, h);
  }

  const out = new Float32Array(w * h);
  for (let i = 0; i < w * h; i += 1) out[i] = meanA.data[i] * guide.data[i] + meanB.data[i];
  return { data: out, width: w, height: h };
}

/** 双边滤波（float32），复刻 OpenCV bilateralFilter_32f 的颜色权重查表与圆形邻域。 */
export function bilateralFilter(plane: Plane, d: number, sigmaColor: number, sigmaSpace: number): Plane {
  const { data, width: w, height: h } = plane;
  const sc = sigmaColor <= 0 ? 1 : sigmaColor;
  const ss = sigmaSpace <= 0 ? 1 : sigmaSpace;
  const colorCoeff = -0.5 / (sc * sc);
  const spaceCoeff = -0.5 / (ss * ss);
  const radius = Math.max(1, d <= 0 ? Math.round(ss * 1.5) : Math.trunc(d / 2));

  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < data.length; i += 1) {
    const v = data[i];
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }
  if (Math.abs(minVal - maxVal) < 1.1920929e-7) {
    return { data: Float32Array.from(data), width: w, height: h };
  }

  const pw = w + 2 * radius;
  const ph = h + 2 * radius;
  const padded = new Float32Array(pw * ph);
  const xIndex = new Int32Array(pw);
  for (let i = 0; i < pw; i += 1) xIndex[i] = reflect101(i - radius, w);
  for (let py = 0; py < ph; py += 1) {
    const srcOff = reflect101(py - radius, h) * w;
    const dstOff = py * pw;
    for (let px = 0; px < pw; px += 1) padded[dstOff + px] = data[srcOff + xIndex[px]];
  }

  const numBins = 1 << 12;
  const scaleIndex = numBins / (maxVal - minVal);
  const expLut = new Float32Array(numBins + 2);
  let lastExp = 1;
  for (let i = 0; i < numBins + 2; i += 1) {
    if (lastExp > 0) {
      const val = i / scaleIndex;
      expLut[i] = Math.exp(val * val * colorCoeff);
      lastExp = expLut[i];
    } else {
      expLut[i] = 0;
    }
  }

  const offsets: number[] = [];
  const spaceWeights: number[] = [];
  for (let i = -radius; i <= radius; i += 1) {
    for (let j = -radius; j <= radius; j += 1) {
      const r = Math.sqrt(i * i + j * j);
      if (r > radius) continue;
      offsets.push(i * pw + j);
      spaceWeights.push(Math.exp(r * r * spaceCoeff));
    }
  }
  const ofs = Int32Array.from(offsets);
  const sw = Float32Array.from(spaceWeights);
  const taps = ofs.length;

  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const centerRow = (y + radius) * pw + radius;
    const outOff = y * w;
    for (let x = 0; x < w; x += 1) {
      const c = centerRow + x;
      const val0 = padded[c];
      let sum = 0;
      let wsum = 0;
      for (let k = 0; k < taps; k += 1) {
        const val = padded[c + ofs[k]];
        let alpha = Math.abs(val - val0) * scaleIndex;
        const idx = alpha | 0; // alpha ∈ [0, numBins]，取整等价于 floor
        alpha -= idx;
        const e0 = expLut[idx];
        const wgt = sw[k] * (e0 + alpha * (expLut[idx + 1] - e0));
        sum += val * wgt;
        wsum += wgt;
      }
      out[outOff + x] = sum / wsum;
    }
  }
  return { data: out, width: w, height: h };
}

/** 高通残差 + MAD 估计 ROI 噪声标准差（对应 estimate_noise_mad，Laplacian ksize=3）。 */
export function estimateNoiseMad(roiNorm: Plane): number {
  const { width: w, height: h } = roiNorm;
  if (w * h < 16 || Math.min(w, h) < 5) return 0.005;

  let patch = roiNorm;
  if (h > 512 || w > 512) {
    const y0 = Math.max(0, Math.floor(h / 2) - 256);
    const x0 = Math.max(0, Math.floor(w / 2) - 256);
    patch = extractRoi(roiNorm, {
      x: x0,
      y: y0,
      w: Math.min(w, x0 + 512) - x0,
      h: Math.min(h, y0 + 512) - y0,
    });
  }

  const pw = patch.width;
  const ph = patch.height;
  const src = patch.data;
  const lap = new Float32Array(pw * ph);
  for (let y = 0; y < ph; y += 1) {
    const up = reflect101(y - 1, ph) * pw;
    const dn = reflect101(y + 1, ph) * pw;
    const row = y * pw;
    for (let x = 0; x < pw; x += 1) {
      const l = reflect101(x - 1, pw);
      const r = reflect101(x + 1, pw);
      // OpenCV Laplacian ksize=3 核：[[2,0,2],[0,-8,0],[2,0,2]]
      lap[row + x] = 2 * (src[up + l] + src[up + r] + src[dn + l] + src[dn + r]) - 8 * src[row + x];
    }
  }
  const med = median(lap);
  const dev = new Float32Array(lap.length);
  for (let i = 0; i < lap.length; i += 1) dev[i] = Math.abs(lap[i] - med);
  const mad = median(dev);
  const sigma = (1.4826 * mad) / 4.472136;
  return Math.max(1e-4, sigma);
}

/**
 * 16-bit CLAHE（对应 apply_clahe_16bit）：复刻 OpenCV CLAHE 的
 * 补边分块、直方图裁剪与重分配、分块 LUT 双线性插值。
 */
export function clahe16(src01: Plane, clipLimit: number, tileGrid: number): Float32Array {
  const { width: w, height: h } = src01;
  const tiles = Math.max(2, Math.trunc(tileGrid));
  const clip = Math.max(0.2, clipLimit);
  const histSize = 65536;

  const u16 = new Uint16Array(w * h);
  for (let i = 0; i < u16.length; i += 1) {
    const v = src01.data[i] * 65535;
    u16[i] = v <= 0 ? 0 : v >= 65535 ? 65535 : Math.trunc(v);
  }

  let lutSrc = u16;
  let extW = w;
  let extH = h;
  if (w % tiles !== 0 || h % tiles !== 0) {
    extW = w + (tiles - (w % tiles));
    extH = h + (tiles - (h % tiles));
    lutSrc = new Uint16Array(extW * extH);
    for (let y = 0; y < extH; y += 1) {
      const sy = reflect101(y, h) * w;
      for (let x = 0; x < extW; x += 1) lutSrc[y * extW + x] = u16[sy + reflect101(x, w)];
    }
  }
  const tileW = extW / tiles;
  const tileH = extH / tiles;
  const tileArea = tileW * tileH;
  const lutScale = (histSize - 1) / tileArea;
  const clipCount = Math.max(1, Math.trunc((clip * tileArea) / histSize));

  const luts = new Uint16Array(tiles * tiles * histSize);
  const hist = new Int32Array(histSize);
  for (let ty = 0; ty < tiles; ty += 1) {
    for (let tx = 0; tx < tiles; tx += 1) {
      hist.fill(0);
      for (let y = ty * tileH; y < (ty + 1) * tileH; y += 1) {
        const row = y * extW;
        for (let x = tx * tileW; x < (tx + 1) * tileW; x += 1) hist[lutSrc[row + x]] += 1;
      }

      let clipped = 0;
      for (let i = 0; i < histSize; i += 1) {
        if (hist[i] > clipCount) {
          clipped += hist[i] - clipCount;
          hist[i] = clipCount;
        }
      }
      const redistBatch = Math.trunc(clipped / histSize);
      let residual = clipped - redistBatch * histSize;
      for (let i = 0; i < histSize; i += 1) hist[i] += redistBatch;
      if (residual !== 0) {
        const residualStep = Math.max(Math.trunc(histSize / residual), 1);
        for (let i = 0; i < histSize && residual > 0; i += residualStep, residual -= 1) hist[i] += 1;
      }

      const lutOff = (ty * tiles + tx) * histSize;
      let sum = 0;
      for (let i = 0; i < histSize; i += 1) {
        sum += hist[i];
        const v = Math.round(sum * lutScale);
        luts[lutOff + i] = v > 65535 ? 65535 : v;
      }
    }
  }

  const invTw = 1 / tileW;
  const invTh = 1 / tileH;
  const tx1 = new Int32Array(w);
  const tx2 = new Int32Array(w);
  const xa = new Float32Array(w);
  for (let x = 0; x < w; x += 1) {
    const txf = x * invTw - 0.5;
    const t1 = Math.floor(txf);
    xa[x] = txf - t1;
    tx1[x] = Math.max(t1, 0) * histSize;
    tx2[x] = Math.min(t1 + 1, tiles - 1) * histSize;
  }

  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const tyf = y * invTh - 0.5;
    const t1 = Math.floor(tyf);
    const ya = tyf - t1;
    const ya1 = 1 - ya;
    const row1 = Math.max(t1, 0) * tiles * histSize;
    const row2 = Math.min(t1 + 1, tiles - 1) * tiles * histSize;
    const off = y * w;
    for (let x = 0; x < w; x += 1) {
      const v = u16[off + x];
      const a = xa[x];
      const a1 = 1 - a;
      const res =
        (luts[row1 + tx1[x] + v] * a1 + luts[row1 + tx2[x] + v] * a) * ya1 +
        (luts[row2 + tx1[x] + v] * a1 + luts[row2 + tx2[x] + v] * a) * ya;
      const r = Math.round(res);
      out[off + x] = (r > 65535 ? 65535 : r) / 65535;
    }
  }
  return out;
}

const BORDER_MAX_WIDTH = 16;
const BORDER_REF_DEPTH = 32;
const BORDER_THRESHOLD = 0.02; // 归一化灰度，约为满量程的 2%

/**
 * 检测四边的探测器边缘条：从外向内看最多 16 行/列，整行(列)均值与 16~32 深度处的参考均值
 * 相差超过满量程 2% 即视为边缘条，取最内侧一条为宽度。返回替换后的新平面；无边缘条时返回 null。
 */
export function fillDetectorBorder(plane: Plane): Plane | null {
  const { data, width: w, height: h } = plane;
  if (w < BORDER_REF_DEPTH * 3 || h < BORDER_REF_DEPTH * 3) return null;

  const colMean = (x: number) => {
    let s = 0;
    for (let y = 0; y < h; y += 1) s += data[y * w + x];
    return s / h;
  };
  const rowMean = (y: number) => {
    let s = 0;
    const off = y * w;
    for (let x = 0; x < w; x += 1) s += data[off + x];
    return s / w;
  };
  const detect = (lineMean: (i: number) => number, at: (depth: number) => number) => {
    const means: number[] = [];
    for (let d = 0; d < BORDER_REF_DEPTH; d += 1) means.push(lineMean(at(d)));
    const ref = means.slice(BORDER_MAX_WIDTH).sort((a, b) => a - b)[(BORDER_REF_DEPTH - BORDER_MAX_WIDTH) >> 1];
    let width = 0;
    for (let d = 0; d < BORDER_MAX_WIDTH; d += 1) {
      if (Math.abs(means[d] - ref) > BORDER_THRESHOLD) width = d + 1;
    }
    return width;
  };

  const left = detect(colMean, (d) => d);
  const right = detect(colMean, (d) => w - 1 - d);
  const top = detect(rowMean, (d) => d);
  const bottom = detect(rowMean, (d) => h - 1 - d);
  if (left + right + top + bottom === 0) return null;

  const out = Float32Array.from(data);
  for (let y = 0; y < h; y += 1) {
    const off = y * w;
    for (let x = 0; x < left; x += 1) out[off + x] = data[off + left];
    for (let x = w - right; x < w; x += 1) out[off + x] = data[off + w - 1 - right];
  }
  for (let y = 0; y < top; y += 1) out.copyWithin(y * w, top * w, top * w + w);
  for (let y = h - bottom; y < h; y += 1) out.copyWithin(y * w, (h - 1 - bottom) * w, (h - bottom) * w);
  return { data: out, width: w, height: h };
}

// ---------------------------------------------------------------------------
// 融合增强主流程
// ---------------------------------------------------------------------------

/** 与微调无关的中间结果，可缓存后反复用于 renderHybridDisplay。 */
export interface HybridReconstruction {
  width: number;
  height: number;
  roi: RoiRect | null;
  rec: Float32Array;
  /** 原始 ROI 的鲁棒上下界（用于报告等效 WL/WW，原生灰度单位）。 */
  rawLo: number;
  rawHi: number;
  /** 重建图 ROI 的鲁棒上下界（用于实际显示窗口）。 */
  recLo: number;
  recHi: number;
}

export function buildHybridReconstruction(
  img: Plane,
  roiIn: RoiRect | null,
  valueRange: ValueRange,
  params: HybridWeldParams = WELD_BALANCED_PARAMS,
): HybridReconstruction {
  const { width: w, height: h } = img;
  const roi = clampRoi(w, h, roiIn);
  const [vmin, vmax] = valueRange;
  const span = Math.max(1, vmax - vmin);

  const raw = robustRoiBounds(
    extractRoi(img, roi).data, params.lowPct, params.highPct, params.excludeBg, 0.04, valueRange,
  );

  const normData = new Float32Array(w * h);
  for (let i = 0; i < normData.length; i += 1) {
    const v = (img.data[i] - vmin) / span;
    normData[i] = v < 0 ? 0 : v > 1 ? 1 : v;
  }
  let norm: Plane = { data: normData, width: w, height: h };
  // 边缘条修正：滤波用替换后的图，边缘条原有明暗差在重建时加回
  let borderDelta: Float32Array | null = null;
  if (params.fixDetectorBorder) {
    const filled = fillDetectorBorder(norm);
    if (filled) {
      borderDelta = new Float32Array(w * h);
      for (let i = 0; i < borderDelta.length; i += 1) borderDelta[i] = normData[i] - filled.data[i];
      norm = filled;
    }
  }
  const sigmaNoise = estimateNoiseMad(extractRoi(norm, roi));

  // 1) 前置保边去颗粒：先去除单像素雪花噪点，保留裂纹/细丝边缘
  const work = params.grainSuppress > 0.01
    ? bilateralFilter(norm, 5, Math.max(0.004, 2.8 * params.grainSuppress * sigmaNoise), 2.2)
    : norm;

  const smooth = params.denoiseSigma > 0.1 ? fastGaussianBlur(work, params.denoiseSigma) : work;
  const base = fastGuidedFilter(smooth, smooth, params.guideRadius, 0.005, 2);

  // 2) 中尺度特征分离（突出 3~35px 的气孔/夹渣/未焊透）
  const midSmooth = fastGaussianBlur(base, params.midSigma);
  const midRoi = median(extractRoi(midSmooth, roi).data);

  const midGain = 0.95 * params.detailGain + 0.3;
  const fineGain = 0.62 * params.detailGain;
  const coring = params.noiseCoring * sigmaNoise;
  const rec = new Float32Array(w * h);
  let recMin = Infinity;
  let recMax = -Infinity;
  for (let i = 0; i < rec.length; i += 1) {
    const ms = midSmooth.data[i];
    const b = base.data[i];
    let fine = smooth.data[i] - b;
    if (coring > 1e-7) {
      const mag = Math.abs(fine) - coring;
      fine = mag > 0 ? Math.sign(fine) * mag : 0;
    }
    let v = midRoi + params.bgKeep * (ms - midRoi) + midGain * (b - ms) + fineGain * fine;
    if (borderDelta) v += borderDelta[i];
    rec[i] = v;
    if (v < recMin) recMin = v;
    if (v > recMax) recMax = v;
  }

  const recBounds = robustRoiBounds(
    extractRoi({ data: rec, width: w, height: h }, roi).data,
    params.lowPct, params.highPct, params.excludeBg, 0.02, [recMin, recMax],
  );

  return {
    width: w,
    height: h,
    roi,
    rec,
    rawLo: raw.lo,
    rawHi: raw.hi,
    recLo: recBounds.lo,
    recHi: recBounds.hi,
  };
}

/** 等效窗位/窗宽（原生灰度单位），与 Python 版 EnhancementResult.wl / ww 一致。 */
export function equivalentWindow(
  recon: Pick<HybridReconstruction, 'rawLo' | 'rawHi'>,
  wlOffsetPct = 0,
  wwScale = 1,
): { wl: number; ww: number } {
  return boundsToWlww(recon.rawLo, recon.rawHi, 0.08, wlOffsetPct, wwScale);
}

export function renderHybridDisplay(
  recon: HybridReconstruction,
  params: HybridWeldParams = WELD_BALANCED_PARAMS,
  wlOffsetPct = 0,
  wwScale = 1,
): { display: Uint8Array; wl: number; ww: number } {
  const { width: w, height: h } = recon;
  const recWin = boundsToWlww(recon.recLo, recon.recHi, 0.06, wlOffsetPct, wwScale);
  const windowed = applyLinearWindowNorm(recon.rec, recWin.wl, recWin.ww);

  // 3) 温和 16-bit CLAHE
  let mapped = windowed;
  const alpha = Math.min(1, Math.max(0, params.claheMix));
  if (alpha > 0.01) {
    const eq = clahe16({ data: windowed, width: w, height: h }, params.claheClip, 10);
    mapped = new Float32Array(windowed.length);
    for (let i = 0; i < mapped.length; i += 1) mapped[i] = (1 - alpha) * windowed[i] + alpha * eq[i];
  }

  // 4) 后置保边去颗粒：抹平 CLAHE 带来的残余颗粒感
  if (params.grainSuppress > 0.01) {
    mapped = bilateralFilter({ data: mapped, width: w, height: h }, 7, 0.045 * params.grainSuppress, 2.5).data;
  }

  const display = new Uint8Array(mapped.length);
  for (let i = 0; i < mapped.length; i += 1) {
    const v = mapped[i] * 255 + 0.5;
    display[i] = v <= 0 ? 0 : v >= 255 ? 255 : Math.trunc(v);
  }
  const { wl, ww } = equivalentWindow(recon, wlOffsetPct, wwScale);
  return { display, wl, ww };
}

/** 拖动预览用的降采样缓冲（长边不超过 PREVIEW_MAX_SIDE）。 */
export function makePreviewPlane(img: Plane, maxSide = PREVIEW_MAX_SIDE): { plane: Plane; scale: number } {
  const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
  if (scale >= 0.99) return { plane: img, scale: 1 };
  const dw = Math.max(1, Math.round(img.width * scale));
  const dh = Math.max(1, Math.round(img.height * scale));
  return { plane: resizeArea(img, dw, dh), scale };
}

/** 原图坐标 ROI 换算到预览缓冲坐标（与 demo_integrate.py 的 refresh_drag 一致）。 */
export function scaleRoiToPreview(roi: RoiRect, scale: number): RoiRect {
  return {
    x: Math.round(roi.x * scale),
    y: Math.round(roi.y * scale),
    w: Math.max(4, Math.round(roi.w * scale)),
    h: Math.max(4, Math.round(roi.h * scale)),
  };
}

/**
 * 预览缓冲上运行时，按缩放比例同步缩放所有空间尺度，使预览与全分辨率结果作用于相同的物理范围。
 *（demo_integrate.py 只缩放了 denoise_sigma，引导滤波半径和中尺度模糊未缩放，
 *  导致预览比最终结果明显更亮更平滑，拖动时看起来和松手后的效果不一致。）
 */
export function scaleParamsForPreview(params: HybridWeldParams, scale: number): HybridWeldParams {
  if (scale >= 0.99) return params;
  return {
    ...params,
    denoiseSigma: params.denoiseSigma * scale,
    guideRadius: Math.max(2, Math.round(params.guideRadius * scale)),
    midSigma: Math.max(1, params.midSigma * scale),
  };
}

/** 等效窗位/窗宽 → Python 版的手动微调量（wl_offset_pct, ww_scale）。 */
export function windowToAdjust(
  recon: Pick<HybridReconstruction, 'rawLo' | 'rawHi'>,
  ww: number,
  wl: number,
): { wlOffsetPct: number; wwScale: number } {
  const base = equivalentWindow(recon);
  return {
    wlOffsetPct: ((wl - base.wl) / base.ww) * 100,
    wwScale: Math.max(0.05, ww / base.ww),
  };
}
