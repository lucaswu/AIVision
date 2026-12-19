/**
 * 焊缝 ROI 多尺度金字塔增强 (MUSICA+，移植自 weld_enhancers.py 的 run_roi_multiscale_ndt / PRESETS['defect_strong'])。
 *
 * 纯计算模块，不依赖 DOM：在 Web Worker 里运行，也可直接在单测中调用。
 * 基础算子按 OpenCV 的行为实现（BORDER_REFLECT_101 边界、INTER_AREA / INTER_LINEAR 缩放、
 * 窄条双向扫描去条纹、自适应多级金字塔高斯 DoG、4097 点对称 1D LUT 有界斜率 C^∞ 曲线、
 * 8-bit 宽尺度零光晕对称钳制与无缝焊缝高频聚焦）。
 *
 * 处理分三段，便于拖选框与滑块调参时分级缓存复用：
 *   buildMusicaPyramid       —— 去条纹、空气/底雾估计与三级高斯金字塔（仅随 destripe / preSmooth / fixDetectorBorder 变化）
 *   buildMusicaReconstruction —— 细节增强、焊缝聚焦与前后景定窗，得到重建图（与窗位/窗宽微调无关）
 *   renderMusicaDisplay      —— 按微调后的窗口线性映射，输出 8-bit 显示数据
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

export interface MusicaParams {
  /** 微细裂纹增益 (0.5 ~ 5.0) */
  fineGain: number;
  /** 中尺度缺陷增益 (0.5 ~ 6.0) */
  mediumGain: number;
  /** 宽尺度缺陷相对于中尺度的增益比例 (0.2 ~ 1.5) */
  broadRatio: number;
  /** 大尺度动态压缩 (0.05 ~ 1.0) */
  coarseKeep: number;
  /** 噪声门控系数 (0.0 ~ 4.0) */
  noiseCoring: number;
  /** 弱对比非线性幂指数 (0.4 ~ 1.1) */
  nonlinearP: number;
  /** 扫描条纹抑制 (0.0 ~ 1.2) */
  destripe: number;
  /** 焊缝中心权重 (0.0 ~ 1.0) */
  centerFocus: number;
  /** 焊缝高频聚焦度 (0.0 ~ 1.0) */
  weldFocus: number;
  /** 下分位数 (%) (0.0 ~ 20.0) */
  lowPct: number;
  /** 上分位数 (%) (80.0 ~ 100.0) */
  highPct: number;
  /** 自动剔除黑背景 */
  excludeBg: boolean;
  /** 探测器四边窄亮/暗条保护 */
  fixDetectorBorder: boolean;
}

/** 兼容旧类型名 */
export type HybridWeldParams = MusicaParams;

/** PRESETS['defect_strong']：微弱气孔/夹渣强突出 (多尺度 MUSICA+ / 默认推荐)。 */
export const MUSICA_DEFAULT_PARAMS: MusicaParams = {
  fineGain: 1.35,
  mediumGain: 2.85,
  broadRatio: 0.76,
  coarseKeep: 0.30,
  noiseCoring: 2.20,
  nonlinearP: 0.70,
  destripe: 0.75,
  centerFocus: 0.58,
  weldFocus: 0.65,
  lowPct: 1.0,
  highPct: 99.0,
  excludeBg: true,
  fixDetectorBorder: true,
};

/** 兼容旧常量名 */
export const WELD_BALANCED_PARAMS: MusicaParams = MUSICA_DEFAULT_PARAMS;

/** 强降噪预设（颗粒感极重底片）。 */
export const MUSICA_LOW_NOISE_PARAMS: MusicaParams = {
  fineGain: 1.05,
  mediumGain: 2.60,
  broadRatio: 0.76,
  coarseKeep: 0.32,
  noiseCoring: 3.20,
  nonlinearP: 0.76,
  destripe: 0.90,
  centerFocus: 0.58,
  weldFocus: 0.70,
  lowPct: 1.0,
  highPct: 99.0,
  excludeBg: true,
  fixDetectorBorder: true,
};

/** 兼容旧常量名 */
export const WELD_LOW_NOISE_PARAMS: MusicaParams = MUSICA_LOW_NOISE_PARAMS;

export type WeldEnhancePreset = 'balanced' | 'lowNoise' | 'custom';

export function getPresetParams(preset: WeldEnhancePreset): MusicaParams {
  return preset === 'lowNoise' ? { ...MUSICA_LOW_NOISE_PARAMS } : { ...MUSICA_DEFAULT_PARAMS };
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
  let idx = i;
  while (idx < 0 || idx >= n) {
    if (idx < 0) idx = -idx;
    if (idx >= n) idx = 2 * n - 2 - idx;
  }
  return idx;
}

