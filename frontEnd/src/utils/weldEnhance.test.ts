import { describe, expect, it } from 'vitest';
import {
  autoDetectWeldRoi,
  boxFilter,
  buildMusicaPyramid,
  buildMusicaReconstruction,
  clampRoi,
  equivalentWindow,
  fillDetectorBorder,
  inferValueRange,
  lutMusicaPower,
  makePreviewPlane,
  MUSICA_DEFAULT_PARAMS,
  renderMusicaDisplay,
  resizeArea,
  robustRoiBounds,
  scaleParamsForPreview,
  smartWeldRoiBounds,
  suppressScannerStreaks,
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
      let v = 0.4 + band - pore + (rand() - 0.5) * 0.01;
      if (x < width / 20) v = 0.01; // 黑背景
      data[y * width + x] = Math.round(Math.min(1, Math.max(0, v)) * maxValue);
    }
  }
  return { data, width, height };
}

function roiStd(display: Uint8Array, width: number, roi: { x: number; y: number; w: number; h: number }): number {
  let mean = 0;
  let n = 0;
  for (let y = roi.y; y < roi.y + roi.h; y += 1) {
    for (let x = roi.x; x < roi.x + roi.w; x += 1) {
      mean += display[y * width + x];
      n += 1;
    }
  }
  mean /= Math.max(1, n);
  let v = 0;
  for (let y = roi.y; y < roi.y + roi.h; y += 1) {
    for (let x = roi.x; x < roi.x + roi.w; x += 1) {
      const d = display[y * width + x] - mean;
      v += d * d;
    }
  }
  return Math.sqrt(v / Math.max(1, n));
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

describe('weldEnhance MUSICA+ 核心算子', () => {
  it('suppressScannerStreaks 抑制周期水平亮线并保持平滑背景', () => {
    const w = 256;
    const h = 128;
    const data = new Float32Array(w * h).fill(0.5);
    for (let y = 0; y < h; y += 8) {
      for (let x = 0; x < w; x += 1) data[y * w + x] = 0.52;
    }
    const clean = suppressScannerStreaks({ data, width: w, height: h }, 0.9);
    const diffBefore = Math.abs(data[8 * w + 100] - data[9 * w + 100]);
    const diffAfter = Math.abs(clean.data[8 * w + 100] - clean.data[9 * w + 100]);
    expect(diffAfter).toBeLessThan(diffBefore * 0.5);
  });

  it('lutMusicaPower 在 |x|=ref 处精确归一且在 x->0 处斜率有界', () => {
    const ref = 0.1;
    const tau = 0.01;
    const input = Float32Array.from([0, 1e-4, 0.02, ref, -ref]);
    const out = lutMusicaPower(input, ref, 0.70, tau);
    expect(out[0]).toBeCloseTo(0, 5);
    expect(out[3]).toBeCloseTo(ref, 3);
    expect(out[4]).toBeCloseTo(-ref, 3);
    // 弱信号获得高于 1 的相对放大倍数，但不至于在 1e-4 处爆炸
    expect(out[2] / input[2]).toBeGreaterThan(1.2);
    expect(Math.abs(out[1] / input[1])).toBeLessThan(3.0);
  });

  it('smartWeldRoiBounds 自动剔除空气黑背景并向中心加权', () => {
    const w = 100;
    const h = 100;
    const data = new Float32Array(w * h);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        if (x < 12) data[y * w + x] = 10; // 黑空气
        else if (x > 88) data[y * w + x] = 64000; // 极亮切线管壁边
        else data[y * w + x] = 30000;
      }
    }
    const centered = smartWeldRoiBounds(
      { data, width: w, height: h },
      { x: 0, y: 0, w, h },
      1, 99, true, 0.75, [0, 65535],
    );
    expect(centered.lo).toBeGreaterThan(20000);
    expect(centered.hi).toBeLessThan(64500);
  });

  it('autoDetectWeldRoi 能锁定管体中部的焊缝亮带', () => {
    const img = syntheticWeld(480, 320, 65535);
    const roi = autoDetectWeldRoi(img, [0, 65535]);
    const cy = roi.y + roi.h / 2;
    expect(cy).toBeGreaterThan(110);
    expect(cy).toBeLessThan(210);
    expect(roi.w).toBeGreaterThan(180);
  });
});

