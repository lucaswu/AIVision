import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import {
  Row,
  Col,
  Card,
  List,
  Typography,
  Space,
  Tag,
  Button,
  message,
  Layout,
  Breadcrumb,
  Empty,
  Select,
  Form,
  Checkbox,
  Divider,
  Progress,
  Tooltip,
  Pagination,
  Slider,
  Modal,
  InputNumber,
  Input,
  Collapse,
  Popconfirm,
  Alert,
  Switch,
  Segmented,
} from "antd";
import {
  ArrowLeftOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  FileImageOutlined,
  SaveOutlined,
  DoubleRightOutlined,
  LeftOutlined,
  RightOutlined,
  ZoomInOutlined,
  ZoomOutOutlined,
  BorderOutlined,
  BgColorsOutlined,
  RotateLeftOutlined,
  RotateRightOutlined,
  ExpandOutlined,
  FileTextOutlined,
  QuestionCircleOutlined,
  AimOutlined,
  HighlightOutlined,
  ColumnWidthOutlined,
  InfoCircleOutlined,
  RollbackOutlined,
  SwapOutlined,
  FullscreenOutlined,
  FontSizeOutlined,
  ArrowRightOutlined,
  PlusOutlined,
  LinkOutlined,
  UndoOutlined,
  RedoOutlined,
  VerticalAlignBottomOutlined,
  VerticalAlignTopOutlined,
  DeleteOutlined,
  DownOutlined,
  UpOutlined,
  ReloadOutlined,
  FullscreenExitOutlined,
  RightOutlined as CollapseRightOutlined, // 为了区分普通向右箭头
  ScanOutlined,
  EyeOutlined,
  EyeInvisibleOutlined,
  ExclamationCircleOutlined,
} from "@ant-design/icons";
import { useRequest, useDebounceFn } from "ahooks";
import { reportAPI, defectTypeAPI, getUserId, defectRecordAPI, weldJointAPI, ocrAPI, snrAPI, doubleWireAPI, type OcrRecognizeResult, type RegionSnrResult, type DoubleWireResult } from "../../../utils/api";
import { fileThumbnailPath } from "../../../utils/constans";

// 移除本地 Mock defectRecordAPI
// const defectRecordAPI = { ... };
import { TaskFile, Report, DefectType, DefectRecord } from "../../../utils/data";
import GeometricMeasureTool from '../tool/GeometricMeasureTool';
import { useWindowLevelTool,preprocessToGrayCache } from '../tool/WindowLevelTool';
import WindowEnhancePanel from '../tool/WindowEnhancePanel';
import { registerImageSource } from "../../../utils/highBitImage";
import Ruler from '../tool/Ruler';
import DefectMarking, { DrawingType } from '../tool/DefectMarking';
import PositionAndSizeTool, { PositionSizeType } from '../tool/PositionAndSizeTool';
import DoubleWireVisualizationModal from "./DoubleWireVisualizationModal";
import {
  hydrateDefectRecords,
  parseDefectOrigin,
  parseWeldLocationShapes,
} from "./imageEditorDefectHydration";
import {
  calculateStandardDefectSize,
  getAutoGrade,
  getUncalibratedPointsHint,
  resolveGradeAfterLabelChange,
  isAutoCalculatedSize,
  isLegacyAreaSize,
  type StandardSizingGeometry,
} from "./defectStandardSizing";
import {
  buildInitialFilmInfo,
  buildInitialImageTransform,
  buildInitialWeldJoints,
  createWeldJointId,
  createEmptyHistorySnapshot,
  createIdleEllipseToolState,
  createIdleVerticalToolState,
  type FilmInfoFormValues,
  type WeldJointDraft,
} from "./imageEditorFileState";
import {
  IDENTITY_ORIENTATION,
  type Orientation,
  applyOrientationToPoint,
  flipOrientationH,
  flipOrientationV,
  orientationFromCorrection,
  orientedSize,
  rotateOrientation,
  unapplyOrientationFromPoint,
} from "./orientation";
import {
  buildViewEllipseClockPoints,
  getManualEllipseClockLocalAngle,
  getScreenBasisInSvg,
} from "./ellipseClock";
import {
  buildReviewFilePayload,
  persistDefectRecords,
  persistWeldJoints,
  saveReviewSession,
  syncFilmInfoToTaskFile,
  syncWeldJointsToTaskFile,
} from "./imageEditorPersistence";
import {
  isSameHistorySnapshot,
  pushHistorySnapshot,
  removeDefectAtIndex,
  stepHistoryBackward,
  stepHistoryForward,
} from "./imageEditorHistory";
import {
  clampBottomReviewPanelHeight,
  countDefectsByWeldJoint,
  DEFAULT_REVIEW_PANEL_HEIGHT,
  getDefaultWeldFilter,
  matchesWeldFilter,
  resolveNewDefectWeldJointId,
  resolveWeldFilterAfterJointsChange,
  WELD_FILTER_ALL,
  WELD_FILTER_UNASSIGNED,
  type WeldJointFilter,
} from "./imageEditorWeldFilter";

const { Content, Sider } = Layout;
const { Title, Text, Link } = Typography;
const { Option } = Select;

// --- 1. 缺陷类型默认数据 (后端加载失败时的备用) ---
const DEFAULT_DEFECT_TYPES = [
  { Code: 'crack', Name: '裂纹(A)', Color: '#ff4d4f', SortOrder: 1, Enabled: true },
  { Code: 'lack_fusion', Name: '未熔合(B)', Color: '#eb2f96', SortOrder: 2, Enabled: true },
  { Code: 'incomplete_penetration', Name: '未焊透(C)', Color: '#a0522d', SortOrder: 3, Enabled: true },
  { Code: 'linear_defect', Name: '条形缺陷(D)', Color: '#faad14', SortOrder: 4, Enabled: true },
  { Code: 'round_defect', Name: '圆形缺陷(E)', Color: '#722ed1', SortOrder: 5, Enabled: true },
  { Code: 'undercut', Name: '咬边(F)', Color: '#13c2c2', SortOrder: 6, Enabled: true },
  { Code: 'concave', Name: '内凹(G)', Color: '#1890ff', SortOrder: 7, Enabled: true },
  { Code: 'other', Name: '其他(H)', Color: '#52c41a', SortOrder: 8, Enabled: true },
];

interface ImageEditorViewerProps {
  file: TaskFile | null;
  taskId: string;
  projectId: string;
  projectName?: string;
  onBack?: () => void;
  onPreview?: () => void;
  projectSidebarCollapsed?: boolean;
  onProjectSidebarCollapseChange?: (collapsed: boolean) => void;
  initialReviewPanelCollapsed?: boolean;
  onToggleFullScreen?: () => void;
  sharedBlobCacheRef?: React.MutableRefObject<Map<string, File>>;
  onFileSaved?: () => void;
  onSelectFile?: (file: TaskFile) => void;
}

type FilmInfoOcrField =
  | 'specification'
  | 'inspectionDate'
  | 'weldId'
  | 'filmNumber'
  | 'sensitivity';

type FilmInfoRegionField = FilmInfoOcrField;

const NORMALIZED_SNR_POINT_COUNT = 6;
const NORMALIZED_SNR_REGION_WIDTH = 20;
const NORMALIZED_SNR_REGION_HEIGHT = 55;
const DOUBLE_WIRE_RESOLUTION_EXPAND = 60;
const DOUBLE_WIRE_RESOLUTION_BAND_WIDTH = 21;
const DOUBLE_WIRE_RESOLUTION_STRIP_WIDTH = DOUBLE_WIRE_RESOLUTION_EXPAND * 2;
const DOUBLE_WIRE_RESOLUTION_STRIP_HALF_WIDTH = DOUBLE_WIRE_RESOLUTION_EXPAND;
const DOUBLE_WIRE_RESOLUTION_TABLE: Record<number, { resolutionLpMm: number; resolvingPowerMm: number }> = {
  5: { resolutionLpMm: 1.56, resolvingPowerMm: 0.32 },
  6: { resolutionLpMm: 2.00, resolvingPowerMm: 0.25 },
  7: { resolutionLpMm: 2.50, resolvingPowerMm: 0.20 },
  8: { resolutionLpMm: 3.125, resolvingPowerMm: 0.16 },
  9: { resolutionLpMm: 3.85, resolvingPowerMm: 0.13 },
  10: { resolutionLpMm: 5.00, resolvingPowerMm: 0.10 },
  11: { resolutionLpMm: 6.25, resolvingPowerMm: 0.08 },
  12: { resolutionLpMm: 7.94, resolvingPowerMm: 0.063 },
  13: { resolutionLpMm: 10.00, resolvingPowerMm: 0.05 },
};

interface NormalizedSnrPoint {
  x: number;
  y: number;
}

interface ImageLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

interface DoubleWireVisualizationState {
  stripDataUrl: string;
  result: DoubleWireResult;
  fileName: string;
  expand: number;
  bandWidth: number;
  stripWidth: number;
  stripHeight: number;
}

// 扩展保存的图形接口，增加 label, color 以及新的业务字段
interface DefectBase {
  label: string;
  color: string;
  // 新增业务字段
  position?: string; // 缺陷位置
  size?: string;     // 缺陷尺寸
  quality?: string;  // 质量等级
  remark?: string;   // 备注
  weldJointId?: string; // 所属焊口ID（关联 weldJoints 列表中某一项的 id）
  showLabel?: boolean; // 是否显示缺陷名称（默认 true）
  showRegion?: boolean; // 是否显示缺陷区域（默认 true）
  _positionMode?: 'auto' | 'manual';
  _positionLinear?: string;
  _positionClock?: string;
}

interface SavedRect extends DefectBase { x: number; y: number; w: number; h: number; }
interface SavedCircle extends DefectBase { x: number; y: number; r: number; }
interface SavedPolygon extends DefectBase { points: { x: number, y: number }[]; }

// --- 焊缝位置矩形（来自 location_0.pt B路径，直接使用模型 bbox）---
interface WeldLocationRect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  keypoints: { x: number; y: number }[];
}

type IqiPoint = [number, number];

interface IqiVisualizationTextItem {
  text: string;
  score?: number;
  box_image_xy: IqiPoint[];
}

interface IqiVisualizationLine {
  index: number;
  score?: number;
  image_xy: [IqiPoint, IqiPoint];
}

interface IqiVisualizationData {
  roi_polygon_xy: IqiPoint[];
  plate_text_items_selected: IqiVisualizationTextItem[];
  wire_lines: IqiVisualizationLine[];
}

interface FilmDensityRegion {
  x: number;
  y: number;
  w: number;
  h: number;
  bbox?: [number, number, number, number];
  center_x?: number;
  center_y?: number;
  label?: string;
  source?: string;
}

// --- 椭圆工具相关接口 ---
interface EllipseShape {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  rotation: number;
}

interface EllipseDragState {
  active: boolean;
  type: 'move' | 'rotate' | 'resize-t' | 'resize-b' | 'resize-l' | 'resize-r' | null;
  startMouse: { x: number, y: number };
  startShape: EllipseShape;
  startRotationAngle?: number;
}

interface EllipseToolState {
  mode: 'idle' | 'placing' | 'editing';
  shape: EllipseShape | null;
  drag: EllipseDragState;
  isVisible: boolean;
}

// 垂直成像状态（复用 EllipseShape，但 ry 固定很小，rotation 固定为 0）
interface VerticalDragState {
  active: boolean;
  type: 'move' | 'resize-l' | 'resize-r' | null;  // 只允许左右拉伸
  startMouse: { x: number, y: number };
  startShape: EllipseShape;
}

interface VerticalToolState {
  mode: 'idle' | 'placing' | 'editing';
  shape: EllipseShape | null;  // cx, cy, rx, ry=15(固定), rotation=0(固定)
  drag: VerticalDragState;
  isVisible: boolean;
}

// --- 撤销/重做历史记录接口 ---
interface HistorySnapshot {
  rects: SavedRect[];
  polygons: SavedPolygon[];
  circles: SavedCircle[];
  pixelRatio: number; // 记录当时的标定定标比例
}

// --- 数学工具函数 ---
const HANDLE_SIZE = 8;
const ROTATE_HANDLE_OFFSET = 30;

function createEmptyIqiVisualization(): IqiVisualizationData {
  return {
    roi_polygon_xy: [],
    plate_text_items_selected: [],
    wire_lines: [],
  };
}

function toFiniteNumber(value: unknown): number | null {
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function parseIqiPoint(value: unknown): IqiPoint | null {
  if (!Array.isArray(value) || value.length < 2) return null;
  const x = toFiniteNumber(value[0]);
  const y = toFiniteNumber(value[1]);
  if (x === null || y === null) return null;
  return [x, y];
}

function parseIqiPointList(value: unknown): IqiPoint[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(parseIqiPoint)
    .filter((point): point is IqiPoint => point !== null);
}

function parseIqiVisualization(visionResult?: string | null): IqiVisualizationData {
  const empty = createEmptyIqiVisualization();
  if (!visionResult) return empty;

  try {
    const parsed = JSON.parse(visionResult);
    const ocr = parsed?.ocr ?? {};
    const visualization = ocr?.visualization ?? {};

    const roiPolygon = parseIqiPointList(visualization?.roi_polygon_xy);

    const textItems = Array.isArray(visualization?.plate_text_items_selected)
      ? visualization.plate_text_items_selected
          .map((item: any): IqiVisualizationTextItem | null => {
            const box = parseIqiPointList(item?.box_image_xy);
            const text = typeof item?.text === 'string' ? item.text : '';
            const score = toFiniteNumber(item?.score) ?? undefined;
            if (box.length === 0 && !text) return null;
            return {
              text,
              score,
              box_image_xy: box,
            };
          })
          .filter((item: IqiVisualizationTextItem | null): item is IqiVisualizationTextItem => item !== null)
      : [];

    const wireSource = Array.isArray(visualization?.wire_lines)
      ? visualization.wire_lines
      : Array.isArray(ocr?.wire?.lines)
        ? ocr.wire.lines
        : [];

    const wireLines = wireSource
      .map((line: any, index: number): IqiVisualizationLine | null => {
        const points = parseIqiPointList(line?.image_xy);
        if (points.length < 2) return null;
        return {
          index: Number.isFinite(Number(line?.index)) ? Number(line.index) : index,
          score: toFiniteNumber(line?.score) ?? undefined,
          image_xy: [points[0], points[1]],
        };
      })
      .filter((line: IqiVisualizationLine | null): line is IqiVisualizationLine => line !== null);

    return {
      roi_polygon_xy: roiPolygon,
      plate_text_items_selected: textItems,
      wire_lines: wireLines,
    };
  } catch {
    return empty;
  }
}

function parseFilmDensityRegions(visionResult?: string | null): FilmDensityRegion[] {
  if (!visionResult) return [];

  try {
    const parsed = JSON.parse(visionResult);
    const rawRegions = Array.isArray(parsed?.metadata?.grayscale_density_regions)
      ? parsed.metadata.grayscale_density_regions
      : Array.isArray(parsed?.grayscale_density_regions)
        ? parsed.grayscale_density_regions
        : [];

    return rawRegions
      .map((region: any): FilmDensityRegion | null => {
        let x = toFiniteNumber(region?.x);
        let y = toFiniteNumber(region?.y);
        let w = toFiniteNumber(region?.w);
        let h = toFiniteNumber(region?.h);

        const bboxValues = Array.isArray(region?.bbox) && region.bbox.length >= 4
          ? region.bbox.slice(0, 4).map(toFiniteNumber)
          : null;
        const bbox = bboxValues && bboxValues.every((value: number | null) => value !== null)
          ? bboxValues as [number, number, number, number]
          : null;

        if ((x === null || y === null || w === null || h === null) && bbox) {
          const [x1, y1, x2, y2] = bbox;
          x = x1;
          y = y1;
          w = x2 - x1;
          h = y2 - y1;
        }

        if (x === null || y === null || w === null || h === null || w <= 0 || h <= 0) {
          return null;
        }

        return {
          x,
          y,
          w,
          h,
          bbox: bbox ?? [x, y, x + w, y + h],
          center_x: toFiniteNumber(region?.center_x) ?? undefined,
          center_y: toFiniteNumber(region?.center_y) ?? undefined,
          label: typeof region?.label === 'string' ? region.label : undefined,
          source: typeof region?.source === 'string' ? region.source : undefined,
        };
      })
      .filter((region: FilmDensityRegion | null): region is FilmDensityRegion => region !== null);
  } catch {
    return [];
  }
}

function rotateVector(dx: number, dy: number, angle: number) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return { x: dx * cos - dy * sin, y: dx * sin + dy * cos };
}

function getRotatedPoint(lx: number, ly: number, shape: EllipseShape) {
  const cos = Math.cos(shape.rotation);
  const sin = Math.sin(shape.rotation);
  return { x: shape.cx + (lx * cos - ly * sin), y: shape.cy + (lx * sin + ly * cos) };
}

function hitTestRect(x: number, y: number, cx: number, cy: number) {
  return x >= cx - HANDLE_SIZE && x <= cx + HANDLE_SIZE &&
    y >= cy - HANDLE_SIZE && y <= cy + HANDLE_SIZE;
}

function hitTestEllipse(x: number, y: number, shape: EllipseShape) {
  const dx = x - shape.cx;
  const dy = y - shape.cy;
  const cos = Math.cos(-shape.rotation);
  const sin = Math.sin(-shape.rotation);
  const lx = dx * cos - dy * sin;
  const ly = dx * sin + dy * cos;
  return (lx * lx) / (shape.rx * shape.rx) + (ly * ly) / (shape.ry * shape.ry) <= 1;
}

const REGION_SNR_ERROR_MESSAGES: Record<number, string> = {
  4001: '输入区域面积不满足要求，请缩小框选范围后重试',
  4002: '区域灰度标准差为 0，无法计算归一化信噪比，请重新框选',
};

function getRegionSelectionPrompt(_field: FilmInfoRegionField) {
  return '请在图像上框选要识别的区域';
}

function formatNormalizedSnrValue(value: number) {
  const normalized = value.toFixed(4);
  return normalized.replace(/\.?0+$/, '');
}

function formatDoubleWireResolutionNumber(value: number) {
  return value.toFixed(3).replace(/\.?0+$/, '');
}

function formatDoubleWireResolutionValue(info: { resolutionLpMm: number }) {
  return `${formatDoubleWireResolutionNumber(info.resolutionLpMm)} lp/mm`;
}

function parseDoubleWireResolutionLpMm(value: unknown) {
  if (typeof value !== 'string') return null;
  const match = value.match(/[-+]?\d+(?:\.\d+)?/);
  if (!match) return null;
  const parsed = Number(match[0]);
  return Number.isFinite(parsed) ? parsed : null;
}

function getResolvingPowerUmByResolutionValue(value: unknown) {
  const resolutionLpMm = parseDoubleWireResolutionLpMm(value);
  if (resolutionLpMm === null) return null;

  const tableInfo = Object.values(DOUBLE_WIRE_RESOLUTION_TABLE).find(
    info => Math.abs(info.resolutionLpMm - resolutionLpMm) < 1e-6
  );
  if (!tableInfo || !Number.isFinite(tableInfo.resolvingPowerMm) || tableInfo.resolvingPowerMm <= 0) {
    return null;
  }

  return tableInfo.resolvingPowerMm * 1000;
}

function getRegionSnrErrorMessage(result: RegionSnrResult) {
  const mapped = REGION_SNR_ERROR_MESSAGES[result.result_code];
  if (mapped && result.message && result.message !== '未知错误') {
    return `${mapped}：${result.message}`;
  }
  if (mapped) {
    return mapped;
  }
  return result.message || '区域归一化信噪比计算失败';
}

function getDoubleWireResolutionErrorMessage(result: DoubleWireResult) {
  if (result.result_code === 0) {
    const linePair = getResolvedDoubleWireLinePair(result);
    if (linePair !== null && !DOUBLE_WIRE_RESOLUTION_TABLE[linePair]) {
      return `未配置线对号 D${linePair} 对应的分辨率，请确认查表范围`;
    }
    return '未检出可分辨的双丝组，请重新选择';
  }
  return result.message || '双丝分辨率计算失败';
}

function getResolvedDoubleWireLinePair(result: DoubleWireResult) {
  const payload = result.result;
  if (!payload || !Array.isArray(payload.pairs) || payload.pairs.length === 0) {
    return null;
  }

  const unresolvedGroup = payload.first_unresolved_group;
  if (typeof unresolvedGroup === 'number') {
    return unresolvedGroup > 1 ? unresolvedGroup - 1 : null;
  }

  return payload.num_pairs || payload.pairs.length;
}

function getDoubleWireResolutionInfo(result: DoubleWireResult) {
  const linePair = getResolvedDoubleWireLinePair(result);
  if (linePair === null) {
    return null;
  }
  return DOUBLE_WIRE_RESOLUTION_TABLE[linePair] ?? null;
}

/**
 * 将矫正后坐标点反变换回原图坐标系（CSS 变换作用前的坐标系）。
 * AI 检测结果的 bbox 存储在矫正后坐标系中，需要逆变换使 CSS transform 能正确对齐。
 * @param px - 矫正后图像中的 x 坐标（像素）
 * @param py - 矫正后图像中的 y 坐标（像素）
 * @param corrW - 矫正后图像的宽度（像素）
 * @param corrH - 矫正后图像的高度（像素）
 * @param rotationDeg - 矫正旋转角度（0/90/180/270/-90）
 * @param flipH - 水平翻转系数（1 不翻转, -1 翻转）
 */
function inverseTransformPoint(
  px: number, py: number,
  corrW: number, corrH: number,
  rotationDeg: number, flipH: number
): { x: number; y: number } {
  // 归一化旋转角度到 0/90/180/270
  const r = ((rotationDeg % 360) + 360) % 360;
  // 正向变换顺序：先旋转，再水平翻转
  // 逆变换必须反序：先撤销翻转，再撤销旋转
  if (flipH === -1) {
    px = corrW - px;
  }
  let x: number, y: number;
  if (r === 0) { x = px; y = py; }
  else if (r === 90) { x = py; y = corrW - px; }
  else if (r === 180) { x = corrW - px; y = corrH - py; }
  else /* 270 */ { x = corrH - py; y = px; }
  return { x, y };
}

/**
 * 将原图坐标点正向变换到矫正后坐标系（inverseTransformPoint 的逆操作）。
 * 用于将用户手动标注的坐标（在原图坐标系中）转换为与 AI 检测结果相同的存储坐标系。
 * @param px - 原图中的 x 坐标（像素）
 * @param py - 原图中的 y 坐标（像素）
 * @param rawW - 原图宽度（像素）
 * @param rawH - 原图高度（像素）
 * @param rotationDeg - 矫正旋转角度（0/90/180/270）
 * @param flipH - 水平翻转系数（1 不翻转, -1 翻转）
 */
function forwardTransformPoint(
  px: number, py: number,
  rawW: number, rawH: number,
  rotationDeg: number, flipH: number
): { x: number; y: number } {
  const r = ((rotationDeg % 360) + 360) % 360;
  // 正向变换顺序：先旋转，再水平翻转（与 inverseTransformPoint 逆序一致）
  let x: number, y: number;
  if (r === 0) { x = px; y = py; }
  else if (r === 90) { x = rawH - py; y = px; }
  else if (r === 180) { x = rawW - px; y = rawH - py; }
  else /* 270 */ { x = py; y = rawW - px; }
  // 矫正后图像的宽度（旋转 90/270° 后宽高互换）
  const corrW = (r === 90 || r === 270) ? rawH : rawW;
  if (flipH === -1) { x = corrW - x; }
  return { x, y };
}

/**
 * 根据缺陷框X轴范围和原点位置，生成位置描述字符串。
 * 格式: +->左边距离~右边距离{px|mm}
 * 左右距离 = 边到原点的像素差，向右为正，向左为负。
 * 若 pixelRatio > 0，则乘以 pixelRatio 并以 mm 为单位；否则以 px 为单位。
 * @param minX   缺陷框最小 X 像素坐标（矫正后坐标系）
 * @param maxX   缺陷框最大 X 像素坐标（矫正后坐标系）
 * @param originX 0点的 X 像素坐标（矫正后坐标系）
 * @param pixelRatio 物理标定比例（mm/px），未标定时传 0
 * @param originLabel 0点来源标签：十字准心传 '+'，边缘标记传识别到的字母/数字（如 'C'、'1'）
 */
function formatDefectPosition(minX: number, maxX: number, originX: number, pixelRatio: number, originLabel = '+'): string {
  const rawLeft = minX - originX;
  const rawRight = maxX - originX;
  const calibrated = pixelRatio > 0;
  if (calibrated) {
    const leftMm = (rawLeft * pixelRatio).toFixed(2);
    const rightMm = (rawRight * pixelRatio).toFixed(2);
    return `${originLabel}->${leftMm}~${rightMm}mm`;
  } else {
    const leftPx = Math.round(rawLeft);
    const rightPx = Math.round(rawRight);
    return `${originLabel}->${leftPx}~${rightPx}px`;
  }
}

/**
 * 判断位置字符串是否为自动计算格式，用于决定是否覆盖重算。
 * 匹配："+->10~20mm"、"+->10~20mm 2'-3'"（含时钟）、"2'-3'"（纯时钟）
 */
function isAutoPosition(pos: string): boolean {
  return /^[^~\s]+->.+~/.test(pos) || /^\d+'-\d+'$/.test(pos);
}

function extractClockPosition(pos?: string): string {
  if (!pos) return '';
  const matches = pos.match(/\d+'-\d+'/g);
  return matches && matches.length > 0 ? matches[matches.length - 1] : '';
}

function extractLinearPosition(pos?: string): string {
  if (!pos) return '';
  const clock = extractClockPosition(pos);
  const withoutClock = clock ? pos.replace(/\d+'-\d+'/g, ' ') : pos;
  const normalized = withoutClock.replace(/\s+/g, ' ').trim();
  return normalized;
}