function clampIndex(i: number, n: number): number {
  return i < 0 ? 0 : i >= n ? n - 1 : i;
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

/** 快速从数组采样（避免对千万级像素全量排序）。 */
function stridedAbsMedian(data: Float32Array, width: number, height: number, stepY: number, stepX: number): number {
  const rows = Math.max(1, Math.ceil(height / stepY));
  const cols = Math.max(1, Math.ceil(width / stepX));
  const sample = new Float32Array(rows * cols);
  let k = 0;
  for (let y = 0; y < height; y += stepY) {
    const off = y * width;
    for (let x = 0; x < width; x += stepX) {
      sample[k++] = Math.abs(data[off + x]);
    }
  }
  sample.sort();
  return percentileSorted(sample.subarray(0, k), 50);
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
  start: Int32Array;
  count: Int32Array;
  src: Int32Array;
  weight: Float32Array;
}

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

function gaussianKernel(sigma: number, forcedKsize?: number): Float32Array {
  const ksize = forcedKsize && forcedKsize > 0
    ? (forcedKsize | 1)
    : (Math.round(sigma * 8 + 1) | 1);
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

function filter1DHorizontal(plane: Plane, kernel: Float32Array, replicate = false): Plane {
  const { data, width: w, height: h } = plane;
  const r = (kernel.length - 1) / 2;
  const k0 = kernel[r];
  const out = new Float32Array(w * h);
  const padded = new Float32Array(w + 2 * r);
  const xIndex = new Int32Array(w + 2 * r);
  for (let i = 0; i < w + 2 * r; i += 1) {
    xIndex[i] = replicate ? clampIndex(i - r, w) : reflect101(i - r, w);
  }
  for (let y = 0; y < h; y += 1) {
    const rowOff = y * w;
    for (let i = 0; i < w + 2 * r; i += 1) padded[i] = data[rowOff + xIndex[i]];
    for (let x = 0; x < w; x += 1) {
      const c = x + r;
      let acc = padded[c] * k0;
      for (let k = 1; k <= r; k += 1) acc += (padded[c - k] + padded[c + k]) * kernel[r + k];
      out[rowOff + x] = acc;
    }
  }
  return { data: out, width: w, height: h };
}

function filter1DVertical(plane: Plane, kernel: Float32Array, replicate = false): Plane {
  const { data, width: w, height: h } = plane;
  const r = (kernel.length - 1) / 2;
  const k0 = kernel[r];
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const outOff = y * w;
    for (let x = 0; x < w; x += 1) out[outOff + x] = data[outOff + x] * k0;
    for (let k = 1; k <= r; k += 1) {
      const kv = kernel[r + k];
      const uy = replicate ? clampIndex(y - k, h) : reflect101(y - k, h);
      const dy = replicate ? clampIndex(y + k, h) : reflect101(y + k, h);
      const upOff = uy * w;
      const dnOff = dy * w;
      for (let x = 0; x < w; x += 1) out[outOff + x] += (data[upOff + x] + data[dnOff + x]) * kv;
    }
  }
  return { data: out, width: w, height: h };
}

function blur1DHorizontal(plane: Plane, ksize: number, sigma: number, replicate = false): Plane {
  return filter1DHorizontal(plane, gaussianKernel(sigma, ksize), replicate);
}

function blur1DVertical(plane: Plane, ksize: number, sigma: number, replicate = false): Plane {
  return filter1DVertical(plane, gaussianKernel(sigma, ksize), replicate);
}

function separableFilter(plane: Plane, kernel: Float32Array, replicate = false): Plane {
  return filter1DVertical(filter1DHorizontal(plane, kernel, replicate), kernel, replicate);
}

export function gaussianBlur(plane: Plane, sigma: number, replicate = false): Plane {
  return separableFilter(plane, gaussianKernel(sigma), replicate);
}

/** 自适应多级金字塔高斯模糊（对应 fast_gaussian_blur）。 */
export function fastGaussianBlur(plane: Plane, sigma: number): Plane {
  const s = Number(sigma);
  if (s <= 0.05) return plane;
  if (s <= 0.3) return gaussianBlur(plane, s);
  const { width: w, height: h } = plane;
  const scale = Math.min(8, Math.max(1, Math.trunc(s / 2.5)));
  if (scale === 1 || Math.min(w, h) < scale * 16) {
    return gaussianBlur(plane, s);
  }
  const sw = Math.max(8, Math.floor(w / scale));
  const sh = Math.max(8, Math.floor(h / scale));
  const small = resizeArea(plane, sw, sh);
  const blurred = gaussianBlur(small, s / scale);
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

// ---------------------------------------------------------------------------
// 探测器边缘条保护 + 双向扫描条纹抑制
// ---------------------------------------------------------------------------

const BORDER_MAX_WIDTH = 16;
const BORDER_REF_DEPTH = 32;
const BORDER_THRESHOLD = 0.02;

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

/**
 * 窄条双向扫描条纹抑制（对应 weld_enhancers.py 的 suppress_scanner_streaks）。
 * 先压缩正交低频轴，再以 1D 高斯 + Huber 限幅剥离水平细亮线与纵向暗电流列带。
 */
export function suppressScannerStreaks(norm: Plane, strength = 0.75): Plane {
  const s = Number(strength);
  if (s <= 0.01) return norm;
  const { width: w, height: h } = norm;
  if (h < 32 || w < 64) return norm;

  // 1) 水平 CCD 扫描线：先沿 X 压缩到窄条图（保留 100% Y 分辨率）
  const nCols = Math.max(8, Math.min(20, Math.trunc(w / 220)));
  const midCols = Math.min(w, nCols * 4);
  const stripX = resizeArea(norm, midCols, h);
  const vBlur = blur1DVertical(stripX, 15, 3.2);
  const hpY = new Float32Array(stripX.data.length);
  for (let i = 0; i < hpY.length; i += 1) hpY[i] = stripX.data[i] - vBlur.data[i];
  const madY = stridedAbsMedian(hpY, midCols, h, 4, 2);
  const clipY = Math.max(0.0015, 2.6 * 1.4826 * madY);
  for (let i = 0; i < hpY.length; i += 1) {
    const v = hpY[i];
    hpY[i] = v < -clipY ? -clipY : v > clipY ? clipY : v;
  }
  const coarseH = resizeArea({ data: hpY, width: midCols, height: h }, nCols, h);
  const streakH = resizeLinear(coarseH, w, h);

  const outData = new Float32Array(w * h);
  for (let i = 0; i < outData.length; i += 1) {
    outData[i] = norm.data[i] - s * streakH.data[i];
  }
  const outPlane: Plane = { data: outData, width: w, height: h };

  // 2) 纵向暗电流列带：先沿 Y 压缩到横条图（保留 100% X 分辨率）
  if (h >= 64 && w >= 64) {
    const nRows = Math.max(6, Math.min(14, Math.trunc(h / 220)));
    const midRows = Math.min(h, nRows * 4);
    const stripY = resizeArea(outPlane, w, midRows);
    const hBlur = blur1DHorizontal(stripY, 15, 3.2);
    const hpX = new Float32Array(stripY.data.length);
    for (let i = 0; i < hpX.length; i += 1) hpX[i] = stripY.data[i] - hBlur.data[i];
    const madX = stridedAbsMedian(hpX, w, midRows, 2, 8);
    const clipX = Math.max(0.0012, 2.0 * 1.4826 * madX);
    for (let i = 0; i < hpX.length; i += 1) {
      const v = hpX[i];
      hpX[i] = v < -clipX ? -clipX : v > clipX ? clipX : v;
    }
    const coarseV = resizeArea({ data: hpX, width: w, height: midRows }, w, nRows);
    const streakV = resizeLinear(coarseV, w, h);
    const vWeight = 0.75 * Math.min(1.2, s);
    for (let i = 0; i < outData.length; i += 1) {
      const v = outData[i] - vWeight * streakV.data[i];
      outData[i] = v < 0 ? 0 : v > 1 ? 1 : v;
    }
  } else {
    for (let i = 0; i < outData.length; i += 1) {
      const v = outData[i];
      outData[i] = v < 0 ? 0 : v > 1 ? 1 : v;
    }
  }

  return outPlane;
}

// ---------------------------------------------------------------------------
// 底雾/空气背景识别、前景中心加权定窗与自动焊缝定位
// ---------------------------------------------------------------------------

function computeOtsuThresholdU8(hist: Float64Array, total: number): number {
  let sumAll = 0;
  for (let i = 0; i < 256; i += 1) sumAll += i * hist[i];
  let sumBg = 0;
  let wBg = 0;
  let bestVar = -1;
  let bestT = 0;
  for (let t = 0; t < 256; t += 1) {
    wBg += hist[t];
    if (wBg === 0) continue;
    const wFg = total - wBg;
    if (wFg === 0) break;
    sumBg += t * hist[t];
    const mBg = sumBg / wBg;
    const mFg = (sumAll - sumBg) / wFg;
    const between = wBg * wFg * (mBg - mFg) * (mBg - mFg);
    if (between > bestVar) {
      bestVar = between;
      bestT = t;
    }
  }
  return bestT;
}

/** 对应 estimate_film_air_and_fog：快速降采样直方图估计胶片底雾 fog 与管外黑空气上界 airThresh。 */
export function estimateFilmAirAndFog(
  img: Plane,
  valueRange: ValueRange,
): { fog: number; airThresh: number } {
  const [vmin, vmax] = valueRange;
  const span = Math.max(1e-6, vmax - vmin);
  const { data, width: w, height: h } = img;
  const step = Math.max(1, Math.trunc(Math.min(h, w) / 180));
  const rows = Math.max(1, Math.ceil(h / step));
  const cols = Math.max(1, Math.ceil(w / step));
  const sub = new Float32Array(rows * cols);
  let k = 0;
  for (let y = 0; y < h; y += step) {
    const off = y * w;
    for (let x = 0; x < w; x += step) {
      sub[k++] = data[off + x];
    }
  }
  const vals = sub.subarray(0, k);
  if (vals.length === 0) return { fog: vmin, airThresh: vmin + 0.04 * span };

  const sorted = Float32Array.from(vals).sort();
  const fog = percentileSorted(sorted, 0.5);

  const hist = new Float64Array(256);
  for (let i = 0; i < vals.length; i += 1) {
    const bin = Math.max(0, Math.min(255, Math.trunc(((vals[i] - vmin) / span) * 255)));
    hist[bin] += 1;
  }

  let darkSum = 0;
  for (let b = 0; b < 32; b += 1) darkSum += hist[b];
  const darkFrac = darkSum / Math.max(1, vals.length);

  let airThresh: number;
  if (darkFrac >= 0.04) {
    const shist = new Float64Array(256);
    for (let b = 0; b < 256; b += 1) {
      const l = b > 0 ? hist[b - 1] : 0;
      const r = b < 255 ? hist[b + 1] : 0;
      shist[b] = 0.2 * l + 0.6 * hist[b] + 0.2 * r;
    }
    let darkPeak = 0;
    for (let b = 1; b < 24; b += 1) {
      if (shist[b] > shist[darkPeak]) darkPeak = b;
    }
    const peakH = shist[darkPeak];
    const otsuT = computeOtsuThresholdU8(hist, vals.length);
    const hiBin = Math.max(darkPeak + 4, Math.min(otsuT, 84));
    let footBin: number | null = null;
    for (let b = darkPeak + 1; b <= hiBin; b += 1) {
      if (shist[b] <= 0.10 * peakH && shist[b] <= shist[b - 1]) {
        let cur = b;
        while (cur + 1 <= hiBin && shist[cur + 1] <= shist[cur]) cur += 1;
        footBin = cur;
        break;
      }
    }
    if (footBin === null) {
      let minIdx = darkPeak + 2;
      for (let b = minIdx + 1; b <= hiBin; b += 1) {
        if (shist[b] < shist[minIdx]) minIdx = b;
      }
      footBin = Math.min(255, minIdx);
    }
    airThresh = vmin + (footBin / 255) * span;
  } else {
    airThresh = vmin + 0.04 * span;
  }

  return { fog, airThresh };
}

interface SubGrid {
  data: Float32Array;
  width: number;
  height: number;
}

function sampleRoiSubGrid(plane: Plane, roi: RoiRect | null, step: number): SubGrid {
  const r = roi ?? { x: 0, y: 0, w: plane.width, h: plane.height };
  const sw = Math.max(1, Math.ceil(r.w / step));
  const sh = Math.max(1, Math.ceil(r.h / step));
  const out = new Float32Array(sw * sh);
  let idx = 0;
  for (let sy = 0; sy < sh; sy += 1) {
    const rowOff = (r.y + sy * step) * plane.width + r.x;
    for (let sx = 0; sx < sw; sx += 1) {
      out[idx++] = plane.data[rowOff + sx * step];
    }
  }
  return { data: out, width: sw, height: sh };
}

/** 构造带 ROI 中心核心区保护的前景掩膜（对应 _build_roi_fg_mask）。 */
function buildRoiFgMask(
  sub: SubGrid,
  hasRoi: boolean,
  airThr: number,
  valueRange: ValueRange,
  excludeBg: boolean,
): Uint8Array {
  const n = sub.data.length;
  const mask = new Uint8Array(n);
  if (!excludeBg) {
    mask.fill(1);
    return mask;
  }
  const [vmin, vmax] = valueRange;
  const span = Math.max(1e-6, vmax - vmin);
  let effAir = airThr;
  const { width: sw, height: sh } = sub;

  if (hasRoi && Math.min(sh, sw) >= 8) {
    const y0 = Math.floor(sh / 4);
    const y1 = sh - y0;
    const x0 = Math.floor(sw / 4);
    const x1 = sw - x0;
    const core = new Float32Array(Math.max(0, (y1 - y0) * (x1 - x0)));
    let cIdx = 0;
    for (let y = y0; y < y1; y += 1) {
      const off = y * sw;
      for (let x = x0; x < x1; x += 1) core[cIdx++] = sub.data[off + x];
    }
    if (core.length > 0) {
      core.sort();
      const coreMed = percentileSorted(core, 50);
      if (coreMed > vmin + 0.05 * span) {
        const coreP12 = percentileSorted(core, 12);
        effAir = Math.min(effAir, Math.max(vmin + 0.03 * span, 0.75 * coreP12));
      }
    }
  }

  const hiCut = vmax - 0.003 * span;
  const minKeep = Math.max(16, Math.floor(0.15 * n));
  let kept = 0;
  for (let i = 0; i < n; i += 1) {
    const v = sub.data[i];
    if (v > effAir && v < hiCut) {
      mask[i] = 1;
      kept += 1;
    }
  }

  if (kept < minKeep) {
    const fallbackThr = vmin + 0.03 * span;
    kept = 0;
    for (let i = 0; i < n; i += 1) {
      const ok = sub.data[i] > fallbackThr ? 1 : 0;
      mask[i] = ok;
      kept += ok;
    }
    if (kept < minKeep) mask.fill(1);
  }
  return mask;
}

/** 在前景掩膜与中心高斯权重下用 2048 桶直方图快速计算分位数（对应 _weighted_masked_percentiles）。 */
function weightedMaskedPercentiles(
  sub: SubGrid,
  fgMask: Uint8Array,
  centerFocus: number,
  pcts: number[],
): { quantiles: number[]; mean: number; std: number; fgRatio: number } {
  const { data, width: sw, height: sh } = sub;
  const n = data.length;
  if (n === 0) return { quantiles: pcts.map(() => 0), mean: 0, std: 0, fgRatio: 1 };

  let fgCount = 0;
  for (let i = 0; i < n; i += 1) fgCount += fgMask[i];
  const useAll = fgCount === 0;
  const fgRatio = fgCount / Math.max(1, n);

  const useWeight = !useAll && centerFocus > 0.01 && sh >= 4 && sw >= 4;
  const cf = Math.min(1, Math.max(0, centerFocus));

  const xW = useWeight ? new Float32Array(sw) : null;
  const yW = useWeight ? new Float32Array(sh) : null;
  if (useWeight && xW && yW) {
    for (let x = 0; x < sw; x += 1) {
      const xx = -1 + (2 * x) / (sw - 1);
      xW[x] = Math.exp(-1.8 * xx * xx);
    }
    for (let y = 0; y < sh; y += 1) {
      const yy = -1 + (2 * y) / (sh - 1);
      yW[y] = Math.exp(-1.8 * yy * yy);
    }
  }

  let v0 = Infinity;
  let v1 = -Infinity;
  let wSum = 0;
  let weightedSum = 0;
  for (let y = 0; y < sh; y += 1) {
    const off = y * sw;
    const wy = yW ? yW[y] : 1;
    for (let x = 0; x < sw; x += 1) {
      const i = off + x;
      if (!useAll && !fgMask[i]) continue;
      const v = data[i];
      const wgt = useWeight && xW ? (1 - cf) + cf * xW[x] * wy : 1;
      if (v < v0) v0 = v;
      if (v > v1) v1 = v;
      wSum += wgt;
      weightedSum += v * wgt;
    }
  }

  if (wSum <= 1e-12 || !Number.isFinite(v0)) {
    return { quantiles: pcts.map(() => 0), mean: 0, std: 0, fgRatio };
  }
  const mean = weightedSum / wSum;
  if (v1 - v0 < 1e-7) {
    return { quantiles: pcts.map(() => v0), mean, std: 0, fgRatio };
  }

  const nbins = 2048;
  const scale = (nbins - 1) / (v1 - v0);
  const hist = new Float64Array(nbins);
  let varSum = 0;
  for (let y = 0; y < sh; y += 1) {
    const off = y * sw;
    const wy = yW ? yW[y] : 1;
    for (let x = 0; x < sw; x += 1) {
      const i = off + x;
      if (!useAll && !fgMask[i]) continue;
      const v = data[i];
      const wgt = useWeight && xW ? (1 - cf) + cf * xW[x] * wy : 1;
      const bin = Math.max(0, Math.min(nbins - 1, Math.trunc((v - v0) * scale)));
      hist[bin] += wgt;
      const d = v - mean;
      varSum += wgt * d * d;
    }
  }
  const std = Math.sqrt(varSum / wSum);

  const cdf = new Float64Array(nbins);
  let acc = 0;
  for (let b = 0; b < nbins; b += 1) {
    acc += hist[b];
    cdf[b] = acc / wSum;
  }

  const quantiles = pcts.map((q) => {
    const target = q / 100;
    let lo = 0;
    let hi = nbins - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cdf[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    return v0 + (lo / (nbins - 1)) * (v1 - v0);
  });

  return { quantiles, mean, std, fgRatio };
}

/** 前景掩膜 + 中心高斯加权分位数调窗统计（对应 smart_weld_roi_bounds）。 */
export function smartWeldRoiBounds(
  img: Plane,
  roi: RoiRect | null,
  lowPct = 1.0,
  highPct = 99.0,
  excludeDarkBg = true,
  centerFocus = 0.58,
  valueRange: ValueRange = [0, 65535],
  airThresh?: number,
): RobustBounds & { mean: number; std: number } {
  const [vmin, vmax] = valueRange;
  const span = Math.max(1e-6, vmax - vmin);
  const clamped = clampRoi(img.width, img.height, roi);
  const rw = clamped ? clamped.w : img.width;
  const rh = clamped ? clamped.h : img.height;
  if (rw === 0 || rh === 0) {
    return { lo: vmin, hi: vmax, median: vmin, fgRatio: 1, mean: vmin, std: 0 };
  }

  const step = Math.max(1, Math.trunc(Math.min(rh, rw) / 256));
  const sub = sampleRoiSubGrid(img, clamped, step);
  const effAir = excludeDarkBg
    ? (airThresh !== undefined ? airThresh : estimateFilmAirAndFog(img, valueRange).airThresh)
    : vmin;
  const fgMask = buildRoiFgMask(sub, clamped !== null, effAir, valueRange, excludeDarkBg);
  const cf = clamped !== null ? Math.min(1, Math.max(0, centerFocus)) : 0;
  const loP = Math.min(49, Math.max(0, lowPct));
  const hiP = Math.min(100, Math.max(51, highPct));

  const res = weightedMaskedPercentiles(sub, fgMask, cf, [loP, hiP, 50]);
  let [lo, hi, med] = res.quantiles;
  if (hi - lo < 1e-4 * span) {
    const center = 0.5 * (lo + hi);
    const half = Math.max(1e-3 * span, res.std, span > 10 ? 1 : 0.01);
    lo = center - half;
    hi = center + half;
  }
  return { lo, hi, median: med, fgRatio: res.fgRatio, mean: res.mean, std: res.std };
}

// ---------------------------------------------------------------------------
// 1D LUT 有界斜率 C^∞ MUSICA 映射 & 8-bit 零光晕对称钳制
// ---------------------------------------------------------------------------

/**
 * 4097 点对称 1D LUT 有界斜率 C^∞ MUSICA 增强（对应 _lut_musica_power）。
 * f(x) = x * ((ref^2 + tau^2) / (x^2 + tau^2))^((1 - p) / 2)
 */
export function lutMusicaPower(band: Float32Array, ref: number, pExp: number, tau: number): Float32Array {
  if (Math.abs(pExp - 1) <= 1e-3) return band;

  let sampledMax = 0;
  for (let i = 0; i < band.length; i += 64) {
    const av = Math.abs(band[i]);
    if (av > sampledMax) sampledMax = av;
  }
  const maxV = Math.max(ref * 4.5, sampledMax * 1.2, 1e-3);
  const halfN = 2048;
  const lutLen = 2 * halfN + 1;
  const lut = new Float32Array(lutLen);
  const tau2 = tau * tau;
  const ref2 = ref * ref + tau2;
  const exp = 0.5 * (1 - pExp);

  for (let i = 0; i < lutLen; i += 1) {
    const x = ((i - halfN) / halfN) * maxV;
    lut[i] = x * Math.pow(ref2 / (x * x + tau2), exp);
  }

  const scale = halfN / maxV;
  const bias = halfN + 0.5;
  const out = new Float32Array(band.length);
  for (let i = 0; i < band.length; i += 1) {
    const idx = Math.trunc(band[i] * scale + bias);
    out[i] = lut[idx < 0 ? 0 : idx >= lutLen ? lutLen - 1 : idx];
  }
  return out;
}

/** 3x3 最大值膨胀，边界 BORDER_REPLICATE。 */
function dilate3x3(plane: Plane): Plane {
  const { data, width: w, height: h } = plane;
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const y0 = y > 0 ? y - 1 : 0;
    const y2 = y + 1 < h ? y + 1 : h - 1;
    const r0 = y0 * w;
    const r1 = y * w;
    const r2 = y2 * w;
    for (let x = 0; x < w; x += 1) {
      const x0 = x > 0 ? x - 1 : 0;
      const x2 = x + 1 < w ? x + 1 : w - 1;
      let m = data[r1 + x];
      if (data[r0 + x0] > m) m = data[r0 + x0];
      if (data[r0 + x] > m) m = data[r0 + x];
      if (data[r0 + x2] > m) m = data[r0 + x2];
      if (data[r1 + x0] > m) m = data[r1 + x0];
      if (data[r1 + x2] > m) m = data[r1 + x2];
      if (data[r2 + x0] > m) m = data[r2 + x0];
      if (data[r2 + x] > m) m = data[r2 + x];
      if (data[r2 + x2] > m) m = data[r2 + x2];
      out[r1 + x] = m;
    }
  }
  return { data: out, width: w, height: h };
}

/**
 * 快速二阶方向零光晕保真约束（对应 fast_symmetric_halo_clamp）。
 * 仅用于 8-bit 低位深宽尺度层，剔除陡峭焊冠边缘外的负向高斯过冲假暗带。
 */
export function fastSymmetricHaloClamp(
  detail: Plane,
  src: Plane,
  baseRadius: number,
  clampRatio = 0.90,
): Float32Array {
  const { width: w, height: h } = src;
  if (Math.min(h, w) < 12) return detail.data;

  const sub = Math.min(h, w) >= 360 ? 3 : Math.min(h, w) >= 96 ? 2 : 1;
  let sSmall: Plane;
  if (sub > 1) {
    sSmall = resizeArea(src, Math.max(8, Math.floor(w / sub)), Math.max(8, Math.floor(h / sub)));
  } else {
    sSmall = src;
  }
  const sw = sSmall.width;
  const sh = sSmall.height;
  const sData = sSmall.data;

  const rBase = Math.max(2, baseRadius / sub);
  const radiiSet = new Set<number>();
  for (const f of [0.35, 0.70, 1.10]) radiiSet.add(Math.max(1, Math.round(rBase * f)));
  const radii = Array.from(radiiSet).sort((a, b) => a - b);
  const maxD = radii[radii.length - 1];

  const dirs: Array<[number, number]> = [[0, 1], [1, 0], [1, 1], [1, -1]];
  const vDirs = dirs.map(() => new Float32Array(sw * sh));
  const pDirs = dirs.map(() => new Float32Array(sw * sh));

  for (let di = 0; di < dirs.length; di += 1) {
    const [dy, dx] = dirs[di];
    const vd = vDirs[di];
    const pd = pDirs[di];
    for (const d of radii) {
      for (let y = 0; y < sh; y += 1) {
        const y1 = clampIndex(y + dy * d, sh) * sw;
        const y2 = clampIndex(y - dy * d, sh) * sw;
        const row = y * sw;
        for (let x = 0; x < sw; x += 1) {
          const p1 = sData[y1 + clampIndex(x + dx * d, sw)];
          const p2 = sData[y2 + clampIndex(x - dx * d, sw)];
          const c = sData[row + x];
          const lo = p1 < p2 ? p1 : p2;
          const hi = p1 > p2 ? p1 : p2;
          const v = lo - c;
          const p = c - hi;
          if (v > vd[row + x]) vd[row + x] = v;
          if (p > pd[row + x]) pd[row + x] = p;
        }
      }
    }
  }

  // 4 方向排序取第 2 大值 (index 2)
  const trueValley = new Float32Array(sw * sh);
  const truePeak = new Float32Array(sw * sh);
  const tmp4 = new Float32Array(4);
  for (let i = 0; i < sw * sh; i += 1) {
    tmp4[0] = vDirs[0][i];
    tmp4[1] = vDirs[1][i];
    tmp4[2] = vDirs[2][i];
    tmp4[3] = vDirs[3][i];
    tmp4.sort();
    trueValley[i] = tmp4[2];

    tmp4[0] = pDirs[0][i];
    tmp4[1] = pDirs[1][i];
    tmp4[2] = pDirs[2][i];
    tmp4[3] = pDirs[3][i];
    tmp4.sort();
    truePeak[i] = tmp4[2];
  }

  const sigmaEnv = Math.max(1.0, 0.22 * maxD);
  let valEnv = gaussianBlur(dilate3x3({ data: trueValley, width: sw, height: sh }), sigmaEnv, true);
  let pkEnv = gaussianBlur(dilate3x3({ data: truePeak, width: sw, height: sh }), sigmaEnv, true);
  if (sub > 1) {
    valEnv = resizeLinear(valEnv, w, h);
    pkEnv = resizeLinear(pkEnv, w, h);
  }

  const c = Math.max(0.1, clampRatio);
  const out = new Float32Array(detail.data.length);
  for (let i = 0; i < out.length; i += 1) {
    const v = detail.data[i];
    const lo = -c * valEnv.data[i];
    const hi = c * pkEnv.data[i];
    out[i] = v < lo ? lo : v > hi ? hi : v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 纯传统算法自动定位焊缝 ROI（对应 auto_detect_weld_roi）
// ---------------------------------------------------------------------------

function morphEllipticalOpen(plane: Plane, size: number): Plane {
  const { data, width: w, height: h } = plane;
  const r = Math.floor(size / 2);
  const offsets: Array<[number, number]> = [];
  for (let dy = -r; dy <= r; dy += 1) {
    for (let dx = -r; dx <= r; dx += 1) {
      if ((dx * dx) / (r * r) + (dy * dy) / (r * r) <= 1.0001) {
        offsets.push([dy, dx]);
      }
    }
  }
  // erode
  const er = new Float32Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    for (let x = 0; x < w; x += 1) {
      let m = Infinity;
      for (let k = 0; k < offsets.length; k += 1) {
        const ny = clampIndex(y + offsets[k][0], h);
        const nx = clampIndex(x + offsets[k][1], w);
        const v = data[ny * w + nx];
        if (v < m) m = v;
      }
      er[row + x] = m;
    }
  }
  // dilate
  const di = new Float32Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    for (let x = 0; x < w; x += 1) {
      let m = -Infinity;
      for (let k = 0; k < offsets.length; k += 1) {
        const ny = clampIndex(y + offsets[k][0], h);
        const nx = clampIndex(x + offsets[k][1], w);
        const v = er[ny * w + nx];
        if (v > m) m = v;
      }
      di[row + x] = m;
    }
  }
  return { data: di, width: w, height: h };
}

function morphRectOp(mask: Uint8Array, w: number, h: number, kw: number, kh: number, isDilate: boolean): Uint8Array {
  const rx = Math.floor(kw / 2);
  const ry = Math.floor(kh / 2);
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    for (let x = 0; x < w; x += 1) {
      let hit = isDilate ? 0 : 1;
      for (let dx = -rx; dx <= rx; dx += 1) {
        const v = mask[row + clampIndex(x + dx, w)];
        if (isDilate && v) { hit = 1; break; }
        if (!isDilate && !v) { hit = 0; break; }
      }
      tmp[row + x] = hit;
    }
  }
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    for (let x = 0; x < w; x += 1) {
      let hit = isDilate ? 0 : 1;
      for (let dy = -ry; dy <= ry; dy += 1) {
        const v = tmp[clampIndex(y + dy, h) * w + x];
        if (isDilate && v) { hit = 1; break; }
        if (!isDilate && !v) { hit = 0; break; }
      }
      out[row + x] = hit;
    }
  }
  return out;
}

