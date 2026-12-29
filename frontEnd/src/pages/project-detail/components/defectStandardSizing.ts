export type StandardSizingGeometry =
  | { type: "rect"; x?: number; y?: number; w?: number; h?: number }
  | { type: "circle"; x?: number; y?: number; r?: number }
  | { type: "polygon"; points?: { x: number; y: number }[] }
  | null;

const ROUND_POINTS_TABLE: ReadonlyArray<readonly [number, number]> = [
  [1.0, 1],
  [2.0, 2],
  [3.0, 3],
  [4.0, 6],
  [6.0, 10],
  [8.0, 15],
];

export function isRoundDefectLabel(label?: string): boolean {
  const lower = (label || "").trim().toLowerCase();
  if (!lower) return false;
  return (
    lower.includes("圆形缺陷") ||
    lower.includes("气孔") ||
    lower === "porosity" ||
    lower === "round_defect" ||
    lower === "e_round_defect"
  );
}

export function isStripDefectLabel(label?: string): boolean {
  const lower = (label || "").trim().toLowerCase();
  if (!lower) return false;
  return (
    lower.includes("条形缺陷") ||
    lower.includes("夹渣") ||
    lower === "inclusion" ||
    lower === "slag" ||
    lower === "slag_inclusion" ||
    lower === "linear_defect" ||
    lower === "d_linear_defect"
  );
}

export function isCrackDefectLabel(label?: string): boolean {
  const lower = (label || "").trim().toLowerCase();
  if (!lower) return false;
  return lower.includes("裂纹") || lower === "crack" || lower === "a_crack";
}

export function isLackOfFusionLabel(label?: string): boolean {
  const lower = (label || "").trim().toLowerCase();
  if (!lower) return false;
  return lower.includes("未熔合") || lower === "lack_fusion" || lower === "b_unfused";
}

/** 与等级下拉框、缺陷记录 Grade 字段一致的Ⅳ级取值 */
export const GRADE_LEVEL_IV = "四级";

/**
 * 仅凭缺陷性质即可判定的等级；其余缺陷依赖壁厚、材质、深度等数据，返回空字符串由人工评定。
 * NB/T 47013.2-2015 第 6、7 章：Ⅰ、Ⅱ、Ⅲ级焊接接头内均不允许存在裂纹、未熔合，故为Ⅳ级。
 */
export function getAutoGrade(label?: string): string {
  return isCrackDefectLabel(label) || isLackOfFusionLabel(label) ? GRADE_LEVEL_IV : "";
}

/** 修改缺陷类型后的等级：可自动判定则取判定值；由可判定类型改出时清掉自动等级，其余保留人工等级。 */
export function resolveGradeAfterLabelChange(
  previousLabel: string | undefined,
  nextLabel: string,
  currentGrade: string | undefined
): string {
  const nextAutoGrade = getAutoGrade(nextLabel);
  if (nextAutoGrade) return nextAutoGrade;
  const previousAutoGrade = getAutoGrade(previousLabel);
  if (previousAutoGrade && currentGrade === previousAutoGrade) return "";
  return currentGrade || "";
}

/**
 * NB/T 47013.2-2015 表 12 圆形缺陷长径换算点数（不计 0 点，<= 1.0mm 一律记 1 点）。
 */
export function computeRoundPointsTable12(diameterMm: number): number {
  for (const [limitMm, pts] of ROUND_POINTS_TABLE) {
    if (diameterMm <= limitMm) {
      return pts;
    }
  }
  return 25;
}

export function feretDiameterPx(points: ReadonlyArray<{ x: number; y: number }>): number {
  if (!Array.isArray(points) || points.length < 2) {
    return 0;
  }
  let sampled = points;
  if (points.length > 200) {
    const step = Math.ceil(points.length / 200);
    sampled = points.filter((_, idx) => idx % step === 0);
  }
  let best = 0;
  for (let i = 0; i < sampled.length; i += 1) {
    const pi = sampled[i];
    for (let j = i + 1; j < sampled.length; j += 1) {
      const pj = sampled[j];
      const d = Math.hypot(pi.x - pj.x, pi.y - pj.y);
      if (d > best) {
        best = d;
      }
    }
  }
  return best;
}

export function computeGeometryLengthPx(
  geometry: StandardSizingGeometry,
  isCrack: boolean
): number | null {
  if (!geometry) return null;

  if (geometry.type === "rect") {
    const w = Math.max(0, Number(geometry.w ?? 0));
    const h = Math.max(0, Number(geometry.h ?? 0));
    if (w <= 0 && h <= 0) return null;
    return isCrack ? Math.hypot(w, h) : Math.max(w, h);
  }

  if (geometry.type === "circle") {
    const r = Math.max(0, Number(geometry.r ?? 0));
    if (r <= 0) return null;
    return r * 2;
  }

  if (geometry.type === "polygon" && Array.isArray(geometry.points) && geometry.points.length >= 2) {
    const feret = feretDiameterPx(geometry.points);
    return feret > 0 ? feret : null;
  }

  return null;
}

export function isLegacyAreaSize(size?: string): boolean {
  if (!size) return false;
  return /^\s*\d+(?:\.\d+)?\s*(?:px²|mm²)\s*$/i.test(size);
}

export function isAutoCalculatedSize(size?: string): boolean {
  if (!size || !size.trim()) return true;
  if (isLegacyAreaSize(size)) return true;
  const trimmed = size.trim();
  return (
    /^\d+(?:\.\d+)?\s*(?:px|mm)$/i.test(trimmed) ||
    /^(?:\d+(?:\.\d+)?\s*mm\s*\/\s*)?\d+\s*点$/i.test(trimmed)
  );
}

/** 圆形缺陷尺寸仍为像素值时的界面提示；仅用于显示，不写入尺寸数据。 */
export function getUncalibratedPointsHint(label?: string, size?: string): string {
  const isPixelSize = /^\d+(?:\.\d+)?\s*px$/i.test((size || "").trim());
  return isRoundDefectLabel(label) && isPixelSize ? "未定标，无法计点" : "";
}

export interface CalculateStandardDefectSizeParams {
  geometry: StandardSizingGeometry;
  label?: string;
  pixelRatio: number;
  hasPixelCalibration: boolean;
}

export function calculateStandardDefectSize({
  geometry,
  label,
  pixelRatio,
  hasPixelCalibration,
}: CalculateStandardDefectSizeParams): string {
  const lengthPx = computeGeometryLengthPx(geometry, isCrackDefectLabel(label));
  if (lengthPx == null || lengthPx <= 0) {
    return "";
  }

  const calibrated = hasPixelCalibration && pixelRatio > 0;
  if (!calibrated) {
    return `${lengthPx.toFixed(2)}px`;
  }

  if (isRoundDefectLabel(label)) {
    const diameterMm = lengthPx * pixelRatio;
    return `${diameterMm.toFixed(2)}mm / ${computeRoundPointsTable12(diameterMm)}点`;
  }

  return `${(lengthPx * pixelRatio).toFixed(2)}mm`;
}
