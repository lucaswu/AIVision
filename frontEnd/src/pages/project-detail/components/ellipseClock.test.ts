import { describe, expect, it } from "vitest";
import {
  buildViewEllipseClockPoints,
  getManualEllipseClockLocalAngle,
  getScreenBasisInSvg,
} from "./ellipseClock";
import {
  IDENTITY_ORIENTATION,
  type Orientation,
  applyOrientationToPoint,
  flipOrientationH,
  flipOrientationV,
  rotateOrientation,
  unapplyOrientationFromPoint,
} from "./orientation";

const ALL_D4_ORIENTATIONS: { name: string; orientation: Orientation }[] = [
  { name: "identity", orientation: IDENTITY_ORIENTATION },
  { name: "horizontal flip", orientation: flipOrientationH(IDENTITY_ORIENTATION) },
  { name: "vertical flip", orientation: flipOrientationV(IDENTITY_ORIENTATION) },
  { name: "rotate +90", orientation: rotateOrientation(IDENTITY_ORIENTATION, 90) },
  { name: "rotate -90 (270)", orientation: rotateOrientation(IDENTITY_ORIENTATION, -90) },
  { name: "rotate 180", orientation: rotateOrientation(IDENTITY_ORIENTATION, 180) },
  { name: "rotate 90 + flip", orientation: { rotation: 90, flip: true } },
  { name: "rotate 270 + flip", orientation: { rotation: 270, flip: true } },
];

function applyCssTransform(
  x: number,
  y: number,
  viewRotationDeg: number,
  flipH: number
): { x: number; y: number } {
  const rad = (viewRotationDeg * Math.PI) / 180;
  const rx = x * Math.cos(rad) - y * Math.sin(rad);
  const ry = x * Math.sin(rad) + y * Math.cos(rad);
  return { x: rx * flipH, y: ry };
}