/**
 * 纯传统算法自动定位焊缝区域（适配 JS/Worker，典型耗时 10~30ms）。
 */
export function autoDetectWeldRoi(img: Plane, valueRange: ValueRange = [0, 65535]): RoiRect {
  const { width: w, height: h } = img;
  if (h < 32 || w < 32) {
    return { x: 0, y: 0, w: Math.max(1, w), h: Math.max(1, h) };
  }
  const [vmin, vmax] = valueRange;
  const span = Math.max(1e-6, vmax - vmin);

  const preStep = Math.max(1, Math.trunc(Math.min(h, w) / 540));
  const preW = Math.ceil(w / preStep);
  const preH = Math.ceil(h / preStep);
  const preData = new Float32Array(preW * preH);
  for (let y = 0; y < preH; y += 1) {
    const sy = y * preStep * w;
    const dy = y * preW;
    for (let x = 0; x < preW; x += 1) preData[dy + x] = img.data[sy + x * preStep];
  }
  const scale = (1 / preStep) * Math.min(1, 184 / Math.max(1, Math.min(preW, preH)));
  const sw = Math.max(32, Math.round(w * scale));
  const sh = Math.max(32, Math.round(h * scale));
  const small = resizeArea({ data: preData, width: preW, height: preH }, sw, sh);

  // 1) 覆盖外围扫描仪白边漏光
  const bx = Math.max(2, Math.round(sw * 0.045));
  const by = Math.max(2, Math.round(sh * 0.055));
  const clean = Float32Array.from(small.data);
  if (by < sh && bx < sw) {
    for (let y = 0; y < by; y += 1) clean.copyWithin(y * sw, by * sw, by * sw + sw);
    for (let y = sh - by; y < sh; y += 1) clean.copyWithin(y * sw, (sh - by - 1) * sw, (sh - by) * sw);
    for (let y = 0; y < sh; y += 1) {
      const off = y * sw;
      const lv = clean[off + bx];
      const rv = clean[off + sw - bx - 1];
      for (let x = 0; x < bx; x += 1) clean[off + x] = lv;
      for (let x = sw - bx; x < sw; x += 1) clean[off + x] = rv;
    }
  }

  const innerHist = new Float64Array(256);
  let innerCount = 0;
  const iy0 = sh > 2 * by ? by : 0;
  const iy1 = sh > 2 * by ? sh - by : sh;
  const ix0 = sw > 2 * bx ? bx : 0;
  const ix1 = sw > 2 * bx ? sw - bx : sw;
  for (let y = iy0; y < iy1; y += 1) {
    const off = y * sw;
    for (let x = ix0; x < ix1; x += 1) {
      const b = Math.max(0, Math.min(255, Math.trunc(((clean[off + x] - vmin) / span) * 255)));
      innerHist[b] += 1;
      innerCount += 1;
    }
  }
  const otsuT = computeOtsuThresholdU8(innerHist, Math.max(1, innerCount));
  const otsuVal = vmin + (otsuT / 255) * span;
  const { airThresh } = estimateFilmAirAndFog(img, valueRange);
  const bodyThr = Math.max(
    vmin + 0.06 * span,
    Math.min(vmin + 0.72 * (otsuVal - vmin), airThresh * 1.35 + 0.03 * span),
  );

  let fg = new Uint8Array(sw * sh);
  for (let y = iy0; y < iy1; y += 1) {
    const off = y * sw;
    for (let x = ix0; x < ix1; x += 1) fg[off + x] = clean[off + x] > bodyThr ? 1 : 0;
  }
  // open 5x5
  fg = morphRectOp(morphRectOp(fg, sw, sh, 5, 5, false), sw, sh, 5, 5, true);

  // 8-邻域连通域筛选管体/钢板主体
  const labels = new Int32Array(sw * sh);
  const queue = new Int32Array(sw * sh);
  let nextLbl = 0;
  let bestLbl = -1;
  let bestScore = -1;
  const satThr = vmin + 0.84 * span;
  for (let i = 0; i < sw * sh; i += 1) {
    if (!fg[i] || labels[i]) continue;
    nextLbl += 1;
    let qh = 0;
    let qt = 0;
    queue[qt++] = i;
    labels[i] = nextLbl;
    let minX = sw;
    let maxX = 0;
    let minY = sh;
    let maxY = 0;
    let area = 0;
    let satCount = 0;
    while (qh < qt) {
      const idx = queue[qh++];
      const cy = Math.trunc(idx / sw);
      const cx = idx - cy * sw;
      area += 1;
      if (clean[idx] > satThr) satCount += 1;
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = cy + dy;
        if (ny < 0 || ny >= sh) continue;
        const nRow = ny * sw;
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = cx + dx;
          if (nx < 0 || nx >= sw) continue;
          const nIdx = nRow + nx;
          if (fg[nIdx] && !labels[nIdx]) {
            labels[nIdx] = nextLbl;
            queue[qt++] = nIdx;
          }
        }
      }
    }
    if (area < 0.04 * sw * sh) continue;
    const satFrac = satCount / area;
    const cw = maxX - minX + 1;
    const ch = maxY - minY + 1;
    const spanFrac = Math.max(cw / sw, ch / sh);
    const score = area * (1 - 0.90 * satFrac) * (spanFrac * spanFrac);
    if (score > bestScore) {
      bestScore = score;
      bestLbl = nextLbl;
    }
  }

  let compMask = new Uint8Array(sw * sh);
  if (bestLbl > 0) {
    const colActive = new Uint8Array(sw);
    const minColSum = Math.max(4, Math.trunc(sh * 0.12));
    for (let x = 0; x < sw; x += 1) {
      let cs = 0;
      for (let y = 0; y < sh; y += 1) {
        const v = labels[y * sw + x] === bestLbl ? 1 : 0;
        compMask[y * sw + x] = v;
        cs += v;
      }
      colActive[x] = cs >= minColSum ? 1 : 0;
    }
    // close (w=15, h=21)
    compMask = morphRectOp(morphRectOp(compMask, sw, sh, 15, 21, true), sw, sh, 15, 21, false);
    for (let y = 0; y < sh; y += 1) {
      const off = y * sw;
      for (let x = 0; x < sw; x += 1) {
        if (!colActive[x]) compMask[off + x] = 0;
      }
    }
  } else {
    compMask.fill(1);
  }

  let wx0 = sw;
  let wx1 = 0;
  let foundComp = false;
  for (let y = 0; y < sh; y += 1) {
    const off = y * sw;
    for (let x = 0; x < sw; x += 1) {
      if (compMask[off + x]) {
        foundComp = true;
        if (x < wx0) wx0 = x;
        if (x + 1 > wx1) wx1 = x + 1;
      }
    }
  }
  if (!foundComp) {
    return clampRoi(w, h, {
      x: Math.trunc(w * 0.15),
      y: Math.trunc(h * 0.35),
      w: Math.trunc(w * 0.70),
      h: Math.trunc(h * 0.30),
    }) ?? { x: 0, y: 0, w, h };
  }
  const compW = Math.max(1, wx1 - wx0);

  // 2) 形态学开运算抹除细笔画铅字并提取铅字密集区惩罚项
  const cleanPlane: Plane = { data: clean, width: sw, height: sh };
  const opened = morphEllipticalOpen(cleanPlane, 9);
  const tophat = new Float32Array(sw * sh);
  for (let i = 0; i < sw * sh; i += 1) tophat[i] = Math.max(0, clean[i] - opened.data[i]);

  const sharpEdge = new Float32Array(sw * sh);
  for (let y = 0; y < sh; y += 1) {
    const y0 = reflect101(y - 1, sh) * sw;
    const y1 = y * sw;
    const y2 = reflect101(y + 1, sh) * sw;
    for (let x = 0; x < sw; x += 1) {
      const x0 = reflect101(x - 1, sw);
      const x2 = reflect101(x + 1, sw);
      const gx = (tophat[y0 + x2] + 2 * tophat[y1 + x2] + tophat[y2 + x2]) -
                 (tophat[y0 + x0] + 2 * tophat[y1 + x0] + tophat[y2 + x0]);
      const gy = (tophat[y2 + x0] + 2 * tophat[y2 + x] + tophat[y2 + x2]) -
                 (tophat[y0 + x0] + 2 * tophat[y0 + x] + tophat[y0 + x2]);
      sharpEdge[y1 + x] = Math.hypot(gx, gy);
    }
  }

  // 3) 纵向多尺度 DoG 曲率
  const hOp = blur1DHorizontal(opened, 5, 1.5, true);
  const gFine = blur1DVertical(hOp, Math.round(2 * 8 + 1) | 1, 2.0, true);
  const gMid = blur1DVertical(hOp, Math.round(8.5 * 8 + 1) | 1, 8.5, true);
  const gWide = blur1DVertical(hOp, Math.round(16 * 8 + 1) | 1, 16.0, true);
  const weldSig = new Float32Array(sw * sh);
  for (let i = 0; i < sw * sh; i += 1) {
    weldSig[i] = Math.abs(gFine.data[i] - gMid.data[i]) + 0.75 * Math.abs(gMid.data[i] - gWide.data[i]);
  }

  const erX = Math.max(3, Math.round(compW * 0.10));
  let innerMask = Uint8Array.from(compMask);
  let innerNz = 0;
  if (wx1 - wx0 > 2 * erX + 4) {
    for (let y = 0; y < sh; y += 1) {
      const off = y * sw;
      for (let x = 0; x < wx0 + erX; x += 1) innerMask[off + x] = 0;
      for (let x = Math.max(0, wx1 - erX); x < sw; x += 1) innerMask[off + x] = 0;
    }
  }
  for (let i = 0; i < innerMask.length; i += 1) innerNz += innerMask[i];
  if (innerNz < 40) innerMask = compMask;

  const fx0 = Math.min(sw - 1, wx0 + erX);
  const fx1 = Math.max(fx0 + 1, wx1 - erX);
  const minRowW = Math.max(4, Math.trunc(compW * 0.12));
  const rowScore = new Float32Array(sh);
  const textPen = new Float32Array(sh);

  for (let y = 0; y < sh; y += 1) {
    const off = y * sw;
    let cnt = 0;
    for (let x = 0; x < sw; x += 1) cnt += innerMask[off + x];
    const useFallback = cnt < minRowW;
    const len = useFallback ? (fx1 - fx0) : cnt;
    const wArr = new Float32Array(len);
    const tArr = new Float32Array(len);
    let p = 0;
    if (useFallback) {
      for (let x = fx0; x < fx1; x += 1) {
        wArr[p] = weldSig[off + x];
        tArr[p] = sharpEdge[off + x];
        p += 1;
      }
    } else {
      for (let x = 0; x < sw; x += 1) {
        if (innerMask[off + x]) {
          wArr[p] = weldSig[off + x];
          tArr[p] = sharpEdge[off + x];
          p += 1;
        }
      }
    }
    wArr.sort();
    tArr.sort();
    rowScore[y] = 0.60 * percentileSorted(wArr, 55) + 0.40 * percentileSorted(wArr, 85);
    textPen[y] = percentileSorted(tArr, 92);
  }

  const bandSig = blur1DVertical({ data: rowScore, width: 1, height: sh }, Math.round(Math.max(1, sh * 0.065) * 8 + 1) | 1, Math.max(1, sh * 0.065), false).data;
  const bandTxt = blur1DVertical({ data: textPen, width: 1, height: sh }, Math.round(Math.max(1, sh * 0.095) * 8 + 1) | 1, Math.max(1, sh * 0.095), false).data;
  let maxTxt = 1e-6;
  for (let y = 0; y < sh; y += 1) if (bandTxt[y] > maxTxt) maxTxt = bandTxt[y];

  const finalScore = new Float32Array(sh);
  const topCut = Math.min(sh - 2, Math.max(by + 4, Math.round(sh * 0.15)));
  const botCut = Math.max(topCut + 1, Math.min(sh - by - 4, Math.round(sh * 0.88)));
  for (let y = topCut; y < botCut; y += 1) {
    finalScore[y] = bandSig[y] * Math.max(0.12, 1 - 0.88 * (bandTxt[y] / maxTxt));
  }

  let peakY = topCut;
  for (let y = topCut + 1; y < botCut; y += 1) {
    if (finalScore[y] > finalScore[peakY]) peakY = y;
  }
  const thr = 0.42 * finalScore[peakY];
  let ry0 = peakY;
  let ry1 = peakY;
  while (ry0 > topCut && finalScore[ry0 - 1] >= thr) ry0 -= 1;
  while (ry1 + 1 < botCut && finalScore[ry1 + 1] >= thr) ry1 += 1;

  const padY = Math.max(4, Math.round(sh * 0.045));
  ry0 = Math.max(0, ry0 - padY);
  ry1 = Math.min(sh, ry1 + padY);
  const minBh = Math.round(sh * 0.25);
  const maxBh = Math.round(sh * 0.38);
  if (ry1 - ry0 < minBh) {
    const c = Math.trunc((ry0 + ry1) / 2);
    ry0 = Math.max(0, c - Math.trunc(minBh / 2));
    ry1 = Math.min(sh, ry0 + minBh);
  } else if (ry1 - ry0 > maxBh) {
    const c = Math.trunc((ry0 + ry1) / 2);
    ry0 = Math.max(0, c - Math.trunc(maxBh / 2));
    ry1 = Math.min(sh, ry0 + maxBh);
  }

  const padX = Math.max(3, Math.round(sw * 0.02));
  const xsList: number[] = [];
  if (w > 1.8 * h && (wx1 - wx0) > 0.55 * sw && sw > 2 * bx) {
    const wideThr = vmin + (Math.max(10, 0.35 * otsuT) / 255) * span;
    for (let y = ry0; y < ry1; y += 1) {
      const off = y * sw;
      for (let x = bx; x < sw - bx; x += 1) {
        if (clean[off + x] > wideThr) xsList.push(x);
      }
    }
  } else {
    const xThr = vmin + 0.65 * (otsuVal - vmin);
    for (let y = ry0; y < ry1; y += 1) {
      const off = y * sw;
      for (let x = 0; x < sw; x += 1) {
        if (compMask[off + x] && clean[off + x] > xThr) xsList.push(x);
      }
    }
    if (xsList.length < 10) {
      for (let y = ry0; y < ry1; y += 1) {
        const off = y * sw;
        for (let x = 0; x < sw; x += 1) {
          if (compMask[off + x]) xsList.push(x);
        }
      }
    }
  }

  let bx0: number;
  let bx1: number;
  if (xsList.length >= 10) {
    const xArr = Float32Array.from(xsList).sort();
    const isWide = w > 1.8 * h && (wx1 - wx0) > 0.55 * sw && sw > 2 * bx;
    bx0 = Math.max(0, Math.trunc(percentileSorted(xArr, isWide ? 0.5 : 1.0)) - padX);
    bx1 = Math.min(sw, Math.trunc(percentileSorted(xArr, isWide ? 99.5 : 99.0)) + padX);
  } else {
    bx0 = Math.max(0, wx0 - padX);
    bx1 = Math.min(sw, wx1 + padX);
  }

  const rx = Math.max(0, Math.round(bx0 / scale));
  const ry = Math.max(0, Math.round(ry0 / scale));
  const rw = Math.min(w - rx, Math.round((bx1 - bx0) / scale));
  const rh = Math.min(h - ry, Math.round((ry1 - ry0) / scale));
  return clampRoi(w, h, { x: rx, y: ry, w: rw, h: rh }) ??
    clampRoi(w, h, {
      x: Math.trunc(w * 0.15),
      y: Math.trunc(h * 0.35),
      w: Math.trunc(w * 0.70),
      h: Math.trunc(h * 0.30),
    }) ?? { x: 0, y: 0, w, h };
}

