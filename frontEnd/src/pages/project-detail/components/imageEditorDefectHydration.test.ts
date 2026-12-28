import { describe, expect, it } from "vitest";
import {
  hydrateDefectRecords,
  parseDefectOrigin,
  parseWeldLocationShapes,
} from "./imageEditorDefectHydration";
import {
  IDENTITY_ORIENTATION,
  flipOrientationH,
  flipOrientationV,
  rotateOrientation,
} from "./orientation";

describe("imageEditorDefectHydration", () => {
  it("parses weld location and defect origin payloads defensively", () => {
    const weldShapes = parseWeldLocationShapes(
      JSON.stringify([
        {
          bbox: [10, 20, 110, 120],
          keypoints: [
            { id: 1, x: 0, y: 50 },
            { id: 2, x: 30, y: 40 },
            { id: 3, x: 80, y: 90 },
          ],
        },
      ])
    );

    expect(weldShapes).toEqual([
      {
        x1: 10,
        y1: 20,
        x2: 110,
        y2: 120,
        keypoints: [
          { x: 30, y: 40 },
          { x: 80, y: 90 },
        ],
      },
    ]);

    expect(parseWeldLocationShapes("bad-json")).toEqual([]);

    expect(
      parseDefectOrigin(
        JSON.stringify({
          origin_x: 123,
          origin_y: 456,
          positioning_type: 2,
          origin_text: "C",
        })
      )
    ).toEqual({
      point: { x: 123, y: 456 },
      meta: { positioningType: 2, originText: "C" },
    });

    expect(parseDefectOrigin('{"origin_x":"x"}')).toEqual({
      point: null,
      meta: null,
    });
  });

  it("hydrates backend defect records into frontend shapes and recalculates auto positions", () => {
    const result = hydrateDefectRecords({
      defectRecords: [
        {
          DefectRecordId: "rect-1",
          TaskFileId: "task-file-1",
          WeldJointId: "weld-joint-1",
          DefectName: "裂纹(A)",
          Position: "",
          Size: "",
          Grade: "II",
          Remark: "rect",
          Geometry: JSON.stringify({
            type: "rect",
            x: 10,
            y: 20,
            w: 30,
            h: 40,
          }),
        },
        {
          DefectRecordId: "circle-1",
          TaskFileId: "task-file-1",
          DefectName: "圆形缺陷(E)",
          Position: "人工位置",
          Size: "",
          Grade: "I",
          Remark: "circle",
          Geometry: JSON.stringify({
            type: "circle",
            x: 60,
            y: 70,
            r: 10,
          }),
        },
        {
          DefectRecordId: "poly-1",
          TaskFileId: "task-file-1",
          DefectName: "未熔合(B)",
          Position: "",
          Size: "",
          Grade: "III",
          Remark: "polygon",
          Geometry: JSON.stringify({
            type: "polygon",
            points: [
              { x: 100, y: 100 },
              { x: 120, y: 100 },
              { x: 120, y: 120 },
              { x: 100, y: 120 },
            ],
          }),
        },
      ],
      weldShapes: [
        {
          x1: 0,
          y1: 0,
          x2: 200,
          y2: 200,
          keypoints: [
            { x: 80, y: 90 },
            { x: 120, y: 90 },
            { x: 120, y: 110 },
            { x: 80, y: 110 },
          ],
        },
      ],
      originPoint: { x: 50, y: 50 },
      pixelRatio: 0.5,
      hasPixelCalibration: true,
      defectTypes: [
        { name: "裂纹(A)", color: "#ff4d4f" },
        { name: "未熔合(B)", color: "#eb2f96" },
      ],
    });

    expect(result.rects).toHaveLength(1);
    expect(result.circles).toHaveLength(1);
    expect(result.polygons).toHaveLength(1);

    expect(result.rects[0]).toMatchObject({
      label: "裂纹(A)",
      color: "#ff4d4f",
      position: "+->-20.00~-5.00mm 10'-11'",
      _positionMode: "auto",
      size: "25.00mm",
      quality: "II",
      remark: "rect",
      weldJointId: "weld-joint-1",
      defectRecordId: "rect-1",
      _isCorrectedCoord: true,
      x: 10,
      y: 20,
      w: 30,
      h: 40,
    });

    expect(result.circles[0]).toMatchObject({
      label: "圆形缺陷(E)",
      color: "#f5222d",
      position: "人工位置",
      _positionMode: "manual",
      size: "10.00mm / 25点",
    });

    expect(result.polygons[0]).toMatchObject({
      label: "未熔合(B)",
      color: "#eb2f96",
      position: "+->25.00~35.00mm 5'-6'",
      _positionMode: "auto",
      size: `${(Math.hypot(20, 20) * 0.5).toFixed(2)}mm`,
    });
  });

  it("fills the grade of cracks and lack of fusion only when it is empty", () => {
    const record = (id: string, name: string, grade: string) => ({
      DefectRecordId: id,
      TaskFileId: "task-file-1",
      DefectName: name,
      Position: "",
      Size: "",
      Grade: grade,
      Remark: "",
      Geometry: JSON.stringify({ type: "rect", x: 0, y: 0, w: 30, h: 10 }),
    });
    const result = hydrateDefectRecords({
      defectRecords: [
        record("1", "裂纹(A)", ""),
        record("2", "未熔合(B)", ""),
        record("3", "圆形缺陷(E)", ""),
        record("4", "裂纹(A)", "三级"),
      ],
      weldShapes: [],
      originPoint: null,
      pixelRatio: 0,
      hasPixelCalibration: false,
      defectTypes: [],
    });
    expect(result.rects.map((rect) => rect.quality)).toEqual(["四级", "四级", "", "三级"]);
  });

  it("shows pixel length for uncalibrated defects (including round) and preserves saved calibrated sizes", () => {
    const result = hydrateDefectRecords({
      defectRecords: [
        {
          DefectRecordId: "rect-px",
          TaskFileId: "task-file-1",
          DefectName: "条形缺陷(D)",
          Position: "",
          Size: "100.00px²",
          Grade: "",
          Remark: "",
          Geometry: JSON.stringify({ type: "rect", x: 0, y: 0, w: 120, h: 15 }),
        },
        {
          DefectRecordId: "rect-saved-mm",
          TaskFileId: "task-file-1",
          DefectName: "条形缺陷(D)",
          Position: "",
          Size: "6.40mm",
          Grade: "",
          Remark: "",
          Geometry: JSON.stringify({ type: "rect", x: 0, y: 0, w: 120, h: 15 }),
        },
        {
          DefectRecordId: "circle-uncalibrated",
          TaskFileId: "task-file-1",
          DefectName: "圆形缺陷(E)",
          Position: "",
          Size: "",
          Grade: "",
          Remark: "",
          Geometry: JSON.stringify({ type: "circle", x: 10, y: 10, r: 20 }),
        },
        {
          DefectRecordId: "circle-saved-points",
          TaskFileId: "task-file-1",
          DefectName: "圆形缺陷(E)",
          Position: "",
          Size: "2点",
          Grade: "",
          Remark: "",
          Geometry: JSON.stringify({ type: "circle", x: 30, y: 30, r: 20 }),
        },
      ],
      weldShapes: [],
      originPoint: null,
      pixelRatio: 0,
      hasPixelCalibration: false,
      defectTypes: [],
    });

    expect(result.rects[0].size).toBe("120.00px");
    expect(result.rects[1].size).toBe("6.40mm");
    expect(result.circles[0].size).toBe("40.00px");
    expect(result.circles[1].size).toBe("2点");
  });

  it("recalculates auto defect clock and linear positions in saved viewOrientation", () => {
    const weldShapes = [
      {
        x1: 100,
        y1: 100,
        x2: 300,
        y2: 200,
        keypoints: [
          { x: 200, y: 100 },
          { x: 300, y: 150 },
          { x: 200, y: 200 },
          { x: 100, y: 150 },
        ],
      },
    ];

    // Defect 1 center (280, 140) -> normalized (0.8, -0.2) -> phi ≈ -14° -> 2'-3' in identity
    // Defect 2 center (220, 110) -> normalized (0.2, -0.8) -> phi ≈ -76° -> 12'-1' in identity
    const defectRecords = [
      {
        DefectRecordId: "d-23",
        TaskFileId: "tf-1",
        DefectName: "裂纹(A)",
        Position: "",
        Size: "",
        Grade: "",
        Remark: "",
        Geometry: JSON.stringify({ type: "circle", x: 280, y: 140, r: 5 }),
      },
      {
        DefectRecordId: "d-121",
        TaskFileId: "tf-1",
        DefectName: "裂纹(A)",
        Position: "",
        Size: "",
        Grade: "",
        Remark: "",
        Geometry: JSON.stringify({ type: "circle", x: 220, y: 110, r: 5 }),
      },
    ];

    const runWithView = (viewOrientation: typeof IDENTITY_ORIENTATION) =>
      hydrateDefectRecords({
        defectRecords,
        weldShapes,
        originPoint: null,
        pixelRatio: 0,
        hasPixelCalibration: false,
        defectTypes: [],
        corrOrientation: IDENTITY_ORIENTATION,
        viewOrientation,
      }).circles.map((c) => c.position);

    expect(runWithView(IDENTITY_ORIENTATION)).toEqual(["2'-3'", "12'-1'"]);
    expect(runWithView(flipOrientationH(IDENTITY_ORIENTATION))).toEqual(["9'-10'", "11'-12'"]);
    expect(runWithView(flipOrientationV(IDENTITY_ORIENTATION))).toEqual(["3'-4'", "5'-6'"]);
    expect(runWithView(rotateOrientation(IDENTITY_ORIENTATION, 90))).toEqual(["5'-6'", "3'-4'"]);
    expect(runWithView(rotateOrientation(IDENTITY_ORIENTATION, -90))).toEqual(["11'-12'", "9'-10'"]);
    expect(runWithView(rotateOrientation(IDENTITY_ORIENTATION, 180))).toEqual(["8'-9'", "6'-7'"]);

    // Verify linear position is also computed in viewOrientation under horizontal flip
    const linearFlipped = hydrateDefectRecords({
      defectRecords: [
        {
          DefectRecordId: "rect-lin",
          TaskFileId: "tf-1",
          DefectName: "裂纹(A)",
          Position: "",
          Size: "",
          Grade: "",
          Remark: "",
          Geometry: JSON.stringify({ type: "rect", x: 120, y: 50, w: 30, h: 10 }),
        },
      ],
      weldShapes: [],
      originPoint: { x: 100, y: 50 },
      pixelRatio: 0,
      hasPixelCalibration: false,
      defectTypes: [],
      corrOrientation: IDENTITY_ORIENTATION,
      viewOrientation: flipOrientationH(IDENTITY_ORIENTATION),
    });
    expect(linearFlipped.rects[0].position).toBe("+->-50~-20px");
  });
});