describe('weldEnhance MUSICA+ 重建与缓存', () => {
  const img = syntheticWeld(240, 160, 65535);
  const roi = { x: 20, y: 50, w: 200, h: 60 };
  const recon = buildMusicaReconstruction(img, roi, [0, 65535], MUSICA_DEFAULT_PARAMS);

  it('输出全图 8-bit 显示数据，并报告等效窗位/窗宽', () => {
    const out = renderMusicaDisplay(recon);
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
    const base = renderMusicaDisplay(recon).display;
    const narrow = renderMusicaDisplay(recon, MUSICA_DEFAULT_PARAMS, 0, 0.5).display;
    expect(roiStd(narrow, 240, roi)).toBeGreaterThan(roiStd(base, 240, roi));
  });

  it('buildMusicaPyramid 缓存复用与无缓存结果完全一致', () => {
    const pyr = buildMusicaPyramid(img, [0, 65535], MUSICA_DEFAULT_PARAMS.destripe, 0, MUSICA_DEFAULT_PARAMS.fixDetectorBorder);
    const rCached = buildMusicaReconstruction(img, roi, [0, 65535], MUSICA_DEFAULT_PARAMS, pyr);
    expect(rCached.rawLo).toBeCloseTo(recon.rawLo, 4);
    expect(rCached.rawHi).toBeCloseTo(recon.rawHi, 4);
    expect(rCached.recLo).toBeCloseTo(recon.recLo, 4);
    expect(rCached.recHi).toBeCloseTo(recon.recHi, 4);
  });

  it('提高中尺度缺陷增益会显著增强弱气孔局部对比', () => {
    const poreZone = { x: 132, y: 68, w: 26, h: 24 };
    const low = buildMusicaReconstruction(img, roi, [0, 65535], { ...MUSICA_DEFAULT_PARAMS, mediumGain: 0.8 });
    const high = buildMusicaReconstruction(img, roi, [0, 65535], { ...MUSICA_DEFAULT_PARAMS, mediumGain: 4.8 });
    const dLow = renderMusicaDisplay(low).display;
    const dHigh = renderMusicaDisplay(high).display;
    expect(roiStd(dHigh, 240, poreZone)).toBeGreaterThan(roiStd(dLow, 240, poreZone));
  });

  it('8-bit 陡峭亮阶跃焊冠外侧不产生死黑过冲', () => {
    const w = 240;
    const h = 160;
    const data = new Float32Array(w * h).fill(42);
    for (let y = 60; y < 100; y += 1) {
      for (let x = 20; x < 220; x += 1) data[y * w + x] = 175;
    }
    const r = buildMusicaReconstruction({ data, width: w, height: h }, { x: 20, y: 30, w: 200, h: 100 }, [0, 255], MUSICA_DEFAULT_PARAMS);
    const out = renderMusicaDisplay(r).display;
    let toeMin = 255;
    for (let y = 100; y < 116; y += 1) {
      for (let x = 60; x < 180; x += 1) {
        if (out[y * w + x] < toeMin) toeMin = out[y * w + x];
      }
    }
    expect(toeMin).toBeGreaterThan(10);
  });

  it('预览时空间尺度内部自适应，参数保持原值', () => {
    expect(scaleParamsForPreview(MUSICA_DEFAULT_PARAMS, 0.5)).toEqual(MUSICA_DEFAULT_PARAMS);
  });

  it('预览缓冲长边不超过 900px', () => {
    const big: Plane = { data: new Float32Array(1800 * 300), width: 1800, height: 300 };
    const { plane, scale } = makePreviewPlane(big);
    expect(plane.width).toBe(900);
    expect(plane.height).toBe(150);
    expect(scale).toBeCloseTo(0.5, 5);
  });
});
