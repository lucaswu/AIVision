import { describe, expect, it } from 'vitest';
import {
  boxFilter,
  buildHybridReconstruction,
  clampRoi,
  fillDetectorBorder,
  equivalentWindow,
  inferValueRange,
  makePreviewPlane,
  renderHybridDisplay,
  resizeArea,
  robustRoiBounds,
  scaleParamsForPreview,
  WELD_BALANCED_PARAMS,
  windowToAdjust,
  type Plane,
} from './weldEnhance';

function syntheticWeld(width: number, height: number, maxValue: number): Plane {
  const data = new Float32Array(width * height);
  let seed = 12345;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const band = Math.exp(-(((y - height / 2) / (height * 0.15)) ** 2)) * 0.15;
      const pore = Math.exp(-(((x - width * 0.6) ** 2 + (y - height / 2) ** 2) / 16)) * 0.04;
      let v = 0.4 + band - pore + (rand() - 0.5) * 0.02;
      if (x < width / 20) v = 0.01; // 黑背景
      data[y * width + x] = Math.round(Math.min(1, Math.max(0, v)) * maxValue);
    }
  }
  return { data, width, height };
}

describe('weldEnhance 基础算子', () => {
  it('clampRoi 裁剪到图像边界并拒绝空 ROI', () => {
    expect(clampRoi(100, 50, { x: -10, y: 40, w: 50, h: 30 })).toEqual({ x: 0, y: 40, w: 40, h: 10 });
    expect(clampRoi(100, 50, { x: 10, y: 10, w: 0, h: 5 })).toBeNull();
  });

  it('resizeArea 整数倍降采样等于块均值', () => {
    const plane: Plane = { data: Float32Array.from([1, 3, 5, 7, 2, 4, 6, 8]), width: 4, height: 2 };
    const out = resizeArea(plane, 2, 1);
    expect(Array.from(out.data)).toEqual([2.5, 6.5]);
  });

  it('boxFilter 对常数图保持不变', () => {
    const plane: Plane = { data: new Float32Array(30 * 20).fill(0.7), width: 30, height: 20 };
    const out = boxFilter(plane, 5);
    for (const v of out.data) expect(v).toBeCloseTo(0.7, 5);
  });

  it('robustRoiBounds 自动剔除混入 ROI 的黑背景', () => {
    const values = new Float32Array(1000);
    for (let i = 0; i < 1000; i += 1) values[i] = i < 300 ? 2 : 100 + (i % 50);
    const withBg = robustRoiBounds(values, 1, 99, false, 0.04, [0, 255]);
    const noBg = robustRoiBounds(values, 1, 99, true, 0.04, [0, 255]);
    expect(withBg.lo).toBe(2);
    expect(noBg.lo).toBeGreaterThanOrEqual(100);
    expect(noBg.fgRatio).toBeCloseTo(0.7, 5);
  });

  it('fillDetectorBorder 用相邻正常列替换探测器边缘暗条，宽背景区不处理', () => {
    const w = 120;
    const h = 100;
    const data = new Float32Array(w * h).fill(0.8);
    for (let y = 0; y < h; y += 1) for (let x = 0; x < 3; x += 1) data[y * w + x] = 0.5;
    const filled = fillDetectorBorder({ data, width: w, height: h });
    expect(filled).not.toBeNull();
    expect(filled!.data[50 * w]).toBeCloseTo(0.8, 5);
    expect(filled!.data[50 * w + 3]).toBeCloseTo(0.8, 5);

    const wide = new Float32Array(w * h).fill(0.8);
    for (let y = 0; y < h; y += 1) for (let x = 0; x < 40; x += 1) wide[y * w + x] = 0.01;
    expect(fillDetectorBorder({ data: wide, width: w, height: h })).toBeNull();
  });

  it('inferValueRange 按位深给出原生灰度区间', () => {
    expect(inferValueRange(8, 0, 255)).toEqual([0, 255]);
    expect(inferValueRange(12, 0, 4000)).toEqual([0, 4095]);
    expect(inferValueRange(16, 0, 60000)).toEqual([0, 65535]);
  });
});

describe('weldEnhance 融合增强', () => {
  const img = syntheticWeld(240, 160, 65535);
  const roi = { x: 20, y: 50, w: 200, h: 60 };
  const recon = buildHybridReconstruction(img, roi, [0, 65535]);

  it('输出全图 8-bit 显示数据，并报告等效窗位/窗宽', () => {
    const out = renderHybridDisplay(recon);
    expect(out.display).toHaveLength(240 * 160);
    expect(out).toMatchObject(equivalentWindow(recon));
    expect(out.ww).toBeGreaterThan(0);
  });

  it('滑块值与微调量可互相换算', () => {
    const target = { ww: equivalentWindow(recon).ww * 0.6, wl: equivalentWindow(recon).wl + 500 };
    const adj = windowToAdjust(recon, target.ww, target.wl);
    const back = equivalentWindow(recon, adj.wlOffsetPct, adj.wwScale);
    expect(back.ww).toBeCloseTo(target.ww, 3);
    expect(back.wl).toBeCloseTo(target.wl, 3);
  });

  it('窗宽缩小会提高 ROI 内对比度', () => {
    const std = (d: Uint8Array) => {
      let mean = 0;
      let n = 0;
      for (let y = roi.y; y < roi.y + roi.h; y += 1) {
        for (let x = roi.x; x < roi.x + roi.w; x += 1) {
          mean += d[y * 240 + x];
          n += 1;
        }
      }
      mean /= n;
      let v = 0;
      for (let y = roi.y; y < roi.y + roi.h; y += 1) {
        for (let x = roi.x; x < roi.x + roi.w; x += 1) v += (d[y * 240 + x] - mean) ** 2;
      }
      return Math.sqrt(v / n);
    };
    const base = renderHybridDisplay(recon).display;
    const narrow = renderHybridDisplay(recon, undefined, 0, 0.5).display;
    expect(std(narrow)).toBeGreaterThan(std(base));
  });

  it('预览时空间尺度按缩放比例同步缩小，使预览与全分辨率效果一致', () => {
    const p = scaleParamsForPreview(WELD_BALANCED_PARAMS, 0.5);
    expect(p.guideRadius).toBe(15);
    expect(p.midSigma).toBeCloseTo(11, 5);
    expect(p.denoiseSigma).toBeCloseTo(0.75, 5);
    expect(scaleParamsForPreview(WELD_BALANCED_PARAMS, 1)).toBe(WELD_BALANCED_PARAMS);
  });

  it('预览缓冲长边不超过 900px', () => {
    const big: Plane = { data: new Float32Array(1800 * 300), width: 1800, height: 300 };
    const { plane, scale } = makePreviewPlane(big);
    expect(plane.width).toBe(900);
    expect(plane.height).toBe(150);
    expect(scale).toBeCloseTo(0.5, 5);
  });
});
