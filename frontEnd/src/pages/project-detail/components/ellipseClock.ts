import {
  type Orientation,
  applyOrientationToPoint,
  unapplyOrientationFromPoint,
} from "./orientation";

export const CLOCK_LABELS = [
  "12'",
  "1'",
  "2'",
  "3'",
  "4'",
  "5'",
  "6'",
  "7'",
  "8'",
  "9'",
  "10'",
  "11'",
] as const;

export interface WeldEllipseShapeInput {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  keypoints: { x: number; y: number }[];
}

export interface BuildViewEllipseClockPointsParams {
  shape: WeldEllipseShapeInput;
  rawW: number;
  rawH: number;
  widthRatio: number;
  heightRatio: number;
  corrOrientation: Orientation;
  viewOrientation: Orientation;
  scale: number;
}

export interface ViewEllipseClockPoint {
  label: string;
  x: number;
  y: number;
  tx: number;
  ty: number;
}

export interface BuildViewEllipseClockPointsResult {
  ellCx: number;
  ellCy: number;
  ellRx: number;
  ellRy: number;
  clockPoints: ViewEllipseClockPoint[];
}

/**
 * 在当前屏幕显示坐标系（viewOrientation）下生成 12 个时钟刻度点及文字坐标，
 * 再逆变换回原图 SVG 坐标系，确保任何旋转/翻转后屏幕上始终保持：
 * 正上 12'、最右 3'、底部 6'、最左 9'（顺时针递增）。
 */
export function buildViewEllipseClockPoints({
  shape,
  rawW,
  rawH,
  widthRatio,
  heightRatio,
  corrOrientation,
  viewOrientation,
  scale,
}: BuildViewEllipseClockPointsParams): BuildViewEllipseClockPointsResult {
  const kps = shape.keypoints;
  let cx: number, cy: number, rx: number, ry: number;
  if (kps.length >= 2) {
    const xs = kps.map((k) => k.x);
    const ys = kps.map((k) => k.y);
    cx = (Math.max(...xs) + Math.min(...xs)) / 2;
    cy = (Math.max(...ys) + Math.min(...ys)) / 2;
    rx = (Math.max(...xs) - Math.min(...xs)) / 2;
    ry = (Math.max(...ys) - Math.min(...ys)) / 2;
  } else {
    cx = (shape.x1 + shape.x2) / 2;
    cy = (shape.y1 + shape.y2) / 2;
    rx = (shape.x2 - shape.x1) / 2;
    ry = (shape.y2 - shape.y1) / 2;
  }

  const safeRawW = rawW > 0 ? rawW : 1;
  const safeRawH = rawH > 0 ? rawH : 1;
  const safeWR = widthRatio > 0 ? widthRatio : 1;
  const safeHR = heightRatio > 0 ? heightRatio : 1;
  const safeScale = scale > 0 ? scale : 1;

  const rawP1 = unapplyOrientationFromPoint(cx - rx, cy - ry, safeRawW, safeRawH, corrOrientation);
  const rawP2 = unapplyOrientationFromPoint(cx + rx, cy + ry, safeRawW, safeRawH, corrOrientation);
  const vp1 = applyOrientationToPoint(rawP1.x, rawP1.y, safeRawW, safeRawH, viewOrientation);
  const vp2 = applyOrientationToPoint(rawP2.x, rawP2.y, safeRawW, safeRawH, viewOrientation);

  const minVx = Math.min(vp1.x, vp2.x);
  const maxVx = Math.max(vp1.x, vp2.x);
  const minVy = Math.min(vp1.y, vp2.y);
  const maxVy = Math.max(vp1.y, vp2.y);

  const viewCx = (minVx + maxVx) / 2;
  const viewCy = (minVy + maxVy) / 2;
  const viewRx = (maxVx - minVx) / 2;
  const viewRy = (maxVy - minVy) / 2;

  const isViewSwapped = viewOrientation.rotation === 90 || viewOrientation.rotation === 270;
  const viewHorizRatio = isViewSwapped ? safeHR : safeWR;
  const viewVertRatio = isViewSwapped ? safeWR : safeHR;

  const clockPoints: ViewEllipseClockPoint[] = CLOCK_LABELS.map((label, i) => {
    const angle = -Math.PI / 2 + (2 * Math.PI * i) / 12;
    const vx = viewCx + viewRx * Math.cos(angle);
    const vy = viewCy + viewRy * Math.sin(angle);
    const vtx = vx + (6 / safeScale) * viewHorizRatio;
    const vty = vy - (4 / safeScale) * viewVertRatio;

    const rawPt = unapplyOrientationFromPoint(vx, vy, safeRawW, safeRawH, viewOrientation);
    const rawTxt = unapplyOrientationFromPoint(vtx, vty, safeRawW, safeRawH, viewOrientation);

    return {
      label,
      x: rawPt.x / safeWR,
      y: rawPt.y / safeHR,
      tx: rawTxt.x / safeWR,
      ty: rawTxt.y / safeHR,
    };
  });

  const allDx = clockPoints.map((p) => p.x);
  const allDy = clockPoints.map((p) => p.y);
  const ellCx = (Math.max(...allDx) + Math.min(...allDx)) / 2;
  const ellCy = (Math.max(...allDy) + Math.min(...allDy)) / 2;
  const ellRx = (Math.max(...allDx) - Math.min(...allDx)) / 2;
  const ellRy = (Math.max(...allDy) - Math.min(...allDy)) / 2;

  return { ellCx, ellCy, ellRx, ellRy, clockPoints };
}

/**
 * 计算手动椭圆工具中第 index（0=12', 1=1', ...）个时钟刻度在椭圆局部坐标系中的参数角，
 * 抵消外层 CSS 旋转（viewRotationDeg）、水平镜像（flipH）和椭圆自身旋转（shapeRotationRad）。
 */
export function getManualEllipseClockLocalAngle(
  index: number,
  viewRotationDeg: number,
  flipH: number,
  shapeRotationRad = 0
): number {
  const startAngle = -Math.PI / 2 - (viewRotationDeg * Math.PI) / 180 - shapeRotationRad;
  const dir = flipH === -1 ? -1 : 1;
  return startAngle + dir * index * (Math.PI / 6);
}

/**
 * 计算当前视图变换（CSS scale(flipH, 1) rotate(viewRotationDeg)）下，
 * 屏幕向右（+X）和屏幕向下（+Y）在原图 SVG 坐标系中的单位基向量。
 */
export function getScreenBasisInSvg(
  viewRotationDeg: number,
  flipH: number
): {
  right: { x: number; y: number };
  down: { x: number; y: number };
  isAxesSwapped: boolean;
} {
  const normR = ((viewRotationDeg % 360) + 360) % 360;
  const f = flipH === -1 ? -1 : 1;
  if (normR === 90) {
    return { right: { x: 0, y: -f }, down: { x: 1, y: 0 }, isAxesSwapped: true };
  }
  if (normR === 180) {
    return { right: { x: -f, y: 0 }, down: { x: 0, y: -1 }, isAxesSwapped: false };
  }
  if (normR === 270) {
    return { right: { x: 0, y: f }, down: { x: -1, y: 0 }, isAxesSwapped: true };
  }
  return { right: { x: f, y: 0 }, down: { x: 0, y: 1 }, isAxesSwapped: false };
}
