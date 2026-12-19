/**
 * 焊缝 ROI 多尺度金字塔增强 (MUSICA+) Worker：在后台线程运行 weldEnhance.ts，避免大图计算阻塞界面。
 *
 * 主线程会建两个实例：预览专用（previewOnly，只保留降采样缓冲）与全分辨率专用，
 * 这样全分辨率的计算不会堵住拖框/拖滑块时的预览。
 *
 * 两级缓存：
 *   1) pyramidCache —— 缓存去条纹归一化图与三级高斯金字塔，调增益/幂指数/聚焦度/分位数滑块免重算卷积；
 *   2) reconCache   —— 缓存重建图，调底部窗宽/窗位滑块只重跑毫秒级线性映射。
 */
import {
  buildMusicaReconstruction,
  makePreviewPlane,
  renderMusicaDisplay,
  scaleParamsForPreview,
  scaleRoiToPreview,
  type MusicaParams,
  type MusicaPyramid,
  type MusicaReconstruction,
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
const pyramidCache = new Map<string, MusicaPyramid>();
const reconCache = new Map<string, MusicaReconstruction>();
type EnhanceJob = Extract<WeldEnhanceRequest, { type: 'enhance' }>;
let pendingPreview: EnhanceJob | null = null;
let pendingFull: EnhanceJob | null = null;
let scheduled = false;

function paramsKey(p: MusicaParams): string {
  return [
    p.fineGain.toFixed(3),
    p.mediumGain.toFixed(3),
    p.broadRatio.toFixed(3),
    p.coarseKeep.toFixed(3),
    p.noiseCoring.toFixed(3),
    p.nonlinearP.toFixed(3),
    p.destripe.toFixed(3),
    p.centerFocus.toFixed(3),
    p.weldFocus.toFixed(3),
    p.lowPct.toFixed(2),
    p.highPct.toFixed(2),
    p.excludeBg ? 1 : 0,
    p.fixDetectorBorder ? 1 : 0,
  ].join(',');
}

function roiKey(mode: string, p: MusicaParams, roi: RoiRect | null): string {
  const r = roi ? `${roi.x},${roi.y},${roi.w},${roi.h}` : 'auto';
  return `${mode}:${paramsKey(p)}:${r}`;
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
  let params = job.params;
  if (job.mode === 'preview') {
    if (!image.preview && image.full) image.preview = makePreviewPlane(image.full);
    if (!image.preview) throw new Error('预览缓冲未就绪');
    plane = image.preview.plane;
    if (image.preview.scale < 0.99) {
      roi = job.roi ? scaleRoiToPreview(job.roi, image.preview.scale) : null;
      params = scaleParamsForPreview(job.params, image.preview.scale);
    }
  }

  if (!plane) throw new Error('全分辨率数据未就绪');

  const key = roiKey(job.mode, params, roi);
  let recon = reconCache.get(key);
  if (!recon) {
    const cachedPyramid = pyramidCache.get(job.mode) ?? null;
    recon = buildMusicaReconstruction(plane, roi, image.valueRange, params, cachedPyramid);
    pyramidCache.set(job.mode, recon.pyramid);
    // 只保留每种分辨率最近的一个重建结果，控制内存
    for (const k of reconCache.keys()) {
      if (k.startsWith(`${job.mode}:`)) reconCache.delete(k);
    }
    reconCache.set(key, recon);
  }

  const { display, wl, ww } = renderMusicaDisplay(recon, params, job.wlOffsetPct, job.wwScale);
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
  pyramidCache.clear();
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