function parseStoredPosition(pos?: string): {
  position: string;
  linear: string;
  clock: string;
  mode: 'auto' | 'manual';
} {
  const normalized = (pos || '').trim();
  if (!normalized) {
    return { position: '', linear: '', clock: '', mode: 'auto' };
  }
  const linear = extractLinearPosition(normalized);
  const clock = extractClockPosition(normalized);
  const rebuilt = [linear, clock].filter(Boolean).join(' ').trim();
  const linearLooksAuto = !linear || /^[^~\s]+->.+~.+(?:mm|px)$/.test(linear);
  const withoutLinear = linear ? normalized.replace(linear, ' ') : normalized;
  const residue = withoutLinear
    .replace(/\d+'-\d+'/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const mode = linearLooksAuto && residue === '' ? 'auto' : 'manual';
  return {
    position: rebuilt || normalized,
    linear,
    clock,
    mode,
  };
}

function buildDefectPosition(linear: string, clock: string): string {
  return [linear.trim(), clock.trim()].filter(Boolean).join(' ').trim();
}

/**
 * 根据缺陷中心点和椭圆参数，计算缺陷在时钟位置系统中所处的区间。
 * 时钟定义：12'在顶部（-π/2），顺时针方向，共12个等分区间。
 * 通过将椭圆归一化到单位圆求参数角，避免长短轴不等带来的偏差。
 * @returns 如 "2'-3'" 的字符串，无法计算时返回空字符串
 */
function getClockPositionLabel(
  ax: number, ay: number,
  cx: number, cy: number,
  rx: number, ry: number
): string {
  if (rx <= 0 || ry <= 0) return '';
  const CLOCK_LABELS = ["12'", "1'", "2'", "3'", "4'", "5'", "6'", "7'", "8'", "9'", "10'", "11'"];
  // 归一化到单位圆后求参数角 φ（椭圆参数方程 x=cx+rx·cosφ, y=cy+ry·sinφ）
  const phi = Math.atan2((ay - cy) / ry, (ax - cx) / rx);
  // 12' 位于 φ=-π/2，平移使 12' 对应 0，顺时针增大
  const shifted = ((phi + Math.PI / 2) + 2 * Math.PI) % (2 * Math.PI);
  // 12 等分，每扇区 2π/12
  const sectorIdx = Math.floor(shifted / (2 * Math.PI / 12)) % 12;
  const nextIdx = (sectorIdx + 1) % 12;
  return `${CLOCK_LABELS[sectorIdx]}-${CLOCK_LABELS[nextIdx]}`;
}

/**
 * 从 WeldLocationRect 列表中找到离给定点最近的椭圆，返回其 cx/cy/rx/ry。
 */
function getNearestEllipseParams(
  shapes: WeldLocationRect[],
  ax: number, ay: number
): { cx: number; cy: number; rx: number; ry: number } | null {
  if (shapes.length === 0) return null;
  let bestShape = shapes[0];
  if (shapes.length > 1) {
    let minDist = Infinity;
    for (const s of shapes) {
      const kps = s.keypoints;
      const ecx = kps.length >= 2
        ? (Math.max(...kps.map(k => k.x)) + Math.min(...kps.map(k => k.x))) / 2
        : (s.x1 + s.x2) / 2;
      const ecy = kps.length >= 2
        ? (Math.max(...kps.map(k => k.y)) + Math.min(...kps.map(k => k.y))) / 2
        : (s.y1 + s.y2) / 2;
      const d = Math.hypot(ax - ecx, ay - ecy);
      if (d < minDist) { minDist = d; bestShape = s; }
    }
  }
  const kps = bestShape.keypoints;
  if (kps.length >= 2) {
    const xs = kps.map(k => k.x);
    const ys = kps.map(k => k.y);
    return {
      cx: (Math.max(...xs) + Math.min(...xs)) / 2,
      cy: (Math.max(...ys) + Math.min(...ys)) / 2,
      rx: (Math.max(...xs) - Math.min(...xs)) / 2,
      ry: (Math.max(...ys) - Math.min(...ys)) / 2,
    };
  }
  return {
    cx: (bestShape.x1 + bestShape.x2) / 2,
    cy: (bestShape.y1 + bestShape.y2) / 2,
    rx: (bestShape.x2 - bestShape.x1) / 2,
    ry: (bestShape.y2 - bestShape.y1) / 2,
  };
}

export const ImageEditorViewer: React.FC<ImageEditorViewerProps> = ({
  file: selectedFile,
  taskId,
  projectId,
  projectName,
  onBack,
  onPreview,
  projectSidebarCollapsed = false,
  onProjectSidebarCollapseChange,
  initialReviewPanelCollapsed = false,
  onToggleFullScreen,
  sharedBlobCacheRef,
  onFileSaved,
  onSelectFile,
}) => {
    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  // 底片信息表单
  const [filmInfoForm] = Form.useForm();

  // 记录当前激活的工具
  const [activeTool, setActiveTool] = useState<string>('pan');

  // 记录缺陷标注的具体工具类型
  const [drawingType, setDrawingType] = useState<DrawingType>('rect');

  // 图片变换状态
  const [scale, setScale] = useState(1);
  // 视图方向：D4 规范形（90°倍数旋转 + 水平翻转），垂直翻转已归一为"水平翻转+180°"
  const [viewOrientation, setViewOrientation] = useState<Orientation>(IDENTITY_ORIENTATION);
  const rotation: number = viewOrientation.rotation;
  const flipH: number = viewOrientation.flip ? -1 : 1;
  const flipV: number = 1;
  // 图片平移位置
  const [position, setPosition] = useState({ x: 0, y: 0 });

  // 平移交互状态
  const [isSpacePressed, setIsSpacePressed] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const [panStart, setPanStart] = useState({ x: 0, y: 0 });

  // 平移期间绑定全局监听，确保快速拖动或光标滑出图片边缘时仍跟手且松开必结束
  useEffect(() => {
    if (!isPanning) return;
    const handleWindowMouseMove = (e: MouseEvent) => {
      setPosition({
        x: e.clientX - panStart.x,
        y: e.clientY - panStart.y,
      });
    };
    const stopPan = () => setIsPanning(false);
    window.addEventListener('mousemove', handleWindowMouseMove);
    window.addEventListener('mouseup', stopPan);
    window.addEventListener('blur', stopPan);
    return () => {
      window.removeEventListener('mousemove', handleWindowMouseMove);
      window.removeEventListener('mouseup', stopPan);
      window.removeEventListener('blur', stopPan);
    };
  }, [isPanning, panStart.x, panStart.y]);

  // 标尺相关状态
  const imageWrapperRef = useRef<HTMLDivElement>(null);
  const [imgSize, setImgSize] = useState({ w: 0, h: 0 });
  const [originalSize, setOriginalSize] = useState({ w: 0, h: 0 }); // 原始尺寸
  const [mousePos, setMousePos] = useState({ x: 0, y: 0 });       // 鼠标坐标
  const [imageOffset, setImageOffset] = useState({ x: 0, y: 0 });
  const [containerSize, setContainerSize] = useState({ w: 0, h: 0 });
  const [canvasContainer, setCanvasContainer] = useState<HTMLDivElement | null>(null);

  // --- Full Screen Ref ---
  const editorContainerRef = useRef<HTMLDivElement>(null);
  const viewerAreaRef = useRef<HTMLDivElement>(null);
  const [isFullScreen, setIsFullScreen] = useState(false);

  // --- 底部审核面板高度调节 ---
  const [reviewPanelHeight, setReviewPanelHeight] = useState<number>(DEFAULT_REVIEW_PANEL_HEIGHT);
  const [isResizingReviewPanel, setIsResizingReviewPanel] = useState(false);
  const reviewPanelResizeRef = useRef({
    active: false,
    pointerId: -1,
    startY: 0,
    startHeight: DEFAULT_REVIEW_PANEL_HEIGHT,
  });

  useEffect(() => {
    const syncBottomPanelHeight = () => {
      const containerHeight = editorContainerRef.current?.getBoundingClientRect().height || 0;
      if (containerHeight > 0) {
        setReviewPanelHeight(prev => clampBottomReviewPanelHeight(prev, containerHeight));
      }
    };

    const handleFullScreenChange = () => {
      setIsFullScreen(!!document.fullscreenElement);
      window.requestAnimationFrame(syncBottomPanelHeight);
    };

    document.addEventListener('fullscreenchange', handleFullScreenChange);
    window.addEventListener('resize', syncBottomPanelHeight);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullScreenChange);
      window.removeEventListener('resize', syncBottomPanelHeight);
    };
  }, []);

  const toggleFullScreen = () => {
    if (onToggleFullScreen) {
      onToggleFullScreen();
      return;
    }
    if (!document.fullscreenElement) {
      editorContainerRef.current?.requestFullscreen().catch(err => {
        message.error(`Error attempting to enable full-screen mode: ${err.message} (${err.name})`);
      });
    } else {
      document.exitFullscreen();
    }
  };

  const handleReviewPanelResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();

    reviewPanelResizeRef.current = {
      active: true,
      pointerId: e.pointerId,
      startY: e.clientY,
      startHeight: reviewPanelHeight,
    };
    setIsResizingReviewPanel(true);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const handleReviewPanelResizePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const resizeState = reviewPanelResizeRef.current;
    if (!resizeState.active || resizeState.pointerId !== e.pointerId) return;

    e.preventDefault();
    const containerHeight = editorContainerRef.current?.getBoundingClientRect().height || 0;
    const rawHeight = resizeState.startHeight + (resizeState.startY - e.clientY);
    setReviewPanelHeight(clampBottomReviewPanelHeight(rawHeight, containerHeight));
  };

  const stopReviewPanelResize = (pointerId: number) => {
    if (reviewPanelResizeRef.current.pointerId !== pointerId) return;
    reviewPanelResizeRef.current.active = false;
    reviewPanelResizeRef.current.pointerId = -1;
    setIsResizingReviewPanel(false);
  };

  const handleReviewPanelResizePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (reviewPanelResizeRef.current.pointerId !== e.pointerId) return;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    stopReviewPanelResize(e.pointerId);
  };

  const handleReviewPanelResizePointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    stopReviewPanelResize(e.pointerId);
  };

  const handleReviewPanelResizeLostCapture = (e: React.PointerEvent<HTMLDivElement>) => {
    stopReviewPanelResize(e.pointerId);
  };

  //  坐标原点状态管理
  const [originPoint, setOriginPoint] = useState<{ x: number, y: number } | null>(null);
  const [isSettingOrigin, setIsSettingOrigin] = useState(false);
  const [tempOrigin, setTempOrigin] = useState<{ x: number, y: number } | null>(null);

  // 标定相关状态
  const [pixelRatio, setPixelRatio] = useState<number>(0);
  const [isCalibrating, setIsCalibrating] = useState(false);
  const [calibrateLine, setCalibrateLine] = useState<{ x1: number, y1: number, x2: number, y2: number } | null>(null);
  const [calibrateModalVisible, setCalibrateModalVisible] = useState(false);
  const [measuredPixelDistance, setMeasuredPixelDistance] = useState(0);
  const [actualLength, setActualLength] = useState<number | null>(null);
  // 测量距离前的尺寸定标确认弹窗
  const [calibratePromptModalVisible, setCalibratePromptModalVisible] = useState(false);
  const [recalibratePromptModalVisible, setRecalibratePromptModalVisible] = useState(false);
  const [saveCalibratePromptVisible, setSaveCalibratePromptVisible] = useState(false);
  const [measureAfterCalibrate, setMeasureAfterCalibrate] = useState(false);

  // --- 缺陷绘制相关状态 ---

  // 通用绘制状态
  const [isDrawingDefect, setIsDrawingDefect] = useState(false);
  const [defectStartPoint, setDefectStartPoint] = useState<{ x: number, y: number } | null>(null);

  // 1. 矩形相关
  const [currentDefectRect, setCurrentDefectRect] = useState<{ x: number, y: number, w: number, h: number } | null>(null);
  const [defectRects, setDefectRects] = useState<SavedRect[]>([]);

  // 2. 多边形相关
  const [currentPolygonPoints, setCurrentPolygonPoints] = useState<{ x: number, y: number }[]>([]);
  const [defectPolygons, setDefectPolygons] = useState<SavedPolygon[]>([]);
  const [cursorInImage, setCursorInImage] = useState<{ x: number, y: number } | null>(null);

  // 3. 圆形相关
  const [currentDefectCircle, setCurrentDefectCircle] = useState<{ x: number, y: number, r: number } | null>(null);
  const [defectCircles, setDefectCircles] = useState<SavedCircle[]>([]);

  // --- 2. 新增：缺陷类型选择弹窗状态 ---
  const [labelModalVisible, setLabelModalVisible] = useState(false);
  const [selectedLabelCode, setSelectedLabelCode] = useState<string | null>(null);
  const [selectedLabelWeldJointId, setSelectedLabelWeldJointId] = useState<string | undefined>(undefined);

  // --- 画布缺陷信息总开关 ---
  const [showDefectsOnCanvas, setShowDefectsOnCanvas] = useState(true);

  // --- 3. 新增：位置和尺寸工具状态 ---
  const [positionSizeType, setPositionSizeType] = useState<PositionSizeType | null>(null);

  // --- 4. 椭圆工具状态 ---
  const [ellipseState, setEllipseState] = useState<EllipseToolState>({
    ...createIdleEllipseToolState(),
  });

  // --- 5. 垂直成像工具状态 ---
  const [verticalState, setVerticalState] = useState<VerticalToolState>({
    ...createIdleVerticalToolState(),
  });

  // --- 6. 定位标记成像状态（复用设置坐标原点的状态，共享同一个原点数据） ---
  const [isSettingPositioning, setIsSettingPositioning] = useState(false);

  // --- 7. 焊缝位置矩形（来自 location_0.pt B路径检测结果，每张图片加载时解析） ---
  // 每个元素: { x1, y1, x2, y2, keypoints } (像素坐标, 矫正后坐标系)
  const [weldLocationShapes, setWeldLocationShapes] = useState<WeldLocationRect[]>([]);

  // --- 8. 缺陷位置检测2原点（来自 location_1.pt D路径，center_mark 十字架或边缘标记） ---
  const [defectOriginPoint, setDefectOriginPoint] = useState<{ x: number; y: number } | null>(null);
  // 0点来源元信息：positioningType=0 表示十字准心，=1 表示左右数字/字母标记；originText 为标记识别值
  const [defectOriginMeta, setDefectOriginMeta] = useState<{ positioningType: number | null; originText: string | null } | null>(null);

  // --- 9. 是否显示定位坐标（焊缝位置矩形 + 缺陷位置检测2原点） ---
  const [showPositioningCoords, setShowPositioningCoords] = useState(true);

  // --- 10. 位置和尺寸工具本次会话中各工具是否有待保存的变更 ---
  const positionSizeEllipseDirtyRef = useRef(false);
  const positionSizeOriginDirtyRef = useRef(false);

  // 暂存刚画完但未分类的形状数据
  const [pendingShape, setPendingShape] = useState<any>(null);
  const [pendingShapeType, setPendingShapeType] = useState<DrawingType>('rect');

  // --- IQI 可视化结果（来自 VisionResult.ocr.visualization，原始图像坐标系）---
  const [iqiVisualization, setIqiVisualization] = useState<IqiVisualizationData>(() => createEmptyIqiVisualization());
  const [showIqiVisualization, setShowIqiVisualization] = useState(false);

  // --- 底片黑度采样区域（来自 VisionResult.metadata.grayscale_density_regions，矫正后图像坐标系）---
  const [filmDensityRegions, setFilmDensityRegions] = useState<FilmDensityRegion[]>([]);
  const [showFilmDensityRegions, setShowFilmDensityRegions] = useState(false);

  // --- 新增：折叠状态 ---
  const [isReviewPanelCollapsed, setIsReviewPanelCollapsed] = useState(initialReviewPanelCollapsed);
  const [showDefectList, setShowDefectList] = useState(true);
  const [showFilmInfo, setShowFilmInfo] = useState(true); // 底片信息折叠状态

  // --- OCR 框选识别状态 ---
  const [ocrTargetField, setOcrTargetField] = useState<FilmInfoRegionField | null>(null);
  const [ocrLoadingField, setOcrLoadingField] = useState<FilmInfoRegionField | null>(null);
  const [ocrDrawRect, setOcrDrawRect] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [ocrDrawStart, setOcrDrawStart] = useState<{ x: number; y: number } | null>(null);
  // OCR 识别"焊口编号"时，记录当前正在编辑/识别的是焊口列表中的哪一行
  const [ocrTargetWeldJointId, setOcrTargetWeldJointId] = useState<string | null>(null);
  const [ocrLoadingWeldJointId, setOcrLoadingWeldJointId] = useState<string | null>(null);

  // --- 焊口列表（一张底片可以关联多个焊口编号）---
  const [weldJoints, setWeldJoints] = useState<WeldJointDraft[]>([]);
  const originalWeldJointsRef = useRef<WeldJointDraft[]>([]);
  const [selectedWeldFilter, setSelectedWeldFilter] = useState<WeldJointFilter>(WELD_FILTER_ALL);

  const validWeldJointIds = useMemo(
    () => new Set(weldJoints.map(joint => joint.id)),
    [weldJoints]
  );

  const weldDefectCounts = useMemo(
    () => countDefectsByWeldJoint([...defectRects, ...defectPolygons, ...defectCircles], weldJoints),
    [defectRects, defectPolygons, defectCircles, weldJoints]
  );

  // --- 归一化信噪比：6 点手动选择状态 ---
  const [isSelectingNormalizedSnrPoints, setIsSelectingNormalizedSnrPoints] = useState(false);
  const [normalizedSnrPoints, setNormalizedSnrPoints] = useState<NormalizedSnrPoint[]>([]);
  const [isComputingNormalizedSnr, setIsComputingNormalizedSnr] = useState(false);
  const [isSelectingDoubleWireResolutionPoints, setIsSelectingDoubleWireResolutionPoints] = useState(false);
  const [doubleWireResolutionLine, setDoubleWireResolutionLine] = useState<ImageLine | null>(null);
  const [isDrawingDoubleWireResolutionLine, setIsDrawingDoubleWireResolutionLine] = useState(false);
  const [isComputingDoubleWireResolution, setIsComputingDoubleWireResolution] = useState(false);
  const [doubleWireVisualization, setDoubleWireVisualization] = useState<DoubleWireVisualizationState | null>(null);

  // --- 鼠标悬停的高亮缺陷 Key ---
  const [hoveredDefectKey, setHoveredDefectKey] = useState<string | null>(null);

  // --- 左侧栏宽度动态计算 ---
  const reportTitleRef = useRef<HTMLDivElement>(null);
  const [leftSidebarWidth, setLeftSidebarWidth] = useState(280);
  const [isLeftSidebarCollapsed, setIsLeftSidebarCollapsed] = useState(false);

  // --- 标记是否为初始加载（防止自动保存时触发） ---
  const isInitialLoadRef = useRef(true);

  // --- 原始数据引用 (用于不可用的Reset状态判断) ---
  const originalFilmInfoRef = useRef<any>({});
  const originalDefectsRef = useRef<HistorySnapshot>({
    ...createEmptyHistorySnapshot(),
  });

  // --- 历史记录状态 ---
  const [history, setHistory] = useState<HistorySnapshot[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  // 一个引用来避免闭包陷阱（在某些回调中）
  const historyRef = useRef<HistorySnapshot[]>([]);
  const historyIndexRef = useRef(-1);

  const updateHistoryState = (newHistory: HistorySnapshot[], newIndex: number) => {
    setHistory(newHistory);
    setHistoryIndex(newIndex);
    historyRef.current = newHistory;
    historyIndexRef.current = newIndex;
  };

  // --- 统一更新缺陷状态并记录历史 ---
  const updateAllDefects = (
    newRects: SavedRect[],
    newPolys: SavedPolygon[],
    newCircles: SavedCircle[],
    recordHistory: boolean = true,
    newPixelRatio: number = pixelRatio
  ) => {
    // 1. 更新 React 状态 (渲染用)
    setDefectRects(newRects);
    setDefectPolygons(newPolys);
    setDefectCircles(newCircles);
    setPixelRatio(newPixelRatio);

    if (recordHistory) {
      const newSnapshot: HistorySnapshot = {
        rects: JSON.parse(JSON.stringify(newRects)),
        polygons: JSON.parse(JSON.stringify(newPolys)),
        circles: JSON.parse(JSON.stringify(newCircles)),
        pixelRatio: newPixelRatio
      };
      const nextState = pushHistorySnapshot(
        historyRef.current,
        historyIndexRef.current,
        newSnapshot
      );
      updateHistoryState(nextState.history, nextState.index);
    }
  };

  const buildLiveWeldShapesFromShape = (shape: EllipseShape): WeldLocationRect[] => {
    if (!selectedFile) return [];
    const corrRotation = selectedFile.CorrectionRotation ?? 0;
    const corrFlipH = selectedFile.CorrectionFlip ? -1 : 1;
    const rawW = rawImageWidth > 0 ? rawImageWidth : originalSize.w;
    const rawH = rawImageHeight > 0 ? rawImageHeight : originalSize.h;
    const wR = (rawW > 0 && imgSize.w > 0) ? rawW / imgSize.w : 1;
    const hR = (rawH > 0 && imgSize.h > 0) ? rawH / imgSize.h : 1;
    const cosR = Math.cos(shape.rotation);
    const sinR = Math.sin(shape.rotation);
    const keypoints = Array.from({ length: 12 }, (_, i) => {
      const angle = -Math.PI / 2 + (i * Math.PI / 6);
      const lx = shape.rx * Math.cos(angle);
      const ly = shape.ry * Math.sin(angle);
      const kxDisp = shape.cx + lx * cosR - ly * sinR;
      const kyDisp = shape.cy + lx * sinR + ly * cosR;
      return forwardTransformPoint(kxDisp * wR, kyDisp * hR, rawW, rawH, corrRotation, corrFlipH);
    });
    const xs = keypoints.map(k => k.x);
    const ys = keypoints.map(k => k.y);
    return [{
      x1: Math.min(...xs),
      y1: Math.min(...ys),
      x2: Math.max(...xs),
      y2: Math.max(...ys),
      keypoints,
    }];
  };

  // —— 显示坐标系换算 ——
  // 所见方向即工作方向：所有面向用户的读数（位置/时钟/原点/鼠标坐标）都在
  // "当前视图方向 + 原图像素单位"的显示坐标系下表达。
  // 存储仍保持矫正坐标系不变，换算路径：矫正坐标 →(逆矫正)→ 原图坐标 →(视图方向)→ 显示坐标
  const correctedToViewPoint = (x: number, y: number): { x: number; y: number } => {
    const rawW = rawImageWidth > 0 ? rawImageWidth : originalSize.w;
    const rawH = rawImageHeight > 0 ? rawImageHeight : originalSize.h;
    if (rawW <= 0 || rawH <= 0) return { x, y };
    const corrO = orientationFromCorrection(selectedFile?.CorrectionRotation, selectedFile?.CorrectionFlip);
    const raw = unapplyOrientationFromPoint(x, y, rawW, rawH, corrO);
    return applyOrientationToPoint(raw.x, raw.y, rawW, rawH, viewOrientation);
  };

  // 相对偏移量换算（差值不依赖画幅平移常数，即使原图尺寸尚未就绪也不会跳过方向变换）
  const correctedToViewRelativePoint = (x: number, y: number): { x: number; y: number } => {
    const rawW = rawImageWidth > 0 ? rawImageWidth : originalSize.w;
    const rawH = rawImageHeight > 0 ? rawImageHeight : originalSize.h;
    const safeW = rawW > 0 ? rawW : 1;
    const safeH = rawH > 0 ? rawH : 1;
    const corrO = orientationFromCorrection(selectedFile?.CorrectionRotation, selectedFile?.CorrectionFlip);
    const raw = unapplyOrientationFromPoint(x, y, safeW, safeH, corrO);
    return applyOrientationToPoint(raw.x, raw.y, safeW, safeH, viewOrientation);
  };

  // 矫正坐标系的轴对齐 bbox → 显示坐标系 bbox（90°倍数变换保持轴对齐，两对角点即可确定）
  const correctedBBoxToViewRelative = (x1: number, y1: number, x2: number, y2: number) => {
    const p1 = correctedToViewRelativePoint(x1, y1);
    const p2 = correctedToViewRelativePoint(x2, y2);
    return {
      minX: Math.min(p1.x, p2.x),
      maxX: Math.max(p1.x, p2.x),
      minY: Math.min(p1.y, p2.y),
      maxY: Math.max(p1.y, p2.y),
    };
  };

  // 线性位置（+->左~右）：在显示坐标系中计算，入参为矫正坐标系的 bbox 与原点
  const getViewLinearPosition = (
    cx1: number, cy1: number, cx2: number, cy2: number,
    origin: { x: number; y: number } | null,
    originLabel: string
  ): string => {
    if (!origin) return '';
    const bbox = correctedBBoxToViewRelative(cx1, cy1, cx2, cy2);
    const originView = correctedToViewRelativePoint(origin.x, origin.y);
    return formatDefectPosition(bbox.minX, bbox.maxX, originView.x, pixelRatio, originLabel);
  };

  // 时钟位置：统一在显示坐标系计算（12'在视觉正上方、顺时针为正），
  // 编辑中与保存后走同一算法，避免矫正/视图翻转导致时钟走向不一致
  const getViewClockStr = (
    shapes: WeldLocationRect[],
    centerXc: number, centerYc: number
  ): string => {
    if (shapes.length === 0) return '';
    const ellipse = getNearestEllipseParams(shapes, centerXc, centerYc);
    if (!ellipse) return '';
    const bbox = correctedBBoxToViewRelative(
      ellipse.cx - ellipse.rx, ellipse.cy - ellipse.ry,
      ellipse.cx + ellipse.rx, ellipse.cy + ellipse.ry
    );
    const c = correctedToViewRelativePoint(centerXc, centerYc);
    return getClockPositionLabel(
      c.x, c.y,
      (bbox.minX + bbox.maxX) / 2, (bbox.minY + bbox.maxY) / 2,
      (bbox.maxX - bbox.minX) / 2, (bbox.maxY - bbox.minY) / 2
    );
  };

  const recalculateDisplayedDefectMetrics = (
    overrideWeldShapes?: WeldLocationRect[]
  ) => {
    const isEllipseToolActive = activeTool === 'positionSize' && (positionSizeType === 'elliptical' || positionSizeType === 'vertical');
    const effectiveWeldShapes = overrideWeldShapes ?? (isEllipseToolActive ? liveEllipseWeldShapes : weldLocationShapes);
    const isEllipseActive = effectiveWeldShapes.length > 0 || isEllipseToolActive;
    const effectiveOrigin = isEllipseActive ? null : (originPoint || defectOriginPoint);
    const effectiveOriginLabel = originPoint
      ? '+'
      : (defectOriginMeta?.positioningType === 1 && defectOriginMeta.originText ? defectOriginMeta.originText : '+');
    const calibrated = pixelRatio > 0;
    let changed = false;

    const computeNextSize = (
      currentSize: string | undefined,
      geometry: StandardSizingGeometry,
      label: string
    ): string | undefined => {
      if (!isAutoCalculatedSize(currentSize)) {
        return currentSize;
      }
      if (calibrated) {
        return (
          calculateStandardDefectSize({
            geometry,
            label,
            pixelRatio,
            hasPixelCalibration: true,
          }) || currentSize
        );
      }
      if (!currentSize || isLegacyAreaSize(currentSize)) {
        return (
          calculateStandardDefectSize({
            geometry,
            label,
            pixelRatio: 0,
            hasPixelCalibration: false,
          }) || currentSize
        );
      }
      return currentSize;
    };

    const getClockStr = (centerX: number, centerY: number): string =>
      getViewClockStr(effectiveWeldShapes, centerX, centerY);

    const buildPos = (xPosStr: string, clockStr: string): string =>
      buildDefectPosition(xPosStr, clockStr);

    const newRects = defectRects.map(dr => {
      let updated: SavedRect = { ...dr };
      const nextSize = computeNextSize(
        dr.size,
        { type: 'rect', x: dr.x, y: dr.y, w: dr.w, h: dr.h },
        dr.label
      );
      if (nextSize !== undefined && nextSize !== dr.size) {
        updated = { ...updated, size: nextSize };
        changed = true;
      }
      if ((dr._positionMode ?? 'auto') === 'auto') {
        const xPos = getViewLinearPosition(dr.x, dr.y, dr.x + dr.w, dr.y + dr.h, effectiveOrigin, effectiveOriginLabel);
        const clock = getClockStr(dr.x + dr.w / 2, dr.y + dr.h / 2);
        const newPos = buildPos(xPos, clock);
        if (newPos !== dr.position) {
          updated = { ...updated, position: newPos, _positionLinear: xPos, _positionClock: clock, _positionMode: 'auto' };
          changed = true;
        }
      }
      return updated;
    });

    const newCircles = defectCircles.map(dc => {
      let updated: SavedCircle = { ...dc };
      const nextSize = computeNextSize(
        dc.size,
        { type: 'circle', x: dc.x, y: dc.y, r: dc.r },
        dc.label
      );
      if (nextSize !== undefined && nextSize !== dc.size) {
        updated = { ...updated, size: nextSize };
        changed = true;
      }
      if ((dc._positionMode ?? 'auto') === 'auto') {
        const xPos = getViewLinearPosition(dc.x - dc.r, dc.y - dc.r, dc.x + dc.r, dc.y + dc.r, effectiveOrigin, effectiveOriginLabel);
        const clock = getClockStr(dc.x, dc.y);
        const newPos = buildPos(xPos, clock);
        if (newPos !== dc.position) {
          updated = { ...updated, position: newPos, _positionLinear: xPos, _positionClock: clock, _positionMode: 'auto' };
          changed = true;
        }
      }
      return updated;
    });

    const newPolys = defectPolygons.map(dp => {
      let updated: SavedPolygon = { ...dp };
      const nextSize = computeNextSize(
        dp.size,
        { type: 'polygon', points: dp.points },
        dp.label
      );
      if (nextSize !== undefined && nextSize !== dp.size) {
        updated = { ...updated, size: nextSize };
        changed = true;
      }
      if (dp.points && dp.points.length >= 1 && (dp._positionMode ?? 'auto') === 'auto') {
        const xs = dp.points.map((p: { x: number; y: number }) => p.x);
        const ys = dp.points.map((p: { x: number; y: number }) => p.y);
        const xPos = getViewLinearPosition(
          Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys),
          effectiveOrigin, effectiveOriginLabel
        );
        const clock = getClockStr(
          (Math.min(...xs) + Math.max(...xs)) / 2,
          (Math.min(...ys) + Math.max(...ys)) / 2
        );
        const newPos = buildPos(xPos, clock);
        if (newPos !== dp.position) {
          updated = { ...updated, position: newPos, _positionLinear: xPos, _positionClock: clock, _positionMode: 'auto' };
          changed = true;
        }
      }
      return updated;
    });

    if (changed) {
      setDefectRects(newRects);
      setDefectCircles(newCircles);
      setDefectPolygons(newPolys);
    }
  };

  const hasPixelCalibration = pixelRatio > 0;

  // 1. 获取报告详情
  const { data: reportResp } = useRequest(() => reportAPI.getReportDetail(taskId));
  const report = (reportResp as any)?.Data;

  // 2. 获取缺陷类型列表
  const { data: defectTypesResp, error: defectTypesError } = useRequest(() => defectTypeAPI.getDefectTypes());
  const isDefectTypesFromBackend = !defectTypesError && (defectTypesResp as any)?.Data != null;

  // 动态计算左侧栏宽度
  useEffect(() => {
    if (reportTitleRef.current) {
      // 测量标题的实际宽度，并加上左右内边距（16px * 2 = 32px）
      const measuredWidth = reportTitleRef.current.offsetWidth + 40;
      setLeftSidebarWidth(Math.max(measuredWidth, 240)); // 最小不低于 240
    }
  }, [report?.ReportName, taskId, reportResp]);

  // 使用 useMemo 缓存 DEFECT_TYPES，避免每次渲染都创建新数组导致 useEffect 重复执行
  const DEFECT_TYPES = useMemo(() => {
    return ((defectTypesResp as any)?.Data || DEFAULT_DEFECT_TYPES).map((dt: any) => ({
      code: dt.Code,
      name: dt.Name,
      color: dt.Color,
    }));
  }, [(defectTypesResp as any)?.Data]);

  // 3. 获取文件列表
  const {
    data: filesResp,
    loading: filesLoading,
    refresh: refreshFiles,
  } = useRequest(() => reportAPI.getReportFiles(taskId));
  const files = (filesResp as any)?.Data || [];

  const previewUrl = selectedFile
    ? `/api/v1/files/preview?FileId=${selectedFile.FileId}&ProjectId=${projectId}&UserId=${getUserId()}`
    : '';

  // 计算图片位置偏移 (用于标尺)
  const updateImageOffset = (_e?: any) => {
    if (imageWrapperRef.current && canvasContainer) {
      const imgRect = imageWrapperRef.current.getBoundingClientRect();
      const containerRect = canvasContainer.getBoundingClientRect();

      setImageOffset({
        x: imgRect.left - containerRect.left,
        y: imgRect.top - containerRect.top
      });
      setContainerSize({
        w: containerRect.width,
        h: containerRect.height
      });
    }
  };

  useEffect(() => {
    if (!imageWrapperRef.current) return;
    const observer = new ResizeObserver((entries) => {
      for (let entry of entries) {
        setImgSize({ w: entry.contentRect.width, h: entry.contentRect.height });
      }
      updateImageOffset();
    });
    observer.observe(imageWrapperRef.current);
    return () => observer.disconnect();
  }, [imageWrapperRef.current]);

  useEffect(() => {
    if (!canvasContainer) return;
    updateImageOffset();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      updateImageOffset();
    });
    observer.observe(canvasContainer);
    return () => observer.disconnect();
  }, [canvasContainer]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' && !e.repeat) {
        e.preventDefault();
        setIsSpacePressed(true);
      }
    };
    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        setIsSpacePressed(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, []);

  useEffect(() => {
    updateImageOffset();
    window.addEventListener('resize', updateImageOffset);
    return () => window.removeEventListener('resize', updateImageOffset);
  }, [scale, rotation, flipH, flipV, imgSize, selectedFile, position]);

  useEffect(() => {
    if (activeTool !== 'setOrigin') {
      setIsSettingOrigin(false);
      setTempOrigin(null);
    }
    if (activeTool !== 'calibrate') {
      setIsCalibrating(false);
      setCalibrateLine(null);
    }
    if (activeTool !== 'defect') {
      setIsDrawingDefect(false);
      setCurrentDefectRect(null);
      setCurrentPolygonPoints([]);
      setCurrentDefectCircle(null);
      setCursorInImage(null);
    }
    if (activeTool !== 'pan') {
      setIsSelectingNormalizedSnrPoints(false);
      setNormalizedSnrPoints([]);
      setIsSelectingDoubleWireResolutionPoints(false);
      setDoubleWireResolutionLine(null);
      setIsDrawingDoubleWireResolutionLine(false);
    }
    // 当切换到位置和尺寸工具时，重置子类型为 null（默认不选中任何选项），同时重置脏标记
    if (activeTool === 'positionSize') {
      setPositionSizeType(null);
      positionSizeEllipseDirtyRef.current = false;
      positionSizeOriginDirtyRef.current = false;
    }
  }, [activeTool]);

  // --- 椭圆工具初始化/重置 ---
  useEffect(() => {
    if (activeTool === 'positionSize' && positionSizeType === 'elliptical') {
      // 切换到椭圆成像时，清除互相排斥的定位标记（0点）状态
      setOriginPoint(null);
      setTempOrigin(null);
      positionSizeOriginDirtyRef.current = false;

      // 当图片旋转 90°/270° 时，SVG 的 x 轴在视觉上变为竖直方向，
      // 需要交换 rx/ry 使椭圆在屏幕上保持横向（宽>高）外观
      const normR = ((rotation % 360) + 360) % 360;
      const initRx = (normR === 90 || normR === 270) ? 60 : 120;
      const initRy = (normR === 90 || normR === 270) ? 120 : 60;
      const initCx = imgSize.w > 0 ? imgSize.w / 2 : 0;
      const initCy = imgSize.h > 0 ? imgSize.h / 2 : 0;
      setEllipseState({
        mode: 'placing',
        shape: { cx: initCx, cy: initCy, rx: initRx, ry: initRy, rotation: 0 },
        drag: {
          active: false,
          type: null,
          startMouse: { x: 0, y: 0 },
          startShape: { cx: 0, cy: 0, rx: 0, ry: 0, rotation: 0 }
        },
        isVisible: true
      });
      message.info("请移动鼠标选择位置，点击左键固定");
    } else {
      // 如果切出椭圆工具，重置状态
      setEllipseState(prev => ({ ...prev, mode: 'idle', isVisible: false }));
    }
  }, [activeTool, positionSizeType]);

  // --- 垂直成像工具初始化/重置 ---
  useEffect(() => {
    if (activeTool === 'positionSize' && positionSizeType === 'vertical') {
      // 切换到垂直成像时，清除互相排斥的定位标记（0点）状态
      setOriginPoint(null);
      setTempOrigin(null);
      positionSizeOriginDirtyRef.current = false;

      const normR = ((rotation % 360) + 360) % 360;
      const isSwapped = normR === 90 || normR === 270;
      const vInitCx = imgSize.w > 0 ? imgSize.w / 2 : 0;
      const vInitCy = imgSize.h > 0 ? imgSize.h / 2 : 0;
      setVerticalState({
        mode: 'placing',
        shape: {
          cx: vInitCx,
          cy: vInitCy,
          rx: isSwapped ? 15 : 180,
          ry: isSwapped ? 180 : 15,
          rotation: 0,
        },  // 短轴固定为 15，在屏幕上始终保持水平扁平外观
        drag: {
          active: false,
          type: null,
          startMouse: { x: 0, y: 0 },
          startShape: { cx: 0, cy: 0, rx: 0, ry: 0, rotation: 0 }
        },
        isVisible: true
      });
      message.info("垂直成像：请移动鼠标选择位置，点击左键固定");
    } else {
      // 如果切出垂直工具，重置状态
      setVerticalState(prev => ({ ...prev, mode: 'idle', isVisible: false }));
    }
  }, [activeTool, positionSizeType]);

  // --- 定位标记成像工具初始化/重置 ---
  useEffect(() => {
    if (activeTool === 'positionSize' && positionSizeType === 'positioning') {
      // 切换到定位标记时，清除互相排斥的椭圆工具状态
      positionSizeEllipseDirtyRef.current = false;
      
      setIsSettingPositioning(false);
      setTempOrigin(null);
      message.info("定位标记成像：点击图片设置坐标原点");
    } else {
      // 如果切出定位标记工具，重置状态
      setIsSettingPositioning(false);
      if (activeTool !== 'setOrigin') {
        // 只有在不是设置原点工具时才清除 tempOrigin
        // setTempOrigin(null); // 这里不需要清除，让 setOrigin 的 useEffect 处理
      }
    }
  }, [activeTool, positionSizeType]);

  // --- 切换图片时清除椭圆、垂直成像和定位标记成像状态 ---
  useEffect(() => {
    // 当图片切换时，重置椭圆和垂直成像的状态
    setEllipseState({
      mode: 'idle',
      shape: null,
      drag: {
        active: false,
        type: null,
        startMouse: { x: 0, y: 0 },
        startShape: { cx: 0, cy: 0, rx: 0, ry: 0, rotation: 0 }
      },
      isVisible: false
    });
    setVerticalState({
      mode: 'idle',
      shape: null,
      drag: {
        active: false,
        type: null,
        startMouse: { x: 0, y: 0 },
        startShape: { cx: 0, cy: 0, rx: 0, ry: 0, rotation: 0 }
      },
      isVisible: false
    });
    // 重置定位标记成像状态（复用 originPoint 和 tempOrigin，不需要单独清除）
    setIsSettingPositioning(false);
    // 重置焊缝位置形状（新文件加载时重新解析）
    setWeldLocationShapes([]);
    // 重置 IQI 可视化结果（新文件加载时重新解析）
    setIqiVisualization(createEmptyIqiVisualization());
    setShowIqiVisualization(false);
    setFilmDensityRegions([]);
    setShowFilmDensityRegions(false);
    // 重置缺陷位置检测2原点及来源元信息
    setDefectOriginPoint(null);
    setDefectOriginMeta(null);
    setIsSelectingNormalizedSnrPoints(false);
    setNormalizedSnrPoints([]);
    setIsComputingNormalizedSnr(false);
    setIsSelectingDoubleWireResolutionPoints(false);
    setDoubleWireResolutionLine(null);
    setIsDrawingDoubleWireResolutionLine(false);
    setIsComputingDoubleWireResolution(false);
  }, [selectedFile]);

  const handleWheel = (e: React.WheelEvent) => {
    const step = 0.1;
    const delta = e.deltaY > 0 ? -step : step;
    let newScale = scale + delta;
    newScale = Math.max(0.1, Math.min(5, newScale));
    newScale = parseFloat(newScale.toFixed(1));
    setScale(newScale);
  };

  const confirmedCount = files.filter(f => f.ReviewStatus === "CONFIRMED").length;
  const unconfirmedCount = files.length - confirmedCount;
  const progressPercent = files.length > 0 ? Math.round((confirmedCount / files.length) * 100) : 0;

  const [imageFile, setImageFile] = useState<File | undefined>(undefined);
  // true = 当前显示的是 JPEG 预览图（低画质占位）；false = 原始 BMP 已加载
  const [isPreviewQuality, setIsPreviewQuality] = useState<boolean>(false);

  // ─── Blob 内存缓存 （LRU）───────────────────────────────────────────────
  // Map 维持插入顺序，头部 = 最久未使用（LRU），尾部 = 最近使用
  // 每张 BMP 大约 10～20MB，最大缓存 15 张 ≈ 150～300MB
  // 对比模式下由父组件传入共享缓存，两侧实例共享同一份，切换时直接命中
  const MAX_BLOB_CACHE_SIZE = 15;
  const internalBlobCacheRef = useRef<Map<string, File>>(new Map());
  const fileBlobCacheRef = sharedBlobCacheRef ?? internalBlobCacheRef;

  /** 写入缓存，带 LRU 淘汰。每次微少渮负（Map 操作 O(1)） */
  const setBlobCache = useCallback((fileId: string, file: File) => {
    const cache = fileBlobCacheRef.current;
    // 已存在则先删除，再插入尾部（运动到“最新使用”位置）
    if (cache.has(fileId)) cache.delete(fileId);
    cache.set(fileId, file);
    // 超出最大容量时，一次性淨消最旧的一条
    if (cache.size > MAX_BLOB_CACHE_SIZE) {
      const oldestKey = cache.keys().next().value as string;
      cache.delete(oldestKey);
    }
  }, []);

  /** 读取缓存，命中时将条目移至尾部（更新为“最近使用”） */
  const getBlobCache = useCallback((fileId: string): File | undefined => {
    const cache = fileBlobCacheRef.current;
    const file = cache.get(fileId);
    if (file) {
      // 移动到尾部 —— Map 维持插入顺序，删除后重新插入即可
      cache.delete(fileId);
      cache.set(fileId, file);
    }
    return file;
  }, []);

  // 预加载单张图片到缓存（不触发渲染）
  const preloadFile = useCallback((file: { FileId: string; FileName?: string } | null | undefined) => {
    if (!file) return;
    // blob 已缓存时，补触发一次灰度预处理（幂等，已有灰度缓存则直接返回）
    const existing = getBlobCache(file.FileId);
    if (existing) {
      preprocessToGrayCache(existing).catch(() => {});
      return;
    }
    const url = `/api/v1/files/preview?FileId=${file.FileId}&ProjectId=${projectId}&UserId=${getUserId()}`;
    fetch(url)
      .then(res => res.blob())
      .then(blob => {
        // 并发预加载时，可能多个请求同时完成，只保留第一个
        if (!getBlobCache(file.FileId)) {
          const f = new File([blob], file.FileName || 'image.png', { type: blob.type || 'image/png' });
          registerImageSource(f, url);
          setBlobCache(file.FileId, f);
          // blob 缓存完成后立即在后台预处理灰度数据，用户切换时直接命中缓存
          preprocessToGrayCache(f).catch(() => { /* 预处理失败静默处理 */ });
        }
      })
      .catch(() => { /* 预加载失败静默处理 */ });
  }, [projectId, getBlobCache, setBlobCache]);

  const {
    selectionRect,
    canvasRef,
    handlers,
    resetWindow,
    windowWidth,
    windowLevel,
    windowWidthMin,
    windowWidthMax,
    windowLevelMin,
    windowLevelMax,
    setManualWindowLevel,
    isEnhanced: isWindowEnhanced, // 是否处于 ROI 融合增强显示
    isEnhancing: isWindowEnhancing, // 全分辨率增强是否在后台计算
    getMeasurementCanvas, // 测量用线性调窗画布（不受增强影响）
    enhancePreset, // ROI 增强预设：标准 / 强降噪 / 自定义
    setEnhancePreset,
    enhanceParams, // MUSICA+ 算法调优参数
    updateEnhanceParams,
    resetEnhanceParams,
    triggerAutoWeldEnhance,
    imageReady, // 从 hook 获取图片渲染完成状态
    resetImageReady, // 重置图片就绪状态的方法
    imageWidth: rawImageWidth, // 获取同步的图片宽度
    imageHeight: rawImageHeight, // 获取同步的图片高度
  } = useWindowLevelTool({
    activeTool,
    scale,
    imageFile: imageFile,
    rotation,
    flipH,
    flipV,
  });

  const isWindowControlPendingOriginal = isPreviewQuality;
  const windowWidthLabel = isWindowControlPendingOriginal ? '窗宽: --' : `窗宽: ${windowWidth}`;
  const windowLevelLabel = isWindowControlPendingOriginal ? '窗位: --' : `窗位: ${windowLevel}`;
  const windowControlHint = isWindowControlPendingOriginal
    ? '预览图阶段不显示真实窗宽/窗位，原图加载完成后显示'
    : isWindowEnhancing
      ? `ROI 增强计算中… 缩放: ${Math.round(scale * 100)}%`
      : isWindowEnhanced
        ? `ROI 增强 · 缩放: ${Math.round(scale * 100)}%`
        : `缩放: ${Math.round(scale * 100)}%`;
  const windowToolTooltip = isWindowControlPendingOriginal
    ? '预览图加载中，原图就绪后可调整窗宽窗位'
    : '窗位窗宽（框选焊缝增强 / 参数调优）';

  // 防止切换文件瞬间闪烁：强制标记状态重置 Ref
  // 该 Ref 在切换文件时立即设为 true，只有当 imageReady 真正变回 false 后才设为 false
  const isImageResetingRef = useRef(false);

  useEffect(() => {
    if (isWindowControlPendingOriginal && activeTool === 'windowing') {
      setActiveTool('pan');
    }
  }, [isWindowControlPendingOriginal, activeTool]);

  // 旋转图片自动适配：记录已完成自动缩放的文件ID，避免重复触发
  const autoFitFileIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!imageReady) {
      isImageResetingRef.current = false;
    }
  }, [imageReady]);

  // ─── 两阶段渐进式加载 ────────────────────────────────────────────────────────
  // Phase-1: 先尝试获取 JPEG 缩略图（~0.5MB），命中则立即显示（视觉占位）
  // Phase-2: 后台同时拉取原始文件，完成后无缝替换，并写入 LRU 缓存
  // 规则：原图写入 LRU 缓存 + 灰度预处理；JPEG 仅用于视觉占位，不写入缓存
  useEffect(() => {
    if (!selectedFile || !previewUrl) {
      setImageFile(undefined);
      return;
    }

    // 命中原图缓存：直接使用（LRU 刷新），无需任何网络请求
    const cached = getBlobCache(selectedFile.FileId);
    if (cached) {
      setImageFile(cached);
      setIsPreviewQuality(false); // 缓存命中 = 原图
      return;
    }

    // 未命中缓存：启动两阶段加载
    setImageFile(undefined);
    setIsPreviewQuality(false);

    // 用 fileId 快照防止异步竞态（切换文件时忽略过期响应）
    const targetFileId = selectedFile.FileId;
    const targetFileName = selectedFile.FileName || 'image.png';
    const thumbnailFileName = targetFileName.includes('.')
      ? targetFileName.replace(/\.[^.]+$/i, '.jpg')
      : `${targetFileName}.jpg`;
    let originalFetchAborted = false;

    const thumbnailUrl = `${fileThumbnailPath}?FileId=${selectedFile.FileId}&ProjectId=${projectId}&UserId=${getUserId()}`;

    // ── Phase-1：尝试获取 JPEG 缩略图 ─────────────────────────────────────────
    fetch(thumbnailUrl)
      .then(async res => {
        if (!res.ok) return; // 404 = 缩略图未就绪，静默忽略，等原图
        const blob = await res.blob();
        const jpegFile = new File([blob], thumbnailFileName, { type: 'image/jpeg' });
        if (originalFetchAborted) return;
        // 只在原图尚未到达时才设置 JPEG（防止原图先到被 JPEG 覆盖）
        if (!getBlobCache(targetFileId)) {
          setImageFile(prev => {
            if (prev) return prev; // 原图已到达，不覆盖
            setIsPreviewQuality(true); // 标记：当前显示的是 JPEG 预览
            console.log('[Progressive] Phase-1: JPEG thumbnail loaded');
            return jpegFile;
          });
        }
      })
      .catch(() => { /* 缩略图网络错误静默忽略 */ });

    // ── Phase-2：后台并行拉取原始文件 ─────────────────────────────────────────
    fetch(previewUrl)
      .then(res => res.blob())
      .then(blob => {
        if (originalFetchAborted) return;
        const originalFile = new File([blob], targetFileName, { type: blob.type || 'image/bmp' });
        registerImageSource(originalFile, previewUrl);
        setBlobCache(targetFileId, originalFile);
        // 原图到达后立即替换（无论当前显示的是 JPEG 还是空）
        setImageFile(originalFile);
        setIsPreviewQuality(false); // 标记：原图已就位
        console.log('[Progressive] Phase-2: Original file loaded, replaced JPEG');
        // 灰度预处理仅对原图执行（JPEG 有损，不用于窗宽窗位计算）
        preprocessToGrayCache(originalFile).catch(() => {});
      })
      .catch(err => {
        if (!originalFetchAborted) {
          console.error('Failed to load image:', err);
          message.error('图像加载失败');
        }
      });

    return () => {
      // effect 清理：标记原图 fetch 结果已过期，防止竞态覆盖
      originalFetchAborted = true;
    };
  }, [selectedFile, previewUrl, getBlobCache, setBlobCache, projectId]);

  // 预加载相邻图片（前 2 张 + 后 3 张），减少小范围往返翻页时的等待时间
  useEffect(() => {
    if (!selectedFile || files.length === 0) return;
    const idx = files.findIndex((f: TaskFile) => f.FileId === selectedFile.FileId);
    if (idx === -1) return;
    [-2, -1, 1, 2, 3].forEach(offset => {
      const neighbor = files[idx + offset];
      if (neighbor) preloadFile(neighbor);
    });
  }, [selectedFile, files, preloadFile]);

  useEffect(() => {
    if (canvasRef.current) {
      const canvas = canvasRef.current;
      if (canvas.width > 0 && canvas.height > 0) {
        setOriginalSize({ w: canvas.width, h: canvas.height });
      }
    }
  }, [canvasRef.current?.width, canvasRef.current?.height, imageFile]);

  // 旋转图片自动适配：当 90°/270° 旋转图片加载完成后，计算并设置初始缩放比例
  // 使旋转后的视觉宽高能适应容器，避免出现图片过小或溢出的问题
  useEffect(() => {
    if (!imageReady || rawImageWidth === 0 || rawImageHeight === 0 || containerSize.w === 0 || containerSize.h === 0) return;
    if (autoFitFileIdRef.current === selectedFile?.TaskFileId) return; // 当前文件已完成自动适配
    autoFitFileIdRef.current = selectedFile?.TaskFileId ?? null;

    const normR = ((rotation % 360) + 360) % 360;
    if (normR !== 90 && normR !== 270) return;

    // CSS 在 scale=1 时将画布约束在容器内的缩放系数
    const W = rawImageWidth, H = rawImageHeight;
    const cW = containerSize.w, cH = containerSize.h;
    const cssScale = Math.min(1, cW / W, cH / H);
    // 旋转 90° 后：视觉宽 = H*cssScale*s，视觉高 = W*cssScale*s
    // 令视觉尺寸适应容器：s = min(cW/(H*cssScale), cH/(W*cssScale))
    const autoScale = Math.min(cW / (H * cssScale), cH / (W * cssScale));
    setScale(parseFloat(autoScale.toFixed(2)));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imageReady, rawImageWidth, rawImageHeight, containerSize.w, containerSize.h]);

  let cursorStyle = 'default';
  if (isPanning) {
    cursorStyle = 'grabbing';
  } else if (isSelectingNormalizedSnrPoints || isSelectingDoubleWireResolutionPoints) {
    cursorStyle = 'crosshair';
  } else if (isSpacePressed || activeTool === 'pan') {
    cursorStyle = 'grab';
  } else if (activeTool === 'windowing') {
    cursorStyle = 'crosshair';
  } else if (activeTool === 'measure' || activeTool === 'calibrate') {
    cursorStyle = 'crosshair';
  } else if (activeTool === 'setOrigin') {
    cursorStyle = 'crosshair';
  } else if (activeTool === 'positionSize' && positionSizeType === 'positioning') {
    cursorStyle = 'crosshair';
  } else if (activeTool === 'defect') {
    cursorStyle = 'crosshair';
  } else if (ocrTargetField !== null) {
    cursorStyle = 'crosshair';
  }

  const handleMouseMoveTracker = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!imageWrapperRef.current || imgSize.w === 0 || originalSize.w === 0) return;
    // getImageCoordinates 已逆推当前视图的 scale/flip/rotate，直接得到原图元素坐标系的点
    const displayPoint = getImageCoordinates(e);
    const { x: trueX, y: trueY } = calculateTrueCoordinates(displayPoint.x, displayPoint.y);
    // 读数统一为显示坐标系（当前工作方向 + 原图像素单位），与标尺/原点读数一致
    const viewPoint = applyOrientationToPoint(trueX, trueY, originalSize.w, originalSize.h, viewOrientation);
    const viewSize = orientedSize(originalSize.w, originalSize.h, viewOrientation);
    const clampedX = Math.max(0, Math.min(viewSize.w, Math.round(viewPoint.x)));
    const clampedY = Math.max(0, Math.min(viewSize.h, Math.round(viewPoint.y)));
    setMousePos({ x: clampedX, y: clampedY });
  };

  const getImageCoordinates = (e: React.MouseEvent) => {
    if (!imageWrapperRef.current) return { x: 0, y: 0 };
    const rect = imageWrapperRef.current.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    const vx = e.clientX - centerX;
    const vy = e.clientY - centerY;
    // 正确的逆变换顺序：先撤销 scale·flip，再撤销 rotation
    // CSS transform: scale(sx,sy)·rotate(r)，逆变换反序：rotate^-1 · scale^-1
    const ux = vx * flipH / scale;
    const uy = vy * flipV / scale;
    const rad = -rotation * (Math.PI / 180);
    const localX = ux * Math.cos(rad) - uy * Math.sin(rad);
    const localY = ux * Math.sin(rad) + uy * Math.cos(rad);
    return {
      x: localX + imgSize.w / 2,
      y: localY + imgSize.h / 2
    };
  };

  const calculateTrueCoordinates = (cssX: number, cssY: number) => {
    const ratioX = (originalSize.w > 0 && imgSize.w > 0) ? originalSize.w / imgSize.w : 1;
    const ratioY = (originalSize.h > 0 && imgSize.h > 0) ? originalSize.h / imgSize.h : 1;
    return {
      x: Math.round(cssX * ratioX),
      y: Math.round(cssY * ratioY)
    };
  };

  // 反向转换：从真实坐标转换回图像坐标（用于SVG绘制）
  const calculateImageCoordinates = (trueX: number, trueY: number) => {
    const ratioX = (originalSize.w > 0 && imgSize.w > 0) ? originalSize.w / imgSize.w : 1;
    const ratioY = (originalSize.h > 0 && imgSize.h > 0) ? originalSize.h / imgSize.h : 1;
    return {
      x: trueX / ratioX,
      y: trueY / ratioY
    };
  };

  const buildNormalizedSnrRegion = (point: NormalizedSnrPoint) => {
    const sourceWidth = canvasRef.current?.width || trueImageW || originalSize.w;
    const sourceHeight = canvasRef.current?.height || trueImageH || originalSize.h;
    const targetWidth = Math.min(NORMALIZED_SNR_REGION_WIDTH, sourceWidth);
    const targetHeight = Math.min(NORMALIZED_SNR_REGION_HEIGHT, sourceHeight);
    const x = Math.max(0, Math.min(Math.round(point.x - targetWidth / 2), sourceWidth - targetWidth));
    const y = Math.max(0, Math.min(Math.round(point.y - targetHeight / 2), sourceHeight - targetHeight));
    return {
      x,
      y,
      w: targetWidth,
      h: targetHeight,
    };
  };

  const computeRegionSnrAtPoint = (point: NormalizedSnrPoint, fieldName: string, srBUm: number) => {
    const canvas = getMeasurementCanvas();
    if (!canvas) {
      throw new Error('图像未加载完成');
    }

    const region = buildNormalizedSnrRegion(point);
    if (region.w <= 0 || region.h <= 0) {
      throw new Error('选区无效，请重新选择');
    }

    const tmp = document.createElement('canvas');
    tmp.width = region.w;
    tmp.height = region.h;
    tmp.getContext('2d')!.drawImage(
      canvas,
      region.x,
      region.y,
      region.w,
      region.h,
      0,
      0,
      region.w,
      region.h
    );

    return snrAPI.computeRegion(tmp.toDataURL('image/png'), taskId, fieldName, srBUm);
  };

  const buildDoubleWireResolutionStripCanvas = (line: ImageLine) => {
    const canvas = getMeasurementCanvas();
    if (!canvas) {
      throw new Error('图像未加载完成');
    }

    const p1 = calculateTrueCoordinates(line.x1, line.y1);
    const p2 = calculateTrueCoordinates(line.x2, line.y2);
    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const length = Math.hypot(dx, dy);
    if (length < 5) {
      throw new Error('起始点和终止点距离过短，请重新选择');
    }

    const stripWidth = Math.max(1, Math.ceil(length));
    const stripHeight = DOUBLE_WIRE_RESOLUTION_STRIP_HALF_WIDTH * 2;
    const ux = dx / length;
    const uy = dy / length;
    const nx = -uy;
    const ny = ux;
    const tmp = document.createElement('canvas');
    tmp.width = stripWidth;
    tmp.height = stripHeight;
    const ctx = tmp.getContext('2d');
    if (!ctx) {
      throw new Error('无法创建裁剪画布');
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.setTransform(
      ux,
      nx,
      uy,
      ny,
      -ux * p1.x - uy * p1.y,
      DOUBLE_WIRE_RESOLUTION_STRIP_HALF_WIDTH - nx * p1.x - ny * p1.y
    );
    ctx.drawImage(canvas, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0);

    return tmp;
  };

  const buildDoubleWireResolutionAnalysisCanvas = (stripCanvas: HTMLCanvasElement) => {
    const bandWidth = DOUBLE_WIRE_RESOLUTION_BAND_WIDTH;
    const halfH = Math.floor(stripCanvas.height / 2);
    const halfBand = Math.floor(bandWidth / 2);
    const sourceY = Math.max(0, halfH - halfBand);
    const sourceHeight = Math.min(bandWidth, stripCanvas.height - sourceY);

    const tmp = document.createElement('canvas');
    tmp.width = stripCanvas.width;
    tmp.height = bandWidth;
    const ctx = tmp.getContext('2d');
    if (!ctx) {
      throw new Error('无法创建双丝分辨率分析画布');
    }

    ctx.drawImage(
      stripCanvas,
      0,
      sourceY,
      stripCanvas.width,
      sourceHeight,
      0,
      0,
      stripCanvas.width,
      bandWidth
    );

    return tmp;
  };

  const computeNormalizedSnrFromPoints = async (points: NormalizedSnrPoint[]) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (points.length !== NORMALIZED_SNR_POINT_COUNT) {
      message.warning(`请先选择 ${NORMALIZED_SNR_POINT_COUNT} 个点`);
      return;
    }

    const resolvingPowerUm = getResolvingPowerUmByResolutionValue(filmInfoForm.getFieldValue('resolution'));
    if (resolvingPowerUm === null) {
      message.warning('请先计算双丝分辨率');
      setIsSelectingNormalizedSnrPoints(false);
      setNormalizedSnrPoints([]);
      return;
    }

    setIsComputingNormalizedSnr(true);
    try {
      const requests = points.map((point, index) => computeRegionSnrAtPoint(point, `normalizedSnr_${index + 1}`, resolvingPowerUm));

      const results = await Promise.all(requests);
      const failedResult = results.find(result => result.result_code !== 0 || typeof result.snr_n !== 'number');
      if (failedResult) {
        message.error(getRegionSnrErrorMessage(failedResult));
        setIsSelectingNormalizedSnrPoints(false);
        setNormalizedSnrPoints([]);
        return;
      }

      const minSnr = Math.min(...results.map(result => result.snr_n as number));
      const snrValue = formatNormalizedSnrValue(minSnr);
      filmInfoForm.setFieldValue('normalizedSnr', snrValue);
      autoSaveFilmInfo();
      setIsSelectingNormalizedSnrPoints(false);
      setNormalizedSnrPoints([]);
      message.success(`归一化信噪比计算完成: ${snrValue}`);
    } catch (err) {
      console.error('[SNR] 6点归一化信噪比计算失败:', err);
      message.error('归一化信噪比计算失败');
      setIsSelectingNormalizedSnrPoints(false);
      setNormalizedSnrPoints([]);
    } finally {
      setIsComputingNormalizedSnr(false);
    }
  };

  const computeDoubleWireResolutionFromLine = async (line: ImageLine) => {
    if (isComputingDoubleWireResolution) return;

    const displayLength = Math.hypot(line.x2 - line.x1, line.y2 - line.y1);
    if (displayLength < 2) {
      message.warning('起始点和终止点距离过短，请重新选择');
      setDoubleWireResolutionLine(null);
      return;
    }

    setIsComputingDoubleWireResolution(true);
    try {
      const stripCanvas = buildDoubleWireResolutionStripCanvas(line);
      const analysisCanvas = buildDoubleWireResolutionAnalysisCanvas(stripCanvas);
      const stripDataUrl = stripCanvas.toDataURL('image/png');
      const result = await doubleWireAPI.compute(analysisCanvas.toDataURL('image/png'), taskId, 'doubleWireResolution');
      const visualizationData = {
        stripDataUrl,
        result,
        fileName: selectedFile?.FileName || 'double_wire_strip.png',
        expand: DOUBLE_WIRE_RESOLUTION_EXPAND,
        bandWidth: DOUBLE_WIRE_RESOLUTION_BAND_WIDTH,
        stripWidth: stripCanvas.width,
        stripHeight: stripCanvas.height,
      };
      if (Array.isArray(result.result?.profile) && result.result.profile.length > 0) {
        setDoubleWireVisualization(visualizationData);
      }
      const resolutionInfo = getDoubleWireResolutionInfo(result);
      if (result.result_code !== 0 || resolutionInfo === null) {
        const hasVisualizationProfile = Array.isArray(result.result?.profile) && result.result.profile.length > 0;
        if (hasVisualizationProfile) {
          message.warning(`${getDoubleWireResolutionErrorMessage(result)}，可在可视化窗口中手动选择并输入 D(n)`);
        } else {
          message.error(getDoubleWireResolutionErrorMessage(result));
        }
        setIsSelectingDoubleWireResolutionPoints(false);
        setDoubleWireResolutionLine(null);
        return;
      }

      const resolutionValue = formatDoubleWireResolutionValue(resolutionInfo);
      filmInfoForm.setFieldValue('resolution', resolutionValue);
      autoSaveFilmInfo();
      setIsSelectingDoubleWireResolutionPoints(false);
      message.success(`双丝分辨率计算完成: ${resolutionValue}`);
    } catch (err) {
      console.error('[double-wire] 双丝分辨率计算失败:', err);
      message.error(err instanceof Error ? err.message : '双丝分辨率计算失败');
      setIsSelectingDoubleWireResolutionPoints(false);
      setDoubleWireResolutionLine(null);
    } finally {
      setIsDrawingDoubleWireResolutionLine(false);
      setIsComputingDoubleWireResolution(false);
    }
  };

  const handleApplyManualDoubleWireResolution = (linePair: number) => {
    const resolutionInfo = DOUBLE_WIRE_RESOLUTION_TABLE[linePair];
    if (!resolutionInfo) {
      message.error(`未配置线对号 D${linePair} 对应的分辨率，请确认查表范围`);
      return;
    }

    const resolutionValue = formatDoubleWireResolutionValue(resolutionInfo);
    filmInfoForm.setFieldValue('resolution', resolutionValue);
    autoSaveFilmInfo();
    setDoubleWireVisualization(null);
    setIsSelectingDoubleWireResolutionPoints(false);
    setDoubleWireResolutionLine(null);
    message.success(`双丝分辨率已按 D${linePair} 写回: ${resolutionValue}`);
  };

  const handleNormalizedSnrPointClick = (e: React.MouseEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.preventDefault();

    if (isComputingNormalizedSnr) return;

    const displayPoint = getImageCoordinates(e);
    const rawPoint = calculateTrueCoordinates(displayPoint.x, displayPoint.y);
    const nextPoints = [
      ...normalizedSnrPoints,
      {
        x: Math.max(0, Math.min(rawPoint.x, trueImageW || originalSize.w || rawPoint.x)),
        y: Math.max(0, Math.min(rawPoint.y, trueImageH || originalSize.h || rawPoint.y)),
      },
    ];

    setNormalizedSnrPoints(nextPoints);

    if (nextPoints.length < NORMALIZED_SNR_POINT_COUNT) {
      message.info(`已选择 ${nextPoints.length}/${NORMALIZED_SNR_POINT_COUNT} 个点`);
      return;
    }

    computeNormalizedSnrFromPoints(nextPoints);
  };

  const handleDoubleWireResolutionLineStart = (e: React.MouseEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.preventDefault();

    if (isComputingDoubleWireResolution) return;

    const displayPoint = getImageCoordinates(e);
    const clampedPoint = {
      x: Math.max(0, Math.min(displayPoint.x, imgSize.w || displayPoint.x)),
      y: Math.max(0, Math.min(displayPoint.y, imgSize.h || displayPoint.y)),
    };
    setDoubleWireResolutionLine({
      x1: clampedPoint.x,
      y1: clampedPoint.y,
      x2: clampedPoint.x,
      y2: clampedPoint.y,
    });
    setIsDrawingDoubleWireResolutionLine(true);
  };

  const handleDoubleWireResolutionLineMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isDrawingDoubleWireResolutionLine || !doubleWireResolutionLine) return;
    const displayPoint = getImageCoordinates(e);
    setDoubleWireResolutionLine({
      ...doubleWireResolutionLine,
      x2: Math.max(0, Math.min(displayPoint.x, imgSize.w || displayPoint.x)),
      y2: Math.max(0, Math.min(displayPoint.y, imgSize.h || displayPoint.y)),
    });
  };

  const handleDoubleWireResolutionLineEnd = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isDrawingDoubleWireResolutionLine || !doubleWireResolutionLine) return;
    setIsDrawingDoubleWireResolutionLine(false);
    const displayPoint = getImageCoordinates(e);
    const finalLine = {
      ...doubleWireResolutionLine,
      x2: Math.max(0, Math.min(displayPoint.x, imgSize.w || displayPoint.x)),
      y2: Math.max(0, Math.min(displayPoint.y, imgSize.h || displayPoint.y)),
    };
    setDoubleWireResolutionLine(finalLine);
    computeDoubleWireResolutionFromLine(finalLine);
  };

  // --- 鼠标按下 ---
  const handleMouseDownWrapper = (e: React.MouseEvent<HTMLDivElement>) => {
    // 任意工具模式下按住鼠标右键均可拖动图片
    if (e.button === 2) {
      e.preventDefault();
      e.stopPropagation();
      setIsPanning(true);
      setPanStart({
        x: e.clientX - position.x,
        y: e.clientY - position.y,
      });
      return;
    }
    if (e.button !== 0) return;

    const isPanMode = isSpacePressed || activeTool === 'pan';

    if (isSelectingNormalizedSnrPoints && !isSpacePressed && activeTool === 'pan') {
      handleNormalizedSnrPointClick(e);
      return;
    }

    if (isSelectingDoubleWireResolutionPoints && !isSpacePressed && activeTool === 'pan') {
      handleDoubleWireResolutionLineStart(e);
      return;
    }

    if (ocrTargetField !== null) {
      e.stopPropagation();
      e.preventDefault();
      const { x, y } = getImageCoordinates(e);
      setOcrDrawStart({ x, y });
      setOcrDrawRect({ x, y, w: 0, h: 0 });
      return;
    }

    if (activeTool === 'defect') {
      e.stopPropagation();
      const { x, y } = getImageCoordinates(e);

      if (drawingType === 'rect') {
        e.preventDefault();
        setIsDrawingDefect(true);
        setDefectStartPoint({ x, y });
        setCurrentDefectRect({ x, y, w: 0, h: 0 });
      }
      else if (drawingType === 'polygon') {
        setCurrentPolygonPoints(prev => [...prev, { x, y }]);
      }
      else if (drawingType === 'circle') {
        e.preventDefault();
        setIsDrawingDefect(true);
        setDefectStartPoint({ x, y });
        setCurrentDefectCircle({ x, y, r: 0 });
      }
    }
    else if (activeTool === 'setOrigin') {
      e.stopPropagation();
      e.preventDefault();
      const { x, y } = getImageCoordinates(e);
      setIsSettingOrigin(true);
      setTempOrigin({ x, y });
    }
    else if (activeTool === 'positionSize' && positionSizeType === 'elliptical') {
      e.stopPropagation();
      e.preventDefault();
      const { x, y } = getImageCoordinates(e);

      // 1. 放置模式：点击确认放置
      if (ellipseState.mode === 'placing') {
        const newShape = { ...ellipseState.shape!, cx: x, cy: y };
        setEllipseState({
          ...ellipseState,
          mode: 'editing',
          shape: newShape
        });
        positionSizeEllipseDirtyRef.current = true;
        setWeldLocationShapes([]); // 手动椭圆接管，清除 AI 椭圆
        saveShapeAsWeldLocation(newShape); // 立即持久化
        message.success("已固定。可拖拽调整或重新放置");
        return;
      }

      // 2. 编辑模式：命中检测
      if (ellipseState.mode === 'editing' && ellipseState.shape) {
        const s = ellipseState.shape;
        // 计算四个关键点
        const pRight = getRotatedPoint(s.rx, 0, s);
        const pLeft = getRotatedPoint(-s.rx, 0, s);
        const pBottom = getRotatedPoint(0, s.ry, s);
        const pTop = getRotatedPoint(0, -s.ry, s);
        const pRotate = getRotatedPoint(0, -s.ry - ROTATE_HANDLE_OFFSET, s);

        let action: EllipseDragState['type'] = null;
        if (Math.hypot(x - pRotate.x, y - pRotate.y) < HANDLE_SIZE + 4) action = 'rotate';
        else if (hitTestRect(x, y, pRight.x, pRight.y)) action = 'resize-r';
        else if (hitTestRect(x, y, pLeft.x, pLeft.y)) action = 'resize-l';
        else if (hitTestRect(x, y, pBottom.x, pBottom.y)) action = 'resize-b';
        else if (hitTestRect(x, y, pTop.x, pTop.y)) action = 'resize-t';
        else if (hitTestEllipse(x, y, s)) action = 'move';

        if (action) {
          setEllipseState(prev => ({
            ...prev,
            drag: {
              active: true,
              type: action,
              startMouse: { x, y },
              startShape: { ...s },
              startRotationAngle: action === 'rotate' ? Math.atan2(y - s.cy, x - s.cx) : undefined
            }
          }));
        }
      }
    }
    else if (activeTool === 'positionSize' && positionSizeType === 'vertical') {
      e.stopPropagation();
      e.preventDefault();
      const { x, y } = getImageCoordinates(e);

      // 1. 放置模式：点击确认放置
      if (verticalState.mode === 'placing') {
        const newShape = { ...verticalState.shape!, cx: x, cy: y };
        setVerticalState({
          ...verticalState,
          mode: 'editing',
          shape: newShape
        });
        positionSizeEllipseDirtyRef.current = true;
        setWeldLocationShapes([]); // 手动垂直成像接管，清除 AI 椭圆
        saveShapeAsWeldLocation(newShape); // 立即持久化
        message.success("垂直成像已固定。可拖拽平移或左右拉伸");
        return;
      }

      // 2. 编辑模式：命中检测（只检测左右手柄和椭圆内部）
      if (verticalState.mode === 'editing' && verticalState.shape) {
        const s = verticalState.shape;
        const { right, isAxesSwapped: vSwapped } = getScreenBasisInSvg(rotation, flipH);
        const horizR = vSwapped ? s.ry : s.rx;
        // 垂直成像：只有屏幕左右两个手柄（9' 和 3'）
        const pLeft = { x: s.cx - horizR * right.x, y: s.cy - horizR * right.y };   // 9' 位置（屏幕最左）
        const pRight = { x: s.cx + horizR * right.x, y: s.cy + horizR * right.y };  // 3' 位置（屏幕最右）

        let action: VerticalDragState['type'] = null;
        if (hitTestRect(x, y, pLeft.x, pLeft.y)) action = 'resize-l';
        else if (hitTestRect(x, y, pRight.x, pRight.y)) action = 'resize-r';
        else if (hitTestEllipse(x, y, s)) action = 'move';

        if (action) {
          setVerticalState(prev => ({
            ...prev,
            drag: {
              active: true,
              type: action,
              startMouse: { x, y },
              startShape: { ...s }
            }
          }));
        }
      }
    }
    else if (activeTool === 'positionSize' && positionSizeType === 'positioning') {
      e.stopPropagation();
      e.preventDefault();
      const { x, y } = getImageCoordinates(e);
      setIsSettingPositioning(true);
      setTempOrigin({ x, y });
    }
    else if (activeTool === 'calibrate') {
      e.stopPropagation();
      e.preventDefault();
      const { x, y } = getImageCoordinates(e);
      setIsCalibrating(true);
      setCalibrateLine({ x1: x, y1: y, x2: x, y2: y });
    }
    else if (isPanMode) {
      setIsPanning(true);
      setPanStart({
        x: e.clientX - position.x,
        y: e.clientY - position.y
      });
      e.preventDefault();
    } else {
      handlers.onMouseDown && (handlers.onMouseDown as any)(e);
    }
  };

  // --- 鼠标移动 ---
  const handleMouseMoveWrapper = (e: React.MouseEvent<HTMLDivElement>) => {
    handleMouseMoveTracker(e);

    if (isPanning) {
      setPosition({
        x: e.clientX - panStart.x,
        y: e.clientY - panStart.y,
      });
      return;
    }

    if (ocrTargetField !== null && ocrDrawStart) {
      const { x: cx, y: cy } = getImageCoordinates(e);
      setOcrDrawRect({
        x: Math.min(ocrDrawStart.x, cx),
        y: Math.min(ocrDrawStart.y, cy),
        w: Math.abs(cx - ocrDrawStart.x),
        h: Math.abs(cy - ocrDrawStart.y),
      });
      return;
    }

    if (isSelectingDoubleWireResolutionPoints && activeTool === 'pan') {
      handleDoubleWireResolutionLineMove(e);
      return;
    }

    if (activeTool === 'defect') {
      if (drawingType === 'rect' && isDrawingDefect && defectStartPoint) {
        const { x: currX, y: currY } = getImageCoordinates(e);
        const newX = Math.min(defectStartPoint.x, currX);
        const newY = Math.min(defectStartPoint.y, currY);
        const newW = Math.abs(currX - defectStartPoint.x);
        const newH = Math.abs(currY - defectStartPoint.y);
        setCurrentDefectRect({ x: newX, y: newY, w: newW, h: newH });
      }
      else if (drawingType === 'polygon') {
        const coords = getImageCoordinates(e);
        setCursorInImage(coords);
      }
      else if (drawingType === 'circle' && isDrawingDefect && defectStartPoint) {
        const { x: currX, y: currY } = getImageCoordinates(e);
        const radius = Math.sqrt(Math.pow(currX - defectStartPoint.x, 2) + Math.pow(currY - defectStartPoint.y, 2));
        setCurrentDefectCircle({
          x: defectStartPoint.x,
          y: defectStartPoint.y,
          r: radius
        });
      }
    }
    else if (activeTool === 'positionSize' && positionSizeType === 'elliptical') {
      const { x, y } = getImageCoordinates(e);
      if (ellipseState.mode === 'placing' && ellipseState.shape) {
        // 放置中：跟随鼠标
        setEllipseState(prev => ({
          ...prev,
          shape: { ...prev.shape!, cx: x, cy: y }
        }));
      }
      else if (ellipseState.mode === 'editing' && ellipseState.drag.active && ellipseState.shape) {
        // 编辑中：拖拽处理
        const drag = ellipseState.drag;
        const dx = x - drag.startMouse.x;
        const dy = y - drag.startMouse.y;
        const s = ellipseState.shape;
        const startS = drag.startShape;

        let newShape = { ...s };

        if (drag.type === 'move') {
          newShape.cx = startS.cx + dx;
          newShape.cy = startS.cy + dy;
        } else if (drag.type === 'rotate') {
          const currentAngle = Math.atan2(y - s.cy, x - s.cx);
          const angleDiff = currentAngle - (drag.startRotationAngle || 0);
          // 保持 rotation 为弧度，与数学辅助函数（rotateVector, getRotatedPoint）
          // 和 SVG 渲染（rotate(rotation * 180 / Math.PI)）保持一致
          newShape.rotation = startS.rotation + angleDiff;
        } else {
          // 缩放逻辑：将世界坐标系中的鼠标增量转换到椭圆本地坐标系
          // 通过反向旋转 -startS.rotation，使增量与椭圆坐标轴对齐
          const localDelta = rotateVector(dx, dy, -startS.rotation);
          // 右侧/底部手柄：正向增加对应轴的半径
          // 左侧/顶部手柄：反向减少对应轴的半径（因为拖拽方向相反）
          if (drag.type === 'resize-r') newShape.rx = Math.max(10, startS.rx + localDelta.x);
          else if (drag.type === 'resize-l') newShape.rx = Math.max(10, startS.rx - localDelta.x);
          else if (drag.type === 'resize-b') newShape.ry = Math.max(10, startS.ry + localDelta.y);
          else if (drag.type === 'resize-t') newShape.ry = Math.max(10, startS.ry - localDelta.y);
        }
        setEllipseState(prev => ({ ...prev, shape: newShape }));
        recalculateDisplayedDefectMetrics(buildLiveWeldShapesFromShape(newShape));
      }
    }
    else if (activeTool === 'positionSize' && positionSizeType === 'vertical') {
      const { x, y } = getImageCoordinates(e);
      if (verticalState.mode === 'placing' && verticalState.shape) {
        // 放置中：跟随鼠标
        setVerticalState(prev => ({
          ...prev,
          shape: { ...prev.shape!, cx: x, cy: y }
        }));
      }
      else if (verticalState.mode === 'editing' && verticalState.drag.active && verticalState.shape) {
        // 编辑中：拖拽处理
        const drag = verticalState.drag;
        const dx = x - drag.startMouse.x;
        const dy = y - drag.startMouse.y;
        const s = verticalState.shape;
        const startS = drag.startShape;

        let newShape = { ...s };

        if (drag.type === 'move') {
          // 平移：直接移动中心点
          newShape.cx = startS.cx + dx;
          newShape.cy = startS.cy + dy;
        } else {
          // 屏幕左右拉伸：沿屏幕水平方向改变对应轴半径，短轴固定为 15，rotation 固定为 0
          const { right, isAxesSwapped: vSwapped } = getScreenBasisInSvg(rotation, flipH);
          const dHoriz = dx * right.x + dy * right.y;
          const startHorizR = vSwapped ? startS.ry : startS.rx;
          const nextHorizR = Math.max(
            30,
            drag.type === 'resize-r' ? startHorizR + dHoriz : startHorizR - dHoriz
          );
          if (vSwapped) {
            newShape.rx = 15;
            newShape.ry = nextHorizR;
          } else {
            newShape.rx = nextHorizR;
            newShape.ry = 15;
          }
          newShape.rotation = 0;
        }
        setVerticalState(prev => ({ ...prev, shape: newShape }));
        recalculateDisplayedDefectMetrics(buildLiveWeldShapesFromShape(newShape));
      }
    }
    else if (activeTool === 'positionSize' && positionSizeType === 'positioning' && isSettingPositioning) {
      const { x, y } = getImageCoordinates(e);
      setTempOrigin({ x, y });
    }
    else if (activeTool === 'setOrigin' && isSettingOrigin) {
      const { x, y } = getImageCoordinates(e);
      setTempOrigin({ x, y });
    }
    else if (activeTool === 'calibrate' && isCalibrating && calibrateLine) {
      const { x, y } = getImageCoordinates(e);
      setCalibrateLine({ ...calibrateLine, x2: x, y2: y });
    }
    else if (isPanning) {
      const newX = e.clientX - panStart.x;
      const newY = e.clientY - panStart.y;
      setPosition({ x: newX, y: newY });
    } else {
      handlers.onMouseMove && (handlers.onMouseMove as any)(e);
    }
  };

  // --- 鼠标松开 ---
  const handleMouseUpWrapper = (e: React.MouseEvent<HTMLDivElement>) => {
    if (isPanning) {
      setIsPanning(false);
      return;
    }

    if (isSelectingDoubleWireResolutionPoints && activeTool === 'pan') {
      handleDoubleWireResolutionLineEnd(e);
      return;
    }

    if (ocrTargetField !== null) {
      const field = ocrTargetField;
      const weldJointId = ocrTargetWeldJointId;
      setOcrTargetField(null);
      setOcrTargetWeldJointId(null);
      const rect = ocrDrawRect;
      setOcrDrawRect(null);
      setOcrDrawStart(null);
      if (rect && rect.w > 5 && rect.h > 5) {
        handleOcrRegionSelected(rect, field, weldJointId);
      }
      return;
    }

    if (activeTool === 'defect') {
      // --- 1. 矩形结束，触发弹窗 ---
      if (drawingType === 'rect' && isDrawingDefect && currentDefectRect) {
        setIsDrawingDefect(false);
        if (currentDefectRect.w > 2 && currentDefectRect.h > 2) {
          // 暂存形状，打开弹窗
          setPendingShape(currentDefectRect);
          setPendingShapeType('rect');
          setSelectedLabelCode(null); // 重置选择
          setSelectedLabelWeldJointId(resolveNewDefectWeldJointId(selectedWeldFilter, weldJoints));
          setLabelModalVisible(true);
        }
        setCurrentDefectRect(null);
        setDefectStartPoint(null);
      }
      // --- 2. 圆形结束，触发弹窗 ---
      else if (drawingType === 'circle' && isDrawingDefect && currentDefectCircle) {
        setIsDrawingDefect(false);
        if (currentDefectCircle.r > 2) {
          setPendingShape(currentDefectCircle);
          setPendingShapeType('circle');
          setSelectedLabelCode(null);
          setSelectedLabelWeldJointId(resolveNewDefectWeldJointId(selectedWeldFilter, weldJoints));
          setLabelModalVisible(true);
        }
        setCurrentDefectCircle(null);
        setDefectStartPoint(null);
      }
    }
    else if (activeTool === 'positionSize' && positionSizeType === 'elliptical') {
      if (ellipseState.drag.active && ellipseState.shape) {
        setEllipseState(prev => ({
          ...prev,
          drag: { ...prev.drag, active: false }
        }));
        // 拖动结束后立即持久化最新椭圆形状
        saveShapeAsWeldLocation(ellipseState.shape);
      }
    }
    else if (activeTool === 'positionSize' && positionSizeType === 'vertical') {
      if (verticalState.drag.active && verticalState.shape) {
        setVerticalState(prev => ({
          ...prev,
          drag: { ...prev.drag, active: false }
        }));
        // 拖动结束后立即持久化最新垂直成像形状
        saveShapeAsWeldLocation(verticalState.shape);
      }
    }
    else if (activeTool === 'positionSize' && positionSizeType === 'positioning' && isSettingPositioning && tempOrigin) {
      setIsSettingPositioning(false);
      // 先转为原图像素坐标，再正向变换到矫正后坐标系（与缺陷框坐标系一致）
      const rawCoords = calculateTrueCoordinates(tempOrigin.x, tempOrigin.y);
      const _corrR = selectedFile?.CorrectionRotation ?? 0;
      const _corrF = selectedFile?.CorrectionFlip ? -1 : 1;
      const _rawW = rawImageWidth > 0 ? rawImageWidth : originalSize.w;
      const _rawH = rawImageHeight > 0 ? rawImageHeight : originalSize.h;
      const corrCoords = forwardTransformPoint(rawCoords.x, rawCoords.y, _rawW, _rawH, _corrR, _corrF);
      setOriginPoint(corrCoords);
      positionSizeOriginDirtyRef.current = true;
      // 提示读数使用显示坐标系（与原点读数/位置文本一致）；存储仍为矫正坐标系
      const viewCoords = applyOrientationToPoint(rawCoords.x, rawCoords.y, _rawW, _rawH, viewOrientation);
      message.success(`定位标记已设置（坐标原点）: (${Math.round(viewCoords.x)}, ${Math.round(viewCoords.y)})`);
      setTempOrigin(null);
      // 立即持久化原点到数据库
      if (selectedFile) {
        const defectPositionData = {
          detected: true,
          positioning_type: 0,
          origin_x: corrCoords.x,
          origin_y: corrCoords.y,
          origin_text: null,
          detections: []
        };
        const defectPositionStr = JSON.stringify(defectPositionData);
        reportAPI.updateFileLocation(selectedFile.TaskFileId, { DefectPosition: defectPositionStr })
          .catch(() => message.error('坐标原点保存失败'));
        selectedFile.DefectPosition = defectPositionStr;
      }
      // 不切换工具，允许用户继续调整定位标记
    }
    else if (activeTool === 'setOrigin' && isSettingOrigin && tempOrigin) {
      setIsSettingOrigin(false);
      // 先转为原图像素坐标，再正向变换到矫正后坐标系（与缺陷框坐标系一致）
      const rawCoords = calculateTrueCoordinates(tempOrigin.x, tempOrigin.y);
      const _corrR = selectedFile?.CorrectionRotation ?? 0;
      const _corrF = selectedFile?.CorrectionFlip ? -1 : 1;
      const _rawW = rawImageWidth > 0 ? rawImageWidth : originalSize.w;
      const _rawH = rawImageHeight > 0 ? rawImageHeight : originalSize.h;
      const corrCoords = forwardTransformPoint(rawCoords.x, rawCoords.y, _rawW, _rawH, _corrR, _corrF);
      setOriginPoint(corrCoords);
      // 提示读数使用显示坐标系（与原点读数/位置文本一致）；存储仍为矫正坐标系
      const viewCoords = applyOrientationToPoint(rawCoords.x, rawCoords.y, _rawW, _rawH, viewOrientation);
      message.success(`坐标原点已设置: (${Math.round(viewCoords.x)}, ${Math.round(viewCoords.y)})`);
      setTempOrigin(null);
      setActiveTool('pan');
      // 持久化原点到数据库
      if (selectedFile) {
        const defectPositionData = {
          detected: true,
          positioning_type: 0,
          origin_x: corrCoords.x,
          origin_y: corrCoords.y,
          origin_text: null,
          detections: []
        };
        const defectPositionStr = JSON.stringify(defectPositionData);
        reportAPI.updateFileLocation(selectedFile.TaskFileId, { DefectPosition: defectPositionStr })
          .catch(() => message.error('坐标原点保存失败'));
        selectedFile.DefectPosition = defectPositionStr;
      }
    }
    else if (activeTool === 'calibrate' && isCalibrating && calibrateLine) {
      setIsCalibrating(false);
      // 将测量线的起止点转换为图片的真实坐标
      const p1 = calculateTrueCoordinates(calibrateLine.x1, calibrateLine.y1);
      const p2 = calculateTrueCoordinates(calibrateLine.x2, calibrateLine.y2);
      
      const dx = p2.x - p1.x;
      const dy = p2.y - p1.y;
      const dist = Math.sqrt(dx * dx + dy * dy);
      
      // 当实际距离大于5像素才认为有效，避免误触
      if (dist > 5) {
        setMeasuredPixelDistance(Math.round(dist)); // 四舍五入为整数
        setCalibrateModalVisible(true);
        setActualLength(null);
      } else {
        setCalibrateLine(null);
      }
    }
    else if (isPanning) {
      setIsPanning(false);
    } else {
      handlers.onMouseUp && (handlers.onMouseUp as any)(e);
    }
  };

  // --- 双击事件 (多边形结束绘制) ---
  const handleDoubleClickWrapper = (e: React.MouseEvent<HTMLDivElement>) => {
    if (activeTool === 'defect' && drawingType === 'polygon') {
      e.stopPropagation();
      e.preventDefault();

      if (currentPolygonPoints.length >= 3) {
        // --- 3. 多边形结束，触发弹窗 ---
        setPendingShape({ points: currentPolygonPoints });
        setPendingShapeType('polygon');
        setSelectedLabelCode(null);
        setSelectedLabelWeldJointId(resolveNewDefectWeldJointId(selectedWeldFilter, weldJoints));
        setLabelModalVisible(true);
      } else {
        message.warning("多边形至少需要3个点");
      }

      setCurrentPolygonPoints([]);
    }
  };

  const handleMouseLeaveWrapper = (e: React.MouseEvent<HTMLDivElement>) => {
    if (activeTool === 'setOrigin') setIsSettingOrigin(false);
    if (activeTool === 'positionSize' && positionSizeType === 'positioning') setIsSettingPositioning(false);
    if (isDrawingDoubleWireResolutionLine) {
      setIsDrawingDoubleWireResolutionLine(false);
      setDoubleWireResolutionLine(null);
    }
    if (isDrawingDefect) {
      setIsDrawingDefect(false);
      setCurrentDefectRect(null);
      setCurrentDefectCircle(null);
    }
    setCursorInImage(null);
    handlers.onMouseLeave && (handlers.onMouseLeave as any)(e);
  };

  const handleCalibrateConfirm = () => {
    if (actualLength && actualLength > 0 && measuredPixelDistance > 0) {
      const ratio = actualLength / measuredPixelDistance;
      const newPixelRatio = parseFloat(ratio.toFixed(4));
      
      // 保存至历史记录，以便能撤销定标操作
      updateAllDefects(defectRects, defectPolygons, defectCircles, true, newPixelRatio);
      
      message.success(`标定成功：1px ≈ ${newPixelRatio}mm`);
      setCalibrateModalVisible(false);
      setCalibrateLine(null);
      setActualLength(null);
      setMeasuredPixelDistance(0);
      // 如果是从测量距离触发的标定，标定完成后进入测量模式
      if (measureAfterCalibrate) {
        setActiveTool('measure');
        setMeasureAfterCalibrate(false);
      } else {
        setActiveTool('pan');
      }
    } else {
      message.warning('请输入有效的实际长度');
    }
  };

  const startCalibration = () => {
    setCalibratePromptModalVisible(false);
    setRecalibratePromptModalVisible(false);
    setSaveCalibratePromptVisible(false);
    setCalibrateModalVisible(false);
    setActualLength(null);
    setMeasuredPixelDistance(0);
    setCalibrateLine(null);
    setActiveTool('calibrate');
    message.info('请在图像上按住鼠标拖动，绘制定标线');
  };

  const handleMeasureToolClick = () => {
    if (activeTool === 'measure') {
      setActiveTool('pan');
      return;
    }

    setMeasureAfterCalibrate(false);
    setCalibrateLine(null);
    if (hasPixelCalibration) {
      setMeasureAfterCalibrate(false);
      setCalibratePromptModalVisible(false);
      setActiveTool('measure');
      return;
    }

    setCalibratePromptModalVisible(true);
  };

  const handleCalibrateToolClick = () => {
    if (activeTool === 'calibrate') {
      setActiveTool('pan');
      setCalibrateLine(null);
      return;
    }

    setMeasureAfterCalibrate(false);
    if (hasPixelCalibration) {
      setRecalibratePromptModalVisible(true);
      return;
    }

    startCalibration();
  };

  // --- 将当前椭圆/垂直成像 shape 持久化到 DB（可在放置确认、拖动结束、关闭时调用）---
  const saveShapeAsWeldLocation = (shape: EllipseShape) => {
    if (!selectedFile) return;
    const corrRotation = selectedFile.CorrectionRotation ?? 0;
    const corrFlipH = selectedFile.CorrectionFlip ? -1 : 1;
    const rawW = rawImageWidth > 0 ? rawImageWidth : originalSize.w;
    const rawH = rawImageHeight > 0 ? rawImageHeight : originalSize.h;
    const wR = (rawW > 0 && imgSize.w > 0) ? rawW / imgSize.w : 1;
    const hR = (rawH > 0 && imgSize.h > 0) ? rawH / imgSize.h : 1;
    const cosR = Math.cos(shape.rotation);
    const sinR = Math.sin(shape.rotation);
    const keypoints = Array.from({ length: 12 }, (_, i) => {
      const angle = -Math.PI / 2 + (i * Math.PI / 6);
      const lx = shape.rx * Math.cos(angle);
      const ly = shape.ry * Math.sin(angle);
      const kxDisp = shape.cx + lx * cosR - ly * sinR;
      const kyDisp = shape.cy + lx * sinR + ly * cosR;
      const { x, y } = forwardTransformPoint(kxDisp * wR, kyDisp * hR, rawW, rawH, corrRotation, corrFlipH);
      return { id: i + 1, x, y };
    });
    const xs = keypoints.map(k => k.x);
    const ys = keypoints.map(k => k.y);
    const bbox = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    const weldLocationData = [{ class: 'ellipse', confidence: 1.0, bbox, keypoints }];
    const weldLocationStr = JSON.stringify(weldLocationData);
    reportAPI.updateFileLocation(selectedFile.TaskFileId, { WeldLocation: weldLocationStr })
      .catch(() => message.error('椭圆位置保存失败'));
    selectedFile.WeldLocation = weldLocationStr;
    // 同步更新本地 weldLocationShapes（关闭工具后仍可显示保存的椭圆）
    setWeldLocationShapes([{
      x1: bbox[0], y1: bbox[1], x2: bbox[2], y2: bbox[3],
      keypoints: keypoints.map(k => ({ x: k.x, y: k.y }))
    }]);
  };

  // --- 位置和尺寸工具关闭：将手动标注的椭圆/原点保存到 DB 并更新本地状态 ---
  const handlePositionSizeClose = () => {
    setActiveTool('pan');
    if (!selectedFile) return;

    const corrRotation = selectedFile.CorrectionRotation ?? 0;
    const corrFlipH = selectedFile.CorrectionFlip ? -1 : 1;
    const rawW = rawImageWidth > 0 ? rawImageWidth : originalSize.w;
    const rawH = rawImageHeight > 0 ? rawImageHeight : originalSize.h;
    const wR = (rawW > 0 && imgSize.w > 0) ? rawW / imgSize.w : 1;
    const hR = (rawH > 0 && imgSize.h > 0) ? rawH / imgSize.h : 1;

    const payload: { WeldLocation?: string; DefectPosition?: string } = {};

    // --- 提交手动椭圆 / 垂直成像 ---
    const activeShape =
      (positionSizeEllipseDirtyRef.current && ellipseState.shape && ellipseState.mode === 'editing')
        ? ellipseState.shape
        : (positionSizeEllipseDirtyRef.current && verticalState.shape && verticalState.mode === 'editing')
          ? verticalState.shape
          : null;
    if (activeShape) {
      const shape = activeShape;
      const cosR = Math.cos(shape.rotation);
      const sinR = Math.sin(shape.rotation);
      // 生成 12 个时钟关键点（椭圆局部坐标 → display → raw → corrected）
      const keypoints = Array.from({ length: 12 }, (_, i) => {
        const angle = -Math.PI / 2 + (i * Math.PI / 6);
        const lx = shape.rx * Math.cos(angle);
        const ly = shape.ry * Math.sin(angle);
        const kxDisp = shape.cx + lx * cosR - ly * sinR;
        const kyDisp = shape.cy + lx * sinR + ly * cosR;
        const kxRaw = kxDisp * wR;
        const kyRaw = kyDisp * hR;
        const { x, y } = forwardTransformPoint(kxRaw, kyRaw, rawW, rawH, corrRotation, corrFlipH);
        return { id: i + 1, x, y };
      });
      const xs = keypoints.map(k => k.x);
      const ys = keypoints.map(k => k.y);
      const bbox = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      const weldLocationData = [{ class: 'ellipse', confidence: 1.0, bbox, keypoints }];
      payload.WeldLocation = JSON.stringify(weldLocationData);

      // 更新本地 weldLocationShapes
      setWeldLocationShapes([{
        x1: bbox[0], y1: bbox[1], x2: bbox[2], y2: bbox[3],
        keypoints: keypoints.map(k => ({ x: k.x, y: k.y }))
      }]);
      // 手动椭圆接管后，location_1 的原点不再生效
      setDefectOriginPoint(null);
      setDefectOriginMeta(null);
    }

    // --- 提交手动原点（定位标记成像） ---
    if (positionSizeOriginDirtyRef.current && originPoint) {
      // originPoint 已在矫正后坐标系中存储，无需再次 forwardTransformPoint
      const corrX = originPoint.x;
      const corrY = originPoint.y;
      const defectPositionData = {
        detected: true,
        positioning_type: 0,
        origin_x: corrX,
        origin_y: corrY,
        origin_text: null,
        detections: []
      };
      payload.DefectPosition = JSON.stringify(defectPositionData);

      // 将原点转入 defectOriginPoint（持久显示）
      // 注意：不清除 originPoint，避免退出后 effectiveOrigin 因 weldLocationShapes 互斥逻辑变为 null（Issue 3）
      setDefectOriginPoint({ x: corrX, y: corrY });
      setDefectOriginMeta({ positioningType: 0, originText: null });

      // 定位标记成像接管后，清除 AI 椭圆（Issue 2：避免原图椭圆残留）
      setWeldLocationShapes([]);
      payload.WeldLocation = '[]';
    }

    // 重置脏标记
    positionSizeEllipseDirtyRef.current = false;
    positionSizeOriginDirtyRef.current = false;

    if (Object.keys(payload).length > 0) {
      reportAPI.updateFileLocation(selectedFile.TaskFileId, payload)
        .then(() => message.success('位置信息已保存'))
        .catch(() => message.error('位置信息保存失败'));
    }
  };

  // --- 3. 确认缺陷分类，保存最终数据 ---
  const handleLabelConfirm = () => {
    if (!selectedLabelCode || !pendingShape) {
      message.warning("请选择缺陷类型");
      return;
    }

    const defectType = DEFECT_TYPES.find(d => d.code === selectedLabelCode);
    const color = defectType?.color || '#f5222d';
    const label = defectType?.name || '未知';

    // 初始化额外信息，实际场景中可能从几何计算得出
    const defaultExtra = {
      position: '',
      size: '',
      quality: getAutoGrade(label), // 裂纹、未熔合按标准直接判Ⅳ级，其余人工评定
      remark: '',
      // 优先使用弹窗选定焊口，其次自动归属当前选中的具体焊口，单焊口时自动归入该焊口
      weldJointId: resolveNewDefectWeldJointId(selectedWeldFilter, weldJoints, selectedLabelWeldJointId),
    };

    // 确定当前有效的0点（原点）：优先使用手动设置的 originPoint，其次使用 AI 检测的 defectOriginPoint
    // 原点坐标存储在矫正后坐标系中（与缺陷框坐标系一致）
    // location_0 和 location_1 互斥：若已有 location_0 椭圆关键点，则不使用 location_1 的原点
    const isEllipseActive = weldLocationShapes.length > 0 || (activeTool === 'positionSize' && (positionSizeType === 'elliptical' || positionSizeType === 'vertical'));
    const effectiveOrigin = isEllipseActive ? null : (originPoint || defectOriginPoint);
    // 0点来源标签：手动设置用'+'，AI边缘标记用识别文本，其余用'+'
    const effectiveOriginLabel = originPoint
      ? '+'
      : (defectOriginMeta?.positioningType === 1 && defectOriginMeta.originText ? defectOriginMeta.originText : '+');

    // 用户标注坐标来自 getImageCoordinates()，在原图（Canvas 本地）坐标系中。
    // 存储需与 AI 检测结果保持一致，即矫正后坐标系（CorrectionRotation/Flip 已应用）。
    // 当存在矫正变换时，需将原图坐标正向变换到矫正后坐标系。
    const corrRotation = selectedFile?.CorrectionRotation ?? 0;
    const corrFlipH = selectedFile?.CorrectionFlip ? -1 : 1;
    const needsFwdTransform = corrRotation !== 0 || corrFlipH === -1;

    if (pendingShapeType === 'rect') {
      // 先转换到原图像素坐标，再正向变换到矫正后坐标系
      let rx1 = pendingShape.x * widthRatio;
      let ry1 = pendingShape.y * heightRatio;
      let rx2 = (pendingShape.x + pendingShape.w) * widthRatio;
      let ry2 = (pendingShape.y + pendingShape.h) * heightRatio;

      if (needsFwdTransform) {
        const p1 = forwardTransformPoint(rx1, ry1, trueImageW, trueImageH, corrRotation, corrFlipH);
        const p2 = forwardTransformPoint(rx2, ry2, trueImageW, trueImageH, corrRotation, corrFlipH);
        rx1 = Math.min(p1.x, p2.x); ry1 = Math.min(p1.y, p2.y);
        rx2 = Math.max(p1.x, p2.x); ry2 = Math.max(p1.y, p2.y);
      }

      const trueW = rx2 - rx1;
      const trueH = ry2 - ry1;

      const sizeStr = calculateStandardDefectSize({
        geometry: { type: 'rect', x: rx1, y: ry1, w: trueW, h: trueH },
        label,
        pixelRatio,
        hasPixelCalibration,
      });

      // 自动计算位置（基于0点的X轴距离，显示坐标系）
      const posStr = getViewLinearPosition(rx1, ry1, rx2, ry2, effectiveOrigin, effectiveOriginLabel);

      // 椭圆时钟位置（大口径管，存在焊缝椭圆时追加，显示坐标系）
      const rectCenterX = (rx1 + rx2) / 2;
      const rectCenterY = (ry1 + ry2) / 2;
      const rectClockPos = getViewClockStr(weldLocationShapes, rectCenterX, rectCenterY);
      const rectFinalPos = [posStr, rectClockPos].filter(Boolean).join(' ');

      const newRect: SavedRect = {
        ...pendingShape,
        x: rx1, y: ry1, w: trueW, h: trueH,
        label, color, ...defaultExtra, size: sizeStr, position: rectFinalPos,
        _positionMode: 'auto', _positionLinear: posStr, _positionClock: rectClockPos
      };
      updateAllDefects([...defectRects, newRect], defectPolygons, defectCircles, true, pixelRatio);
    } else if (pendingShapeType === 'polygon') {
      const newPoints = pendingShape.points.map((p: { x: number; y: number }) => {
        const rawX = p.x * widthRatio;
        const rawY = p.y * heightRatio;
        if (needsFwdTransform) {
          return forwardTransformPoint(rawX, rawY, trueImageW, trueImageH, corrRotation, corrFlipH);
        }
        return { x: rawX, y: rawY };
      });

      const sizeStr = calculateStandardDefectSize({
        geometry: { type: 'polygon', points: newPoints },
        label,
        pixelRatio,
        hasPixelCalibration,
      });

      // 自动计算位置（多边形：取变换后点的 X 极值）
      const polyXs = newPoints.map((p: { x: number; y: number }) => p.x);
      const polyYs = newPoints.map((p: { x: number; y: number }) => p.y);
      const polyMinX = Math.min(...polyXs);
      const polyMaxX = Math.max(...polyXs);
      const polyPosStr = getViewLinearPosition(
        polyMinX, Math.min(...polyYs), polyMaxX, Math.max(...polyYs),
        effectiveOrigin, effectiveOriginLabel
      );

      // 椭圆时钟位置（大口径管，显示坐标系）
      const polyCenterX = (polyMinX + polyMaxX) / 2;
      const polyCenterY = (Math.min(...polyYs) + Math.max(...polyYs)) / 2;
      const polyClockPos = getViewClockStr(weldLocationShapes, polyCenterX, polyCenterY);
      const polyFinalPos = [polyPosStr, polyClockPos].filter(Boolean).join(' ');

      const newPoly: SavedPolygon = {
        points: newPoints,
        label, color, ...defaultExtra, size: sizeStr, position: polyFinalPos,
        _positionMode: 'auto', _positionLinear: polyPosStr, _positionClock: polyClockPos
      };
      updateAllDefects(defectRects, [...defectPolygons, newPoly], defectCircles, true, pixelRatio);
    } else if (pendingShapeType === 'circle') {
      let cx = pendingShape.x * widthRatio;
      let cy = pendingShape.y * heightRatio;
      if (needsFwdTransform) {
        ({ x: cx, y: cy } = forwardTransformPoint(cx, cy, trueImageW, trueImageH, corrRotation, corrFlipH));
      }
      const trueR = pendingShape.r * widthRatio;

      const sizeStr = calculateStandardDefectSize({
        geometry: { type: 'circle', x: cx, y: cy, r: trueR },
        label,
        pixelRatio,
        hasPixelCalibration,
      });

      // 自动计算位置（圆形：左边 = cx - r，右边 = cx + r）
      const circlePosStr = getViewLinearPosition(
        cx - trueR, cy - trueR, cx + trueR, cy + trueR,
        effectiveOrigin, effectiveOriginLabel
      );

      // 椭圆时钟位置（大口径管，显示坐标系）
      const circleClockPos = getViewClockStr(weldLocationShapes, cx, cy);
      const circleFinalPos = [circlePosStr, circleClockPos].filter(Boolean).join(' ');

      const newCircle: SavedCircle = {
        ...pendingShape,
        x: cx, y: cy,
        r: trueR,
        label, color, ...defaultExtra, size: sizeStr, position: circleFinalPos,
        _positionMode: 'auto', _positionLinear: circlePosStr, _positionClock: circleClockPos
      };
      updateAllDefects(defectRects, defectPolygons, [...defectCircles, newCircle], true, pixelRatio);
    }

    // 确保新标注的缺陷在画布可见
    if (!showDefectsOnCanvas) {
      setShowDefectsOnCanvas(true);
    }

    // 关闭弹窗并清理
    setLabelModalVisible(false);
    setPendingShape(null);
    setSelectedLabelCode(null);
    setSelectedLabelWeldJointId(undefined);
    message.success(`已标记为: ${label}`);
  };

  const handleSaveDefect = () => {
    message.success(`标注数据已保存: ${defectRects.length}个矩形, ${defectPolygons.length}个多边形, ${defectCircles.length}个圆形`);
    setActiveTool('pan');
  };

  const paginatedFiles = useMemo(() => {
    const start = (currentPage - 1) * pageSize;
    return files.slice(start, start + pageSize);
  }, [files, currentPage, pageSize]);

  useEffect(() => {
    if (files.length > 0 && !selectedFile) {
      console.log("Navigation disabled in internal viewer");
    }
  }, [files]);

  // 使用 useRef 保存之前的 TaskFileId，避免重复加载
  const prevTaskFileIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (selectedFile && selectedFile.TaskFileId !== prevTaskFileIdRef.current) {
      isInitialLoadRef.current = true;
      cancelAutoSaveFilmInfo();
      cancelAutoSaveDefects();
      cancelAutoSaveWeldJoints();

      // 切换瞬间，如果当前图片是就绪的（说明是旧图），则标记为重置中，防止闪烁
      // 如果当前图片本身就不就绪（如首屏加载），则不需要锁，否则会导致死锁（因为解锁逻辑依赖 imageReady 变 false 的动作）
      if (imageReady) {
        isImageResetingRef.current = true;
      }

      // 记录当前处理的文件ID
      prevTaskFileIdRef.current = selectedFile.TaskFileId;

      // 从后端加载底片信息字段
      const initialFilmInfo = buildInitialFilmInfo(selectedFile);
      filmInfoForm.setFieldsValue(initialFilmInfo);
      originalFilmInfoRef.current = initialFilmInfo;

      // 从后端加载焊口列表（一张底片可关联多个焊口编号）；
      // 即使没有识别出焊口编号，也始终显示一行空输入框供录入
      const loadedWeldJoints = buildInitialWeldJoints(selectedFile);
      const initialWeldJoints = loadedWeldJoints.length > 0
        ? loadedWeldJoints
        : [{ id: createWeldJointId(), weldNo: '' }];
      setWeldJoints(initialWeldJoints);
      originalWeldJointsRef.current = initialWeldJoints;
      setSelectedWeldFilter(getDefaultWeldFilter(initialWeldJoints));

      // 从 VisionResult 解析 IQI 可视化数据（不单独存 DB，直接读推理结果 JSON）
      setIqiVisualization(parseIqiVisualization(selectedFile.VisionResult));
      setFilmDensityRegions(parseFilmDensityRegions(selectedFile.VisionResult));

      // 立即清空缺陷列表，防止在加载新数据前显示旧数据或发生时序闪烁
      setDefectRects([]);
      setDefectCircles([]);
      setDefectPolygons([]);

      // 从后端加载缺陷记录
      const requestedTaskFileId = selectedFile.TaskFileId;
      defectRecordAPI.getByTaskFileId(requestedTaskFileId).then(resp => {
        if (prevTaskFileIdRef.current !== requestedTaskFileId) return;

        // 在加载回调中同步解析本张图片的0点（优先 originPoint state，降级读取 selectedFile.DefectPosition）
        // 不能依赖 defectOriginPoint state（它在 setDefectOriginPoint 之后才更新，异步竞争）
        // 同理，直接解析 WeldLocation，不能依赖 weldLocationShapes state（异步竞争）
        const loadTimeWeldShapes = parseWeldLocationShapes(selectedFile?.WeldLocation);
        const parsedDefectOrigin = parseDefectOrigin(selectedFile?.DefectPosition);

        let loadTimeOrigin: { x: number; y: number } | null = originPoint;
        let loadTimeOriginLabel = '+';
        // location_0 和 location_1 互斥：若 location_0 有检测结果，则不从 location_1（DefectPosition）读取原点
        if (!loadTimeOrigin && loadTimeWeldShapes.length === 0) {
          loadTimeOrigin = parsedDefectOrigin.point;
        }

        if (resp.Data && resp.Data.length > 0) {
          const loadTimeCorrOrientation = orientationFromCorrection(
            selectedFile?.CorrectionRotation,
            selectedFile?.CorrectionFlip
          );
          const loadTimeViewOrientation = buildInitialImageTransform(selectedFile).orientation;
          const hydratedDefects = hydrateDefectRecords({
            defectRecords: resp.Data,
            weldShapes: loadTimeWeldShapes,
            originPoint: loadTimeOrigin,
            originLabel: loadTimeOriginLabel,
            pixelRatio,
            hasPixelCalibration,
            defectTypes: DEFECT_TYPES,
            corrOrientation: loadTimeCorrOrientation,
            viewOrientation: loadTimeViewOrientation,
          });

          setDefectRects(hydratedDefects.rects);
          setDefectCircles(hydratedDefects.circles);
          setDefectPolygons(hydratedDefects.polygons);
          setSelectedWeldFilter(
            getDefaultWeldFilter(initialWeldJoints, [
              ...hydratedDefects.rects,
              ...hydratedDefects.circles,
              ...hydratedDefects.polygons,
            ])
          );

          // 初始化原始数据Ref
          const initialSnapshot = {
            rects: JSON.parse(JSON.stringify(hydratedDefects.rects)),
            polygons: JSON.parse(JSON.stringify(hydratedDefects.polygons)),
            circles: JSON.parse(JSON.stringify(hydratedDefects.circles)),
            pixelRatio: 0
          };
          originalDefectsRef.current = initialSnapshot;

          // 初始化历史记录：放入初始状态
          updateHistoryState([initialSnapshot], 0);
        } else {
          setDefectRects([]);
          setDefectCircles([]);
          setDefectPolygons([]);
          setSelectedWeldFilter(getDefaultWeldFilter(initialWeldJoints, []));
          const emptySnapshot = createEmptyHistorySnapshot<SavedRect, SavedPolygon, SavedCircle>();
          originalDefectsRef.current = emptySnapshot;
          updateHistoryState([emptySnapshot], 0);
        }
        // 加载完成后延迟标记，允许后续用户操作触发自动保存
        setTimeout(() => { isInitialLoadRef.current = false; }, 100);
      }).catch(() => {
        if (prevTaskFileIdRef.current !== requestedTaskFileId) return;
        setDefectRects([]);
        setDefectCircles([]);
        setDefectPolygons([]);
        setSelectedWeldFilter(getDefaultWeldFilter(initialWeldJoints, []));
        const emptySnapshot = createEmptyHistorySnapshot<SavedRect, SavedPolygon, SavedCircle>();
        originalDefectsRef.current = emptySnapshot;
        updateHistoryState([emptySnapshot], 0);
        setTimeout(() => { isInitialLoadRef.current = false; }, 100);
      });

      // 解析焊缝位置检测结果（B路径，来自 location_0.pt，12个关键点拟合椭圆）
      const parsedWeldShapes = parseWeldLocationShapes(selectedFile?.WeldLocation);
      setWeldLocationShapes(parsedWeldShapes);

      // 解析缺陷位置检测2结果（D路径，来自 location_1.pt，center_mark 十字架或边缘标记）
      // location_0 和 location_1 互斥：若 location_0 有检测结果（椭圆关键点），则忽略 location_1 的原点
      if (parsedWeldShapes.length === 0) {
        const parsedOrigin = parseDefectOrigin(selectedFile?.DefectPosition);
        setDefectOriginPoint(parsedOrigin.point);
        setDefectOriginMeta(parsedOrigin.meta);
      } else {
        setDefectOriginPoint(null);
        setDefectOriginMeta(null);
      }

      // 立即重置图片就绪状态，确保缺陷信息隐藏，直到新图片渲染完成
      resetImageReady();

      autoFitFileIdRef.current = null; // 重置，允许新图片触发自动适配
      resetWindow(); // 每张图片恢复各自的默认窗位窗宽
      setScale(1);
      setPixelRatio(0); // 每次切换图片，重置物理尺寸定标比例
      // 使用矫正信息初始化旋转/翻转，让图片以正确方向显示
      const initialImageTransform = buildInitialImageTransform(selectedFile);
      setViewOrientation(initialImageTransform.orientation);
      // 每次切换图片默认不开启负片
      setIsNegative(false);
      setPosition(initialImageTransform.position);
      setCalibratePromptModalVisible(false);
      setRecalibratePromptModalVisible(false);
      setSaveCalibratePromptVisible(false);
      setCalibrateModalVisible(false);
      setMeasureAfterCalibrate(false);
      setMeasuredPixelDistance(0);
      setActualLength(null);
      setCalibrateLine(null);
      setOriginPoint(null);
      setTempOrigin(null);
      setCurrentPolygonPoints([]);
      setShowDefectList(true); // 每次切换文件，默认展开缺陷列表
      setShowFilmInfo(true);   // 每次切换文件，默认展开底片信息
      setShowDefectsOnCanvas(true); // 切换底片自动恢复缺陷叠加显示，防止漏检
      setOcrTargetField(null); // 切换文件时退出OCR模式
      setOcrTargetWeldJointId(null);
      setOcrDrawRect(null);
      setOcrDrawStart(null);
      setIsSelectingDoubleWireResolutionPoints(false);
      setDoubleWireResolutionLine(null);
      setIsDrawingDoubleWireResolutionLine(false);
      setIsComputingDoubleWireResolution(false);
      setDoubleWireVisualization(null);
      // 重置工具状态
      setActiveTool('pan');
      setIsSettingOrigin(false);
      setIsSettingPositioning(false);
      setPositionSizeType(null);
      positionSizeEllipseDirtyRef.current = false;
      positionSizeOriginDirtyRef.current = false;
      setEllipseState(createIdleEllipseToolState());
      setVerticalState(createIdleVerticalToolState());
      setIsDrawingDefect(false);
      setDefectStartPoint(null);
      setCurrentDefectRect(null);
      setCurrentDefectCircle(null);
      setPendingShape(null);
      setLabelModalVisible(false);
      setSelectedLabelCode(null);
      setSelectedLabelWeldJointId(undefined);
      setHoveredDefectKey(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedFile?.TaskFileId]);

  // --- 监听缺陷数组变化，触发自动保存（跳过初始加载）---
  useEffect(() => {
    if (isInitialLoadRef.current || !selectedFile) return;
    autoSaveDefects();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defectRects, defectPolygons, defectCircles, pixelRatio]);

  // --- 监听焊口列表变化，触发自动保存（跳过初始加载）---
  useEffect(() => {
    if (isInitialLoadRef.current || !selectedFile) return;
    autoSaveWeldJoints();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [weldJoints]);

  // --- 将手动绘制中的椭圆/垂直成像实时转换为矫正坐标系下的 WeldLocationRect，
  //     供位置重计算 effect 使用（避免等到关闭工具才更新）---
  const liveEllipseWeldShapes = useMemo((): WeldLocationRect[] => {
    const isEllipseEditing = activeTool === 'positionSize' && positionSizeType === 'elliptical'
      && ellipseState.mode === 'editing' && ellipseState.shape != null;
    const isVerticalEditing = activeTool === 'positionSize' && positionSizeType === 'vertical'
      && verticalState.mode === 'editing' && verticalState.shape != null;
    if (!isEllipseEditing && !isVerticalEditing) return [];
    const shape = isEllipseEditing ? ellipseState.shape! : verticalState.shape!;
    const corrRotation = selectedFile?.CorrectionRotation ?? 0;
    const corrFlipH = selectedFile?.CorrectionFlip ? -1 : 1;
    const rawW = rawImageWidth > 0 ? rawImageWidth : originalSize.w;
    const rawH = rawImageHeight > 0 ? rawImageHeight : originalSize.h;
    const wR = (rawW > 0 && imgSize.w > 0) ? rawW / imgSize.w : 1;
    const hR = (rawH > 0 && imgSize.h > 0) ? rawH / imgSize.h : 1;
    const cosR = Math.cos(shape.rotation);
    const sinR = Math.sin(shape.rotation);
    const keypoints = Array.from({ length: 12 }, (_, i) => {
      const angle = -Math.PI / 2 + (i * Math.PI / 6);
      const lx = shape.rx * Math.cos(angle);
      const ly = shape.ry * Math.sin(angle);
      const kxDisp = shape.cx + lx * cosR - ly * sinR;
      const kyDisp = shape.cy + lx * sinR + ly * cosR;
      return forwardTransformPoint(kxDisp * wR, kyDisp * hR, rawW, rawH, corrRotation, corrFlipH);
    });
    const xs = keypoints.map(k => k.x);
    const ys = keypoints.map(k => k.y);
    return [{ x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys), keypoints }];
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTool, positionSizeType, ellipseState.mode, ellipseState.shape, verticalState.mode, verticalState.shape,
      selectedFile?.CorrectionRotation, selectedFile?.CorrectionFlip, rawImageWidth, rawImageHeight,
      originalSize.w, originalSize.h, imgSize.w, imgSize.h]);

  // --- 监听 pixelRatio / originPoint / defectOriginPoint / 视图方向变化，
  //     重新计算所有缺陷的尺寸（mm/px²）和位置（+->X~Ypx/mm，显示坐标系）---
  // 旋转/镜像后位置随新方向重算，并经缺陷自动保存落库，与报告输出保持一致
  useEffect(() => {
    recalculateDisplayedDefectMetrics();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pixelRatio, originPoint, defectOriginPoint, weldLocationShapes, activeTool, positionSizeType, liveEllipseWeldShapes,
      // 视图方向与原图尺寸影响显示坐标系换算：尺寸就绪/方向变化后需重算位置
      viewOrientation, rawImageWidth, rawImageHeight, originalSize]);

  const handleSelectAll = (checked: boolean) => {
    if (checked) {
      setSelectedIds(new Set(files.map(f => f.TaskFileId)));
    } else {
      setSelectedIds(new Set());
    }
  };

  const handleSelectOne = (id: string, checked: boolean) => {
    const newSelected = new Set(selectedIds);
    if (checked) newSelected.add(id);
    else newSelected.delete(id);
    setSelectedIds(newSelected);
  };

  const handleBatchConfirm = async () => {
    if (selectedIds.size === 0) {
      message.warning("请先选择要确认的文件");
      return;
    }
    try {
      await reportAPI.batchConfirmFiles(Array.from(selectedIds));
      message.success(`成功批量确认 ${selectedIds.size} 个文件`);
      setSelectedIds(new Set());
      refreshFiles();
    } catch (err) {
      console.error(err);
    }
  };

  const [isNegative, setIsNegative] = useState(false);

  const executeSave = async () => {
    if (!selectedFile) return;
    try {
      const infoValues = await filmInfoForm.validateFields() as FilmInfoFormValues;
      await saveReviewSession({
        selectedFile,
        taskFileId: selectedFile.TaskFileId,
        filmInfoValues: infoValues,
        weldJoints,
        weldJointApi: weldJointAPI,
        originPoint,
        reportApi: reportAPI,
        defectRecordApi: defectRecordAPI,
        defectRects,
        defectPolygons,
        defectCircles,
      });

      message.success("保存并确认成功");
      refreshFiles();
      onFileSaved?.();

      const currentIndex = files.findIndex(f => f.TaskFileId === selectedFile.TaskFileId);
      if (currentIndex < files.length - 1) {
        console.log("Navigation disabled in internal viewer");
        const nextPageIndex = Math.floor((currentIndex + 1) / pageSize) + 1;
        if (nextPageIndex !== currentPage) {
          setCurrentPage(nextPageIndex);
        }
      }
    } catch (err) {
      console.error(err);
      message.error("保存失败，请重试");
    }
  };

  const handleSaveClick = () => {
    if (!selectedFile) return;
    if (!hasPixelCalibration) {
      setSaveCalibratePromptVisible(true);
      return;
    }
    void executeSave();
  };

  // --- 自动保存：底片信息（防抖 1 秒）---
  const { run: autoSaveFilmInfo, cancel: cancelAutoSaveFilmInfo } = useDebounceFn(
    async () => {
      if (!selectedFile) return;
      try {
        const values = await filmInfoForm.validateFields() as FilmInfoFormValues;
        await reportAPI.reviewFile(
          selectedFile.TaskFileId,
          buildReviewFilePayload(selectedFile, values)
        );
        syncFilmInfoToTaskFile(selectedFile, values);
        console.log('底片信息已自动保存');
      } catch (err) {
        console.error('自动保存底片信息失败:', err);
      }
    },
    { wait: 1000 }
  );

  // --- 自动保存：缺陷记录（防抖 500ms）---
  const { run: autoSaveDefects, cancel: cancelAutoSaveDefects } = useDebounceFn(
    async () => {
      if (!selectedFile) return;
      try {
        await persistDefectRecords({
          taskFileId: selectedFile.TaskFileId,
          defectRects,
          defectPolygons,
          defectCircles,
          defectRecordApi: defectRecordAPI,
        });
        console.log('缺陷记录已自动保存');
      } catch (err) {
        console.error('自动保存缺陷记录失败:', err);
      }
    },
    { wait: 500 }
  );

  // --- 自动保存：焊口列表（防抖 500ms）---
  const { run: autoSaveWeldJoints, cancel: cancelAutoSaveWeldJoints } = useDebounceFn(
    async () => {
      if (!selectedFile) return;
      try {
        await persistWeldJoints({
          taskFileId: selectedFile.TaskFileId,
          weldJoints,
          weldJointApi: weldJointAPI,
        });
        syncWeldJointsToTaskFile(selectedFile, weldJoints);
        console.log('焊口列表已自动保存');
      } catch (err) {
        console.error('自动保存焊口列表失败:', err);
      }
    },
    { wait: 500 }
  );

  // --- 自动保存：用户矫正方向（防抖 500ms）---
  // 所见方向即工作方向：工具栏旋转/镜像立即生效并持久化，下次打开直接呈现矫正后的方向
  const { run: autoSaveOrientation, flush: flushAutoSaveOrientation } = useDebounceFn(
    async (taskFileId: string, orientation: Orientation) => {
      try {
        await reportAPI.updateFileOrientation(taskFileId, {
          UserRotation: orientation.rotation,
          UserFlip: orientation.flip,
        });
        console.log('用户矫正方向已自动保存');
      } catch (err) {
        console.error('自动保存用户矫正方向失败:', err);
      }
    },
    { wait: 500 }
  );

  const applyOrientationOp = (op: (o: Orientation) => Orientation) => {
    const next = op(viewOrientation);
    isInitialLoadRef.current = false;
    setViewOrientation(next);
    if (selectedFile) {
      // 同步到本地 TaskFile，切换文件再切回时无需重新拉取也能保持方向
      selectedFile.UserRotation = next.rotation;
      selectedFile.UserFlip = next.flip;
      autoSaveOrientation(selectedFile.TaskFileId, next);
    }
  };

  useEffect(() => {
    return () => {
      cancelAutoSaveFilmInfo();
      cancelAutoSaveDefects();
      cancelAutoSaveWeldJoints();
      // 方向保存不丢弃，卸载前立即执行挂起的持久化
      flushAutoSaveOrientation();
    };
  }, [cancelAutoSaveDefects, cancelAutoSaveFilmInfo, cancelAutoSaveWeldJoints, flushAutoSaveOrientation]);

  // 使用 Hook 返回的同步尺寸计算比例，避免 useEffect 更新 originalSize 带来的渲染延迟（闪烁根本原因）
  const trueImageW = rawImageWidth > 0 ? rawImageWidth : originalSize.w;
  const trueImageH = rawImageHeight > 0 ? rawImageHeight : originalSize.h;

  const widthRatio = (trueImageW > 0 && imgSize.w > 0) ? (trueImageW / imgSize.w) : 1;
  const heightRatio = (trueImageH > 0 && imgSize.h > 0) ? (trueImageH / imgSize.h) : 1;
  const hasIqiVisualization =
    iqiVisualization.roi_polygon_xy.length > 0 ||
    iqiVisualization.plate_text_items_selected.length > 0 ||
    iqiVisualization.wire_lines.length > 0;
  const hasFilmDensityRegions = filmDensityRegions.length > 0;

  // 旋转90°/270°后，水平轴对应原图高度、垂直轴对应原图宽度，标尺需交换 ratio 和 maxImageSize
  const corrNormR = ((rotation % 360) + 360) % 360;
  const isAxesSwapped = corrNormR === 90 || corrNormR === 270;
  const rulerHorizRatio = isAxesSwapped ? heightRatio : widthRatio;
  const rulerVertRatio = isAxesSwapped ? widthRatio : heightRatio;
  const rulerHorizMax = isAxesSwapped ? trueImageH : trueImageW;
  const rulerVertMax = isAxesSwapped ? trueImageW : trueImageH;

  // 状态栏"图像尺寸"按显示坐标系展示（90°/270°时宽高互换）
  const displayImageSize = orientedSize(originalSize.w, originalSize.h, viewOrientation);

  const displayOrigin = useMemo(() => {
    // 原点读数统一显示为"显示坐标系"（当前工作方向 + 原图像素单位）
    if ((activeTool === 'setOrigin' || (activeTool === 'positionSize' && positionSizeType === 'positioning')) && tempOrigin) {
      const rawCoords = calculateTrueCoordinates(tempOrigin.x, tempOrigin.y);
      const _rawW = rawImageWidth > 0 ? rawImageWidth : originalSize.w;
      const _rawH = rawImageHeight > 0 ? rawImageHeight : originalSize.h;
      return applyOrientationToPoint(rawCoords.x, rawCoords.y, _rawW, _rawH, viewOrientation);
    }
    // originPoint 存储在矫正坐标系；换算到显示坐标系后展示；fallback 到 AI 检测原点
    const stored = originPoint || defectOriginPoint;
    return stored ? correctedToViewPoint(stored.x, stored.y) : { x: 0, y: 0 };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTool, positionSizeType, tempOrigin, originPoint, defectOriginPoint, originalSize, imgSize, selectedFile, rawImageWidth, rawImageHeight, viewOrientation]);

  const getScreenUprightTextTransform = useCallback((tx: number, ty: number) => {
    const normCSS = ((rotation % 360) + 360) % 360;
    const transforms: string[] = [];

    if (normCSS !== 0) {
      transforms.push(`rotate(${-normCSS}, ${tx}, ${ty})`);
    }

    if (flipH === -1 || flipV === -1) {
      const translateX = flipH === -1 ? 2 * tx : 0;
      const translateY = flipV === -1 ? 2 * ty : 0;
      transforms.push(`translate(${translateX}, ${translateY}) scale(${flipH}, ${flipV})`);
    }

    return transforms.length > 0 ? transforms.join(' ') : undefined;
  }, [rotation, flipH, flipV]);

  // --- 更新缺陷信息的辅助函数 ---
  const updateDefectInfo = (
    type: 'rect' | 'polygon' | 'circle',
    index: number,
    field: keyof DefectBase,
    value: any
  ) => {
    if (type === 'rect') {
      const newArr = [...defectRects];
      if (field === 'label') {
        // 如果是修改类型，同时更新颜色，并按新类型重算标准尺寸（非人工手填值时）
        const match = DEFECT_TYPES.find(d => d.name === value);
        if (match) {
          newArr[index].color = match.color;
        }
        newArr[index].quality = resolveGradeAfterLabelChange(
          newArr[index].label, String(value || ''), newArr[index].quality
        );
        if (isAutoCalculatedSize(newArr[index].size)) {
          const item = newArr[index];
          newArr[index].size = calculateStandardDefectSize({
            geometry: { type: 'rect', x: item.x, y: item.y, w: item.w, h: item.h },
            label: String(value || ''),
            pixelRatio,
            hasPixelCalibration,
          });
        }
      }
      (newArr[index] as any)[field] = value;
      if (field === 'position') {
        const parsed = parseStoredPosition(String(value || ''));
        newArr[index]._positionMode = 'manual';
        newArr[index]._positionLinear = parsed.linear;
        newArr[index]._positionClock = parsed.clock;
      }
      // 调用统一更新函数（包含历史记录）
      updateAllDefects(newArr, defectPolygons, defectCircles, true);
    } else if (type === 'polygon') {
      const newArr = [...defectPolygons];
      if (field === 'label') {
        const match = DEFECT_TYPES.find(d => d.name === value);
        if (match) newArr[index].color = match.color;
        newArr[index].quality = resolveGradeAfterLabelChange(
          newArr[index].label, String(value || ''), newArr[index].quality
        );
        if (isAutoCalculatedSize(newArr[index].size)) {
          newArr[index].size = calculateStandardDefectSize({
            geometry: { type: 'polygon', points: newArr[index].points },
            label: String(value || ''),
            pixelRatio,
            hasPixelCalibration,
          });
        }
      }
      (newArr[index] as any)[field] = value;
      if (field === 'position') {
        const parsed = parseStoredPosition(String(value || ''));
        newArr[index]._positionMode = 'manual';
        newArr[index]._positionLinear = parsed.linear;
        newArr[index]._positionClock = parsed.clock;
      }
      // 调用统一更新函数
      updateAllDefects(defectRects, newArr, defectCircles, true);
    } else if (type === 'circle') {
      const newArr = [...defectCircles];
      if (field === 'label') {
        const match = DEFECT_TYPES.find(d => d.name === value);
        if (match) newArr[index].color = match.color;
        newArr[index].quality = resolveGradeAfterLabelChange(
          newArr[index].label, String(value || ''), newArr[index].quality
        );
        if (isAutoCalculatedSize(newArr[index].size)) {
          const item = newArr[index];
          newArr[index].size = calculateStandardDefectSize({
            geometry: { type: 'circle', x: item.x, y: item.y, r: item.r },
            label: String(value || ''),
            pixelRatio,
            hasPixelCalibration,
          });
        }
      }
      (newArr[index] as any)[field] = value;
      if (field === 'position') {
        const parsed = parseStoredPosition(String(value || ''));
        newArr[index]._positionMode = 'manual';
        newArr[index]._positionLinear = parsed.linear;
        newArr[index]._positionClock = parsed.clock;
      }
      // 调用统一更新函数
      updateAllDefects(defectRects, defectPolygons, newArr, true);
    }
    // 触发自动保存 (updateAllDefects 改变了 state, useEffect 会监听到并触发)
    if (
      field === 'weldJointId' &&
      selectedWeldFilter !== WELD_FILTER_ALL &&
      !matchesWeldFilter(value, selectedWeldFilter, validWeldJointIds)
    ) {
      const targetWeldNo = weldJoints.find(joint => joint.id === value)?.weldNo;
      message.info(
        value
          ? `已转移至焊口 ${targetWeldNo || '(未命名焊口)'}`
          : '已移至未分配'
      );
    }
  };

  const deleteDefect = (type: 'rect' | 'polygon' | 'circle', index: number) => {
    const nextState = removeDefectAtIndex(
      type,
      index,
      defectRects,
      defectPolygons,
      defectCircles
    );
    updateAllDefects(nextState.rects, nextState.polygons, nextState.circles, true, pixelRatio);
  };

  // --- 焊口列表操作（一张底片可以维护多个焊口编号）---
  const handleAddWeldJoint = () => {
    const newJoint: WeldJointDraft = { id: createWeldJointId(), weldNo: '' };
    setWeldJoints(prev => [...prev, newJoint]);
    setSelectedWeldFilter(newJoint.id);
  };

  const handleUpdateWeldJointNo = (id: string, weldNo: string) => {
    setWeldJoints(prev => prev.map(joint => (joint.id === id ? { ...joint, weldNo } : joint)));
  };

  const handleRemoveWeldJoint = (id: string) => {
    const affectedCount =
      defectRects.filter(item => item.weldJointId === id).length +
      defectPolygons.filter(item => item.weldJointId === id).length +
      defectCircles.filter(item => item.weldJointId === id).length;

    const filtered = weldJoints.filter(joint => joint.id !== id);
    // 焊口编号栏始终保留至少一行输入框
    const nextJoints = filtered.length > 0 ? filtered : [{ id: createWeldJointId(), weldNo: '' }];
    setWeldJoints(nextJoints);
    setSelectedWeldFilter(prev => resolveWeldFilterAfterJointsChange(prev, nextJoints));

    // 解除该焊口下所有缺陷的归属，避免残留悬空引用
    setDefectRects(prev => prev.map(item => (item.weldJointId === id ? { ...item, weldJointId: undefined } : item)));
    setDefectPolygons(prev => prev.map(item => (item.weldJointId === id ? { ...item, weldJointId: undefined } : item)));
    setDefectCircles(prev => prev.map(item => (item.weldJointId === id ? { ...item, weldJointId: undefined } : item)));
    if (affectedCount > 0) {
      message.info(`该焊口下 ${affectedCount} 条缺陷已移至未分配`);
    }
    if (ocrTargetWeldJointId === id) {
      setOcrTargetField(null);
      setOcrTargetWeldJointId(null);
    }
  };

  const handleWeldJointOcrClick = (id: string) => {
    if (ocrTargetField === 'weldId' && ocrTargetWeldJointId === id) {
      setOcrTargetField(null);
      setOcrTargetWeldJointId(null);
    } else {
      setOcrTargetField('weldId');
      setOcrTargetWeldJointId(id);
      message.info(getRegionSelectionPrompt('weldId'));
    }
  };

  // --- OCR 框选识别 ---
  const handleOcrButtonClick = (field: FilmInfoRegionField) => {
    setOcrTargetWeldJointId(null);
    if (ocrTargetField === field) {
      setOcrTargetField(null);
    } else {
      setOcrTargetField(field);
      message.info(getRegionSelectionPrompt(field));
    }
  };

  const handleNormalizedSnrSelectClick = () => {
    if (isComputingNormalizedSnr) return;

    if (isSelectingNormalizedSnrPoints) {
      setIsSelectingNormalizedSnrPoints(false);
      setNormalizedSnrPoints([]);
      message.info('已取消归一化信噪比手动选择');
      return;
    }

    if (getResolvingPowerUmByResolutionValue(filmInfoForm.getFieldValue('resolution')) === null) {
      message.warning('请先计算双丝分辨率');
      return;
    }

    setActiveTool('pan');
    setOcrTargetField(null);
    setOcrDrawRect(null);
    setOcrDrawStart(null);
    setIsSelectingDoubleWireResolutionPoints(false);
    setDoubleWireResolutionLine(null);
    setIsDrawingDoubleWireResolutionLine(false);
    setNormalizedSnrPoints([]);
    setIsSelectingNormalizedSnrPoints(true);
    message.info(`请在图像上依次选择 ${NORMALIZED_SNR_POINT_COUNT} 个点，可滚轮缩放或按住空格拖动图片`);
  };

  const handleDoubleWireResolutionSelectClick = () => {
    if (isComputingDoubleWireResolution) return;

    if (isSelectingDoubleWireResolutionPoints) {
      setIsSelectingDoubleWireResolutionPoints(false);
      setDoubleWireResolutionLine(null);
      setIsDrawingDoubleWireResolutionLine(false);
      message.info('已取消双丝分辨率手动选择');
      return;
    }

    setActiveTool('pan');
    setOcrTargetField(null);
    setOcrDrawRect(null);
    setOcrDrawStart(null);
    setIsSelectingNormalizedSnrPoints(false);
    setNormalizedSnrPoints([]);
    setDoubleWireResolutionLine(null);
    setIsDrawingDoubleWireResolutionLine(false);
    setIsSelectingDoubleWireResolutionPoints(true);
    message.info({
      content: (
        <div>
          <div>请在图像上拖拽选择双丝分辨率的起始点和终止点，可滚轮缩放或按住空格拖动图片。</div>
          <div style={{ color: '#ff4d4f' }}>需要注意以下两点：</div>
          <div style={{ color: '#ff4d4f' }}>1. 拉取剖面线时尽可能与双丝垂直</div>
          <div style={{ color: '#ff4d4f' }}>2. 剖面线从粗像质丝拉向细像质丝</div>
        </div>
      ),
    });
  };

  const handleOcrRegionSelected = async (
    rect: { x: number; y: number; w: number; h: number },
    field: FilmInfoRegionField,
    weldJointId: string | null = null
  ) => {
    const canvas = getMeasurementCanvas();
    if (!canvas) return;

    const { x: px, y: py } = calculateTrueCoordinates(rect.x, rect.y);
    const { x: px2, y: py2 } = calculateTrueCoordinates(rect.x + rect.w, rect.y + rect.h);
    const sx = Math.max(0, Math.round(Math.min(px, px2)));
    const sy = Math.max(0, Math.round(Math.min(py, py2)));
    const sw = Math.min(Math.round(Math.abs(px2 - px)), canvas.width - sx);
    const sh = Math.min(Math.round(Math.abs(py2 - py)), canvas.height - sy);

    if (sw <= 0 || sh <= 0) {
      message.warning('选区无效，请重新框选');
      return;
    }

    const tmp = document.createElement('canvas');
    tmp.width = sw;
    tmp.height = sh;
    tmp.getContext('2d')!.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
    const base64 = tmp.toDataURL('image/png');

    console.log('[OCR] 开始识别, field:', field, '裁剪区域:', { sx, sy, sw, sh }, 'canvas尺寸:', { w: canvas.width, h: canvas.height });
    setOcrLoadingField(field);
    if (field === 'weldId') setOcrLoadingWeldJointId(weldJointId);
    try {
      const result: OcrRecognizeResult = await ocrAPI.recognizeRegion(base64, taskId, field);
      console.log('[OCR] 后端返回结果:', result);
      const recognized = result?.text?.trim();
      console.log('[OCR] 识别文本 (trim后):', JSON.stringify(recognized), '准备写入字段:', field);
      if (recognized) {
        if (field === 'weldId' && weldJointId) {
          handleUpdateWeldJointNo(weldJointId, recognized);
        } else {
          filmInfoForm.setFieldValue(field, recognized);
          console.log('[OCR] setFieldValue 后, 表单当前值:', filmInfoForm.getFieldsValue());
          autoSaveFilmInfo();
        }
        message.success(`OCR识别成功: "${recognized}"`);
      } else {
        console.warn('[OCR] 识别结果为空, raw result:', result);
        message.warning('未识别到文字');
      }
    } catch (err) {
      console.error('[OCR] 请求失败:', err);
      message.error('OCR识别失败');
    } finally {
      setOcrLoadingField(null);
      setOcrLoadingWeldJointId(null);
    }
  };

  // --- 重置功能 ---
  const handleResetFilmInfo = () => {
    if (!selectedFile) return;
    filmInfoForm.setFieldsValue(originalFilmInfoRef.current);
    const restoredJoints = originalWeldJointsRef.current.map(joint => ({ ...joint }));
    setWeldJoints(restoredJoints);
    setSelectedWeldFilter(prev => resolveWeldFilterAfterJointsChange(prev, restoredJoints));
    message.success("底片信息已重置");
    // 触发自动保存以同步后端
    autoSaveFilmInfo();
    autoSaveWeldJoints();
  };

  // --- 撤销/重做/重置 功能 ---

  const handleUndo = () => {
    const previous = stepHistoryBackward(historyRef.current, historyIndexRef.current);
    if (previous) {
      updateAllDefects(
        previous.snapshot.rects,
        previous.snapshot.polygons,
        previous.snapshot.circles,
        false,
        previous.snapshot.pixelRatio
      );
      setHistoryIndex(previous.index);
      historyIndexRef.current = previous.index;
      message.success("已撤销");
    }
  };

  const handleRedo = () => {
    const next = stepHistoryForward(historyRef.current, historyIndexRef.current);
    if (next) {
      updateAllDefects(
        next.snapshot.rects,
        next.snapshot.polygons,
        next.snapshot.circles,
        false,
        next.snapshot.pixelRatio
      );
      setHistoryIndex(next.index);
      historyIndexRef.current = next.index;
      message.success("已重做");
    }
  };

  const handleResetDefects = () => {
    if (!selectedFile) return;
    // 重置也是一种操作，应该被记录进历史，这样用户可以"撤销重置"
    // 获取原始数据
    const original = originalDefectsRef.current;

    // 使用统一更新函数，recordHistory=true，这样会把原始状态作为新的一步压入栈
    updateAllDefects(
      JSON.parse(JSON.stringify(original.rects)),
      JSON.parse(JSON.stringify(original.polygons)),
      JSON.parse(JSON.stringify(original.circles)),
      true,
      original.pixelRatio
    );
    message.success("缺陷信息已恢复初始状态");
  };

  // 计算重置按钮是否可用：如果当前状态与原始状态完全一致（深比较），则不可用
  const isResetDisabled = useMemo(() => {
    if (!selectedFile) return true;
    const current = { rects: defectRects, polygons: defectPolygons, circles: defectCircles, pixelRatio };
    return isSameHistorySnapshot(current, originalDefectsRef.current);
  }, [defectRects, defectPolygons, defectCircles, pixelRatio, selectedFile]);

  const getEditorPopupContainer = () => editorContainerRef.current || document.body;
  const selectedFileIndex = selectedFile
    ? files.findIndex(file => file.TaskFileId === selectedFile.TaskFileId)
    : -1;

  const handleSelectPreviousFile = () => {
    if (selectedFileIndex > 0) {
      onSelectFile?.(files[selectedFileIndex - 1]);
    }
  };

  const handleSelectNextFile = () => {
    if (selectedFileIndex >= 0 && selectedFileIndex < files.length - 1) {
      onSelectFile?.(files[selectedFileIndex + 1]);
    }
  };

  const collapsedLeftSidebarWidth = 24;
  const actualLeftSidebarWidth = isLeftSidebarCollapsed ? collapsedLeftSidebarWidth : leftSidebarWidth;
  const areBothSidebarsCollapsed = isLeftSidebarCollapsed && projectSidebarCollapsed;

  const handleToggleBothSidebars = () => {
    const nextCollapsed = !areBothSidebarsCollapsed;
    setIsLeftSidebarCollapsed(nextCollapsed);
    onProjectSidebarCollapseChange?.(nextCollapsed);
  };

  // 生成缺陷编辑卡片（始终展开显示）
  const renderDefectCard = (item: DefectBase, index: number, type: 'rect' | 'polygon' | 'circle', globalIndex: number) => {
    const defectKey = `${type}-${index}`;
    const uncalibratedHint = getUncalibratedPointsHint(item.label, item.size);

    return (
      <div
        key={defectKey}
        onMouseEnter={() => setHoveredDefectKey(defectKey)}
        onMouseLeave={() => setHoveredDefectKey(null)}
        style={{
          background: globalIndex % 2 === 0 ? '#f6ffed' : '#fffbe6',
          border: `1px solid ${item.color || '#f0f0f0'}`,
          borderLeft: `5px solid ${item.color || '#f0f0f0'}`,
          borderRadius: '4px',
          marginBottom: 0,
          padding: '12px',
          transition: 'all 0.2s',
          boxShadow: hoveredDefectKey === defectKey ? '0 4px 12px rgba(0,0,0,0.15)' : 'none',
          transform: hoveredDefectKey === defectKey ? 'translateY(-2px)' : 'none'
        }}>
        {/* 头部：序号 + 缺陷类型 + 删除 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontWeight: 'bold', color: '#8c8c8c', width: 20 }}>{globalIndex + 1}</span>

          <Select
            size="small"
            value={item.label}
            style={{ flex: 1 }}
            getPopupContainer={getEditorPopupContainer}
            onChange={(val) => updateDefectInfo(type, index, 'label', val)}
          >
            {DEFECT_TYPES.map(dt => (
              <Option key={dt.code} value={dt.name}>
                <span style={{ color: dt.color, marginRight: 4 }}>●</span>{dt.name}
              </Option>
            ))}
          </Select>

          {/* 删除按钮 */}
          <Popconfirm title="确定删除此缺陷?" onConfirm={() => deleteDefect(type, index)}>
            <Button type="text" danger size="small" icon={<DeleteOutlined />} />
          </Popconfirm>
        </div>

        {/* 详细信息 */}
        <div style={{ marginTop: 12 }}>
            {/* 位置 */}
            <div style={{ marginBottom: 8 }}>
              <Input
                size="small"
                placeholder="请输入缺陷位置"
                addonBefore="位置"
                value={item.position}
                onChange={(e) => updateDefectInfo(type, index, 'position', e.target.value)}
              />
            </div>
            {/* 所属焊口 - 一张底片有多个焊口时，人工指定该缺陷属于哪一个 */}
            {weldJoints.length > 0 && (
              <div style={{ marginBottom: 8, display: 'flex', alignItems: 'center', flexWrap: 'nowrap' }}>
                <span style={{
                  flexShrink: 0,
                  backgroundColor: '#fafafa',
                  border: '1px solid #d9d9d9',
                  borderRight: 'none',
                  borderRadius: '2px 0 0 2px',
                  padding: '0 11px',
                  height: '24px',
                  lineHeight: '22px',
                  fontSize: '14px',
                  whiteSpace: 'nowrap',
                  color: 'rgba(0, 0, 0, 0.85)'
                }}>所属焊口</span>
                <Select
                  size="small"
                  placeholder="选择所属焊口"
                  allowClear
                  value={item.weldJointId || undefined}
                  style={{ flex: 1, minWidth: 0 }}
                  getPopupContainer={getEditorPopupContainer}
                  onChange={(val) => updateDefectInfo(type, index, 'weldJointId', val)}
                  onClear={() => updateDefectInfo(type, index, 'weldJointId', undefined)}
                >
                  {weldJoints.map((joint) => (
                    <Option key={joint.id} value={joint.id}>{joint.weldNo || '(未命名焊口)'}</Option>
                  ))}
                </Select>
              </div>
            )}
            {/* 尺寸 */}
            <div style={{ marginBottom: 8 }}>
              <Input
                size="small"
                placeholder="请输入尺寸"
                addonBefore="尺寸"
                value={item.size}
                suffix={
                  // 始终传入 suffix 节点，避免提示出现/消失时 Input 结构变化导致输入失焦
                  <span
                    title={uncalibratedHint ? '请先进行尺寸定标，定标后自动按长径换算点数' : undefined}
                    style={{ color: '#d46b08', fontSize: 12, whiteSpace: 'nowrap' }}
                  >
                    {uncalibratedHint}
                  </span>
                }
                onChange={(e) => updateDefectInfo(type, index, 'size', e.target.value)}
              />
            </div>
            {/* 等级 - 下拉选择 */}
            <div style={{ marginBottom: 8, display: 'flex', alignItems: 'center', flexWrap: 'nowrap' }}>
              <span style={{
                flexShrink: 0,
                backgroundColor: '#fafafa',
                border: '1px solid #d9d9d9',
                borderRight: 'none',
                borderRadius: '2px 0 0 2px',
                padding: '0 11px',
                height: '24px',
                lineHeight: '22px',
                fontSize: '14px',
                whiteSpace: 'nowrap',
                color: 'rgba(0, 0, 0, 0.85)'
              }}>等级</span>
              <Select
                size="small"
                placeholder="等级"
                value={item.quality || undefined}
                style={{ flex: 1, minWidth: 0 }}
                getPopupContainer={getEditorPopupContainer}
                onChange={(val) => updateDefectInfo(type, index, 'quality', val)}
              >
                <Option value="一级">I 级</Option>
                <Option value="二级">II 级</Option>
                <Option value="三级">III 级</Option>
                <Option value="四级">IV 级</Option>
              </Select>
            </div>
            {/* 备注 */}
            <div style={{ marginBottom: 8 }}>
              <Input
                size="small"
                placeholder="请输入备注"
                addonBefore="备注"
                value={item.remark}
                onChange={(e) => updateDefectInfo(type, index, 'remark', e.target.value)}
              />
            </div>
            {/* 显示控制开关 */}
            <div style={{ display: 'flex', gap: 16, justifyContent: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Switch
                  size="small"
                  checked={item.showLabel !== false}
                  onChange={(val) => updateDefectInfo(type, index, 'showLabel', val)}
                />
                <span style={{ fontSize: 12, color: '#595959', whiteSpace: 'nowrap' }}>缺陷名称</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Switch
                  size="small"
                  checked={item.showRegion !== false}
                  onChange={(val) => updateDefectInfo(type, index, 'showRegion', val)}
                />
                <span style={{ fontSize: 12, color: '#595959', whiteSpace: 'nowrap' }}>缺陷区域</span>
              </div>
            </div>
        </div>
      </div>
    );
  };

  const activeWeldLabel = useMemo(() => {
    if (selectedWeldFilter === WELD_FILTER_ALL) return '全部焊口';
    if (selectedWeldFilter === WELD_FILTER_UNASSIGNED) return '未分配';
    const matched = weldJoints.find(joint => joint.id === selectedWeldFilter);
    return matched?.weldNo?.trim() ? matched.weldNo.trim() : '未命名焊口';
  }, [selectedWeldFilter, weldJoints]);

  const filteredDefectEntries = useMemo(() => {
    const entries: Array<{
      item: DefectBase;
      originalIndex: number;
      type: 'rect' | 'polygon' | 'circle';
    }> = [];

    defectRects.forEach((item, originalIndex) => {
      if (matchesWeldFilter(item.weldJointId, selectedWeldFilter, validWeldJointIds)) {
        entries.push({ item, originalIndex, type: 'rect' });
      }
    });
    defectPolygons.forEach((item, originalIndex) => {
      if (matchesWeldFilter(item.weldJointId, selectedWeldFilter, validWeldJointIds)) {
        entries.push({ item, originalIndex, type: 'polygon' });
      }
    });
    defectCircles.forEach((item, originalIndex) => {
      if (matchesWeldFilter(item.weldJointId, selectedWeldFilter, validWeldJointIds)) {
        entries.push({ item, originalIndex, type: 'circle' });
      }
    });

    return entries;
  }, [defectRects, defectPolygons, defectCircles, selectedWeldFilter, validWeldJointIds]);

  const renderBottomReviewPanelBody = () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {/* 第一行：底片信息（可折叠，横向网格） */}
      {showFilmInfo && (
        <div
          style={{
            background: '#fafafa',
            border: '1px solid #f0f0f0',
            borderRadius: 6,
            padding: '8px 10px',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              marginBottom: 8,
            }}
          >
            <Text strong style={{ fontSize: 13, color: '#262626' }}>
              底片信息
            </Text>
            <Tooltip title="重置底片信息" getPopupContainer={getEditorPopupContainer}>
              <Button
                type="text"
                size="small"
                icon={<ReloadOutlined />}
                onClick={handleResetFilmInfo}
              >
                重置
              </Button>
            </Tooltip>
          </div>
          <Form
            form={filmInfoForm}
            layout="horizontal"
            size="small"
            labelCol={{ style: { width: '6.5em' } }}
            wrapperCol={{ style: { flex: 1, minWidth: 0 } }}
            labelAlign="left"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))',
              gap: '8px 14px',
            }}
            onValuesChange={autoSaveFilmInfo}
          >
            <Form.Item label="片号" style={{ marginBottom: 0 }}>
              <Space.Compact style={{ width: '100%' }}>
                <Tooltip title={ocrTargetField === 'filmNumber' ? '点击取消OCR' : 'OCR框选识别'} getPopupContainer={getEditorPopupContainer}>
                  <Button
                    size="small"
                    icon={<ScanOutlined spin={ocrLoadingField === 'filmNumber'} />}
                    type={ocrTargetField === 'filmNumber' ? 'primary' : 'default'}
                    onClick={() => handleOcrButtonClick('filmNumber')}
                    disabled={!selectedFile || !imageReady || (ocrLoadingField !== null && ocrLoadingField !== 'filmNumber')}
                  />
                </Tooltip>
                <Form.Item name="filmNumber" noStyle>
                  <Input placeholder="输入片号" />
                </Form.Item>
              </Space.Compact>
            </Form.Item>
            <Form.Item label="部件规格" style={{ marginBottom: 0 }}>
              <Space.Compact style={{ width: '100%' }}>
                <Tooltip title={ocrTargetField === 'specification' ? '点击取消OCR' : 'OCR框选识别'} getPopupContainer={getEditorPopupContainer}>
                  <Button
                    size="small"
                    icon={<ScanOutlined spin={ocrLoadingField === 'specification'} />}
                    type={ocrTargetField === 'specification' ? 'primary' : 'default'}
                    onClick={() => handleOcrButtonClick('specification')}
                    disabled={!selectedFile || !imageReady || (ocrLoadingField !== null && ocrLoadingField !== 'specification')}
                  />
                </Tooltip>
                <Form.Item name="specification" noStyle>
                  <Input placeholder="输入部件规格" />
                </Form.Item>
              </Space.Compact>
            </Form.Item>
            <Form.Item label="检验日期" style={{ marginBottom: 0 }}>
              <Space.Compact style={{ width: '100%' }}>
                <Tooltip title={ocrTargetField === 'inspectionDate' ? '点击取消OCR' : 'OCR框选识别'} getPopupContainer={getEditorPopupContainer}>
                  <Button
                    size="small"
                    icon={<ScanOutlined spin={ocrLoadingField === 'inspectionDate'} />}
                    type={ocrTargetField === 'inspectionDate' ? 'primary' : 'default'}
                    onClick={() => handleOcrButtonClick('inspectionDate')}
                    disabled={!selectedFile || !imageReady || (ocrLoadingField !== null && ocrLoadingField !== 'inspectionDate')}
                  />
                </Tooltip>
                <Form.Item name="inspectionDate" noStyle>
                  <Input placeholder="输入检验日期" />
                </Form.Item>
              </Space.Compact>
            </Form.Item>
            <Form.Item label="底片像素值" style={{ marginBottom: 0 }}>
              <Form.Item noStyle shouldUpdate={(prevValues, currentValues) => prevValues.filmPixelValue !== currentValues.filmPixelValue}>
                {({ getFieldValue }) => {
                  const filmPixelValue = getFieldValue('filmPixelValue');
                  return (
                    <div
                      title={filmPixelValue || undefined}
                      style={{
                        width: '100%',
                        minHeight: 24,
                        padding: '1px 8px',
                        border: '1px solid #d9d9d9',
                        borderRadius: 6,
                        background: '#ffffff',
                        lineHeight: '22px',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {filmPixelValue || <Text type="secondary">暂无结果</Text>}
                    </div>
                  );
                }}
              </Form.Item>
              <Form.Item name="filmPixelValue" hidden>
                <Input />
              </Form.Item>
            </Form.Item>
            <Form.Item label="底片黑度" style={{ marginBottom: 0 }}>
              <div style={{ display: 'flex', width: '100%' }}>
                <Form.Item noStyle shouldUpdate={(prevValues, currentValues) => prevValues.filmDensity !== currentValues.filmDensity}>
                  {({ getFieldValue }) => {
                    const filmDensity = getFieldValue('filmDensity');
                    return (
                      <div
                        title={filmDensity || undefined}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          minHeight: 24,
                          padding: '1px 8px',
                          border: '1px solid #d9d9d9',
                          borderRadius: 6,
                          background: '#ffffff',
                          lineHeight: '22px',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {filmDensity || <Text type="secondary">暂无结果</Text>}
                      </div>
                    );
                  }}
                </Form.Item>
                <Button
                  size="small"
                  type={showFilmDensityRegions ? 'primary' : 'default'}
                  disabled={!selectedFile || !hasFilmDensityRegions}
                  onClick={() => setShowFilmDensityRegions(v => !v)}
                  style={{ marginLeft: 8, flexShrink: 0 }}
                >
                  {showFilmDensityRegions ? '隐藏结果' : '显示结果'}
                </Button>
                <Form.Item name="filmDensity" hidden>
                  <Input />
                </Form.Item>
              </div>
            </Form.Item>
            <Form.Item label="归一化信噪比" style={{ marginBottom: 0 }}>
              <div style={{ display: 'flex', width: '100%' }}>
                <Form.Item name="normalizedSnr" noStyle>
                  <Input
                    placeholder="手动选择后计算"
                    readOnly
                    style={{ flex: 1, minWidth: 0 }}
                  />
                </Form.Item>
                <Button
                  size="small"
                  type={isSelectingNormalizedSnrPoints ? 'primary' : 'default'}
                  loading={isComputingNormalizedSnr}
                  disabled={!selectedFile || !imageReady || ocrLoadingField !== null}
                  onClick={handleNormalizedSnrSelectClick}
                  style={{ marginLeft: 8, flexShrink: 0 }}
                >
                  {isSelectingNormalizedSnrPoints ? `${normalizedSnrPoints.length}/${NORMALIZED_SNR_POINT_COUNT}` : '手动选择'}
                </Button>
              </div>
            </Form.Item>
            <Form.Item label="双丝分辨率" style={{ marginBottom: 0 }}>
              <div style={{ display: 'flex', width: '100%' }}>
                <Form.Item name="resolution" noStyle>
                  <Input
                    placeholder="手动选择后计算"
                    readOnly
                    style={{ flex: 1, minWidth: 0 }}
                  />
                </Form.Item>
                <Button
                  size="small"
                  type={isSelectingDoubleWireResolutionPoints ? 'primary' : 'default'}
                  loading={isComputingDoubleWireResolution}
                  disabled={!selectedFile || !imageReady || ocrLoadingField !== null}
                  onClick={handleDoubleWireResolutionSelectClick}
                  style={{ marginLeft: 8, flexShrink: 0 }}
                >
                  {isSelectingDoubleWireResolutionPoints ? '选择中' : '手动选择'}
                </Button>
              </div>
            </Form.Item>
            <Form.Item label="像质计灵敏度" style={{ marginBottom: 0 }}>
              <div style={{ display: 'flex', width: '100%' }}>
                <Form.Item name="sensitivity" noStyle>
                  <Input
                    placeholder="输入像质计灵敏度"
                    style={{ flex: 1, minWidth: 0 }}
                  />
                </Form.Item>
                <Button
                  size="small"
                  type={showIqiVisualization ? 'primary' : 'default'}
                  disabled={!selectedFile}
                  onClick={() => setShowIqiVisualization(v => !v)}
                  style={{ marginLeft: 8, flexShrink: 0 }}
                >
                  {showIqiVisualization ? '隐藏结果' : '显示结果'}
                </Button>
              </div>
            </Form.Item>
          </Form>
        </div>
      )}

      {/* 第二行：焊口选择与管理栏 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 8,
          padding: '6px 10px',
          background: '#fafafa',
          borderRadius: 6,
          border: '1px solid #f0f0f0',
        }}
      >
        <Text strong style={{ fontSize: 13, color: '#262626', marginRight: 2 }}>
          焊口编号
        </Text>

        {(weldJoints.length > 1 || weldDefectCounts.unassigned > 0 || selectedWeldFilter === WELD_FILTER_ALL) && (
          <Button
            size="small"
            type={selectedWeldFilter === WELD_FILTER_ALL ? 'primary' : 'default'}
            onClick={() => setSelectedWeldFilter(WELD_FILTER_ALL)}
          >
            全部 ({weldDefectCounts.total})
          </Button>
        )}

        {weldJoints.map((joint) => {
          const isSelected = selectedWeldFilter === joint.id;
          const isThisRowTarget = ocrTargetField === 'weldId' && ocrTargetWeldJointId === joint.id;
          const isThisRowLoading = ocrLoadingField === 'weldId' && ocrLoadingWeldJointId === joint.id;
          const isAnyOcrLoading = ocrLoadingField !== null;
          const jointDefectCount = weldDefectCounts.byWeldJointId[joint.id] ?? 0;

          return (
            <div
              key={joint.id}
              onClick={() => setSelectedWeldFilter(joint.id)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '2px 6px',
                borderRadius: 6,
                cursor: 'pointer',
                border: `1px solid ${isSelected ? '#1890ff' : '#d9d9d9'}`,
                background: isSelected ? '#e6f7ff' : '#ffffff',
                transition: 'all 0.2s',
              }}
            >
              <Tooltip title={isThisRowTarget ? '点击取消OCR' : 'OCR框选识别'} getPopupContainer={getEditorPopupContainer}>
                <Button
                  size="small"
                  icon={<ScanOutlined spin={isThisRowLoading} />}
                  type={isThisRowTarget ? 'primary' : 'text'}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedWeldFilter(joint.id);
                    handleWeldJointOcrClick(joint.id);
                  }}
                  disabled={!selectedFile || !imageReady || (isAnyOcrLoading && !isThisRowLoading)}
                />
              </Tooltip>
              <Input
                size="small"
                placeholder="输入焊口编号"
                value={joint.weldNo}
                style={{ width: 120 }}
                onFocus={() => setSelectedWeldFilter(joint.id)}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => handleUpdateWeldJointNo(joint.id, e.target.value)}
              />
              <Tag color={isSelected || jointDefectCount > 0 ? 'blue' : 'default'} style={{ margin: 0 }}>
                {jointDefectCount}
              </Tag>
              <Tooltip title="删除焊口" getPopupContainer={getEditorPopupContainer}>
                <Button
                  size="small"
                  type="text"
                  danger
                  icon={<DeleteOutlined />}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleRemoveWeldJoint(joint.id);
                  }}
                />
              </Tooltip>
            </div>
          );
        })}

        {(weldDefectCounts.unassigned > 0 || selectedWeldFilter === WELD_FILTER_UNASSIGNED) && (
          <Button
            size="small"
            type={selectedWeldFilter === WELD_FILTER_UNASSIGNED ? 'primary' : 'default'}
            onClick={() => setSelectedWeldFilter(WELD_FILTER_UNASSIGNED)}
            style={
              selectedWeldFilter === WELD_FILTER_UNASSIGNED
                ? { background: '#fa8c16', borderColor: '#fa8c16' }
                : { color: '#d46b08', borderColor: '#ffd591', background: '#fff7e6' }
            }
          >
            未分配 ({weldDefectCounts.unassigned})
          </Button>
        )}

        <Button size="small" type="dashed" icon={<PlusOutlined />} onClick={handleAddWeldJoint}>
          添加焊口
        </Button>
      </div>

      {/* 第三行：缺陷信息区（横向多列网格） */}
      <div>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            marginBottom: 8,
            cursor: 'pointer',
            userSelect: 'none',
            backgroundColor: '#e6f7ff',
            padding: '6px 12px',
            borderRadius: '4px',
          }}
          onClick={() => setShowDefectList(!showDefectList)}
        >
          {showDefectList ? (
            <UpOutlined style={{ fontSize: '12px', color: '#1890ff', marginRight: 8 }} />
          ) : (
            <DownOutlined style={{ fontSize: '12px', color: '#1890ff', marginRight: 8 }} />
          )}
          <Title level={5} style={{ margin: 0, fontSize: '14px', flex: 1 }}>
            缺陷信息
            <Text type="secondary" style={{ fontSize: 12, fontWeight: 400, marginLeft: 8 }}>
              · {activeWeldLabel} ({filteredDefectEntries.length})
            </Text>
          </Title>
          <Space size={2}>
            <Tooltip title="撤销 (Undo)" getPopupContainer={getEditorPopupContainer}>
              <Button
                type="text"
                size="small"
                icon={<UndoOutlined />}
                disabled={historyIndex <= 0}
                onClick={(e) => { e.stopPropagation(); handleUndo(); }}
              />
            </Tooltip>
            <Tooltip title="重做 (Redo)" getPopupContainer={getEditorPopupContainer}>
              <Button
                type="text"
                size="small"
                icon={<RedoOutlined />}
                disabled={historyIndex >= history.length - 1}
                onClick={(e) => { e.stopPropagation(); handleRedo(); }}
              />
            </Tooltip>
            <Tooltip title="重置缺陷信息" getPopupContainer={getEditorPopupContainer}>
              <Button
                type="text"
                size="small"
                icon={<ReloadOutlined />}
                disabled={isResetDisabled}
                onClick={(e) => { e.stopPropagation(); handleResetDefects(); }}
              />
            </Tooltip>
          </Space>
        </div>

        {showDefectList && (
          filteredDefectEntries.length > 0 ? (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(270px, 1fr))',
                gap: 10,
                alignItems: 'start',
              }}
            >
              {filteredDefectEntries.map((entry, displayIndex) =>
                renderDefectCard(entry.item, entry.originalIndex, entry.type, displayIndex)
              )}
            </div>
          ) : (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              style={{ margin: '8px 0' }}
              description={
                selectedWeldFilter === WELD_FILTER_UNASSIGNED
                  ? '暂无未分配缺陷'
                  : selectedWeldFilter !== WELD_FILTER_ALL
                  ? '当前焊口暂无缺陷标注'
                  : '暂无缺陷标注'
              }
            />
          )
        )}
      </div>
    </div>
  );
  return (
<Content
        ref={editorContainerRef}
        style={{ display: "flex", flexDirection: "column", background: '#f0f2f5', height: '100%', overflow: 'hidden' }}
      >
        {/* 顶部工具栏 (保持不变) */}
        <div style={{
          height: 48,
          background: '#1f1f1f',
          color: '#fff',
          display: 'flex',
          alignItems: 'center',
          padding: '0 8px',
          justifyContent: 'space-between',
          borderBottom: '1px solid #303030'
        }}>
          <Space size={0}>

            <Tooltip getPopupContainer={() => editorContainerRef.current || document.body} title="重置视图">
              <Button
                type="text" ghost
                icon={<img src="/fullscreen.svg" alt="alert" style={{ width: 16, height: 16, filter: 'invert(1)' }} />}
                style={{ color: '#fff', width: 36, height: 32, padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                onClick={() => {
                  setScale(1);
                  isInitialLoadRef.current = false;
                  // 回到已保存的工作方向（用户矫正优先，AI 矫正兜底），不丢弃用户矫正
                  setViewOrientation(selectedFile ? buildInitialImageTransform(selectedFile).orientation : IDENTITY_ORIENTATION);
                  setPosition({ x: 0, y: 0 });
                  resetWindow();
                }} /></Tooltip>

            <Divider type="vertical" style={{ background: '#434343', margin: '0 8px', height: 20 }} />
            <Tooltip getPopupContainer={() => editorContainerRef.current || document.body} title={windowToolTooltip}>
              <Button type="text" ghost
                icon={<img src="/contrast.svg" alt="alert" style={{ width: 16, height: 16, filter: 'invert(1)' }} />}
                disabled={isWindowControlPendingOriginal}
                onClick={() => setActiveTool(activeTool === 'windowing' ? 'pan' : 'windowing')}
                style={{ color: '#fff', width: 36, height: 32, padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: activeTool === 'windowing' ? '#1890ff' : 'transparent' }}
              />
            </Tooltip>
            <Tooltip
              getPopupContainer={() => editorContainerRef.current || document.body}
              title={isNegative ? '负片（已开启）' : '负片（已关闭）'}
            >
              <Button
                type={isNegative ? 'primary' : 'text'}
                ghost={!isNegative}
                onClick={() => setIsNegative(!isNegative)}
                icon={<img src="/negative.svg" alt="negative" style={{ width: 16, height: 16, filter: 'invert(1)' }} />}
                style={{ color: '#fff', width: 36, height: 32, padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: isNegative ? '#1890ff' : 'transparent' }}
              />
            </Tooltip>
            <Divider type="vertical" style={{ background: '#434343', margin: '0 8px', height: 20 }} />

            <Tooltip getPopupContainer={() => editorContainerRef.current || document.body} title="缺陷标记">
              <Button
                type={activeTool === 'defect' ? 'primary' : 'text'}
                ghost={activeTool !== 'defect'}
                icon={<img src="/circle-alert.svg" alt="alert" style={{ width: 16, height: 16, filter: 'invert(1)' }} />}
                style={{
                  color: '#fff', width: 36, height: 32, padding: 0,
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  background: activeTool === 'defect' ? '#1890ff' : 'transparent'
                }}
                onClick={() => {
                  const nextTool = activeTool === 'defect' ? 'pan' : 'defect';
                  setActiveTool(nextTool);
                  if (nextTool === 'defect' && !showDefectsOnCanvas) {
                    setShowDefectsOnCanvas(true);
                    message.info('已自动显示缺陷信息');
                  }
                }}
              />
            </Tooltip>

            {/* <Tooltip getPopupContainer={() => editorContainerRef.current || document.body} title="数字识别"><Button type="text" ghost icon={<img src="/type.svg" alt="alert" style={{ width: 16, height: 16, filter: 'invert(1)' }} />} style={{ color: '#fff', width: 36, height: 32, padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }} /></Tooltip> */}
            <Divider type="vertical" style={{ background: '#434343', margin: '0 8px', height: 20 }} />

            <Tooltip getPopupContainer={() => editorContainerRef.current || document.body} title="设置坐标原点">
              <Button
                type={activeTool === 'setOrigin' ? 'primary' : 'text'}
                ghost={activeTool !== 'setOrigin'}
                onClick={() => {
                  if (activeTool !== 'setOrigin') {
                    setTempOrigin(null);
                    setIsSettingOrigin(false);
                  }
                  setActiveTool(activeTool === 'setOrigin' ? 'pan' : 'setOrigin')
                }}
                icon={<img src="/mouse-pointer-2.svg" alt="alert" style={{ width: 16, height: 16, filter: 'invert(1)' }} />}
                style={{ color: '#fff', width: 36, height: 32, padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: activeTool === 'setOrigin' ? '#1890ff' : 'transparent' }}
              />
            </Tooltip>

            <Tooltip getPopupContainer={() => editorContainerRef.current || document.body} title="测量距离">
              <Button
                type={activeTool === 'measure' ? 'primary' : 'text'}
                ghost={activeTool !== 'measure'} icon={<img src="/ruler.svg" alt="alert" style={{ width: 16, height: 16, filter: 'invert(1)' }} />}
                onClick={handleMeasureToolClick}
                style={{ color: '#fff', width: 36, height: 32, padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: activeTool === 'measure' ? '#1890ff' : 'transparent' }} /></Tooltip>


            <Divider type="vertical" style={{ background: '#434343', margin: '0 8px', height: 20 }} />

            <Tooltip getPopupContainer={() => editorContainerRef.current || document.body} title="左旋90°"><Button type="text" ghost icon={<img src="/rotate-ccw.svg" alt="alert" style={{ width: 16, height: 16, filter: 'invert(1)' }} />} style={{ color: '#fff', width: 36, height: 32, padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }} onClick={() => applyOrientationOp(o => rotateOrientation(o, -90))} /></Tooltip>
            <Tooltip getPopupContainer={() => editorContainerRef.current || document.body} title="右转90°"><Button type="text" ghost icon={<img src="/rotate-cw.svg" alt="alert" style={{ width: 16, height: 16, filter: 'invert(1)' }} />} style={{ color: '#fff', width: 36, height: 32, padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }} onClick={() => applyOrientationOp(o => rotateOrientation(o, 90))} /></Tooltip>
            <Tooltip getPopupContainer={() => editorContainerRef.current || document.body} title="旋转180°"><Button type="text" ghost icon={<img src="/refresh-ccw.svg" alt="alert" style={{ width: 16, height: 16, filter: 'invert(1)' }} />} style={{ color: '#fff', width: 36, height: 32, padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }} onClick={() => applyOrientationOp(o => rotateOrientation(o, 180))} /></Tooltip>
            <Tooltip getPopupContainer={() => editorContainerRef.current || document.body} title="水平翻转"><Button type="text" ghost icon={<img src="/flip-horizontal-2.svg" alt="alert" style={{ width: 16, height: 16, filter: 'invert(1)' }} />} style={{ color: '#fff', width: 36, height: 32, padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }} onClick={() => applyOrientationOp(flipOrientationH)} /></Tooltip>
            <Tooltip getPopupContainer={() => editorContainerRef.current || document.body} title="垂直翻转"><Button type="text" ghost icon={<img src="/flip-vertical-2.svg" alt="alert" style={{ width: 16, height: 16, filter: 'invert(1)' }} />} style={{ color: '#fff', width: 36, height: 32, padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }} onClick={() => applyOrientationOp(flipOrientationV)} /></Tooltip>

            <Divider type="vertical" style={{ background: '#434343', margin: '0 8px', height: 20 }} />
            <Tooltip getPopupContainer={() => editorContainerRef.current || document.body} title="位置和尺寸">
              <Button
                type={activeTool === 'positionSize' ? 'primary' : 'text'}
                ghost={activeTool !== 'positionSize'}
                icon={<img src="/codepen.svg" alt="alert" style={{ width: 16, height: 16, filter: 'invert(1)' }} />}
                style={{
                  color: '#fff', width: 36, height: 32, padding: 0,
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  background: activeTool === 'positionSize' ? '#1890ff' : 'transparent'
                }}
                onClick={() => {
                  setActiveTool(activeTool === 'positionSize' ? 'pan' : 'positionSize');
                }}
              />
            </Tooltip>
          </Space>

          <Space size={8}>
            <Button
              type="text"
              ghost
              icon={isFullScreen ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
              onClick={toggleFullScreen}
              style={{
                color: '#fff', fontSize: '12px', height: 28, padding: '0 12px',
                background: '#303030',
                borderRadius: '4px', display: 'flex', alignItems: 'center'
              }}
            >
              {isFullScreen ? '退出全屏' : '全屏显示'}
            </Button>
            <Button
              type={activeTool === 'calibrate' ? 'primary' : 'text'}
              ghost={activeTool !== 'calibrate'}
              icon={<ColumnWidthOutlined />}
              onClick={handleCalibrateToolClick}
              style={{
                color: '#fff', fontSize: '12px', height: 28, padding: '0 12px',
                background: activeTool === 'calibrate' ? '#1890ff' : '#303030',
                borderRadius: '4px', display: 'flex', alignItems: 'center'
              }}
            >
              尺寸定标
            </Button>

            <Button
              onClick={() => setShowPositioningCoords(v => !v)}
              style={{
                color: '#fff', fontSize: '12px', height: 28, padding: '0 12px',
                background: '#303030',
                borderRadius: '4px', display: 'flex', alignItems: 'center'
              }}
            >
              {showPositioningCoords ? '隐藏定位坐标' : '显示定位坐标'}
            </Button>

            <Button
              icon={showDefectsOnCanvas ? <EyeInvisibleOutlined /> : <EyeOutlined />}
              onClick={() => setShowDefectsOnCanvas(v => !v)}
              style={{
                color: '#fff', fontSize: '12px', height: 28, padding: '0 12px',
                background: showDefectsOnCanvas ? '#303030' : '#1890ff',
                border: 'none',
                borderRadius: '4px', display: 'flex', alignItems: 'center'
              }}
            >
              {showDefectsOnCanvas ? '隐藏缺陷信息' : '显示缺陷信息'}
            </Button>

            <div style={{ background: '#262626', height: 28, borderRadius: '4px', display: 'flex', alignItems: 'center', padding: '0 8px', fontSize: '11px', color: '#8c8c8c' }}>
              <LinkOutlined style={{ transform: 'rotate(-45deg)', marginRight: 4 }} />
                <div style={{ textAlign: 'center', lineHeight: 1.1 }}>
                  <div>1px</div>
                  <div style={{ borderTop: '1px solid #595959', marginTop: 1 }}>
                  {hasPixelCalibration ? `${pixelRatio}mm` : '未标定'}
                  </div>
                </div>
              </div>

            <div style={{ background: '#262626', height: 28, borderRadius: '4px', display: 'flex', alignItems: 'center', padding: '0 8px', fontSize: '11px', color: '#8c8c8c' }}>
              <AimOutlined style={{ color: '#1890ff', marginRight: 4 }} />
              <div style={{ textAlign: 'left', lineHeight: 1.1 }}>
                <div>原点:</div>
                <div style={{ color: '#fff' }}>
                  ({Math.round(displayOrigin.x)}, {Math.round(displayOrigin.y)})
                </div>
              </div>
            </div>

          </Space>
        </div>

        {/* 图片容器 */}
        <div
          ref={viewerAreaRef}
          style={{
          flex: 1,
          position: 'relative',
          overflow: 'hidden',
          background: '#262626',
          display: 'grid',
          gridTemplateColumns: '20px 1fr',
          gridTemplateRows: '20px 1fr',
        }}
        >
          {/* 左上角单位 */}
          <div style={{ background: '#1f1f1f', color: '#8c8c8c', fontSize: '8px', display: 'flex', alignItems: 'center', justifyContent: 'center', borderBottom: '1px solid #303030', borderRight: '1px solid #303030', zIndex: 20 }}>
            PX
          </div>

          {/* 顶部标尺 */}
          <div style={{ overflow: 'hidden', position: 'relative', zIndex: 10 }}>
            <Ruler type="horizontal" scale={scale} offset={imageOffset.x} length={containerSize.w} ratio={rulerHorizRatio} maxImageSize={rulerHorizMax} />
          </div>

          {/* 左侧标尺 */}
          <div style={{ overflow: 'hidden', position: 'relative', zIndex: 10 }}>
            <Ruler type="vertical" scale={scale} offset={imageOffset.y} length={containerSize.h} ratio={rulerVertRatio} maxImageSize={rulerVertMax} />
          </div>

          {/* 图片视口 */}
          <div
            ref={setCanvasContainer}
            onContextMenu={(e) => e.preventDefault()}
            onMouseDown={(e) => {
              if (e.button === 2 && selectedFile) {
                e.preventDefault();
                e.stopPropagation();
                setIsPanning(true);
                setPanStart({
                  x: e.clientX - position.x,
                  y: e.clientY - position.y,
                });
              }
            }}
            style={{
              position: 'relative',
              overflow: 'hidden',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: isPanning ? 'grabbing' : undefined,
            }}
          >
            {selectedFile ? (
              <div
                ref={imageWrapperRef}
                onWheel={handleWheel}

                onMouseDown={handleMouseDownWrapper}
                onMouseMove={handleMouseMoveWrapper}
                onMouseUp={handleMouseUpWrapper}
                onMouseLeave={handleMouseLeaveWrapper}
                onDoubleClick={handleDoubleClickWrapper}

                style={{
                  position: "relative",
                  display: 'inline-block',
                  transform: `translate(${position.x}px, ${position.y}px) scale(${scale * flipH}, ${scale * flipV}) rotate(${rotation}deg)`,
                  transformOrigin: 'center center',
                  transition: 'none',
                  cursor: cursorStyle
                }}
                onTransitionEnd={() => updateImageOffset()}
              >
                <canvas
                  key={selectedFile?.TaskFileId || 'default-canvas'}
                  ref={canvasRef}
                  style={{
                    maxHeight: containerSize.h > 0 ? Math.max(120, containerSize.h - 16) : "100%",
                    maxWidth: containerSize.w > 0 ? Math.max(120, containerSize.w - 16) : "100%",
                    boxShadow: "0 8px 24px rgba(0,0,0,0.2)",
                    display: 'block',
                    userSelect: (activeTool === 'measure' || activeTool === 'calibrate' || activeTool === 'setOrigin' || isSelectingDoubleWireResolutionPoints) ? 'none' : 'auto',
                    filter: isNegative ? 'invert(100%)' : 'none',
                    visibility: imageReady ? 'visible' : 'hidden',
                  }}
                />

                {/* 图片质量徽章：JPEG 占位时显示"预览图"，原图加载完毕后消失 */}
                {isPreviewQuality && imageReady && (
                  <div style={{
                    position: 'absolute',
                    bottom: 8,
                    right: 8,
                    backgroundColor: 'rgba(250, 173, 20, 0.92)',
                    color: '#fff',
                    fontSize: 11,
                    fontWeight: 600,
                    padding: '2px 8px',
                    borderRadius: 4,
                    pointerEvents: 'none',
                    zIndex: 20,
                    letterSpacing: '0.5px',
                    boxShadow: '0 1px 4px rgba(0,0,0,0.3)',
                  }}>
                    预览图 · 原图加载中…
                  </div>
                )}

                {/* --- 2. 缺陷标注层 (SVG) --- */}
                <svg style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', pointerEvents: 'none', zIndex: 100 }}>

                  {/* 窗宽窗位选框：线宽与虚线间隔按 1/scale 抵消外层缩放，任意缩放下屏幕上保持 2px */}
                  {selectionRect && (
                    <rect
                      x={selectionRect.left}
                      y={selectionRect.top}
                      width={selectionRect.width}
                      height={selectionRect.height}
                      fill="rgba(255, 77, 79, 0.2)"
                      stroke="#ff4d4f"
                      strokeWidth={2 / scale}
                      strokeDasharray={`${6 / scale} ${4 / scale}`}
                    />
                  )}

                  {/* 0. 焊缝位置层（关键点标注，来自 location_0.pt）*/}
                  {showPositioningCoords && imageReady && !isImageResetingRef.current && selectedFile?.TaskFileId === prevTaskFileIdRef.current && (
                    weldLocationShapes.map((shape, idx) => {
                      const corrO = orientationFromCorrection(
                        selectedFile?.CorrectionRotation,
                        selectedFile?.CorrectionFlip
                      );
                      const rawW = trueImageW > 0 ? trueImageW : imgSize.w;
                      const rawH = trueImageH > 0 ? trueImageH : imgSize.h;
                      const {
                        ellCx,
                        ellCy,
                        ellRx,
                        ellRy,
                        clockPoints: dispClockPts,
                      } = buildViewEllipseClockPoints({
                        shape,
                        rawW,
                        rawH,
                        widthRatio,
                        heightRatio,
                        corrOrientation: corrO,
                        viewOrientation,
                        scale,
                      });

                      return (
                        <g key={`weld-loc-${idx}`}>
                          {/* 椭圆轮廓（绿色虚线） */}
                          <ellipse
                            cx={ellCx} cy={ellCy}
                            rx={ellRx} ry={ellRy}
                            fill="none"
                            stroke="#39ff14"
                            strokeWidth={2 / scale}
                            strokeDasharray={`${6 / scale} ${4 / scale}`}
                            opacity={0.85}
                          />
                          {/* 时钟位置点：12'/3'/6'/9' 为主方向（较大），其余等距插值 */}
                          {dispClockPts.map((pt, ki) => {
                            const isCardinal = ki % 3 === 0; // 12', 3', 6', 9'
                            return (
                              <g key={ki}>
                                <circle cx={pt.x} cy={pt.y}
                                  r={(isCardinal ? 5 : 3.5) / scale}
                                  fill={ki === 0 ? '#00e5ff' : '#fd0202'}
                                  opacity={0.9}
                                />
                                <text
                                  x={pt.tx}
                                  y={pt.ty}
                                  fill={ki === 0 ? '#00e5ff' : '#fd0202'}
                                  fontSize={(isCardinal ? 13 : 11) / scale}
                                  fontWeight="bold"
                                  textAnchor="start"
                                  style={{ filter: 'drop-shadow(0 0 2px #000)' }}
                                  transform={getScreenUprightTextTransform(pt.tx, pt.ty)}
                                >
                                  {pt.label}
                                </text>
                              </g>
                            );
                          })}
                        </g>
                      );
                    })
                  )}

                   {/* 0-B. 缺陷位置检测2原点层（来自 location_1.pt D路径，center_mark 十字架）*/}
                   {/* 只有在显示坐标且没有手动设置原点时，才显示 AI 检测的原点 */}
                  {showPositioningCoords && imageReady && !isImageResetingRef.current && selectedFile?.TaskFileId === prevTaskFileIdRef.current && defectOriginPoint && !originPoint && (() => {
                     const corrRotation = selectedFile?.CorrectionRotation ?? 0;
                     const corrFlipH = selectedFile?.CorrectionFlip ? -1 : 1;
                     const normR = ((corrRotation % 360) + 360) % 360;
                     const needsInverse = corrRotation !== 0 || corrFlipH === -1;
                     const rimgW = (normR === 90 || normR === 270)
                       ? (rawImageHeight || originalSize.h) : (rawImageWidth || originalSize.w);
                     const rimgH = (normR === 90 || normR === 270)
                       ? (rawImageWidth || originalSize.w) : (rawImageHeight || originalSize.h);

                     let ox = defectOriginPoint.x;
                     let oy = defectOriginPoint.y;
                     if (needsInverse && rimgW > 0 && rimgH > 0) {
                       const t = inverseTransformPoint(ox, oy, rimgW, rimgH, corrRotation, corrFlipH);
                       ox = t.x; oy = t.y;
                     }
                     const dox = widthRatio > 0 ? ox / widthRatio : ox;
                     const doy = heightRatio > 0 ? oy / heightRatio : oy;

                     // 文字防旋转/翻转处理
                     const textX = dox + 15 / scale;
                     const textY = doy - 15 / scale;

                     return (
                       <g key="defect-origin">
                         {/* 全屏贯穿红色十字虚线 */}
                         <line x1={dox} y1={0} x2={dox} y2="100%" stroke="#f5222d" strokeWidth={1 / scale} strokeDasharray="4,4" />
                         <line x1={0} y1={doy} x2="100%" y2={doy} stroke="#f5222d" strokeWidth={1 / scale} strokeDasharray="4,4" />
                         
                         {/* 中心加粗十字准心及圆圈 */}
                         <circle cx={dox} cy={doy} r={6 / scale} fill="none" stroke="#f5222d" strokeWidth={2 / scale} />
                         <line x1={dox - 10 / scale} y1={doy} x2={dox + 10 / scale} y2={doy} stroke="#f5222d" strokeWidth={2 / scale} />
                         <line x1={dox} y1={doy - 10 / scale} x2={dox} y2={doy + 10 / scale} stroke="#f5222d" strokeWidth={2 / scale} />

                         <text
                           x={textX}
                           y={textY}
                           fill="#f5222d"
                           fontSize={12 / scale}
                           fontWeight="bold"
                           style={{ userSelect: 'none', filter: 'drop-shadow(0 0 2px #fff)' }}
                           transform={getScreenUprightTextTransform(textX, textY)}
                         >
                           原点
                         </text>
                       </g>
                     );
                   })()}

                  {/* 0-C. 底片黑度采样区域（来自 metadata.grayscale_density_regions，矫正后图像坐标系）*/}
                  {imageReady && !isImageResetingRef.current && selectedFile?.TaskFileId === prevTaskFileIdRef.current && showFilmDensityRegions && hasFilmDensityRegions && (
                    <g>
                      {(() => {
                        const corrRotation = selectedFile?.CorrectionRotation ?? 0;
                        const corrFlipH = selectedFile?.CorrectionFlip ? -1 : 1;
                        const normR = ((corrRotation % 360) + 360) % 360;
                        const needsInverse = corrRotation !== 0 || corrFlipH === -1;
                        const rimgW = (normR === 90 || normR === 270)
                          ? (rawImageHeight || originalSize.h) : (rawImageWidth || originalSize.w);
                        const rimgH = (normR === 90 || normR === 270)
                          ? (rawImageWidth || originalSize.w) : (rawImageHeight || originalSize.h);

                        const toDisplayRect = (region: FilmDensityRegion) => {
                          const points = [
                            { x: region.x, y: region.y },
                            { x: region.x + region.w, y: region.y },
                            { x: region.x + region.w, y: region.y + region.h },
                            { x: region.x, y: region.y + region.h },
                          ].map((pt) => {
                            let px = pt.x;
                            let py = pt.y;
                            if (needsInverse && rimgW > 0 && rimgH > 0) {
                              const transformed = inverseTransformPoint(px, py, rimgW, rimgH, corrRotation, corrFlipH);
                              px = transformed.x;
                              py = transformed.y;
                            }
                            return {
                              x: widthRatio > 0 ? px / widthRatio : px,
                              y: heightRatio > 0 ? py / heightRatio : py,
                            };
                          });
                          return points.map((pt) => `${pt.x},${pt.y}`).join(' ');
                        };

                        return (
                          <>
                            {filmDensityRegions.map((region, index) => (
                              <polygon
                                key={`film-density-region-${index}`}
                                points={toDisplayRect(region)}
                                fill="rgba(255, 45, 45, 0.12)"
                                stroke="#ff2d2d"
                                strokeWidth={2 / scale}
                                strokeLinejoin="round"
                                opacity={0.95}
                              />
                            ))}
                          </>
                        );
                      })()}
                    </g>
                  )}

                  {/* 0-D. IQI 可视化层（来自 ocr.visualization，原始图像坐标系）*/}
                  {imageReady && !isImageResetingRef.current && selectedFile?.TaskFileId === prevTaskFileIdRef.current && showIqiVisualization && hasIqiVisualization && (
                    <g>
                      {(() => {
                        const toDisplayPoint = ([rawX, rawY]: IqiPoint) => ({
                          x: widthRatio > 0 ? rawX / widthRatio : rawX,
                          y: heightRatio > 0 ? rawY / heightRatio : rawY,
                        });

                        const roiPoints = iqiVisualization.roi_polygon_xy.map(toDisplayPoint);
                        const roiPointString = roiPoints.map((pt) => `${pt.x},${pt.y}`).join(' ');

                        return (
                          <>
                            {roiPoints.length >= 3 && (
                              <polygon
                                points={roiPointString}
                                fill="none"
                                stroke="#39ff14"
                                strokeWidth={2 / scale}
                                strokeLinejoin="round"
                                opacity={0.95}
                              />
                            )}

                            {iqiVisualization.wire_lines.map((ln) => {
                              const p1 = toDisplayPoint(ln.image_xy[0]);
                              const p2 = toDisplayPoint(ln.image_xy[1]);
                              return (
                                <line
                                  key={`iqi-wire-${ln.index}`}
                                  x1={p1.x}
                                  y1={p1.y}
                                  x2={p2.x}
                                  y2={p2.y}
                                  stroke="#ff2d2d"
                                  strokeWidth={2 / scale}
                                  strokeLinecap="round"
                                  opacity={0.9}
                                />
                              );
                            })}

                            {iqiVisualization.plate_text_items_selected.map((item, index) => {
                              const boxPoints = item.box_image_xy.map(toDisplayPoint);
                              const boxPointString = boxPoints.map((pt) => `${pt.x},${pt.y}`).join(' ');
                              const xs = boxPoints.map((pt) => pt.x);
                              const ys = boxPoints.map((pt) => pt.y);
                              const minX = xs.length > 0 ? Math.min(...xs) : 0;
                              const minY = ys.length > 0 ? Math.min(...ys) : 0;
                              const textX = minX + 6 / scale;
                              const textY = Math.max(minY - 8 / scale, 16 / scale);

                              return (
                                <g key={`iqi-text-${index}`}>
                                  {boxPoints.length >= 3 && (
                                    <polygon
                                      points={boxPointString}
                                      fill="none"
                                      stroke="#ffe000"
                                      strokeWidth={1.8 / scale}
                                      strokeLinejoin="round"
                                      opacity={0.95}
                                    />
                                  )}
                                  {item.text && (
                                    <text
                                      x={textX}
                                      y={textY}
                                      fill="#ffe000"
                                      fontSize={13 / scale}
                                      fontWeight="bold"
                                      style={{ userSelect: 'none', filter: 'drop-shadow(0 0 2px #000)' }}
                                      transform={getScreenUprightTextTransform(textX, textY)}
                                    >
                                      {item.text}
                                    </text>
                                  )}
                                </g>
                              );
                            })}
                          </>
                        );
                      })()}
                    </g>
                  )}

                  {/* A. 绘制已保存的矩形 (增加 label 和 color) */}
                  {/* 从后端加载的数据是矫正后像素坐标,需要先逆变换回原图坐标再转为 CSS 坐标 */}
                  {/*只在图片加载完成后且当前文件ID匹配时才显示缺陷信息 */}
                  {(() => {
                    // 防止切换文件瞬间闪烁：只有当 imageReady 为 true 且当前渲染的文件 ID 与已处理的 ID 一致，且不处于重置过程中时才显示
                    const isFileSynced = selectedFile?.TaskFileId === prevTaskFileIdRef.current;
                    const shouldShowDefects = showDefectsOnCanvas && imageReady && !isImageResetingRef.current && isFileSynced;

                    if (!shouldShowDefects) return null;

                    // 渲染时逆变换：使用已加载的图像尺寸（此时 rawImageWidth/Height 已有值）
                    const corrRotation = selectedFile?.CorrectionRotation ?? 0;
                    const corrFlipH = selectedFile?.CorrectionFlip ? -1 : 1;
                    const normR = ((corrRotation % 360) + 360) % 360;
                    const needsInverse = corrRotation !== 0 || corrFlipH === -1;
                    // 矫正后图像的像素尺寸（90/270°时宽高互换）
                    const rimgW = (normR === 90 || normR === 270)
                      ? (rawImageHeight || originalSize.h) : (rawImageWidth || originalSize.w);
                    const rimgH = (normR === 90 || normR === 270)
                      ? (rawImageWidth || originalSize.w) : (rawImageHeight || originalSize.h);

                    return defectRects.map((rect, idx) => {
                      if (!matchesWeldFilter(rect.weldJointId, selectedWeldFilter, validWeldJointIds)) {
                        return null;
                      }
                      let rx = rect.x, ry = rect.y, rw = rect.w, rh = rect.h;
                      if (needsInverse && rimgW > 0 && rimgH > 0) {
                        const p1 = inverseTransformPoint(rx, ry, rimgW, rimgH, corrRotation, corrFlipH);
                        const p2 = inverseTransformPoint(rx + rw, ry + rh, rimgW, rimgH, corrRotation, corrFlipH);
                        rx = Math.min(p1.x, p2.x); ry = Math.min(p1.y, p2.y);
                        rw = Math.abs(p2.x - p1.x); rh = Math.abs(p2.y - p1.y);
                      }
                      const displayX = widthRatio > 0 ? rx / widthRatio : rx;
                      const displayY = heightRatio > 0 ? ry / heightRatio : ry;
                      const displayW = widthRatio > 0 ? rw / widthRatio : rw;
                      const displayH = heightRatio > 0 ? rh / heightRatio : rh;
                      // 标签附着在矩形左上角上方
                      const labelX = displayX, labelY = displayY - 5;

                      return (
                        <g key={`rect-${idx}`}>
                          {rect.showRegion !== false && (
                            <rect
                              x={displayX} y={displayY} width={displayW} height={displayH}
                              stroke={rect.color}
                              strokeWidth={(hoveredDefectKey === `rect-${idx}` ? 4 : 2) / scale}
                              fill={hoveredDefectKey === `rect-${idx}` ? `${rect.color}4D` : "none"}
                            />
                          )}
                          {rect.showLabel !== false && (
                            <text
                              x={labelX} y={labelY}
                              fill={rect.color}
                              fontSize={(hoveredDefectKey === `rect-${idx}` ? 18 : 14) / scale}
                              fontWeight="bold"
                              style={{ textShadow: '0 0 2px #000' }}
                              transform={getScreenUprightTextTransform(labelX, labelY)}
                            >
                              {rect.label}
                            </text>
                          )}
                        </g>
                      );
                    });
                  })()}

                  {/* B. 绘制已保存的多边形 */}
                  {(() => {
                    const isFileSynced = selectedFile?.TaskFileId === prevTaskFileIdRef.current;
                    const shouldShowDefects = showDefectsOnCanvas && imageReady && !isImageResetingRef.current && isFileSynced;
                    if (!shouldShowDefects) return null;

                    const corrRotation = selectedFile?.CorrectionRotation ?? 0;
                    const corrFlipH = selectedFile?.CorrectionFlip ? -1 : 1;
                    const normR = ((corrRotation % 360) + 360) % 360;
                    const needsInverse = corrRotation !== 0 || corrFlipH === -1;
                    const rimgW = (normR === 90 || normR === 270) ? (rawImageHeight || originalSize.h) : (rawImageWidth || originalSize.w);
                    const rimgH = (normR === 90 || normR === 270) ? (rawImageWidth || originalSize.w) : (rawImageHeight || originalSize.h);

                    return defectPolygons.map((poly, idx) => {
                      if (!matchesWeldFilter(poly.weldJointId, selectedWeldFilter, validWeldJointIds)) {
                        return null;
                      }
                      const transformedPoints = poly.points.map(p => {
                        let { x, y } = p;
                        if (needsInverse && rimgW > 0 && rimgH > 0) {
                          ({ x, y } = inverseTransformPoint(x, y, rimgW, rimgH, corrRotation, corrFlipH));
                        }
                        return { x: widthRatio > 0 ? x / widthRatio : x, y: heightRatio > 0 ? y / heightRatio : y };
                      });
                      const pointsStr = transformedPoints.map(p => `${p.x},${p.y}`).join(' ');
                      const labelP = transformedPoints[0] || { x: 0, y: 0 };
                      const lx = labelP.x, ly = labelP.y - 5;

                      return (
                        <g key={`poly-${idx}`}>
                          {poly.showRegion !== false && (
                            <polygon
                              points={pointsStr}
                              stroke={poly.color}
                              strokeWidth={(hoveredDefectKey === `polygon-${idx}` ? 4 : 2) / scale}
                              fill={hoveredDefectKey === `polygon-${idx}` ? `${poly.color}4D` : "none"}
                            />
                          )}
                          {poly.showLabel !== false && (
                            <text
                              x={lx} y={ly}
                              fill={poly.color}
                              fontSize={(hoveredDefectKey === `polygon-${idx}` ? 18 : 14) / scale}
                              fontWeight="bold"
                              style={{ textShadow: '0 0 2px #000' }}
                              transform={getScreenUprightTextTransform(lx, ly)}
                            >
                              {poly.label}
                            </text>
                          )}
                        </g>
                      );
                    });
                  })()}

                  {/* C. 绘制已保存的圆形 */}
                  {(() => {
                    const isFileSynced = selectedFile?.TaskFileId === prevTaskFileIdRef.current;
                    const shouldShowDefects = showDefectsOnCanvas && imageReady && !isImageResetingRef.current && isFileSynced;
                    if (!shouldShowDefects) return null;

                    const corrRotation = selectedFile?.CorrectionRotation ?? 0;
                    const corrFlipH = selectedFile?.CorrectionFlip ? -1 : 1;
                    const normR = ((corrRotation % 360) + 360) % 360;
                    const needsInverse = corrRotation !== 0 || corrFlipH === -1;
                    const rimgW = (normR === 90 || normR === 270) ? (rawImageHeight || originalSize.h) : (rawImageWidth || originalSize.w);
                    const rimgH = (normR === 90 || normR === 270) ? (rawImageWidth || originalSize.w) : (rawImageHeight || originalSize.h);

                    return defectCircles.map((circle, idx) => {
                      if (!matchesWeldFilter(circle.weldJointId, selectedWeldFilter, validWeldJointIds)) {
                        return null;
                      }
                      let { x: cirX, y: cirY } = circle;
                      if (needsInverse && rimgW > 0 && rimgH > 0) {
                        ({ x: cirX, y: cirY } = inverseTransformPoint(cirX, cirY, rimgW, rimgH, corrRotation, corrFlipH));
                      }
                      const cx = widthRatio > 0 ? cirX / widthRatio : cirX;
                      const cy = heightRatio > 0 ? cirY / heightRatio : cirY;
                      const r = widthRatio > 0 ? circle.r / widthRatio : circle.r;
                      const labelX = cx, labelY = cy - r - 5;

                      return (
                        <g key={`circle-${idx}`}>
                          {circle.showRegion !== false && (
                            <circle
                              cx={cx}
                              cy={cy}
                              r={r}
                              stroke={circle.color}
                              strokeWidth={(hoveredDefectKey === `circle-${idx}` ? 4 : 2) / scale}
                              fill={hoveredDefectKey === `circle-${idx}` ? `${circle.color}4D` : "none"}
                            />
                          )}
                          {circle.showLabel !== false && (
                            <text
                              x={labelX} y={labelY}
                              fill={circle.color}
                              fontSize={(hoveredDefectKey === `circle-${idx}` ? 18 : 14) / scale}
                              fontWeight="bold"
                              style={{ textShadow: '0 0 2px #000' }}
                              transform={getScreenUprightTextTransform(labelX, labelY)}
                            >
                              {circle.label}
                            </text>
                          )}
                        </g>
                      );
                    });
                  })()}


                  {/* D. 绘制当前正在拖拽的矩形 (虚线框, 默认红色) */}
                  {activeTool === 'defect' && drawingType === 'rect' && currentDefectRect && (
                    <rect
                      x={currentDefectRect.x}
                      y={currentDefectRect.y}
                      width={currentDefectRect.w}
                      height={currentDefectRect.h}
                      stroke="#f5222d" strokeWidth={2 / scale} strokeDasharray="4 2" fill="rgba(245, 34, 45, 0.1)"
                    />
                  )}

                  {/* D2. OCR框选区域（橙色虚线） */}
                  {ocrDrawRect && (
                    <rect
                      x={ocrDrawRect.x}
                      y={ocrDrawRect.y}
                      width={ocrDrawRect.w}
                      height={ocrDrawRect.h}
                      stroke="#fa8c16" strokeWidth={2 / scale} strokeDasharray="4 2" fill="rgba(250, 140, 22, 0.1)"
                    />
                  )}

                  {/* D3. 归一化信噪比 6 点选择区域 */}
                  {normalizedSnrPoints.map((point, idx) => {
                    const region = buildNormalizedSnrRegion(point);
                    const displayX = widthRatio > 0 ? region.x / widthRatio : region.x;
                    const displayY = heightRatio > 0 ? region.y / heightRatio : region.y;
                    const displayW = widthRatio > 0 ? region.w / widthRatio : region.w;
                    const displayH = heightRatio > 0 ? region.h / heightRatio : region.h;
                    const centerX = widthRatio > 0 ? point.x / widthRatio : point.x;
                    const centerY = heightRatio > 0 ? point.y / heightRatio : point.y;
                    const labelX = centerX + 7 / scale;
                    const labelY = centerY - 7 / scale;
                    return (
                      <g key={`normalized-snr-point-${idx}`}>
                        <rect
                          x={displayX}
                          y={displayY}
                          width={displayW}
                          height={displayH}
                          stroke="#13c2c2"
                          strokeWidth={2 / scale}
                          strokeDasharray={`${4 / scale} ${2 / scale}`}
                          fill="rgba(19, 194, 194, 0.12)"
                        />
                        <circle
                          cx={centerX}
                          cy={centerY}
                          r={4 / scale}
                          fill="#13c2c2"
                          stroke="#fff"
                          strokeWidth={1.5 / scale}
                        />
                        <text
                          x={labelX}
                          y={labelY}
                          fill="#13c2c2"
                          fontSize={12 / scale}
                          fontWeight="bold"
                          style={{ userSelect: 'none', filter: 'drop-shadow(0 0 2px #000)' }}
                          transform={getScreenUprightTextTransform(labelX, labelY)}
                        >
                          {idx + 1}
                        </text>
                      </g>
                    );
                  })}

                  {/* D4. 双丝分辨率线段选择区域 */}
                  {doubleWireResolutionLine && (() => {
                    const { x1, y1, x2, y2 } = doubleWireResolutionLine;
                    const dx = x2 - x1;
                    const dy = y2 - y1;
                    const len = Math.hypot(dx, dy);
                    if (len <= 0) return null;
                    const nx = -dy / len;
                    const ny = dx / len;
                    const halfW = DOUBLE_WIRE_RESOLUTION_STRIP_HALF_WIDTH / Math.max(widthRatio || 1, heightRatio || 1);
                    const polygonPoints = [
                      { x: x1 + nx * halfW, y: y1 + ny * halfW },
                      { x: x2 + nx * halfW, y: y2 + ny * halfW },
                      { x: x2 - nx * halfW, y: y2 - ny * halfW },
                      { x: x1 - nx * halfW, y: y1 - ny * halfW },
                    ].map(pt => `${pt.x},${pt.y}`).join(' ');
                    return (
                      <g key="double-wire-resolution-line">
                        <polygon
                          points={polygonPoints}
                          stroke="#fa8c16"
                          strokeWidth={1.5 / scale}
                          strokeDasharray={`${4 / scale} ${2 / scale}`}
                          fill="rgba(250, 140, 22, 0.12)"
                        />
                        <line
                          x1={x1}
                          y1={y1}
                          x2={x2}
                          y2={y2}
                          stroke="#fa8c16"
                          strokeWidth={2 / scale}
                          strokeLinecap="round"
                        />
                        <circle
                          cx={x1}
                          cy={y1}
                          r={4 / scale}
                          fill="#fa8c16"
                          stroke="#fff"
                          strokeWidth={1.5 / scale}
                        />
                        <circle
                          cx={x2}
                          cy={y2}
                          r={4 / scale}
                          fill="#fa8c16"
                          stroke="#fff"
                          strokeWidth={1.5 / scale}
                        />
                        <line x1={x1 - 6 / scale} y1={y1} x2={x1 + 6 / scale} y2={y1} stroke="#fa8c16" strokeWidth={1 / scale} />
                        <line x1={x1} y1={y1 - 6 / scale} x2={x1} y2={y1 + 6 / scale} stroke="#fa8c16" strokeWidth={1 / scale} />
                        <line x1={x2 - 6 / scale} y1={y2} x2={x2 + 6 / scale} y2={y2} stroke="#fa8c16" strokeWidth={1 / scale} />
                        <line x1={x2} y1={y2 - 6 / scale} x2={x2} y2={y2 + 6 / scale} stroke="#fa8c16" strokeWidth={1 / scale} />
                      </g>
                    );
                  })()}

                  {/* E. 绘制当前正在绘制的多边形 (蓝色折线 + 橡皮筋线) */}
                  {activeTool === 'defect' && drawingType === 'polygon' && currentPolygonPoints.length > 0 && (
                    <>
                      <polyline
                        points={currentPolygonPoints.map(p => `${p.x},${p.y}`).join(' ')}
                        fill="none" stroke="#1890ff" strokeWidth={2 / scale}
                      />
                      {currentPolygonPoints.map((p, idx) => (
                        <circle key={`pt-${idx}`} cx={p.x} cy={p.y} r={3 / scale} fill="#fff" stroke="#1890ff" strokeWidth={1 / scale} />
                      ))}
                      {cursorInImage && (
                        <line
                          x1={currentPolygonPoints[currentPolygonPoints.length - 1].x}
                          y1={currentPolygonPoints[currentPolygonPoints.length - 1].y}
                          x2={cursorInImage.x}
                          y2={cursorInImage.y}
                          stroke="#1890ff" strokeWidth={1 / scale} strokeDasharray="4 2"
                        />
                      )}
                    </>
                  )}

                  {/* F. 绘制当前正在绘制的圆形 (虚线圆) */}
                  {activeTool === 'defect' && drawingType === 'circle' && currentDefectCircle && (
                    <circle
                      cx={currentDefectCircle.x}
                      cy={currentDefectCircle.y}
                      r={currentDefectCircle.r}
                      stroke="#f5222d"
                      strokeWidth={2 / scale}
                      strokeDasharray="4 2"
                      fill="rgba(245, 34, 45, 0.1)"
                    />
                  )}

                </svg>

                {/* 3. 坐标原点十字线 */}
                {showPositioningCoords && activeTool === 'setOrigin' && tempOrigin && (() => {
                  // 文字防旋转/翻转处理
                  const textX = tempOrigin.x + 15 / scale;
                  const textY = tempOrigin.y - 15 / scale;
                  const textY2 = tempOrigin.y + 15 / scale;
                  return (
                    <svg style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', pointerEvents: 'none', zIndex: 12 }}>
                      {/* 全屏贯穿红色十字虚线 */}
                      <line x1={tempOrigin.x} y1={0} x2={tempOrigin.x} y2="100%" stroke="#f5222d" strokeWidth={1 / scale} strokeDasharray="5 5" />
                      <line x1={0} y1={tempOrigin.y} x2="100%" y2={tempOrigin.y} stroke="#f5222d" strokeWidth={1 / scale} strokeDasharray="5 5" />
                      
                      {/* 中心加粗十字准心及圆圈 */}
                      <circle cx={tempOrigin.x} cy={tempOrigin.y} r={6 / scale} fill="none" stroke="#f5222d" strokeWidth={2 / scale} />
                      <line x1={tempOrigin.x - 10 / scale} y1={tempOrigin.y} x2={tempOrigin.x + 10 / scale} y2={tempOrigin.y} stroke="#f5222d" strokeWidth={2 / scale} />
                      <line x1={tempOrigin.x} y1={tempOrigin.y - 10 / scale} x2={tempOrigin.x} y2={tempOrigin.y + 10 / scale} stroke="#f5222d" strokeWidth={2 / scale} />

                      <text x={textX} y={textY} fill="#f5222d" fontSize={12 / scale} style={{ userSelect: 'none' }} transform={getScreenUprightTextTransform(textX, textY)}>x (原点)</text>
                      <text x={textX} y={textY2} fill="#f5222d" fontSize={12 / scale} style={{ userSelect: 'none' }} transform={getScreenUprightTextTransform(textX, textY2)}>y</text>
                    </svg>
                  );
                })()}

                {/* 3.5. 坐标原点垂直辅助线（定位标记成像后显示） */}
                {showPositioningCoords && originPoint && (
                  <svg
                    viewBox={`0 0 ${imgSize.w} ${imgSize.h}`}
                    style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', pointerEvents: 'none', zIndex: 11 }}
                  >
                    {(() => {
                      // originPoint 存储于矫正后坐标系，需逆变换回原图坐标系再转 SVG 显示坐标
                      const _corrR = selectedFile?.CorrectionRotation ?? 0;
                      const _corrF = selectedFile?.CorrectionFlip ? -1 : 1;
                      const _normCorrR = ((_corrR % 360) + 360) % 360;
                      const _corrImgW = (_normCorrR === 90 || _normCorrR === 270)
                        ? (rawImageHeight || originalSize.h) : (rawImageWidth || originalSize.w);
                      const _corrImgH = (_normCorrR === 90 || _normCorrR === 270)
                        ? (rawImageWidth || originalSize.w) : (rawImageHeight || originalSize.h);
                      const rawPt = (_corrR !== 0 || _corrF === -1)
                        ? inverseTransformPoint(originPoint.x, originPoint.y, _corrImgW, _corrImgH, _corrR, _corrF)
                        : { x: originPoint.x, y: originPoint.y };
                      const imageCoords = calculateImageCoordinates(rawPt.x, rawPt.y);
                      // CSS rotate(90°/270°) 当画满屏十字坐标系时不需要特意区分宽高交换
                      
                      // 文字防旋转/翻转处理
                      const textX = imageCoords.x + 15 / scale;
                      const textY = imageCoords.y - 15 / scale;

                      return (
                        <g>
                          {/* 全屏贯穿红色十字虚线 */}
                          <line
                            x1={imageCoords.x} y1={0}
                            x2={imageCoords.x} y2={imgSize.h}
                            stroke="rgba(245, 34, 45, 1)" strokeWidth={1 / scale} strokeDasharray="5 5"
                          />
                          <line
                            x1={0} y1={imageCoords.y}
                            x2={imgSize.w} y2={imageCoords.y}
                            stroke="rgba(245, 34, 45, 1)" strokeWidth={1 / scale} strokeDasharray="5 5"
                          />
                          
                          {/* 中心加粗十字准心及圆圈 */}
                          <circle cx={imageCoords.x} cy={imageCoords.y} r={6 / scale} fill="none" stroke="rgba(245, 34, 45, 1)" strokeWidth={2 / scale} />
                          <line x1={imageCoords.x - 10 / scale} y1={imageCoords.y} x2={imageCoords.x + 10 / scale} y2={imageCoords.y} stroke="rgba(245, 34, 45, 1)" strokeWidth={2 / scale} />
                          <line x1={imageCoords.x} y1={imageCoords.y - 10 / scale} x2={imageCoords.x} y2={imageCoords.y + 10 / scale} stroke="rgba(245, 34, 45, 1)" strokeWidth={2 / scale} />

                          <text
                            x={textX}
                            y={textY}
                            fill="#f5222d"
                            fontSize={12 / scale}
                            fontWeight="bold"
                            style={{ userSelect: 'none', filter: 'drop-shadow(0 0 2px #fff)' }}
                            transform={getScreenUprightTextTransform(textX, textY)}
                          >
                            原点
                          </text>
                        </g>
                      );
                    })()}
                  </svg>
                )}

                {/* 4. 标定线绘制层 */}
                {activeTool === 'calibrate' && calibrateLine && (
                  <svg
                    viewBox={`0 0 ${imgSize.w} ${imgSize.h}`}
                    style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', pointerEvents: 'none', zIndex: 15 }}
                  >
                    <line x1={calibrateLine.x1} y1={calibrateLine.y1} x2={calibrateLine.x2} y2={calibrateLine.y2} stroke="#faad14" strokeWidth={2 / scale} strokeDasharray="4 2" />
                    <circle cx={calibrateLine.x1} cy={calibrateLine.y1} r={3 / scale} fill="#faad14" />
                    <circle cx={calibrateLine.x2} cy={calibrateLine.y2} r={3 / scale} fill="#faad14" />
                  </svg>
                )}

                {/* 5. 椭圆工具绘制层 */}
                {activeTool === 'positionSize' && positionSizeType === 'elliptical' && ellipseState.shape && (
                  <svg
                    viewBox={`0 0 ${imgSize.w} ${imgSize.h}`}
                    style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', pointerEvents: 'none', zIndex: 15 }}
                  >
                    <g
                      transform={`translate(${ellipseState.shape.cx} ${ellipseState.shape.cy}) rotate(${ellipseState.shape.rotation * 180 / Math.PI})`}
                    >
                      {/* A. 椭圆本体 */}
                      <ellipse
                        cx={0} cy={0}
                        rx={ellipseState.shape.rx} ry={ellipseState.shape.ry}
                        fill="none"
                        stroke={ellipseState.mode === 'placing' ? '#00ccff' : 'rgba(255, 255, 255, 0.3)'}
                        strokeWidth={ellipseState.mode === 'placing' ? 2 / scale : 15 / scale}
                        strokeDasharray={ellipseState.mode === 'placing' ? '5 5' : 'none'}
                      />

                      {/* B. 时钟系统刻度（刻度圆点在旋转g内，标签在外部以便抵消CSS旋转/翻转）
                           保证 12' 始终在屏幕正上方、3' 在右、6' 在下、9' 在左（顺时针） */}
                      {Array.from({ length: 12 }).map((_, i) => {
                        const angle = getManualEllipseClockLocalAngle(
                          i,
                          rotation,
                          flipH,
                          ellipseState.shape!.rotation
                        );
                        const px = ellipseState.shape!.rx * Math.cos(angle);
                        const py = ellipseState.shape!.ry * Math.sin(angle);
                        return (
                          <circle key={`clock-dot-${i}`} cx={px} cy={py} r={3 / scale} fill="#00ccff" />
                        );
                      })}

                      {/* C. 控制手柄 (仅编辑模式) */}
                      {ellipseState.mode === 'editing' && (
                        <g>
                          {/* 辅助框 */}
                          <ellipse
                            cx={0} cy={0}
                            rx={ellipseState.shape.rx} ry={ellipseState.shape.ry}
                            fill="none" stroke="#00ff00" strokeWidth={1 / scale} strokeDasharray="5 3"
                          />
                          {/* 旋转杆 */}
                          <line
                            x1={0} y1={-ellipseState.shape.ry}
                            x2={0} y2={-ellipseState.shape.ry - ROTATE_HANDLE_OFFSET}
                            stroke="#fff" strokeWidth={2 / scale}
                          />
                          {/* 旋转手柄 */}
                          <circle
                            cx={0} cy={-ellipseState.shape.ry - ROTATE_HANDLE_OFFSET}
                            r={HANDLE_SIZE / scale}
                            fill="#fff" stroke="#000" strokeWidth={1 / scale}
                          />

                          {/* 缩放手柄 */}
                          {[
                            { x: ellipseState.shape.rx, y: 0 },
                            { x: -ellipseState.shape.rx, y: 0 },
                            { x: 0, y: ellipseState.shape.ry },
                            { x: 0, y: -ellipseState.shape.ry }
                          ].map((pt, idx) => (
                            <rect
                              key={`handle-${idx}`}
                              x={pt.x - HANDLE_SIZE / scale}
                              y={pt.y - HANDLE_SIZE / scale}
                              width={HANDLE_SIZE * 2 / scale}
                              height={HANDLE_SIZE * 2 / scale}
                              fill="#fff" stroke="#000" strokeWidth={1 / scale}
                            />
                          ))}
                        </g>
                      )}
                    </g>

                    {/* B-外部. 时钟标签（绝对坐标，附加抵消CSS旋转的transform使文字保持正向） */}
                    {ellipseState.shape && (() => {
                      const shape = ellipseState.shape;
                      const R = shape.rotation;
                      const cosR = Math.cos(R);
                      const sinR = Math.sin(R);

                      return Array.from({ length: 12 }).map((_, i) => {
                        const angle = getManualEllipseClockLocalAngle(i, rotation, flipH, R);
                        const minRadius = Math.min(shape.rx, shape.ry);
                        const labelOffset = Math.max(20, Math.min(40, minRadius * 0.15)) / scale;
                        // 局部坐标（g坐标系内）
                        const lx = (shape.rx + labelOffset) * Math.cos(angle);
                        const ly = (shape.ry + labelOffset) * Math.sin(angle);
                        // 转换到绝对SVG坐标
                        const absTx = shape.cx + lx * cosR - ly * sinR;
                        const absTy = shape.cy + lx * sinR + ly * cosR;
                        const label = i === 0 ? "12'" : `${i}'`;
                        return (
                          <text
                            key={`clock-label-${i}`}
                            x={absTx} y={absTy}
                            fill={(i % 3 === 0) ? "#ffcc00" : "#00ccff"}
                            fontSize={16 / scale}
                            fontWeight="bold"
                            textAnchor="middle"
                            dominantBaseline="middle"
                            transform={getScreenUprightTextTransform(absTx, absTy)}
                          >
                            {label}
                          </text>
                        );
                      });
                    })()}
                  </svg>
                )}

                {/* 6. 垂直成像绘制层 */}
                {activeTool === 'positionSize' && positionSizeType === 'vertical' && verticalState.shape && (() => {
                  const s = verticalState.shape;
                  const { right, down, isAxesSwapped: vSwapped } = getScreenBasisInSvg(rotation, flipH);
                  const horizR = vSwapped ? s.ry : s.rx;
                  const toSvg = (screenDx: number, screenDy: number) => ({
                    x: s.cx + screenDx * right.x + screenDy * down.x,
                    y: s.cy + screenDx * right.y + screenDy * down.y,
                  });
                  const labelOffsetY = 25 / scale;

                  // 5个屏幕水平位置：9'(最左), (8',10')(左中), (12',6')(中间), (2',4')(右中), 3'(最右)
                  const positions = [
                    { screenDx: -horizR, labels: ["9'"], color: "#ffcc00" },
                    { screenDx: -horizR * 0.5, labels: ["8'", "10'"], color: "#ff6666" },
                    { screenDx: 0, labels: ["12'", "6'"], color: "#ffcc00" },
                    { screenDx: horizR * 0.5, labels: ["2'", "4'"], color: "#ff6666" },
                    { screenDx: horizR, labels: ["3'"], color: "#ffcc00" },
                  ];

                  return (
                  <svg
                    viewBox={`0 0 ${imgSize.w} ${imgSize.h}`}
                    style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', pointerEvents: 'none', zIndex: 15 }}
                  >
                    <g>
                      {/* A. 扁平椭圆本体 */}
                      <ellipse
                        cx={s.cx}
                        cy={s.cy}
                        rx={s.rx}
                        ry={s.ry}
                        fill="none"
                        stroke={verticalState.mode === 'placing' ? '#00ccff' : 'rgba(255, 255, 255, 0.3)'}
                        strokeWidth={verticalState.mode === 'placing' ? 2 / scale : 15 / scale}
                        strokeDasharray={verticalState.mode === 'placing' ? '5 5' : 'none'}
                      />

                      {/* B. 垂直成像时钟刻度（重叠显示） */}
                      {verticalState.mode === 'editing' && positions.map((pos, idx) => {
                        const centerPt = toSvg(pos.screenDx, 0);
                        const topDot = toSvg(pos.screenDx, -5 / scale);
                        const botDot = toSvg(pos.screenDx, 5 / scale);
                        const topLineEnd = toSvg(pos.screenDx, -(labelOffsetY - 5 / scale));
                        const botLineEnd = toSvg(pos.screenDx, labelOffsetY - 5 / scale);

                        return (
                          <g key={`vertical-clock-${idx}`}>
                            {/* 刻度点 */}
                            {pos.labels.length === 1 ? (
                              <circle cx={centerPt.x} cy={centerPt.y} r={3 / scale} fill={pos.color} />
                            ) : (
                              <>
                                <circle cx={topDot.x} cy={topDot.y} r={3 / scale} fill={pos.color} />
                                <circle cx={botDot.x} cy={botDot.y} r={3 / scale} fill={pos.color} />
                              </>
                            )}

                            {/* 标签文字（屏幕正向） */}
                            {pos.labels.map((label, labelIdx) => {
                              const screenDy = (pos.labels.length === 1 || labelIdx === 0)
                                ? -labelOffsetY
                                : labelOffsetY;
                              const lblPt = toSvg(pos.screenDx, screenDy);
                              return (
                                <text
                                  key={`label-${labelIdx}`}
                                  x={lblPt.x}
                                  y={lblPt.y}
                                  fill={pos.color}
                                  fontSize={pos.labels.length === 1 ? 20 / scale : 16 / scale}
                                  fontWeight="bold"
                                  textAnchor="middle"
                                  dominantBaseline="middle"
                                  transform={getScreenUprightTextTransform(lblPt.x, lblPt.y)}
                                >
                                  {label}
                                </text>
                              );
                            })}

                            {/* 重叠位置的连接线 */}
                            {pos.labels.length > 1 && (
                              <>
                                <line
                                  x1={topDot.x} y1={topDot.y}
                                  x2={topLineEnd.x} y2={topLineEnd.y}
                                  stroke={pos.color} strokeWidth={1 / scale}
                                />
                                <line
                                  x1={botDot.x} y1={botDot.y}
                                  x2={botLineEnd.x} y2={botLineEnd.y}
                                  stroke={pos.color} strokeWidth={1 / scale}
                                />
                              </>
                            )}
                          </g>
                        );
                      })}

                      {/* C. 控制手柄（仅编辑模式，只有屏幕左右两个） */}
                      {verticalState.mode === 'editing' && (
                        <g>
                          {/* 辅助框 */}
                          <ellipse
                            cx={s.cx}
                            cy={s.cy}
                            rx={s.rx}
                            ry={s.ry}
                            fill="none" stroke="#00ff00" strokeWidth={1 / scale} strokeDasharray="5 3"
                          />

                          {/* 屏幕左右拉伸手柄 */}
                          {[
                            toSvg(-horizR, 0),  // 9' 位置（屏幕最左）
                            toSvg(horizR, 0)    // 3' 位置（屏幕最右）
                          ].map((pt, idx) => (
                            <rect
                              key={`handle-${idx}`}
                              x={pt.x - HANDLE_SIZE / scale}
                              y={pt.y - HANDLE_SIZE / scale}
                              width={HANDLE_SIZE * 2 / scale}
                              height={HANDLE_SIZE * 2 / scale}
                              fill="#fff" stroke="#000" strokeWidth={1 / scale}
                            />
                          ))}
                        </g>
                      )}
                    </g>
                  </svg>
                  );
                })()}

                {/* 7. 定位标记成像绘制层（十字线） - 复用设置坐标原点的 tempOrigin */}
                {activeTool === 'positionSize' && positionSizeType === 'positioning' && tempOrigin && (
                  <svg
                    viewBox={`0 0 ${imgSize.w} ${imgSize.h}`}
                    style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', pointerEvents: 'none', zIndex: 15 }}
                  >
                    {/* 十字线 */}
                    <line
                      x1={tempOrigin.x} y1={0}
                      x2={tempOrigin.x} y2={imgSize.h}
                      stroke="#f5222d" strokeWidth={1 / scale}
                    />
                    <line
                      x1={0} y1={tempOrigin.y}
                      x2={imgSize.w} y2={tempOrigin.y}
                      stroke="#f5222d" strokeWidth={1 / scale}
                    />
                    {/* x 和 y 标签（抵消CSS旋转，保持文字正向显示） */}
                    {(() => {
                      const lx1 = tempOrigin.x + 10 / scale, ly1 = tempOrigin.y - 6 / scale;
                      const lx2 = tempOrigin.x + 6 / scale, ly2 = tempOrigin.y + 14 / scale;
                      return (
                        <>
                          <text x={lx1} y={ly1} fill="#f5222d" fontSize={12 / scale}
                            style={{ userSelect: 'none' }} transform={getScreenUprightTextTransform(lx1, ly1)}>x</text>
                          <text x={lx2} y={ly2} fill="#f5222d" fontSize={12 / scale}
                            style={{ userSelect: 'none' }} transform={getScreenUprightTextTransform(lx2, ly2)}>y</text>
                        </>
                      );
                    })()}
                  </svg>
                )}

                <GeometricMeasureTool
                  visible={activeTool === 'measure'}
                  imageUrl={previewUrl}
                  width={imgSize.w}
                  height={imgSize.h}
                  pixelRatio={pixelRatio}
                  hasCalibration={hasPixelCalibration}
                  scale={scale}
                  rotation={rotation}
                  flipH={flipH}
                  flipV={flipV}
                  container={canvasContainer}
                  imageRatioX={(originalSize.w > 0 && imgSize.w > 0) ? originalSize.w / imgSize.w : 1}
                  imageRatioY={(originalSize.h > 0 && imgSize.h > 0) ? originalSize.h / imgSize.h : 1}
                />
              </div>
            ) : (
              <Empty description="请从左侧选择图片开始审核" />
            )}
          </div>

          {/* 悬浮工具条 */}
          {activeTool === 'defect' && (
            <div style={{
              position: 'absolute',
              left: '32px',
              top: '32px',
              zIndex: 300
            }}>
              <DefectMarking
                currentType={drawingType}
                onTypeChange={setDrawingType}
                onClose={() => setActiveTool('pan')}
              />
            </div>
          )}

          {/* 位置和尺寸工具条 */}
          {activeTool === 'positionSize' && (
            <div style={{
              position: 'absolute',
              left: '32px',
              top: '32px',
              zIndex: 300
            }}>
              <PositionAndSizeTool
                currentType={positionSizeType}
                onTypeChange={setPositionSizeType}
                onClose={handlePositionSizeClose}
              />
            </div>
          )}

          {/* 窗位窗宽：算法参数调优悬浮面板 */}
          {activeTool === 'windowing' && (
            <div style={{
              position: 'absolute',
              left: '32px',
              top: '32px',
              bottom: '16px',
              zIndex: 300,
              pointerEvents: 'none',
              display: 'flex',
              alignItems: 'flex-start',
            }}>
              <WindowEnhancePanel
                params={enhanceParams}
                isEnhanced={isWindowEnhanced}
                isEnhancing={isWindowEnhancing}
                disabled={isWindowControlPendingOriginal}
                onChangeParams={updateEnhanceParams}
                onAutoDetect={triggerAutoWeldEnhance}
                onReset={resetEnhanceParams}
                onClose={() => setActiveTool('pan')}
              />
            </div>
          )}

        </div>

        {/* 窗宽窗位 Slider 控制条（独立占位，不压盖图片底部） */}
        {selectedFile && (
          <div style={{
            flexShrink: 0,
            background: '#1f1f1f',
            padding: '0 20px',
            display: 'flex',
            alignItems: 'center',
            gap: '24px',
            borderTop: '1px solid #303030',
            borderBottom: '1px solid #303030',
            height: 36,
          }}>
            <div style={{ display: 'flex', alignItems: 'center', flex: 1, gap: '12px' }}>
              <span style={{ color: '#fff', fontSize: '12px', whiteSpace: 'nowrap', minWidth: '68px' }}>{windowWidthLabel}</span>
              <Slider
                min={windowWidthMin}
                max={windowWidthMax}
                value={windowWidth}
                onChange={(val) => setManualWindowLevel(val, windowLevel)}
                disabled={isWindowControlPendingOriginal}
                style={{ flex: 1, margin: 0 }}
                trackStyle={{ backgroundColor: '#1890ff' }} handleStyle={{ borderColor: '#1890ff' }}
              />
            </div>
            <div style={{ width: 1, height: 16, background: '#595959' }}></div>
            <div style={{ display: 'flex', alignItems: 'center', flex: 1, gap: '12px' }}>
              <span style={{ color: '#fff', fontSize: '12px', whiteSpace: 'nowrap', minWidth: '68px' }}>{windowLevelLabel}</span>
              <Slider
                min={windowLevelMin}
                max={windowLevelMax}
                value={windowLevel}
                onChange={(val) => setManualWindowLevel(windowWidth, val)}
                disabled={isWindowControlPendingOriginal}
                style={{ flex: 1, margin: 0 }}
                trackStyle={{ backgroundColor: '#1890ff' }} handleStyle={{ borderColor: '#1890ff' }}
              />
            </div>
            <Tooltip
              getPopupContainer={() => editorContainerRef.current || document.body}
              title="窗位窗宽工具框选焊缝后生效；点击顶部窗位窗宽按钮可微调全部 MUSICA+ 参数"
            >
              <Segmented
                size="small"
                value={enhancePreset}
                onChange={(val) => setEnhancePreset(val as 'balanced' | 'lowNoise' | 'custom')}
                disabled={isWindowControlPendingOriginal}
                options={
                  enhancePreset === 'custom'
                    ? [
                        { label: '标准', value: 'balanced' },
                        { label: '强降噪', value: 'lowNoise' },
                        { label: '自定义', value: 'custom' },
                      ]
                    : [
                        { label: '标准', value: 'balanced' },
                        { label: '强降噪', value: 'lowNoise' },
                      ]
                }
              />
            </Tooltip>
            <div style={{ color: isWindowControlPendingOriginal ? '#faad14' : '#8c8c8c', fontSize: '12px', marginLeft: '8px', whiteSpace: 'nowrap' }}>
              {windowControlHint}
            </div>
          </div>
        )}

        {/* 下方停靠审核信息区 */}
        {selectedFile && (
          <div
            style={{
              flexShrink: 0,
              height: isReviewPanelCollapsed ? 'auto' : reviewPanelHeight,
              background: '#ffffff',
              borderTop: '1px solid #e8e8e8',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            {/* 顶部拖拽调高分隔条 */}
            {!isReviewPanelCollapsed && (
              <div
                onPointerDown={handleReviewPanelResizePointerDown}
                onPointerMove={handleReviewPanelResizePointerMove}
                onPointerUp={handleReviewPanelResizePointerUp}
                onPointerCancel={handleReviewPanelResizePointerCancel}
                onLostPointerCapture={handleReviewPanelResizeLostCapture}
                title="上下拖动调整审核区高度"
                style={{
                  height: 6,
                  flexShrink: 0,
                  cursor: 'ns-resize',
                  touchAction: 'none',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: isResizingReviewPanel ? '#e6f7ff' : '#fafafa',
                  borderBottom: '1px solid #f0f0f0',
                }}
              >
                <div
                  style={{
                    width: 40,
                    height: 3,
                    borderRadius: 2,
                    background: isResizingReviewPanel ? '#1890ff' : '#d9d9d9',
                  }}
                />
              </div>
            )}

            {/* 固定审核操作顶栏 */}
            <div
              style={{
                flexShrink: 0,
                minHeight: 38,
                padding: '6px 14px',
                borderBottom: isReviewPanelCollapsed ? 'none' : '1px solid #f0f0f0',
                background: 'linear-gradient(180deg, #ffffff 0%, #fafafa 100%)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 8,
              }}
            >
              <Space size={8} wrap>
                <Text strong style={{ color: '#262626' }}>审核信息</Text>
                <Tag color="blue" style={{ margin: 0 }}>
                  共 {weldDefectCounts.total} 处缺陷
                </Tag>
                {!isReviewPanelCollapsed && (
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: '0 4px', height: 'auto', fontSize: 12 }}
                    onClick={() => setShowFilmInfo(prev => !prev)}
                  >
                    {showFilmInfo ? '收起底片信息' : '展开底片信息'}
                  </Button>
                )}
              </Space>

              <Space size={8} wrap>
                <Button
                  size="small"
                  icon={<LeftOutlined />}
                  onClick={handleSelectPreviousFile}
                  disabled={selectedFileIndex <= 0}
                >
                  上一个
                </Button>
                <Text style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                  <Text strong>{selectedFileIndex + 1}</Text>
                  <Text type="secondary"> / {files.length}</Text>
                </Text>
                <Button
                  size="small"
                  onClick={handleSelectNextFile}
                  disabled={selectedFileIndex >= files.length - 1}
                >
                  下一个 <RightOutlined />
                </Button>
                <Button
                  type="primary"
                  size="small"
                  icon={<SaveOutlined />}
                  onClick={handleSaveClick}
                  style={{ background: '#1890ff' }}
                >
                  保存并确认
                </Button>
                <Tooltip
                  title={isReviewPanelCollapsed ? '展开审核信息' : '收起审核信息'}
                  getPopupContainer={getEditorPopupContainer}
                >
                  <Button
                    type="text"
                    size="small"
                    icon={isReviewPanelCollapsed ? <VerticalAlignTopOutlined /> : <VerticalAlignBottomOutlined />}
                    onClick={() => setIsReviewPanelCollapsed(prev => !prev)}
                    style={{ color: '#595959' }}
                  />
                </Tooltip>
              </Space>
            </div>

            {/* 可滚动审核内容区 */}
            {!isReviewPanelCollapsed && (
              <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '8px 14px 12px' }}>
                {renderBottomReviewPanelBody()}
              </div>
            )}
          </div>
        )}

        {/* 底部状态条 */}
        <div style={{ height: 28, background: '#f8f9fa', borderTop: '1px solid #e9ecef', display: 'flex', alignItems: 'center', padding: '0 16px', fontSize: '11px', color: '#6c757d' }}>
          {/* 显示图像尺寸和实时鼠标坐标（显示坐标系：当前工作方向，90°/270°时宽高互换） */}
          图像尺寸：{displayImageSize.w}*{displayImageSize.h}，鼠标位置：{mousePos.x}*{mousePos.y},当前工具:{activeTool === 'calibrate' ? '尺寸定标' : activeTool === 'measure' ? '测量' : activeTool === 'setOrigin' ? '设置原点' : activeTool === 'defect' ? '缺陷标注' : activeTool === 'windowing' ? '窗位窗宽' : activeTool === 'positionSize' ? '位置和尺寸' : '平移'}
        </div>

        {doubleWireVisualization && (
          <DoubleWireVisualizationModal
            open={!!doubleWireVisualization}
            onClose={() => setDoubleWireVisualization(null)}
            stripDataUrl={doubleWireVisualization.stripDataUrl}
            result={doubleWireVisualization.result}
            fileName={doubleWireVisualization.fileName}
            expand={doubleWireVisualization.expand}
            bandWidth={doubleWireVisualization.bandWidth}
            stripWidth={doubleWireVisualization.stripWidth}
            stripHeight={doubleWireVisualization.stripHeight}
            automaticLinePair={getResolvedDoubleWireLinePair(doubleWireVisualization.result)}
            resolutionTable={DOUBLE_WIRE_RESOLUTION_TABLE}
            onApplyManualResolution={handleApplyManualDoubleWireResolution}
            getContainer={() => editorContainerRef.current || document.body}
          />
        )}

        {/* 保存前未尺寸定标提示弹窗 */}
        <Modal
          title={(
            <Space size={8}>
              <ExclamationCircleOutlined style={{ color: '#faad14' }} />
              <span>未进行尺寸定标</span>
            </Space>
          )}
          open={saveCalibratePromptVisible}
          onCancel={() => setSaveCalibratePromptVisible(false)}
          footer={null}
          width={420}
          centered
          maskClosable={false}
          getContainer={() => editorContainerRef.current || document.body}
        >
          <div style={{ marginBottom: 24, lineHeight: 1.6 }}>
            <Text>
              {(defectRects.length + defectPolygons.length + defectCircles.length) > 0
                ? '当前底片尚未进行手动尺寸定标，缺陷尺寸与位置无法换算为实际长度（mm）或圆形缺陷点数（仍为像素 px）。建议先完成尺寸定标后再保存确认。'
                : '当前底片尚未进行手动尺寸定标，是否先进行尺寸定标后再保存确认？'}
            </Text>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <Button onClick={() => setSaveCalibratePromptVisible(false)}>
              取消
            </Button>
            <Button
              onClick={() => {
                setSaveCalibratePromptVisible(false);
                void executeSave();
              }}
            >
              仍要保存
            </Button>
            <Button
              type="primary"
              icon={<ColumnWidthOutlined />}
              onClick={() => {
                setSaveCalibratePromptVisible(false);
                startCalibration();
              }}
            >
              去尺寸定标
            </Button>
          </div>
        </Modal>

        {/* 测量距离前的尺寸定标确认弹窗 */}
        <Modal
          title="尺寸定标确认"
          open={calibratePromptModalVisible}
          onCancel={() => { setCalibratePromptModalVisible(false); setMeasureAfterCalibrate(false); }}
          footer={null}
          width={360}
          centered
          maskClosable={false}
          getContainer={() => editorContainerRef.current || document.body}
        >
          <div style={{ marginBottom: 24 }}>
            <Text>是否需要先进行尺寸定标？</Text>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <Button onClick={() => { setCalibratePromptModalVisible(false); setMeasureAfterCalibrate(false); setActiveTool('measure'); }}>
              否，直接测量
            </Button>
            <Button type="primary" onClick={() => { setMeasureAfterCalibrate(true); startCalibration(); }}>
              是，先定标
            </Button>
          </div>
        </Modal>

        {/* 尺寸已定标确认弹窗 */}
        <Modal
          title="尺寸已定标"
          open={recalibratePromptModalVisible}
          onCancel={() => setRecalibratePromptModalVisible(false)}
          footer={null}
          width={360}
          centered
          maskClosable={false}
          getContainer={() => editorContainerRef.current || document.body}
        >
          <div style={{ marginBottom: 24 }}>
            <Text>当前图片已完成尺寸定标，是否重新定标？</Text>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <Button onClick={() => setRecalibratePromptModalVisible(false)}>取消</Button>
            <Button type="primary" onClick={() => { startCalibration(); }}>重新定标</Button>
          </div>
        </Modal>

        {/* 像素标定弹窗 */}
        <Modal
          title="像素标定"
          open={calibrateModalVisible}
          onOk={handleCalibrateConfirm}
          onCancel={() => { setCalibrateModalVisible(false); setCalibrateLine(null); setMeasureAfterCalibrate(false); setActiveTool('pan'); }}
          okText="确认"
          cancelText="取消"
          width={300}
          centered
          maskClosable={false}
          getContainer={() => editorContainerRef.current || document.body}
        >
          <div style={{ marginBottom: 16 }}>
            <Text type="secondary">选择的距离 (像素)：</Text>
            <div style={{ fontSize: '16px', fontWeight: 'bold', marginTop: 4 }}>{measuredPixelDistance} px</div>
          </div>
          <div>
            <Text type="secondary">实际长度 (毫米)：</Text>
            <InputNumber
              style={{ width: '100%', marginTop: 4 }}
              placeholder="请输入实际长度"
              value={actualLength}
              onChange={(val) => setActualLength(val)}
              addonAfter="mm"
              autoFocus
            />
          </div>
        </Modal>

        {/* 缺陷类型选择弹窗 */}
        <Modal
          title="选择缺陷类型"
          open={labelModalVisible}
          onOk={handleLabelConfirm}
          onCancel={() => {
            setLabelModalVisible(false);
            setPendingShape(null);
            setSelectedLabelCode(null);
            setSelectedLabelWeldJointId(undefined);
          }}
          okText="确认"
          cancelText="取消"
          width={320}
          centered
          maskClosable={false}
          destroyOnClose
          getContainer={() => editorContainerRef.current || document.body}
        >
          {!isDefectTypesFromBackend && (
            <Alert message="缺陷类型加载失败，使用默认数据" type="warning" showIcon style={{ marginBottom: 12 }} />
          )}
          <div style={{ marginBottom: 8 }}>请选择当前区域的缺陷类型：</div>
          <Select
            style={{ width: '100%', marginBottom: weldJoints.length > 1 ? 12 : 0 }}
            placeholder="请选择"
            value={selectedLabelCode}
            onChange={setSelectedLabelCode}
            defaultOpen
            listHeight={200}
            getPopupContainer={() => editorContainerRef.current || document.body}
          >
            {DEFECT_TYPES.map(type => (
              <Option key={type.code} value={type.code}>
                <div style={{ display: 'flex', alignItems: 'center' }}>
                  <div style={{ width: 12, height: 12, background: type.color, marginRight: 8, borderRadius: 2 }} />
                  {type.name}
                </div>
              </Option>
            ))}
          </Select>
          {weldJoints.length > 1 && (
            <>
              <div style={{ marginBottom: 8 }}>所属焊口：</div>
              <Select
                style={{ width: '100%' }}
                allowClear
                placeholder="选择所属焊口（可留空）"
                value={selectedLabelWeldJointId}
                onChange={(val) => setSelectedLabelWeldJointId(val)}
                onClear={() => setSelectedLabelWeldJointId(undefined)}
                getPopupContainer={() => editorContainerRef.current || document.body}
              >
                {weldJoints.map((joint) => (
                  <Option key={joint.id} value={joint.id}>
                    {joint.weldNo || '(未命名焊口)'}
                  </Option>
                ))}
              </Select>
            </>
          )}
        </Modal>

      </Content >
  );
};

const isSevere = (type: string) => {
  const severeKeywords = ['裂纹', '未熔合', '未焊透', 'crack', 'unfused', 'incomplete'];
  return severeKeywords.some(k => type.toLowerCase().includes(k));
};
