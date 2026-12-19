/**
 * 焊缝 ROI 融合增强 Worker：在后台线程运行 weldEnhance.ts，避免大图计算阻塞界面。
 *
 * 主线程会建两个实例：预览专用（previewOnly，只保留降采样缓冲）与全分辨率专用，
 * 这样全分辨率的长时间计算不会堵住拖动时的预览。
 *
 * 任务合并：预览与全分辨率请求各自只保留最新一个（拖框/拖滑块时的中间状态直接丢弃）；
 * 先算预览保证跟手，再算全分辨率；新的预览请求到达时，比它旧的全分辨率请求视为过期丢弃
 *（主线程在每次交互结束时都会重新请求全分辨率）。
 * 缓存：按 (分辨率, ROI) 缓存重建图，窗位/窗宽微调只重跑显示映射阶段。
 */
import {
  buildHybridReconstruction,
  getPresetParams,
  makePreviewPlane,
  renderHybridDisplay,
  scaleParamsForPreview,
  scaleRoiToPreview,
  type HybridReconstruction,
  type Plane,
  type RoiRect,
  type ValueRange,
} from './weldEnhance';
import type { WeldEnhanceRequest, WeldEnhanceResponse } from './weldEnhanceMessages';

// tsconfig 只含 DOM lib，这里给 Worker 全局对象一个最小类型，避免与 webworker lib 冲突
const ctx = self as unknown as {
  postMessage(message: WeldEnhanceResponse, transfer: Transferable[]): void;
  onmessage: ((event: MessageEvent<WeldEnhanceRequest>) => void) | null;
};

interface ImageState {
  imageId: number;
  /** 预览专用 Worker 中为 null */
  full: Plane | null;
  valueRange: ValueRange;
  preview: { plane: Plane; scale: number } | null;
}

let image: ImageState | null = null;
const reconCache = new Map<string, HybridReconstruction>();
type EnhanceJob = Extract<WeldEnhanceRequest, { type: 'enhance' }>;
let pendingPreview: EnhanceJob | null = null;
let pendingFull: EnhanceJob | null = null;
let scheduled = false;

function roiKey(mode: string, preset: string, roi: RoiRect): string {
  return `${mode}:${preset}:${roi.x},${roi.y},${roi.w},${roi.h}`;
}

function post(msg: WeldEnhanceResponse, transfer: Transferable[] = []) {
  ctx.postMessage(msg, transfer);
}

function runJob(job: EnhanceJob) {
  if (!image || image.imageId !== job.imageId) {
    post({ type: 'error', seq: job.seq, message: '图像数据未就绪' });
    return;
  }

  let plane = image.full;
  let roi = job.roi;
  let params = getPresetParams(job.preset);
  if (job.mode === 'preview') {
    if (!image.preview && image.full) image.preview = makePreviewPlane(image.full);
    if (!image.preview) throw new Error('预览缓冲未就绪');
    plane = image.preview.plane;
    if (image.preview.scale < 0.99) {
      roi = scaleRoiToPreview(job.roi, image.preview.scale);
      params = scaleParamsForPreview(params, image.preview.scale);
    }
  }

  if (!plane) throw new Error('全分辨率数据未就绪');

  const key = roiKey(job.mode, job.preset, roi);
  let recon = reconCache.get(key);
  if (!recon) {
    recon = buildHybridReconstruction(plane, roi, image.valueRange, params);
    // 只保留每种分辨率最近的一个 ROI，控制内存（全分辨率重建图与原图等大）
    for (const k of reconCache.keys()) {
      if (k.startsWith(`${job.mode}:`)) reconCache.delete(k);
    }
    reconCache.set(key, recon);
  }

  const { display, wl, ww } = renderHybridDisplay(recon, params, job.wlOffsetPct, job.wwScale);
  post(
    {
      type: 'result',
      seq: job.seq,
      imageId: job.imageId,
      mode: job.mode,
      width: recon.width,
      height: recon.height,
      display,
      wl,
      ww,
      rawLo: recon.rawLo,
      rawHi: recon.rawHi,
    },
    [display.buffer],
  );
}

function schedule() {
  if (!scheduled && (pendingPreview || pendingFull)) {
    scheduled = true;
    // 用宏任务排队：计算期间堆积的消息会先被处理，只有最新请求留下
    setTimeout(drain, 0);
  }
}

function drain() {
  scheduled = false;
  let job: EnhanceJob | null;
  if (pendingPreview) {
    job = pendingPreview;
    pendingPreview = null;
  } else {
    job = pendingFull;
    pendingFull = null;
  }
  if (job) {
    try {
      runJob(job);
    } catch (err) {
      post({ type: 'error', seq: job.seq, message: err instanceof Error ? err.message : String(err) });
    }
  }
  schedule();
}

function resetQueue() {
  reconCache.clear();
  pendingPreview = null;
  pendingFull = null;
}

ctx.onmessage = (event: MessageEvent<WeldEnhanceRequest>) => {
  const msg = event.data;
  if (msg.type === 'setImage') {
    const full: Plane = { data: msg.data, width: msg.width, height: msg.height };
    image = {
      imageId: msg.imageId,
      full: msg.previewOnly ? null : full,
      valueRange: msg.valueRange,
      preview: msg.previewOnly ? makePreviewPlane(full) : null,
    };
    resetQueue();
    return;
  }
  if (msg.type === 'clear') {
    image = null;
    resetQueue();
    return;
  }
  if (msg.mode === 'preview') {
    pendingPreview = msg;
    if (pendingFull && pendingFull.seq < msg.seq) pendingFull = null;
  } else {
    pendingFull = msg;
  }
  schedule();
};
