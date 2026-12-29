import { describe, expect, it } from "vitest";
import {
  calculateStandardDefectSize,
  computeRoundPointsTable12,
  getAutoGrade,
  getUncalibratedPointsHint,
  isAutoCalculatedSize,
  isLegacyAreaSize,
  resolveGradeAfterLabelChange,
} from "./defectStandardSizing";

describe("defectStandardSizing", () => {
  it("computes Table 12 points without zero-point filtering", () => {
    expect(computeRoundPointsTable12(0.05)).toBe(1);
    expect(computeRoundPointsTable12(0.5)).toBe(1);
    expect(computeRoundPointsTable12(1.0)).toBe(1);
    expect(computeRoundPointsTable12(1.5)).toBe(2);
    expect(computeRoundPointsTable12(2.0)).toBe(2);
    expect(computeRoundPointsTable12(2.5)).toBe(3);
    expect(computeRoundPointsTable12(3.5)).toBe(6);
    expect(computeRoundPointsTable12(5.5)).toBe(10);
    expect(computeRoundPointsTable12(7.5)).toBe(15);
    expect(computeRoundPointsTable12(8.5)).toBe(25);
  });

  it("formats uncalibrated linear defects in px and calibrated in mm", () => {
    const stripGeom = { type: "rect" as const, x: 0, y: 0, w: 100, h: 20 };
    expect(
      calculateStandardDefectSize({
        geometry: stripGeom,
        label: "条形缺陷(D)",
        pixelRatio: 0,
        hasPixelCalibration: false,
      })
    ).toBe("100.00px");

    expect(
      calculateStandardDefectSize({
        geometry: stripGeom,
        label: "条形缺陷(D)",
        pixelRatio: 0.05,
        hasPixelCalibration: true,
      })
    ).toBe("5.00mm");

    // 裂纹按矩形对角线计算
    const crackGeom = { type: "rect" as const, x: 0, y: 0, w: 30, h: 40 };
    expect(
      calculateStandardDefectSize({
        geometry: crackGeom,
        label: "裂纹(A)",
        pixelRatio: 0,
        hasPixelCalibration: false,
      })
    ).toBe("50.00px");
    expect(
      calculateStandardDefectSize({
        geometry: crackGeom,
        label: "裂纹(A)",
        pixelRatio: 0.5,
        hasPixelCalibration: true,
      })
    ).toBe("25.00mm");
  });

  it("formats polygon defects using Feret max diameter", () => {
    const polyGeom = {
      type: "polygon" as const,
      points: [
        { x: 0, y: 0 },
        { x: 20, y: 0 },
        { x: 20, y: 20 },
        { x: 0, y: 20 },
      ],
    };
    expect(
      calculateStandardDefectSize({
        geometry: polyGeom,
        label: "未熔合(B)",
        pixelRatio: 0.5,
        hasPixelCalibration: true,
      })
    ).toBe(`${(Math.hypot(20, 20) * 0.5).toFixed(2)}mm`);
  });

  it("formats round defects as px before calibration and in points after calibration", () => {
    const circleGeom = { type: "circle" as const, x: 50, y: 50, r: 20 }; // diameter = 40px
    // 未定标时不换算点数，显示像素长径
    expect(
      calculateStandardDefectSize({
        geometry: circleGeom,
        label: "圆形缺陷(E)",
        pixelRatio: 0,
        hasPixelCalibration: false,
      })
    ).toBe("40.00px");

    // 手动定标为 0.1mm/px -> 40 * 0.1 = 4.0mm -> 6点
    expect(
      calculateStandardDefectSize({
        geometry: circleGeom,
        label: "气孔",
        pixelRatio: 0.1,
        hasPixelCalibration: true,
      })
    ).toBe("4.00mm / 6点");
  });

  it("distinguishes auto-calculated sizes and legacy areas from manual text", () => {
    expect(isLegacyAreaSize("12.34mm²")).toBe(true);
    expect(isLegacyAreaSize("120.00px²")).toBe(true);
    expect(isLegacyAreaSize("12.34mm")).toBe(false);

    expect(isAutoCalculatedSize("")).toBe(true);
    expect(isAutoCalculatedSize("120.50px")).toBe(true);
    expect(isAutoCalculatedSize("12.50mm")).toBe(true);
    expect(isAutoCalculatedSize("3点")).toBe(true);
    expect(isAutoCalculatedSize("2.50mm / 3点")).toBe(true);
    expect(isAutoCalculatedSize("15.40mm²")).toBe(true);
    expect(isAutoCalculatedSize("大于1/2T")).toBe(false);
    expect(isAutoCalculatedSize("约5mm")).toBe(false);
  });

  it("grades only cracks and lack of fusion automatically", () => {
    for (const label of ["裂纹(A)", "crack", "未熔合(B)", "lack_fusion"]) {
      expect(getAutoGrade(label)).toBe("四级");
    }
    for (const label of [
      "未焊透(C)", "条形缺陷(D)", "圆形缺陷(E)", "咬边(F)", "内凹(G)", "其他(H)", "", undefined,
    ]) {
      expect(getAutoGrade(label)).toBe("");
    }
  });

  it("hints that points need calibration only for round defects sized in pixels", () => {
    expect(getUncalibratedPointsHint("圆形缺陷(E)", "106.06px")).toBe("未定标，无法计点");
    expect(getUncalibratedPointsHint("圆形缺陷(E)", "2.50mm / 3点")).toBe("");
    expect(getUncalibratedPointsHint("圆形缺陷(E)", "")).toBe("");
    expect(getUncalibratedPointsHint("圆形缺陷(E)", undefined)).toBe("");
    expect(getUncalibratedPointsHint("未熔合(B)", "2112.20px")).toBe("");
    expect(getUncalibratedPointsHint("条形缺陷(D)", "80.00px")).toBe("");
  });

  it("updates the grade when the defect type changes without losing manual grades", () => {
    expect(resolveGradeAfterLabelChange("圆形缺陷(E)", "裂纹(A)", "二级")).toBe("四级");
    expect(resolveGradeAfterLabelChange("裂纹(A)", "圆形缺陷(E)", "四级")).toBe("");
    expect(resolveGradeAfterLabelChange("裂纹(A)", "未熔合(B)", "四级")).toBe("四级");
    expect(resolveGradeAfterLabelChange("圆形缺陷(E)", "条形缺陷(D)", "二级")).toBe("二级");
    expect(resolveGradeAfterLabelChange("圆形缺陷(E)", "条形缺陷(D)", undefined)).toBe("");
  });
});
