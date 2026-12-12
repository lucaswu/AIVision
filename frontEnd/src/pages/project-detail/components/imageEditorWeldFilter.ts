export const WELD_FILTER_ALL = "__ALL__" as const;
export const WELD_FILTER_UNASSIGNED = "__UNASSIGNED__" as const;

export type WeldJointFilter = string;

export const DEFAULT_REVIEW_PANEL_HEIGHT = 260;
export const MIN_REVIEW_PANEL_HEIGHT = 160;
export const MIN_VIEWER_HEIGHT = 200;
export const MAX_REVIEW_PANEL_RATIO = 0.65;

/**
 * 判断单条缺陷是否命中当前的焊口筛选视图。
 */
export function matchesWeldFilter(
  defectWeldJointId: string | undefined,
  filter: WeldJointFilter,
  validWeldJointIds: ReadonlySet<string>
): boolean {
  if (filter === WELD_FILTER_ALL) {
    return true;
  }
  if (filter === WELD_FILTER_UNASSIGNED) {
    return !defectWeldJointId || !validWeldJointIds.has(defectWeldJointId);
  }
  return defectWeldJointId === filter;
}

/**
 * 统计全部缺陷数、各焊口归属缺陷数及未分配（含悬空引用）缺陷数。
 */
export function countDefectsByWeldJoint(
  defects: ReadonlyArray<{ weldJointId?: string }>,
  weldJoints: ReadonlyArray<{ id: string }>
): {
  total: number;
  unassigned: number;
  byWeldJointId: Record<string, number>;
} {
  const byWeldJointId: Record<string, number> = {};
  const validIds = new Set<string>();

  for (const joint of weldJoints) {
    byWeldJointId[joint.id] = 0;
    validIds.add(joint.id);
  }

  let unassigned = 0;
  for (const defect of defects) {
    const id = defect.weldJointId;
    if (id && validIds.has(id)) {
      byWeldJointId[id] += 1;
    } else {
      unassigned += 1;
    }
  }

  return {
    total: defects.length,
    unassigned,
    byWeldJointId,
  };
}

/**
 * 切换底片时计算默认选中的焊口过滤视图：
 * - 无焊口：返回全部
 * - 有缺陷但全部未分配（如空占位焊口或刚完成 AI 识别的多焊口图）：默认选未分配，避免一打开看不到缺陷
 * - 同时存在已分配和未分配缺陷：默认选全部
 * - 全部缺陷已分配：默认选第一个存在缺陷的焊口（否则选第一个焊口）
 */
export function getDefaultWeldFilter(
  weldJoints: ReadonlyArray<{ id: string }>,
  defects: ReadonlyArray<{ weldJointId?: string }> = []
): WeldJointFilter {
  if (weldJoints.length === 0) {
    return WELD_FILTER_ALL;
  }
  if (defects.length === 0) {
    return weldJoints[0].id;
  }

  const counts = countDefectsByWeldJoint(defects, weldJoints);
  if (counts.unassigned === counts.total) {
    return WELD_FILTER_UNASSIGNED;
  }
  if (counts.unassigned > 0) {
    return WELD_FILTER_ALL;
  }

  const firstWithDefects = weldJoints.find(
    (joint) => (counts.byWeldJointId[joint.id] ?? 0) > 0
  );
  return firstWithDefects ? firstWithDefects.id : weldJoints[0].id;
}

/**
 * 焊口列表增删或重置后校正当前筛选态，避免停留在已失效的焊口 ID 上。
 */
export function resolveWeldFilterAfterJointsChange(
  currentFilter: WeldJointFilter,
  nextWeldJoints: ReadonlyArray<{ id: string }>
): WeldJointFilter {
  if (nextWeldJoints.length === 0) {
    return WELD_FILTER_ALL;
  }
  if (currentFilter === WELD_FILTER_ALL || currentFilter === WELD_FILTER_UNASSIGNED) {
    return currentFilter;
  }
  if (nextWeldJoints.some((joint) => joint.id === currentFilter)) {
    return currentFilter;
  }
  return nextWeldJoints[0].id;
}

/**
 * 新增缺陷时解析其所属焊口 ID：
 * 显式选择优先；其次自动归属当前选中的具体焊口；仅单焊口时也自动归属该焊口。
 */
export function resolveNewDefectWeldJointId(
  activeFilter: WeldJointFilter,
  weldJoints: ReadonlyArray<{ id: string }>,
  explicitWeldJointId?: string
): string | undefined {
  const validIds = new Set(weldJoints.map((joint) => joint.id));

  if (explicitWeldJointId && validIds.has(explicitWeldJointId)) {
    return explicitWeldJointId;
  }

  if (
    activeFilter !== WELD_FILTER_ALL &&
    activeFilter !== WELD_FILTER_UNASSIGNED &&
    validIds.has(activeFilter)
  ) {
    return activeFilter;
  }

  if (weldJoints.length === 1) {
    return weldJoints[0].id;
  }

  return undefined;
}

/**
 * 夹紧底部审核面板高度，确保上方看图区域始终保留可用空间。
 */
export function clampBottomReviewPanelHeight(
  height: number,
  containerHeight: number
): number {
  if (containerHeight <= 0) {
    return Math.max(MIN_REVIEW_PANEL_HEIGHT, height);
  }

  const maxHeight = Math.max(
    MIN_REVIEW_PANEL_HEIGHT,
    Math.min(
      containerHeight - MIN_VIEWER_HEIGHT,
      Math.floor(containerHeight * MAX_REVIEW_PANEL_RATIO)
    )
  );

  return Math.min(Math.max(height, MIN_REVIEW_PANEL_HEIGHT), maxHeight);
}