describe("ellipseClock", () => {
  it("keeps 12' top, 3' right, 6' bottom, 9' left clockwise under all 8 D4 view orientations", () => {
    const rawW = 1000;
    const rawH = 600;
    const widthRatio = 2;
    const heightRatio = 2;
    const scale = 1.5;
    const corrOrientation: Orientation = { rotation: 90, flip: true };

    // Ellipse in corrOrientation (600x1000)
    const shape = {
      x1: 150,
      y1: 300,
      x2: 450,
      y2: 500,
      keypoints: [
        { x: 300, y: 300 },
        { x: 450, y: 400 },
        { x: 300, y: 500 },
        { x: 150, y: 400 },
      ],
    };

    for (const { name, orientation: viewOrientation } of ALL_D4_ORIENTATIONS) {
      const result = buildViewEllipseClockPoints({
        shape,
        rawW,
        rawH,
        widthRatio,
        heightRatio,
        corrOrientation,
        viewOrientation,
        scale,
      });

      const rawC1 = unapplyOrientationFromPoint(150, 300, rawW, rawH, corrOrientation);
      const rawC2 = unapplyOrientationFromPoint(450, 500, rawW, rawH, corrOrientation);
      const v1 = applyOrientationToPoint(rawC1.x, rawC1.y, rawW, rawH, viewOrientation);
      const v2 = applyOrientationToPoint(rawC2.x, rawC2.y, rawW, rawH, viewOrientation);
      const viewCx = (v1.x + v2.x) / 2;
      const viewCy = (v1.y + v2.y) / 2;
      const viewRx = Math.abs(v2.x - v1.x) / 2;
      const viewRy = Math.abs(v2.y - v1.y) / 2;

      const toScreen = (svgX: number, svgY: number) =>
        applyOrientationToPoint(
          svgX * widthRatio,
          svgY * heightRatio,
          rawW,
          rawH,
          viewOrientation
        );

      const p12 = toScreen(result.clockPoints[0].x, result.clockPoints[0].y);
      const p1 = toScreen(result.clockPoints[1].x, result.clockPoints[1].y);
      const p3 = toScreen(result.clockPoints[3].x, result.clockPoints[3].y);
      const p6 = toScreen(result.clockPoints[6].x, result.clockPoints[6].y);
      const p9 = toScreen(result.clockPoints[9].x, result.clockPoints[9].y);

      expect(p12.x, `${name} 12' x`).toBeCloseTo(viewCx, 5);
      expect(p12.y, `${name} 12' y`).toBeCloseTo(viewCy - viewRy, 5);
      expect(p3.x, `${name} 3' x`).toBeCloseTo(viewCx + viewRx, 5);
      expect(p3.y, `${name} 3' y`).toBeCloseTo(viewCy, 5);
      expect(p6.x, `${name} 6' x`).toBeCloseTo(viewCx, 5);
      expect(p6.y, `${name} 6' y`).toBeCloseTo(viewCy + viewRy, 5);
      expect(p9.x, `${name} 9' x`).toBeCloseTo(viewCx - viewRx, 5);
      expect(p9.y, `${name} 9' y`).toBeCloseTo(viewCy, 5);

      // 1' must be in the top-right quadrant on screen (clockwise from 12')
      expect(p1.x, `${name} 1' x > cx`).toBeGreaterThan(viewCx);
      expect(p1.y, `${name} 1' y < cy`).toBeLessThan(viewCy);

      // Text anchor offset must remain (+6/scale, -4/scale) on screen
      const t12 = toScreen(result.clockPoints[0].tx, result.clockPoints[0].ty);
      const isSwapped = viewOrientation.rotation === 90 || viewOrientation.rotation === 270;
      const horizRatio = isSwapped ? heightRatio : widthRatio;
      const vertRatio = isSwapped ? widthRatio : heightRatio;
      expect(t12.x - p12.x, `${name} text dx`).toBeCloseTo((6 / scale) * horizRatio, 5);
      expect(t12.y - p12.y, `${name} text dy`).toBeCloseTo((-4 / scale) * vertRatio, 5);
    }
  });

  it("orients manual ellipse clock ticks upright and clockwise across all 8 orientations", () => {
    for (const { name, orientation } of ALL_D4_ORIENTATIONS) {
      const flipH = orientation.flip ? -1 : 1;

      const checkSet = (rx: number, ry: number, shapeRotationRad: number) => {
        const toScreen = (idx: number) => {
          const angle = getManualEllipseClockLocalAngle(
            idx,
            orientation.rotation,
            flipH,
            shapeRotationRad
          );
          const lx = rx * Math.cos(angle);
          const ly = ry * Math.sin(angle);
          const sx = lx * Math.cos(shapeRotationRad) - ly * Math.sin(shapeRotationRad);
          const sy = lx * Math.sin(shapeRotationRad) + ly * Math.cos(shapeRotationRad);
          return applyCssTransform(sx, sy, orientation.rotation, flipH);
        };

        const p12 = toScreen(0);
        const p1 = toScreen(1);
        const p3 = toScreen(3);
        const p6 = toScreen(6);
        const p9 = toScreen(9);

        expect(p12.x, `${name} manual 12' x`).toBeCloseTo(0, 5);
        expect(p12.y, `${name} manual 12' y < 0`).toBeLessThan(0);
        expect(p3.x, `${name} manual 3' x > 0`).toBeGreaterThan(0);
        expect(p3.y, `${name} manual 3' y`).toBeCloseTo(0, 5);
        expect(p6.x, `${name} manual 6' x`).toBeCloseTo(0, 5);
        expect(p6.y, `${name} manual 6' y > 0`).toBeGreaterThan(0);
        expect(p9.x, `${name} manual 9' x < 0`).toBeLessThan(0);
        expect(p9.y, `${name} manual 9' y`).toBeCloseTo(0, 5);
        expect(p1.x, `${name} manual 1' x > 0`).toBeGreaterThan(0);
        expect(p1.y, `${name} manual 1' y < 0`).toBeLessThan(0);
      };

      checkSet(120, 60, 0);
      checkSet(100, 100, Math.PI / 7);
    }
  });

  it("maps SVG basis vectors to screen +X and +Y across all 8 orientations", () => {
    for (const { name, orientation } of ALL_D4_ORIENTATIONS) {
      const flipH = orientation.flip ? -1 : 1;
      const { right, down, isAxesSwapped } = getScreenBasisInSvg(orientation.rotation, flipH);
      const screenRight = applyCssTransform(right.x, right.y, orientation.rotation, flipH);
      const screenDown = applyCssTransform(down.x, down.y, orientation.rotation, flipH);

      expect(screenRight.x, `${name} right.x`).toBeCloseTo(1, 5);
      expect(screenRight.y, `${name} right.y`).toBeCloseTo(0, 5);
      expect(screenDown.x, `${name} down.x`).toBeCloseTo(0, 5);
      expect(screenDown.y, `${name} down.y`).toBeCloseTo(1, 5);
      expect(isAxesSwapped).toBe(
        orientation.rotation === 90 || orientation.rotation === 270
      );
    }
  });
});
