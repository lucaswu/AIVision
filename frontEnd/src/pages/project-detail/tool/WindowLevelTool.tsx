import React, { useState, useRef, useCallback, useEffect } from 'react';
import { message } from 'antd';
import {
  applyWindowLevelToRawData,
  calculateStatsFromRawData,
  getDecodedImageFromCache,
  getEditorInitialWindow,
  preprocessToGrayCache,
  renderDisplayDataToCanvas,
  type ImageStats,
} from '@/utils/highBitImage';
import {
  autoDetectWeldRoi,
  getPresetParams,
  inferValueRange,
  MUSICA_DEFAULT_PARAMS,
  windowToAdjust,
  type MusicaParams,
  type RoiRect,
  type ValueRange,
  type WeldEnhancePreset,
} from '@/utils/weldEnhance';
import type { WeldEnhanceRequest, WeldEnhanceResponse } from '@/utils/weldEnhanceMessages';

export { preprocessToGrayCache } from '@/utils/highBitImage';

// Hook 入参
interface UseWindowLevelToolProps {
  activeTool: string;
  scale: number;
  imageFile?: File;
  rotation?: number; // 当前旋转角度（度），用于坐标逆变换
  flipH?: number;    // 水平翻转系数（1 不翻转, -1 翻转）
  flipV?: number;    // 垂直翻转系数（1 不翻转, -1 翻转）
}

type EnhanceMode = 'preview' | 'full';

/** 滑块微调停止多久后计算全分辨率结果（毫秒） */
const FULL_RES_ADJUST_DELAY = 250;

/** 当前生效的 ROI 融合增强（ROI 为原图像素坐标）。 */
interface ActiveEnhancement {
  roi: RoiRect;
  /** 原始 ROI 鲁棒上下界：首个计算结果返回前为 null */
  rawLo: number | null;
  rawHi: number | null;
  wlOffsetPct: number;
  wwScale: number;
}

function createEnhanceWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  try {
    return new Worker(new URL('../../../utils/weldEnhance.worker.ts', import.meta.url), { type: 'module' });
  } catch (error) {
    console.error('焊缝增强 Worker 创建失败，退回线性调窗:', error);
    return null;
  }
}

