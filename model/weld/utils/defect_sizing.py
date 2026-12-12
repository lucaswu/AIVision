"""NB/T 47013.2-2015 标准 3.6/3.7 长宽比复核与缺陷定量（长度 / 圆形缺陷点数）工具。"""

from __future__ import annotations

import math
from typing import Any, Dict, List, Optional, Sequence, Tuple

DEFAULT_PIXEL_SIZE_MM = 0.042

ROUND_STANDARD_NAME = "圆形缺陷"
STRIP_STANDARD_NAME = "条形缺陷"

ROUND_CLASS_ALIASES = frozenset({
    "圆形缺陷",
    "圆形缺陷(e)",
    "气孔",
    "porosity",
    "round_defect",
    "e_round_defect",
})

STRIP_CLASS_ALIASES = frozenset({
    "条形缺陷",
    "条形缺陷(d)",
    "夹渣",
    "inclusion",
    "slag",
    "slag_inclusion",
    "linear_defect",
    "d_linear_defect",
})

CRACK_CLASS_ALIASES = frozenset({
    "裂纹",
    "裂纹(a)",
    "crack",
    "a_crack",
})

_POINTS_TABLE: Tuple[Tuple[float, int], ...] = (
    (1.0, 1),
    (2.0, 2),
    (3.0, 3),
    (4.0, 6),
    (6.0, 10),
    (8.0, 15),
)


def is_round_class(name: Optional[str]) -> bool:
    return str(name or "").strip().lower() in ROUND_CLASS_ALIASES


def is_strip_class(name: Optional[str]) -> bool:
    return str(name or "").strip().lower() in STRIP_CLASS_ALIASES


def is_crack_class(name: Optional[str]) -> bool:
    return str(name or "").strip().lower() in CRACK_CLASS_ALIASES


def feret_diameter(polygon: Sequence[Sequence[float]]) -> float:
    """多边形最大两点欧氏距离（直线长度 / 长径）。"""
    pts = [(float(p[0]), float(p[1])) for p in polygon if isinstance(p, (list, tuple)) and len(p) >= 2]
    if len(pts) < 2:
        return 0.0
    if len(pts) > 200:
        step = math.ceil(len(pts) / 200)
        pts = pts[::step]
    best = 0.0
    for i in range(len(pts)):
        xi, yi = pts[i]
        for j in range(i + 1, len(pts)):
            d = math.hypot(xi - pts[j][0], yi - pts[j][1])
            if d > best:
                best = d
    return best


def defect_dimensions_px(
    bbox: Sequence[float], polygon: Optional[Sequence[Sequence[float]]] = None
) -> Tuple[float, float, float]:
    """返回 (长边像素, 短边像素, 长宽比 aspect_ratio)。

    NB/T 47013.2-2015 3.6/3.7：长宽比 <= 3 为圆形缺陷，> 3 为条形缺陷。
    """
    w = max(0.0, float(bbox[2]) - float(bbox[0]))
    h = max(0.0, float(bbox[3]) - float(bbox[1]))
    major = max(w, h)
    minor = max(min(w, h), 1.0)
    if polygon and len(polygon) >= 3:
        major = max(major, feret_diameter(polygon))
    return major, minor, major / minor


def defect_length_px(
    bbox: Sequence[float],
    polygon: Optional[Sequence[Sequence[float]]] = None,
    straight: bool = False,
) -> float:
    """缺陷像素长度：有分割多边形取 Feret 最大直径；否则裂纹取对角线，其余取长边。"""
    if polygon and len(polygon) >= 3:
        feret = feret_diameter(polygon)
        if feret > 0:
            return feret
    w = max(0.0, float(bbox[2]) - float(bbox[0]))
    h = max(0.0, float(bbox[3]) - float(bbox[1]))
    return math.hypot(w, h) if straight else max(w, h)


def round_points_table12(diameter_mm: float) -> int:
    """NB/T 47013.2-2015 表 12 圆形缺陷长径换算点数（不计 0 点，<=1.0mm 一律记 1 点）。"""
    for limit_mm, pts in _POINTS_TABLE:
        if diameter_mm <= limit_mm:
            return pts
    return 25


def apply_standard_defect_sizing(
    rois: List[Dict[str, Any]], pixel_size_mm: Optional[float] = None
) -> List[Dict[str, Any]]:
    """对推理结果中的每个缺陷执行标准 3.6/3.7 长宽比复核与长度/点数定量（原地修改并返回 rois）。

    当 pixel_size_mm 为 None 或 <= 0（未定标）时，圆形缺陷不换算点数，统一输出像素长径（"xx.xxpx"）；
    仅当显式传入有效 pixel_size_mm > 0 时，才对圆形缺陷按表 12 换算点数。
    """
    eff_px_mm = (
        float(pixel_size_mm)
        if (pixel_size_mm is not None and pixel_size_mm > 0)
        else None
    )

    for roi in rois or []:
        if not isinstance(roi, dict):
            continue
        for key in ("detections", "defects"):
            items = roi.get(key)
            if not isinstance(items, list):
                continue
            for det in items:
                if not isinstance(det, dict):
                    continue
                bbox = det.get("bbox")
                if not isinstance(bbox, (list, tuple)) or len(bbox) < 4:
                    continue
                polygon = det.get("polygon")
                major_px, minor_px, aspect = defect_dimensions_px(bbox, polygon)

                orig_name = str(det.get("class_name", "")).strip()
                if is_round_class(orig_name) or is_strip_class(orig_name):
                    new_name = ROUND_STANDARD_NAME if aspect <= 3.0 else STRIP_STANDARD_NAME
                    if new_name != orig_name:
                        det["original_class_name"] = orig_name
                        det["class_name"] = new_name

                det["aspect_ratio"] = round(aspect, 2)
                final_name = str(det.get("class_name", "")).strip()
                if is_round_class(final_name):
                    d_px = defect_length_px(bbox, polygon, straight=False)
                    det["length_px"] = round(d_px, 2)
                    if eff_px_mm is not None:
                        pts = round_points_table12(d_px * eff_px_mm)
                        det["points"] = pts
                        det["size"] = f"{pts}点"
                    else:
                        det["points"] = None
                        det["size"] = f"{d_px:.2f}px"
                else:
                    len_px = defect_length_px(
                        bbox, polygon, straight=is_crack_class(final_name)
                    )
                    det["length_px"] = round(len_px, 2)
                    det["points"] = None
                    det["size"] = f"{len_px:.2f}px"

    return rois