// ---------------------------------------------------------------------------
// MUSICA+ 三阶段管线：金字塔缓存 → 重建 → 窗口显示
// ---------------------------------------------------------------------------

export interface MusicaPyramid {
  width: number;
  height: number;
  destripe: number;
  preSmoothSigma: number;
  fixDetectorBorder: boolean;
  fog: number;
  airThr: number;
  scaleUnit: number;
  norm: Plane;
  g1: Plane;
  g2s: Plane;
  g2: Plane;
  g3: Plane;
  ds2: number;
  borderDelta: Float32Array | null;
}

/**
 * 构建并缓存 MUSICA+ 去条纹归一化图与三级高斯金字塔。
 * 调增益/幂指数/聚焦度/分位数滑块时可直接复用，免除重复卷积。
 */
export function buildMusicaPyramid(
  img: Plane,
  valueRange: ValueRange,
  destripe: number,
  preSmoothSigma = 0,
  fixDetectorBorder = true,
  cachedAirFog?: { fog: number; airThresh: number },
  cachedNorm?: { norm: Plane; borderDelta: Float32Array | null },
): MusicaPyramid {
  const { width: w, height: h } = img;
  const [vmin, vmax] = valueRange;
  const span = Math.max(1, vmax - vmin);
  const { fog, airThresh: airThr } = cachedAirFog ?? estimateFilmAirAndFog(img, valueRange);

  let norm: Plane;
  let borderDelta: Float32Array | null;
  if (cachedNorm) {
    norm = cachedNorm.norm;
    borderDelta = cachedNorm.borderDelta;
  } else {
    const normData = new Float32Array(w * h);
    const invSpan = 1 / span;
    for (let i = 0; i < normData.length; i += 1) {
      const v = (img.data[i] - vmin) * invSpan;
      normData[i] = v < 0 ? 0 : v > 1 ? 1 : v;
    }
    norm = { data: normData, width: w, height: h };
    borderDelta = null;
    if (fixDetectorBorder) {
      const filled = fillDetectorBorder(norm);
      if (filled) {
        borderDelta = new Float32Array(w * h);
        for (let i = 0; i < borderDelta.length; i += 1) borderDelta[i] = normData[i] - filled.data[i];
        norm = filled;
      }
    }
    if (destripe > 0.01) {
      norm = suppressScannerStreaks(norm, destripe);
    }
  }

  const scaleUnit = Math.max(0.12, Math.min(2.2, Math.min(h, w) / 1600));
  const work = preSmoothSigma > 0.05 ? gaussianBlur(norm, preSmoothSigma) : norm;

  const g1 = fastGaussianBlur(work, 1.6 * scaleUnit);
  const s2 = 8.0 * scaleUnit;
  const ds2 = Math.min(4, Math.max(1, Math.trunc(s2 / 2.5)));
  let g2s: Plane;
  let g2: Plane;
  if (ds2 > 1 && Math.min(h, w) >= ds2 * 16) {
    const sw2 = Math.max(8, Math.floor(w / ds2));
    const sh2 = Math.max(8, Math.floor(h / ds2));
    const sub2 = resizeArea(work, sw2, sh2);
    g2s = gaussianBlur(sub2, s2 / ds2);
    g2 = resizeLinear(g2s, w, h);
  } else {
    g2s = gaussianBlur(work, s2);
    g2 = g2s;
  }
  const g3 = fastGaussianBlur(work, 52.0 * scaleUnit);

  return {
    width: w,
    height: h,
    destripe,
    preSmoothSigma,
    fixDetectorBorder,
    fog,
    airThr,
    scaleUnit,
    norm,
    g1,
    g2s,
    g2,
    g3,
    ds2: ds2 > 1 && Math.min(h, w) >= ds2 * 16 ? ds2 : 1,
    borderDelta,
  };
}

