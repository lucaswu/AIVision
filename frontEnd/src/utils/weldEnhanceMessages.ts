import type { MusicaParams, RoiRect, ValueRange, WeldEnhancePreset } from './weldEnhance';

/** 主线程 → 增强 Worker */
export type WeldEnhanceRequest =
  | {
      type: 'setImage';
      imageId: number;
      data: Float32Array;
      width: number;
      height: number;
      valueRange: ValueRange;
      /** 预览专用 Worker：只保留降采样缓冲，丢弃全分辨率数据以节省内存 */
      previewOnly?: boolean;
    }
  | { type: 'clear' }
  | {
      type: 'enhance';
      seq: number;
      imageId: number;
      /** preview：长边 ≤900px 的降采样缓冲，用于拖动中实时响应；full：全分辨率 */
      mode: 'preview' | 'full';
      /** 原图像素坐标；null 时 Worker 自动定位焊缝 */
      roi: RoiRect | null;
      wlOffsetPct: number;
      wwScale: number;
      params: MusicaParams;
      preset?: WeldEnhancePreset;
    };

/** 增强 Worker → 主线程 */
export type WeldEnhanceResponse =
  | {
      type: 'result';
      seq: number;
      imageId: number;
      mode: 'preview' | 'full';
      width: number;
      height: number;
      display: Uint8Array;
      /** 等效窗位/窗宽（原生灰度单位，已含微调） */
      wl: number;
      ww: number;
      /** 原始 ROI 鲁棒上下界，用于把滑块值换算回微调量 */
      rawLo: number;
      rawHi: number;
    }
  | { type: 'error'; seq: number; message: string };
