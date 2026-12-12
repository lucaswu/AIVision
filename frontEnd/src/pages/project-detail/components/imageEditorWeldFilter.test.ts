import { describe, expect, it } from "vitest";
import {
  clampBottomReviewPanelHeight,
  countDefectsByWeldJoint,
  getDefaultWeldFilter,
  matchesWeldFilter,
  MIN_REVIEW_PANEL_HEIGHT,
  resolveNewDefectWeldJointId,
  resolveWeldFilterAfterJointsChange,
  WELD_FILTER_ALL,
  WELD_FILTER_UNASSIGNED,
} from "./imageEditorWeldFilter";

describe("imageEditorWeldFilter", () => {
  const joints = [{ id: "w-1" }, { id: "w-2" }, { id: "w-3" }];
  const validIds = new Set(joints.map((j) => j.id));

  it("matches defects against ALL, UNASSIGNED, and specific weld joint filters", () => {
    expect(matchesWeldFilter(undefined, WELD_FILTER_ALL, validIds)).toBe(true);
    expect(matchesWeldFilter("w-1", WELD_FILTER_ALL, validIds)).toBe(true);
    expect(matchesWeldFilter("stale-id", WELD_FILTER_ALL, validIds)).toBe(true);

    expect(matchesWeldFilter(undefined, WELD_FILTER_UNASSIGNED, validIds)).toBe(true);
    expect(matchesWeldFilter("", WELD_FILTER_UNASSIGNED, validIds)).toBe(true);
    expect(matchesWeldFilter("stale-id", WELD_FILTER_UNASSIGNED, validIds)).toBe(true);
    expect(matchesWeldFilter("w-2", WELD_FILTER_UNASSIGNED, validIds)).toBe(false);

    expect(matchesWeldFilter("w-2", "w-2", validIds)).toBe(true);
    expect(matchesWeldFilter("w-1", "w-2", validIds)).toBe(false);
    expect(matchesWeldFilter(undefined, "w-2", validIds)).toBe(false);
  });

  it("counts total, per-joint, and unassigned defects accurately", () => {
    const defects = [
      { weldJointId: "w-1" },
      { weldJointId: "w-1" },
      { weldJointId: "w-3" },
      { weldJointId: undefined },
      { weldJointId: "deleted-joint" },
    ];

    expect(countDefectsByWeldJoint(defects, joints)).toEqual({
      total: 5,
      unassigned: 2,
      byWeldJointId: {
        "w-1": 2,
        "w-2": 0,
        "w-3": 1,
      },
    });

    expect(countDefectsByWeldJoint([], joints)).toEqual({
      total: 0,
      unassigned: 0,
      byWeldJointId: {
        "w-1": 0,
        "w-2": 0,
        "w-3": 0,
      },
    });
  });

  it("picks smart default weld filter based on weld joints and defect assignments", () => {
    // No weld joints -> ALL
    expect(getDefaultWeldFilter([])).toBe(WELD_FILTER_ALL);
    expect(getDefaultWeldFilter([], [{ weldJointId: undefined }])).toBe(WELD_FILTER_ALL);

    // Weld joints with 0 defects -> first weld joint
    expect(getDefaultWeldFilter(joints)).toBe("w-1");
    expect(getDefaultWeldFilter([{ id: "only-w" }], [])).toBe("only-w");

    // All defects unassigned (single placeholder joint or multi-joint) -> UNASSIGNED
    expect(
      getDefaultWeldFilter(
        [{ id: "placeholder" }],
        [{ weldJointId: undefined }, { weldJointId: undefined }]
      )
    ).toBe(WELD_FILTER_UNASSIGNED);
    expect(
      getDefaultWeldFilter(joints, [{ weldJointId: undefined }, { weldJointId: "stale" }])
    ).toBe(WELD_FILTER_UNASSIGNED);

    // Mix of assigned and unassigned defects -> ALL
    expect(
      getDefaultWeldFilter(joints, [{ weldJointId: "w-1" }, { weldJointId: undefined }])
    ).toBe(WELD_FILTER_ALL);

    // All defects assigned -> first weld joint with defects
    expect(
      getDefaultWeldFilter(joints, [{ weldJointId: "w-2" }, { weldJointId: "w-3" }])
    ).toBe("w-2");
    expect(
      getDefaultWeldFilter(joints, [{ weldJointId: "w-1" }])
    ).toBe("w-1");
  });

  it("resolves filter transitions when joints change", () => {
    expect(resolveWeldFilterAfterJointsChange(WELD_FILTER_ALL, joints)).toBe(WELD_FILTER_ALL);
    expect(resolveWeldFilterAfterJointsChange(WELD_FILTER_UNASSIGNED, joints)).toBe(
      WELD_FILTER_UNASSIGNED
    );
    expect(resolveWeldFilterAfterJointsChange("w-2", joints)).toBe("w-2");
    expect(resolveWeldFilterAfterJointsChange("w-1", [{ id: "w-2" }, { id: "w-3" }])).toBe(
      "w-2"
    );
    expect(resolveWeldFilterAfterJointsChange("w-1", [])).toBe(WELD_FILTER_ALL);
  });

  it("resolves weldJointId for newly created defects", () => {
    // Explicit selection wins when valid
    expect(resolveNewDefectWeldJointId(WELD_FILTER_ALL, joints, "w-2")).toBe("w-2");
    // Invalid explicit falls back to active filter if specific
    expect(resolveNewDefectWeldJointId("w-3", joints, "deleted")).toBe("w-3");
    // Active specific weld joint auto-assigns
    expect(resolveNewDefectWeldJointId("w-2", joints)).toBe("w-2");
    // Single weld joint auto-assigns even in ALL or UNASSIGNED view
    expect(resolveNewDefectWeldJointId(WELD_FILTER_ALL, [{ id: "only-w" }])).toBe("only-w");
    expect(resolveNewDefectWeldJointId(WELD_FILTER_UNASSIGNED, [{ id: "only-w" }])).toBe(
      "only-w"
    );
    // Multi-weld in ALL or UNASSIGNED stays unassigned unless explicit
    expect(resolveNewDefectWeldJointId(WELD_FILTER_ALL, joints)).toBeUndefined();
    expect(resolveNewDefectWeldJointId(WELD_FILTER_UNASSIGNED, joints)).toBeUndefined();
    // No weld joints
    expect(resolveNewDefectWeldJointId(WELD_FILTER_ALL, [])).toBeUndefined();
  });

  it("clamps bottom review panel height safely for small and large containers", () => {
    expect(clampBottomReviewPanelHeight(100, 0)).toBe(MIN_REVIEW_PANEL_HEIGHT);
    expect(clampBottomReviewPanelHeight(300, 0)).toBe(300);

    // Large container (1000px): maxHeight = min(1000 - 200, floor(650)) = 650
    expect(clampBottomReviewPanelHeight(100, 1000)).toBe(MIN_REVIEW_PANEL_HEIGHT);
    expect(clampBottomReviewPanelHeight(260, 1000)).toBe(260);
    expect(clampBottomReviewPanelHeight(800, 1000)).toBe(650);

    // Compact container (420px): maxHeight = min(420 - 200, floor(273)) = 220
    expect(clampBottomReviewPanelHeight(260, 420)).toBe(220);

    // Very small container (300px): minHeight >= maxHeight -> clamped to MIN_REVIEW_PANEL_HEIGHT
    expect(clampBottomReviewPanelHeight(260, 300)).toBe(MIN_REVIEW_PANEL_HEIGHT);
  });
});