/** 与窗位/窗宽微调无关的重建图，可缓存后反复用于 renderMusicaDisplay。 */
export interface MusicaReconstruction {
  width: number;
  height: number;
  roi: RoiRect;
  rec: Float32Array;
  /** 原始 ROI 的鲁棒上下界（用于报告等效 WL/WW，原生灰度单位）。 */
  rawLo: number;
  rawHi: number;
  /** 重建图 ROI 的鲁棒上下界（用于实际显示窗口）。 */
  recLo: number;
  recHi: number;
  /** 对应金字塔，供 Worker 缓存复用。 */
  pyramid: MusicaPyramid;
}

/** 兼容旧类型名 */
export type HybridReconstruction = MusicaReconstruction;

export function buildMusicaReconstruction(
  img: Plane,
  roiIn: RoiRect | null,
  valueRange: ValueRange,
  params: MusicaParams = MUSICA_DEFAULT_PARAMS,
  cachedPyramid?: MusicaPyramid | null,
): MusicaReconstruction {
  const { width: w, height: h } = img;
  const [vmin, vmax] = valueRange;
  const span = Math.max(1, vmax - vmin);
  const isLowBit = span <= 512;

  const clamped = clampRoi(w, h, roiIn);
  const effRoi = clamped ?? autoDetectWeldRoi(img, valueRange);

  // 超宽对接焊缝放宽中心权重避免压低左右两端；椭圆管焊缝保持中心聚焦防止切线亮边劫持窗宽
  const effCf = effRoi.w > 3.0 * Math.max(1, effRoi.h)
    ? Math.min(params.centerFocus, 0.20)
    : params.centerFocus;

  const scaleUnit = Math.max(0.12, Math.min(2.2, Math.min(h, w) / 1600));

  // 复用归一化图与去条纹结果（如仅调整 preSmoothSigma 时）
  const canReuseNorm =
    !!cachedPyramid &&
    cachedPyramid.width === w &&
    cachedPyramid.height === h &&
    Math.abs(cachedPyramid.destripe - params.destripe) < 1e-4 &&
    cachedPyramid.fixDetectorBorder === params.fixDetectorBorder;

  let pyramid: MusicaPyramid;
  if (canReuseNorm && cachedPyramid) {
    const sigmaNoise = estimateNoiseMad(extractRoi(cachedPyramid.norm, effRoi));
    const preSmoothSigma =
      sigmaNoise > 0.0065 && params.noiseCoring > 0.5
        ? Math.min(1.35, 0.42 * params.noiseCoring * (sigmaNoise / 0.0065)) * scaleUnit
        : 0;
    if (Math.abs(cachedPyramid.preSmoothSigma - preSmoothSigma) < 0.03) {
      pyramid = cachedPyramid;
    } else {
      pyramid = buildMusicaPyramid(
        img,
        valueRange,
        params.destripe,
        preSmoothSigma,
        params.fixDetectorBorder,
        { fog: cachedPyramid.fog, airThresh: cachedPyramid.airThr },
        { norm: cachedPyramid.norm, borderDelta: cachedPyramid.borderDelta },
      );
    }
  } else {
    // 先构建归一化图 + 去条纹，再依据 ROI 噪声决定是否施加自适应微预平滑
    const airFog = estimateFilmAirAndFog(img, valueRange);
    const normData = new Float32Array(w * h);
    const invSpan = 1 / span;
    for (let i = 0; i < normData.length; i += 1) {
      const v = (img.data[i] - vmin) * invSpan;
      normData[i] = v < 0 ? 0 : v > 1 ? 1 : v;
    }
    let norm: Plane = { data: normData, width: w, height: h };
    let borderDelta: Float32Array | null = null;
    if (params.fixDetectorBorder) {
      const filled = fillDetectorBorder(norm);
      if (filled) {
        borderDelta = new Float32Array(w * h);
        for (let i = 0; i < borderDelta.length; i += 1) borderDelta[i] = normData[i] - filled.data[i];
        norm = filled;
      }
    }
    if (params.destripe > 0.01) {
      norm = suppressScannerStreaks(norm, params.destripe);
    }
    const sigmaNoise0 = estimateNoiseMad(extractRoi(norm, effRoi));
    const preSmoothSigma =
      sigmaNoise0 > 0.0065 && params.noiseCoring > 0.5
        ? Math.min(1.35, 0.42 * params.noiseCoring * (sigmaNoise0 / 0.0065)) * scaleUnit
        : 0;
    pyramid = buildMusicaPyramid(
      img,
      valueRange,
      params.destripe,
      preSmoothSigma,
      params.fixDetectorBorder,
      airFog,
      { norm, borderDelta },
    );
  }

  const raw = smartWeldRoiBounds(
    img,
    effRoi,
    params.lowPct,
    params.highPct,
    params.excludeBg,
    effCf,
    valueRange,
    pyramid.airThr,
  );

  const { norm, g1, g2s, g2, g3, ds2, fog, borderDelta } = pyramid;
  const sigmaNoise = estimateNoiseMad(extractRoi(norm, effRoi));

  const n = w * h;
  const fine = new Float32Array(n);
  const medium = new Float32Array(n);
  const coring = Math.max(0, params.noiseCoring * sigmaNoise);
  for (let i = 0; i < n; i += 1) {
    let f = norm.data[i] - g1.data[i];
    if (coring > 1e-7) {
      const mag = Math.abs(f) - coring;
      f = mag > 0 ? (f < 0 ? -mag : mag) : 0;
    }
    fine[i] = f;
    medium[i] = g1.data[i] - g2.data[i];
  }

  // ROI 前景掩膜与加权参考幅值
  const stStep = Math.max(1, Math.trunc(Math.min(effRoi.h, effRoi.w) / 256));
  const subRaw = sampleRoiSubGrid(img, effRoi, stStep);
  const fgMask = buildRoiFgMask(subRaw, true, pyramid.airThr, valueRange, params.excludeBg);
  const cf = Math.min(1, Math.max(0, effCf));

  const medSub = sampleRoiSubGrid({ data: medium, width: w, height: h }, effRoi, stStep);
  const g2Sub = sampleRoiSubGrid(g2, effRoi, stStep);
  const g3Sub = sampleRoiSubGrid(g3, effRoi, stStep);
  const medAbs: number[] = [];
  const brdAbs: number[] = [];
  for (let i = 0; i < fgMask.length; i += 1) {
    if (fgMask[i]) {
      medAbs.push(Math.abs(medSub.data[i]));
      brdAbs.push(Math.abs(g2Sub.data[i] - g3Sub.data[i]));
    }
  }
  const medArr = Float32Array.from(medAbs.length > 0 ? medAbs : medSub.data.map(Math.abs)).sort();
  const brdArr = Float32Array.from(
    brdAbs.length > 0 ? brdAbs : g2Sub.data.map((v, i) => Math.abs(v - g3Sub.data[i])),
  ).sort();
  const medRef = Math.max(1e-3, percentileSorted(medArr, 95));
  const brdRef = Math.max(1e-3, percentileSorted(brdArr, 95));

  // 噪声自适应有界斜率 C^∞ MUSICA 曲线（4097 点 1D LUT）
  const p = Math.min(1.15, Math.max(0.35, params.nonlinearP));
  const noiseFactor = 1 + 0.65 * Math.max(0, params.noiseCoring - 1);
  const tauMed = Math.max(0.045 * medRef, noiseFactor * (isLowBit ? 0.85 : 0.45) * sigmaNoise);
  const tauBrd = Math.max(0.045 * brdRef, 0.40 * noiseFactor * sigmaNoise);

  const mediumNl = lutMusicaPower(medium, medRef, p, tauMed);
  let broadNl: Float32Array;
  if (ds2 > 1) {
    const g3s2 = resizeArea(g3, g2s.width, g2s.height);
    const brdS = new Float32Array(g2s.data.length);
    for (let i = 0; i < brdS.length; i += 1) brdS[i] = g2s.data[i] - g3s2.data[i];
    const brdIn = isLowBit
      ? fastSymmetricHaloClamp({ data: brdS, width: g2s.width, height: g2s.height }, g2s, (52.0 * scaleUnit) / ds2, 0.90)
      : brdS;
    const broadNlS = lutMusicaPower(brdIn, brdRef, p, tauBrd);
    broadNl = resizeLinear({ data: broadNlS, width: g2s.width, height: g2s.height }, w, h).data;
  } else {
    const brdData = new Float32Array(n);
    for (let i = 0; i < n; i += 1) brdData[i] = g2.data[i] - g3.data[i];
    const brdIn = isLowBit
      ? fastSymmetricHaloClamp({ data: brdData, width: w, height: h }, g2, 52.0 * scaleUnit, 0.90)
      : brdData;
    broadNl = lutMusicaPower(brdIn, brdRef, p, tauBrd);
  }

  // 胶片底雾空气保护（仅抑制贴近底雾的管外黑空气，不误伤暗钢板母材）
  const fogN = Math.max(0, (fog - vmin) / span);
  const fogLo = fogN + 0.008;
  const invFogRamp = 1 / 0.028;

  // 无缝焊缝高频聚焦 + 框外极亮铅字/标牌抗黑环保护（1/8 缩略网格生成）
  const wf = Math.min(1, Math.max(0, params.weldFocus));
  let wFocusFull: Float32Array | null = null;
  if (wf > 0.01 && Math.min(h, w) >= 64) {
    const msDs = 8;
    const mw = Math.max(16, Math.floor(w / msDs));
    const mh = Math.max(16, Math.floor(h / msDs));
    const mData = new Float32Array(mw * mh).fill(1 - 0.72 * wf);
    const sx0 = Math.max(0, Math.trunc(effRoi.x / msDs));
    const sy0 = Math.max(0, Math.trunc(effRoi.y / msDs));
    const sx1 = Math.min(mw, Math.trunc((effRoi.x + effRoi.w + msDs - 1) / msDs));
    const sy1 = Math.min(mh, Math.trunc((effRoi.y + effRoi.h + msDs - 1) / msDs));
    for (let y = sy0; y < sy1; y += 1) {
      const off = y * mw;
      for (let x = sx0; x < sx1; x += 1) mData[off + x] = 1;
    }
    const sigM = Math.max(2.5, (0.18 * Math.min(effRoi.w, effRoi.h)) / msDs);
    const mBlur = gaussianBlur({ data: mData, width: mw, height: mh }, sigM, true);

    const g2M = resizeArea(g2, mw, mh);
    const cy0M = sy0 + Math.trunc((sy1 - sy0) / 6);
    const cy1M = sy1 - Math.trunc((sy1 - sy0) / 6);
    const cx0M = sx0 + Math.trunc((sx1 - sx0) / 8);
    const cx1M = sx1 - Math.trunc((sx1 - sx0) / 8);
    let coreBlur: Float32Array | null = null;
    if (cy1M > cy0M && cx1M > cx0M) {
      const cData = new Float32Array(mw * mh);
      for (let y = cy0M; y < cy1M; y += 1) {
        const off = y * mw;
        for (let x = cx0M; x < cx1M; x += 1) cData[off + x] = 1;
      }
      coreBlur = gaussianBlur({ data: cData, width: mw, height: mh }, Math.max(1.5, 0.5 * sigM), true).data;
    }
    for (let i = 0; i < mw * mh; i += 1) {
      const hgRaw = (g2M.data[i] - 0.82) / 0.12;
      const hgClip = hgRaw < 0 ? 0 : hgRaw > 1 ? 1 : hgRaw;
      const hiGuard = 1 - wf * 0.65 * hgClip;
      const cVal = coreBlur ? coreBlur[i] : 0;
      mBlur.data[i] *= cVal + (1 - cVal) * hiGuard;
    }
    wFocusFull = resizeLinear(mBlur, w, h).data;
  }

  // 以 ROI 前景在 g3 基底上的中心加权中位数为锚点重构
  const midBase = weightedMaskedPercentiles(g3Sub, fgMask, cf, [50]).quantiles[0];
  const broadGain = params.broadRatio * params.mediumGain;
  const fineGain = params.fineGain;
  const medGain = params.mediumGain;
  const coarseKeep = params.coarseKeep;

  const rec = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const airRaw = (g2.data[i] - fogLo) * invFogRamp;
    const wAirClip = airRaw < 0.12 ? 0.12 : airRaw > 1.0 ? 1.0 : airRaw;
    const wDetail = wFocusFull ? wFocusFull[i] * wAirClip : wAirClip;
    let v =
      midBase +
      coarseKeep * (g3.data[i] - midBase) +
      (fineGain * fine[i] + medGain * mediumNl[i]) * wDetail +
      broadGain * broadNl[i] * wAirClip;
    if (borderDelta) v += coarseKeep * borderDelta[i];
    rec[i] = v;
  }

  const recSub = sampleRoiSubGrid({ data: rec, width: w, height: h }, effRoi, stStep);
  let [recLo, recHi] = weightedMaskedPercentiles(recSub, fgMask, cf, [params.lowPct, params.highPct]).quantiles;
  if (recHi - recLo < 1e-4) {
    const midR = 0.5 * (recLo + recHi);
    recLo = midR - 0.02;
    recHi = midR + 0.02;
  }

  return {
    width: w,
    height: h,
    roi: effRoi,
    rec,
    rawLo: raw.lo,
    rawHi: raw.hi,
    recLo,
    recHi,
    pyramid,
  };
}