/** 把降采样预览结果拉伸绘制到全尺寸画布上（不改变画布尺寸，避免坐标系变化）。 */
function drawPreviewToCanvas(canvas: HTMLCanvasElement, display: Uint8Array, width: number, height: number) {
  const ctx = canvas.getContext('2d');
  if (!ctx || canvas.width === 0 || canvas.height === 0) return;
  const small = document.createElement('canvas');
  small.width = width;
  small.height = height;
  const smallCtx = small.getContext('2d');
  if (!smallCtx) return;
  const imageData = smallCtx.createImageData(width, height);
  const rgba = imageData.data;
  for (let i = 0; i < display.length; i += 1) {
    const v = display[i];
    const o = i * 4;
    rgba[o] = v;
    rgba[o + 1] = v;
    rgba[o + 2] = v;
    rgba[o + 3] = 255;
  }
  smallCtx.putImageData(imageData, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(small, 0, 0, canvas.width, canvas.height);
}

export const useWindowLevelTool = ({ activeTool, scale, imageFile, rotation = 0, flipH = 1, flipV = 1 }: UseWindowLevelToolProps) => {
  // 原始灰度数据（真正的原始数据）
  const [rawGrayData, setRawGrayData] = useState<Float32Array | null>(null);
  const [imageWidth, setImageWidth] = useState(0);
  const [imageHeight, setImageHeight] = useState(0);

  // 图片是否已加载并渲染完成
  const [imageReady, setImageReady] = useState(false);

  // 用 ref 同步跟踪 imageFile，使 updateDisplay 无需将 imageFile 列入 deps，
  // 避免 imageFile 变化时触发 updateDisplay → 用旧 rawGrayData 渲染出错误图片
  const imageFileRef = useRef<File | undefined>(undefined);
  imageFileRef.current = imageFile;

  // 加载版本号：每次开始加载新图片时递增。
  // rawGrayData 对应的版本号存在 grayDataVersionRef 中。
  // renderToCanvas 对比两者，不一致说明是过期数据，直接跳过，防止旧图闪烁。
  const loadVersionRef = useRef(0);
  const grayDataVersionRef = useRef(0);

  // 窗宽窗位参数
  const [windowData, setWindowData] = useState({ ww: 255, wl: 128 });

  // ROI 选择状态
  const [dragStart, setDragStart] = useState<{ x: number, y: number } | null>(null);
  const [dragCurrent, setDragCurrent] = useState<{ x: number, y: number } | null>(null);

  // Canvas引用
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // 缓存全图统计信息
  const imageStatsRef = useRef<ImageStats | null>(null);
  const initialWindowRef = useRef<{ ww: number; wl: number }>({ ww: 255, wl: 128 });

  // 节流控制
  const lastCalcTime = useRef<number>(0);

  // ==========================================================================
  // ROI 融合增强（weld_enhancers.py roi_hybrid_weld 移植，在 Worker 中计算）
  // ==========================================================================
  const bitDepthRef = useRef(8);
  // 预览与全分辨率各用一个 Worker：全分辨率计算耗时数秒且不可中断，
  // 若共用一个线程，期间拖框/拖滑块的预览全部排队，表现为“有时有效果有时没效果”
  const workersRef = useRef<Record<EnhanceMode, Worker | null>>({ preview: null, full: null });
  const workerUnavailableRef = useRef(false);
  const workerImageIdRef = useRef<Record<EnhanceMode, number>>({ preview: -1, full: -1 });
  const enhanceRef = useRef<ActiveEnhancement | null>(null);
  const [isEnhanced, setIsEnhanced] = useState(false);
  const [isEnhancing, setIsEnhancing] = useState(false);
  // 增强预设与完整 MUSICA+ 可调参数
  const [enhancePreset, setEnhancePresetState] = useState<WeldEnhancePreset>('balanced');
  const enhancePresetRef = useRef<WeldEnhancePreset>('balanced');
  const [enhanceParams, setEnhanceParamsState] = useState<MusicaParams>(() => ({ ...MUSICA_DEFAULT_PARAMS }));
  const enhanceParamsRef = useRef<MusicaParams>({ ...MUSICA_DEFAULT_PARAMS });
  // 请求序号：只渲染比已渲染结果更新、且不早于最近一次重置的结果
  const seqRef = useRef(0);
  const minAcceptSeqRef = useRef(1);
  const lastRenderedSeqRef = useRef(0);
  const fullSeqRef = useRef(0);
  const fullAdjustTimerRef = useRef<number | null>(null);
  // 测量用线性画布缓存
  const windowDataRef = useRef(windowData);
  windowDataRef.current = windowData;
  const measurementCanvasRef = useRef<{ key: string; canvas: HTMLCanvasElement } | null>(null);

  // ==========================================================================
  // 核心：在原始灰度数据上应用窗宽窗位
  // ==========================================================================
  const applyWindowLevelToGrayData = useCallback((
    data: Float32Array,
    ww: number,
    wl: number
  ): Uint8Array => {
    return applyWindowLevelToRawData(data, ww, wl);
  }, []);

  // ==========================================================================
  // 渲染：将处理后的灰度数据绘制到Canvas
  // ==========================================================================
  const renderToCanvas = useCallback((processedData: Uint8Array) => {
    const canvas = canvasRef.current;
    if (!canvas || !processedData || imageWidth === 0 || imageHeight === 0) return;

    // 版本号不一致说明 rawGrayData 是过期数据（属于上一张图），直接跳过，防止旧图闪烁
    if (grayDataVersionRef.current !== loadVersionRef.current) return;
    if (!imageFileRef.current) return;

    renderDisplayDataToCanvas(canvas, processedData, imageWidth, imageHeight);

    // 直接同步标记就绪（不用 rAF），canvas 有 visibility:hidden 保护，
    // 不会在 imageReady=false 期间显示，故无需 rAF 来避免 SVG 提前出现的闪烁
    setImageReady(true);
  }, [imageWidth, imageHeight]);

  // ==========================================================================
  // 更新显示
  // ==========================================================================
  const updateDisplay = useCallback(() => {
    // 用 ref 检查 imageFile，避免将 imageFile 列入 deps（否则 imageFile 变化时会
    // 立即触发此 effect，此时 rawGrayData 还是旧图数据，导致渲染出错误图片/闪屏）
    if (!imageFileRef.current || !rawGrayData) return;
    // ROI 增强生效时画布由 Worker 结果驱动，不再用线性映射覆盖
    if (enhanceRef.current) return;

    const processed = applyWindowLevelToGrayData(
      rawGrayData,
      windowData.ww,
      windowData.wl
    );

    renderToCanvas(processed);
  }, [rawGrayData, windowData, isEnhanced, applyWindowLevelToGrayData, renderToCanvas]);

  // ==========================================================================
  // 更新窗宽窗位
  // ==========================================================================
  const updateWindowLevel = useCallback((newWW: number, newWL: number) => {
    const stats = imageStatsRef.current;

    const w = stats
      ? Math.max(1, Math.min(stats.max - stats.min || 1, newWW))
      : Math.max(1, newWW);

    let l: number;
    if (stats) {
      l = Math.max(stats.min, Math.min(stats.max, newWL));
    } else {
      l = Math.max(0, Math.min(255, newWL));
    }

    setWindowData({ ww: Math.round(w), wl: Math.round(l) });
  }, []);

  /** 取消当前增强：丢弃所有在途结果，画布回到线性调窗（由 windowData 变化触发重绘）。 */
  const clearEnhancement = useCallback(() => {
    if (fullAdjustTimerRef.current !== null) {
      window.clearTimeout(fullAdjustTimerRef.current);
      fullAdjustTimerRef.current = null;
    }
    enhanceRef.current = null;
    minAcceptSeqRef.current = seqRef.current + 1;
    measurementCanvasRef.current = null;
    setIsEnhanced(false);
    setIsEnhancing(false);
  }, []);

  const handleWorkerMessage = useCallback((event: MessageEvent<WeldEnhanceResponse>) => {
    const msg = event.data;
    if (msg.type === 'error') {
      if (msg.seq === fullSeqRef.current) setIsEnhancing(false);
      if (msg.seq >= minAcceptSeqRef.current) {
        console.error('焊缝增强计算失败:', msg.message);
        message.error('图像增强失败');
      }
      return;
    }

    if (msg.seq === fullSeqRef.current) setIsEnhancing(false);
    const active = enhanceRef.current;
    const canvas = canvasRef.current;
    if (
      !active ||
      !canvas ||
      msg.imageId !== grayDataVersionRef.current ||
      msg.seq < minAcceptSeqRef.current ||
      msg.seq <= lastRenderedSeqRef.current
    ) {
      return;
    }
    lastRenderedSeqRef.current = msg.seq;
    active.rawLo = msg.rawLo;
    active.rawHi = msg.rawHi;

    if (msg.mode === 'full') {
      renderDisplayDataToCanvas(canvas, msg.display, msg.width, msg.height);
      setImageReady(true);
    } else {
      drawPreviewToCanvas(canvas, msg.display, msg.width, msg.height);
    }
    setWindowData({ ww: Math.max(1, Math.round(msg.ww)), wl: Math.round(msg.wl) });
  }, []);

  const getEnhanceWorker = useCallback((mode: EnhanceMode): Worker | null => {
    const existing = workersRef.current[mode];
    if (existing) return existing;
    if (workerUnavailableRef.current) return null;
    const worker = createEnhanceWorker();
    if (!worker) {
      workerUnavailableRef.current = true;
      return null;
    }
    worker.onmessage = handleWorkerMessage;
    worker.onerror = (event) => {
      console.error('焊缝增强 Worker 运行错误:', event.message);
      setIsEnhancing(false);
    };
    workersRef.current[mode] = worker;
    return worker;
  }, [handleWorkerMessage]);

  useEffect(() => () => {
    workersRef.current.preview?.terminate();
    workersRef.current.full?.terminate();
    workersRef.current = { preview: null, full: null };
    if (fullAdjustTimerRef.current !== null) window.clearTimeout(fullAdjustTimerRef.current);
  }, []);

  /** 向 Worker 发送增强请求；首次请求某张图时先把原始灰度数据传过去。 */
  const requestEnhance = useCallback((mode: EnhanceMode): boolean => {
    const active = enhanceRef.current;
    if (!active || !rawGrayData) return false;
    const worker = getEnhanceWorker(mode);
    if (!worker) return false;

    const imageId = grayDataVersionRef.current;
    if (workerImageIdRef.current[mode] !== imageId) {
      const stats = imageStatsRef.current;
      const valueRange: ValueRange = inferValueRange(bitDepthRef.current, stats?.min ?? 0, stats?.max ?? 255);
      const copy = rawGrayData.slice();
      const msg: WeldEnhanceRequest = {
        type: 'setImage',
        imageId,
        data: copy,
        width: imageWidth,
        height: imageHeight,
        valueRange,
        previewOnly: mode === 'preview',
      };
      worker.postMessage(msg, [copy.buffer]);
      workerImageIdRef.current[mode] = imageId;
    }

    seqRef.current += 1;
    const seq = seqRef.current;
    const msg: WeldEnhanceRequest = {
      type: 'enhance',
      seq,
      imageId,
      mode,
      roi: active.roi,
      wlOffsetPct: active.wlOffsetPct,
      wwScale: active.wwScale,
      params: enhanceParamsRef.current,
      preset: enhancePresetRef.current,
    };
    worker.postMessage(msg);
    if (mode === 'full') {
      fullSeqRef.current = seq;
      setIsEnhancing(true);
    }
    return true;
  }, [rawGrayData, imageWidth, imageHeight, getEnhanceWorker]);

  /**
   * 滑块调整：增强生效时换算为 Python 版的窗位偏移/窗宽缩放微调（保留增强效果），
   * 先出预览，停止拖动后再出全分辨率；未增强时为普通线性调窗。
   */
  const setManualWindowLevel = useCallback((newWW: number, newWL: number) => {
    const active = enhanceRef.current;
    if (!active || active.rawLo === null || active.rawHi === null) {
      updateWindowLevel(newWW, newWL);
      return;
    }
    const stats = imageStatsRef.current;
    const ww = stats ? Math.max(1, Math.min(stats.max - stats.min || 1, newWW)) : Math.max(1, newWW);
    const wl = stats ? Math.max(stats.min, Math.min(stats.max, newWL)) : newWL;
    const adjust = windowToAdjust({ rawLo: active.rawLo, rawHi: active.rawHi }, ww, wl);
    active.wlOffsetPct = adjust.wlOffsetPct;
    active.wwScale = adjust.wwScale;
    setWindowData({ ww: Math.round(ww), wl: Math.round(wl) });
    measurementCanvasRef.current = null;

    setIsEnhancing(false);
    requestEnhance('preview');
    if (fullAdjustTimerRef.current !== null) window.clearTimeout(fullAdjustTimerRef.current);
    fullAdjustTimerRef.current = window.setTimeout(() => {
      fullAdjustTimerRef.current = null;
      requestEnhance('full');
    }, FULL_RES_ADJUST_DELAY);
  }, [updateWindowLevel, requestEnhance]);

  /** 切换增强预设；已有增强时立即按新预设重算（保留当前 ROI 与微调）。 */
  const setEnhancePreset = useCallback((preset: WeldEnhancePreset) => {
    enhancePresetRef.current = preset;
    setEnhancePresetState(preset);
    if (preset !== 'custom') {
      const nextParams = getPresetParams(preset);
      enhanceParamsRef.current = nextParams;
      setEnhanceParamsState(nextParams);
    }
    if (!enhanceRef.current) return;
    measurementCanvasRef.current = null;
    if (fullAdjustTimerRef.current !== null) {
      window.clearTimeout(fullAdjustTimerRef.current);
      fullAdjustTimerRef.current = null;
    }
    requestEnhance('preview');
    requestEnhance('full');
  }, [requestEnhance]);

  /** 自动定位焊缝区域并立即触发 MUSICA+ 增强。 */
  const triggerAutoWeldEnhance = useCallback(() => {
    if (!rawGrayData || imageWidth === 0 || imageHeight === 0) return;
    const stats = imageStatsRef.current;
    const valueRange: ValueRange = inferValueRange(bitDepthRef.current, stats?.min ?? 0, stats?.max ?? 255);
    const detected = autoDetectWeldRoi({ data: rawGrayData, width: imageWidth, height: imageHeight }, valueRange);
    enhanceRef.current = { roi: detected, rawLo: null, rawHi: null, wlOffsetPct: 0, wwScale: 1 };
    measurementCanvasRef.current = null;
    if (fullAdjustTimerRef.current !== null) {
      window.clearTimeout(fullAdjustTimerRef.current);
      fullAdjustTimerRef.current = null;
    }
    if (requestEnhance('preview') && requestEnhance('full')) {
      setIsEnhanced(true);
    }
  }, [rawGrayData, imageWidth, imageHeight, requestEnhance]);

  /** 实时更新任意一项或多项 MUSICA+ 参数（未框选时自动定位焊缝生效）。 */
  const updateEnhanceParams = useCallback((patch: Partial<MusicaParams>) => {
    const nextParams: MusicaParams = { ...enhanceParamsRef.current, ...patch };
    enhanceParamsRef.current = nextParams;
    setEnhanceParamsState(nextParams);
    enhancePresetRef.current = 'custom';
    setEnhancePresetState('custom');

    if (!rawGrayData || imageWidth === 0 || imageHeight === 0) return;
    if (!enhanceRef.current) {
      const stats = imageStatsRef.current;
      const valueRange: ValueRange = inferValueRange(bitDepthRef.current, stats?.min ?? 0, stats?.max ?? 255);
      const detected = autoDetectWeldRoi({ data: rawGrayData, width: imageWidth, height: imageHeight }, valueRange);
      enhanceRef.current = { roi: detected, rawLo: null, rawHi: null, wlOffsetPct: 0, wwScale: 1 };
      setIsEnhanced(true);
    }
    measurementCanvasRef.current = null;

    setIsEnhancing(false);
    requestEnhance('preview');
    if (fullAdjustTimerRef.current !== null) window.clearTimeout(fullAdjustTimerRef.current);
    fullAdjustTimerRef.current = window.setTimeout(() => {
      fullAdjustTimerRef.current = null;
      requestEnhance('full');
    }, FULL_RES_ADJUST_DELAY);
  }, [rawGrayData, imageWidth, imageHeight, requestEnhance]);

  /** 恢复 MUSICA+ 默认参数；若已有增强则立即重算。 */
  const resetEnhanceParams = useCallback(() => {
    const defaults: MusicaParams = { ...MUSICA_DEFAULT_PARAMS };
    enhanceParamsRef.current = defaults;
    setEnhanceParamsState(defaults);
    enhancePresetRef.current = 'balanced';
    setEnhancePresetState('balanced');
    if (!enhanceRef.current) return;
    enhanceRef.current.wlOffsetPct = 0;
    enhanceRef.current.wwScale = 1;
    measurementCanvasRef.current = null;
    if (fullAdjustTimerRef.current !== null) {
      window.clearTimeout(fullAdjustTimerRef.current);
      fullAdjustTimerRef.current = null;
    }
    requestEnhance('preview');
    requestEnhance('full');
  }, [requestEnhance]);

  /**
   * 测量（信噪比、双丝分辨率、OCR）用的画布：始终是按当前等效窗位/窗宽线性映射的结果，
   * 不受非线性增强影响。未增强时直接返回显示画布。
   */
  const getMeasurementCanvas = useCallback((): HTMLCanvasElement | null => {
    const displayCanvas = canvasRef.current;
    if (!enhanceRef.current) return displayCanvas;
    if (!rawGrayData || imageWidth === 0 || imageHeight === 0) return displayCanvas;
    const { ww, wl } = windowDataRef.current;
    const key = `${grayDataVersionRef.current}:${ww}:${wl}`;
    if (measurementCanvasRef.current?.key === key) return measurementCanvasRef.current.canvas;
    const canvas = document.createElement('canvas');
    renderDisplayDataToCanvas(canvas, applyWindowLevelToRawData(rawGrayData, ww, wl), imageWidth, imageHeight);
    measurementCanvasRef.current = { key, canvas };
    return canvas;
  }, [rawGrayData, imageWidth, imageHeight]);

  // ==========================================================================
  // 加载图像文件（关键：直接读取原始数据）
  // ==========================================================================
  useEffect(() => {
    clearEnhancement();
    (['preview', 'full'] as const).forEach((mode) => {
      if (workerImageIdRef.current[mode] !== -1) {
        workersRef.current[mode]?.postMessage({ type: 'clear' } satisfies WeldEnhanceRequest);
        workerImageIdRef.current[mode] = -1;
      }
    });

    if (!imageFile) {
      setRawGrayData(null);
      setImageWidth(0);
      setImageHeight(0);
      setImageReady(false);
      imageStatsRef.current = null;

      // 清空画布
      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext('2d');
        ctx?.clearRect(0, 0, canvas.width, canvas.height);
      }
      return;
    }

    // 切换新图片时，递增加载版本号，使所有过期的 renderToCanvas 调用失效
    loadVersionRef.current += 1;
    const myVersion = loadVersionRef.current;

    // 立即清空旧数据和画布，防止 updateDisplay 用旧灰度数据渲染新图
    setImageReady(false);
    setRawGrayData(null);
    setImageWidth(0);
    setImageHeight(0);
    const canvas = canvasRef.current;
    if (canvas) {
      const ctx = canvas.getContext('2d');
      ctx?.clearRect(0, 0, canvas.width, canvas.height);
    }

    // 取消标志：effect 清理时置 true，阻止过期的异步回调更新状态（竞态保护）
    let cancelled = false;

    const loadImage = async () => {
      try {
        // 解码并缓存灰度数据（若已有缓存则立即返回，否则在后台完成解码）
        await preprocessToGrayCache(imageFile);

        if (cancelled) return;

        const cached = getDecodedImageFromCache(imageFile);
        if (!cached) return;

        const initialWindow = getEditorInitialWindow(cached);

        imageStatsRef.current = cached.stats;
        bitDepthRef.current = cached.bitDepth;
        initialWindowRef.current = {
          ww: Math.round(initialWindow.ww),
          wl: Math.round(initialWindow.wl),
        };
        setWindowData({
          ww: initialWindowRef.current.ww,
          wl: initialWindowRef.current.wl,
        });
        grayDataVersionRef.current = myVersion;
        setRawGrayData(cached.rawData);
        setImageWidth(cached.width);
        setImageHeight(cached.height);
      } catch (error) {
        if (!cancelled) {
          console.error('图像加载失败:', error);
          message.error('图像加载失败');
        }
      }
    };

    loadImage();

    // effect 清理：标记取消，防止旧请求的异步回调污染新图片的状态
    return () => { cancelled = true; };
  }, [imageFile, clearEnhancement]);

  // 监听窗宽窗位变化，更新显示
  useEffect(() => {
    updateDisplay();
  }, [updateDisplay]);

  // ==========================================================================
  // ROI 计算
  // ==========================================================================
  const computeROI = useCallback((
    startX: number,
    startY: number,
    endX: number,
    endY: number,
    isRealtime: boolean = false
  ) => {
    const canvas = canvasRef.current;
    if (!rawGrayData || imageWidth === 0 || !canvas) return;

    // 获取Canvas的显示尺寸（本地坐标系，对应原始图像坐标系）
    const displayWidth = canvas.clientWidth;
    const displayHeight = canvas.clientHeight;

    // 计算显示尺寸与原始尺寸的比例
    const scaleX = imageWidth / displayWidth;
    const scaleY = imageHeight / displayHeight;

    // 计算显示坐标系中的ROI
    const rawX = Math.min(startX, endX);
    const rawY = Math.min(startY, endY);
    const rawW = Math.abs(endX - startX);
    const rawH = Math.abs(endY - startY);

    if (rawW <= 2 || rawH <= 2) return;

    // 转换到原始图像坐标系
    const imageX = Math.floor(rawX * scaleX);
    const imageY = Math.floor(rawY * scaleY);
    const imageW = Math.floor(rawW * scaleX);
    const imageH = Math.floor(rawH * scaleY);

    // 限制在图像范围内
    const finalX = Math.max(0, Math.min(imageX, imageWidth - 1));
    const finalY = Math.max(0, Math.min(imageY, imageHeight - 1));
    const finalW = Math.min(imageW, imageWidth - finalX);
    const finalH = Math.min(imageH, imageHeight - finalY);

    if (finalW < 4 || finalH < 4) return;

    // ROI 融合增强：新 ROI 重置手动微调，拖动中出预览，松开后出全分辨率
    const roi = { x: finalX, y: finalY, w: finalW, h: finalH };
    const prev = enhanceRef.current;
    const sameRoi = !!prev && prev.roi.x === roi.x && prev.roi.y === roi.y && prev.roi.w === roi.w && prev.roi.h === roi.h;
    enhanceRef.current = sameRoi && prev
      ? { ...prev, wlOffsetPct: 0, wwScale: 1 }
      : { roi, rawLo: null, rawHi: null, wlOffsetPct: 0, wwScale: 1 };
    measurementCanvasRef.current = null;
    if (fullAdjustTimerRef.current !== null) {
      window.clearTimeout(fullAdjustTimerRef.current);
      fullAdjustTimerRef.current = null;
    }
    if (!isRealtime) setIsEnhancing(false);
    const sent = requestEnhance('preview') && (isRealtime || requestEnhance('full'));
    if (sent) {
      setIsEnhanced(true);
      if (!isRealtime) message.destroy();
      return;
    }
    // Worker 不可用：退回原线性调窗
    enhanceRef.current = null;
    setIsEnhanced(false);

    const step = isRealtime ? 3 : 1;

    const stats = calculateStatsFromRawData(
      rawGrayData,
      finalX,
      finalY,
      finalW,
      finalH,
      imageWidth,
      step
    );

    if (!stats) return;

    const calcWW = Math.max(1, Math.min(4 * stats.std, stats.max - stats.min));
    const calcWL = stats.mean;

    updateWindowLevel(calcWW, calcWL);

    if (!isRealtime) {
      message.destroy();
    }
  }, [rawGrayData, imageWidth, imageHeight, updateWindowLevel, requestEnhance]);

  // ==========================================================================
  // 鼠标事件
  // ==========================================================================
  // 将鼠标视口坐标转换到图像 Canvas 的 CSS 本地坐标系。
  // CSS transform 顺序：scale(sx,sy) · rotate(r)，逆变换必须反序：先 scale^-1，再 rotate^-1。
  // 若先 rotate^-1 再 scale^-1（即旧写法），在 flip≠1 且 rotation≠0 时坐标会出错。
  const getLocalCoordinates = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    const vx = e.clientX - centerX;
    const vy = e.clientY - centerY;
    // 第一步：撤销 scale·flip（flipH=±1，所以 ÷(scale·flipH) 等价于 ×flipH÷scale）
    const ux = vx * flipH / scale;
    const uy = vy * flipV / scale;
    // 第二步：撤销 rotation
    const rad = -(rotation * Math.PI / 180);
    const dx = ux * Math.cos(rad) - uy * Math.sin(rad);
    const dy = ux * Math.sin(rad) + uy * Math.cos(rad);
    const canvas = canvasRef.current;
    const halfW = canvas ? canvas.clientWidth / 2 : 0;
    const halfH = canvas ? canvas.clientHeight / 2 : 0;
    return {
      x: dx + halfW,
      y: dy + halfH,
    };
  }, [rotation, flipH, flipV, scale]);

  const handleMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || activeTool !== 'windowing') return;

    e.preventDefault();
    e.stopPropagation();

    const { x, y } = getLocalCoordinates(e);

    setDragStart({ x, y });
    setDragCurrent({ x, y });
  }, [activeTool, getLocalCoordinates]);

  const handleMouseMove = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (activeTool !== 'windowing' || !dragStart) return;

    const { x, y } = getLocalCoordinates(e);

    setDragCurrent({ x, y });

    const now = Date.now();
    if (now - lastCalcTime.current > 40) {
      computeROI(dragStart.x, dragStart.y, x, y, true);
      lastCalcTime.current = now;
    }
  }, [activeTool, dragStart, getLocalCoordinates, computeROI]);

  const handleMouseUp = useCallback(() => {
    if (activeTool !== 'windowing' || !dragStart || !dragCurrent) {
      setDragStart(null);
      setDragCurrent(null);
      return;
    }

    computeROI(dragStart.x, dragStart.y, dragCurrent.x, dragCurrent.y, false);

    setDragStart(null);
    setDragCurrent(null);
  }, [activeTool, dragStart, dragCurrent, computeROI]);

  // ==========================================================================
  // 重置窗口
  // ==========================================================================
  const resetWindow = useCallback(() => {
    clearEnhancement();
    updateWindowLevel(initialWindowRef.current.ww, initialWindowRef.current.wl);
  }, [clearEnhancement, updateWindowLevel]);

  // ==========================================================================
  // 重置图片就绪状态（供外部调用，如切换文件时）
  // ==========================================================================
  const resetImageReady = useCallback(() => {
    setImageReady(false);
  }, []);

  return {
    windowWidth: windowData.ww,
    windowLevel: windowData.wl,
    imageStats: imageStatsRef.current,
    windowWidthMin: 1,
    windowWidthMax: Math.max(1, Math.round((imageStatsRef.current?.max ?? 255) - (imageStatsRef.current?.min ?? 0))),
    windowLevelMin: Math.floor(imageStatsRef.current?.min ?? 0),
    windowLevelMax: Math.ceil(imageStatsRef.current?.max ?? 255),
    imageReady, // 图片是否已加载并渲染完成
    resetImageReady, // 重置图片就绪状态
    imageWidth,
    imageHeight,
    isSelecting: !!(dragStart && dragCurrent),
    selectionRect: dragStart && dragCurrent ? {
      left: Math.min(dragStart.x, dragCurrent.x),
      top: Math.min(dragStart.y, dragCurrent.y),
      width: Math.abs(dragCurrent.x - dragStart.x),
      height: Math.abs(dragCurrent.y - dragStart.y),
    } : null,
    canvasRef,
    handlers: {
      onMouseDown: handleMouseDown,
      onMouseMove: handleMouseMove,
      onMouseUp: handleMouseUp,
      onMouseLeave: handleMouseUp,
    },
    resetWindow,
    setManualWindowLevel,
    /** 是否处于 ROI 融合增强显示 */
    isEnhanced,
    /** 全分辨率增强是否正在后台计算 */
    isEnhancing,
    getMeasurementCanvas,
    enhancePreset,
    setEnhancePreset,
    enhanceParams,
    updateEnhanceParams,
    resetEnhanceParams,
    triggerAutoWeldEnhance,
  };
};