/** 兼容旧函数名 */
export function buildHybridReconstruction(
  img: Plane,
  roiIn: RoiRect | null,
  valueRange: ValueRange,
  params: MusicaParams = MUSICA_DEFAULT_PARAMS,
): MusicaReconstruction {
  return buildMusicaReconstruction(img, roiIn, valueRange, params);
}

/** 等效窗位/窗宽（原生灰度单位），与 Python 版 EnhancementResult.wl / ww 一致。 */
export function equivalentWindow(
  recon: Pick<MusicaReconstruction, 'rawLo' | 'rawHi'>,
  wlOffsetPct = 0,
  wwScale = 1,
): { wl: number; ww: number } {
  return boundsToWlww(recon.rawLo, recon.rawHi, 0.05, wlOffsetPct, wwScale);
}

export function renderMusicaDisplay(
  recon: MusicaReconstruction,
  _params: MusicaParams = MUSICA_DEFAULT_PARAMS,
  wlOffsetPct = 0,
  wwScale = 1,
): { display: Uint8Array; wl: number; ww: number } {
  const recWin = boundsToWlww(recon.recLo, recon.recHi, 0.045, wlOffsetPct, wwScale);
  const wwSafe = Math.max(1e-6, recWin.ww);
  const lo = recWin.wl - 0.5 * wwSafe;
  const inv = 255 / wwSafe;
  const rec = recon.rec;
  const display = new Uint8Array(rec.length);
  for (let i = 0; i < rec.length; i += 1) {
    const v = (rec[i] - lo) * inv + 0.5;
    display[i] = v <= 0 ? 0 : v >= 255 ? 255 : Math.trunc(v);
  }
  const { wl, ww } = equivalentWindow(recon, wlOffsetPct, wwScale);
  return { display, wl, ww };
}

/** 兼容旧函数名 */
export function renderHybridDisplay(
  recon: MusicaReconstruction,
  params: MusicaParams = MUSICA_DEFAULT_PARAMS,
  wlOffsetPct = 0,
  wwScale = 1,
): { display: Uint8Array; wl: number; ww: number } {
  return renderMusicaDisplay(recon, params, wlOffsetPct, wwScale);
}

/** 拖动预览用的降采样缓冲（长边不超过 PREVIEW_MAX_SIDE）。 */
export function makePreviewPlane(img: Plane, maxSide = PREVIEW_MAX_SIDE): { plane: Plane; scale: number } {
  const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
  if (scale >= 0.99) return { plane: img, scale: 1 };
  const dw = Math.max(1, Math.round(img.width * scale));
  const dh = Math.max(1, Math.round(img.height * scale));
  return { plane: resizeArea(img, dw, dh), scale };
}

/** 原图坐标 ROI 换算到预览缓冲坐标。 */
export function scaleRoiToPreview(roi: RoiRect, scale: number): RoiRect {
  return {
    x: Math.round(roi.x * scale),
    y: Math.round(roi.y * scale),
    w: Math.max(4, Math.round(roi.w * scale)),
    h: Math.max(4, Math.round(roi.h * scale)),
  };
}

/** MUSICA+ 内部空间尺度按 scaleUnit 自动适应分辨率，无需外部改写参数。 */
export function scaleParamsForPreview(params: MusicaParams, _scale: number): MusicaParams {
  return { ...params };
}

/** 等效窗位/窗宽 → 手动微调量（wlOffsetPct, wwScale）。 */
export function windowToAdjust(
  recon: Pick<MusicaReconstruction, 'rawLo' | 'rawHi'>,
  ww: number,
  wl: number,
): { wlOffsetPct: number; wwScale: number } {
  const base = equivalentWindow(recon);
  return {
    wlOffsetPct: ((wl - base.wl) / base.ww) * 100,
    wwScale: Math.max(0.05, ww / base.ww),
  };
}
