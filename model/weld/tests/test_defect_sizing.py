"""单元测试：标准 3.6/3.7 长宽比复核、长度/表12点数计算及检测框抗拉伸后处理。"""

from __future__ import annotations

import importlib.util
import math
import sys
import unittest
from pathlib import Path

WELD_ROOT = Path(__file__).resolve().parents[1]
if str(WELD_ROOT) not in sys.path:
    sys.path.insert(0, str(WELD_ROOT))

def _load_defect_sizing():
    mod_path = WELD_ROOT / "utils" / "defect_sizing.py"
    spec = importlib.util.spec_from_file_location("utils_defect_sizing", mod_path)
    mod = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(mod)
    return mod


_defect_sizing = _load_defect_sizing()
DEFAULT_PIXEL_SIZE_MM = _defect_sizing.DEFAULT_PIXEL_SIZE_MM
apply_standard_defect_sizing = _defect_sizing.apply_standard_defect_sizing
round_points_table12 = _defect_sizing.round_points_table12


def _load_detection_pipeline():
    try:
        from utils import detection_pipeline  # noqa: E402
        return detection_pipeline
    except Exception:
        return None


class DefectSizingTest(unittest.TestCase):
    def test_round_points_table12_without_zero_point(self):
        self.assertEqual(round_points_table12(0.05), 1)
        self.assertEqual(round_points_table12(0.30), 1)
        self.assertEqual(round_points_table12(1.00), 1)
        self.assertEqual(round_points_table12(1.50), 2)
        self.assertEqual(round_points_table12(2.00), 2)
        self.assertEqual(round_points_table12(2.50), 3)
        self.assertEqual(round_points_table12(3.50), 6)
        self.assertEqual(round_points_table12(5.00), 10)
        self.assertEqual(round_points_table12(7.00), 15)
        self.assertEqual(round_points_table12(9.00), 25)

    def test_reclassify_strip_with_aspect_le_3_to_round_uncalibrated_and_calibrated(self):
        # 未定标时（pixel_size_mm=None）：复核为圆形缺陷，但不换算点数，输出像素长径
        rois_uncal = [
            {
                "roi_index": 0,
                "detections": [
                    {"class_name": "条形缺陷", "bbox": [10.0, 20.0, 34.0, 32.0], "confidence": 0.9},
                    {"class_name": "porosity", "bbox": [50.0, 20.0, 56.0, 26.0], "confidence": 0.8},
                ],
            }
        ]
        apply_standard_defect_sizing(rois_uncal)
        dets_uncal = rois_uncal[0]["detections"]
        self.assertEqual(dets_uncal[0]["class_name"], "圆形缺陷")
        self.assertEqual(dets_uncal[0]["original_class_name"], "条形缺陷")
        self.assertEqual(dets_uncal[0]["aspect_ratio"], 2.0)
        self.assertIsNone(dets_uncal[0]["points"])
        self.assertEqual(dets_uncal[0]["size"], "24.00px")
        self.assertEqual(dets_uncal[1]["class_name"], "圆形缺陷")
        self.assertIsNone(dets_uncal[1]["points"])
        self.assertEqual(dets_uncal[1]["size"], "6.00px")

        # 显式传入定标比例时：按表 12 换算点数
        rois_cal = [
            {
                "roi_index": 0,
                "detections": [
                    # 24 * 0.042 = 1.008mm -> 2点
                    {"class_name": "条形缺陷", "bbox": [10.0, 20.0, 34.0, 32.0], "confidence": 0.9},
                    # 6 * 0.042 = 0.252mm -> 1点 (不计0点)
                    {"class_name": "porosity", "bbox": [50.0, 20.0, 56.0, 26.0], "confidence": 0.8},
                ],
            }
        ]
        apply_standard_defect_sizing(rois_cal, pixel_size_mm=DEFAULT_PIXEL_SIZE_MM)
        dets_cal = rois_cal[0]["detections"]

        self.assertEqual(dets_cal[0]["class_name"], "圆形缺陷")
        self.assertEqual(dets_cal[0]["points"], 2)
        self.assertEqual(dets_cal[0]["size"], "1.01mm / 2点")

        self.assertEqual(dets_cal[1]["class_name"], "圆形缺陷")
        self.assertEqual(dets_cal[1]["points"], 1)
        self.assertEqual(dets_cal[1]["size"], "0.25mm / 1点")

    def test_reclassify_round_with_aspect_gt_3_to_strip_and_compute_px_length(self):
        rois = [
            {
                "roi_index": 0,
                "defects": [
                    # 100x20 -> aspect = 5.0 > 3.0 -> 条形缺陷, 长度 100.00px
                    {"class_name": "圆形缺陷", "bbox": [0.0, 0.0, 100.0, 20.0], "confidence": 0.85},
                ],
            }
        ]
        apply_standard_defect_sizing(rois, pixel_size_mm=0.042)
        defect = rois[0]["defects"][0]
        self.assertEqual(defect["class_name"], "条形缺陷")
        self.assertEqual(defect["original_class_name"], "圆形缺陷")
        self.assertEqual(defect["aspect_ratio"], 5.0)
        self.assertIsNone(defect["points"])
        self.assertEqual(defect["length_px"], 100.0)
        self.assertEqual(defect["size"], "100.00px")

    def test_tilted_polygon_uses_min_area_rect_for_aspect(self):
        def tilted(length, width, deg=45.0):
            c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
            corners = [(0, 0), (length, 0), (length, width), (0, width)]
            poly = [[100 + x * c - y * s, 100 + x * s + y * c] for x, y in corners]
            xs, ys = [p[0] for p in poly], [p[1] for p in poly]
            return {"class_name": "条形缺陷", "bbox": [min(xs), min(ys), max(xs), max(ys)],
                    "polygon": poly, "confidence": 0.9}

        strip, round_ = tilted(99, 9), tilted(27, 9)
        bbox_only = {k: v for k, v in tilted(99, 9).items() if k != "polygon"}
        apply_standard_defect_sizing([{"defects": [strip, round_, bbox_only]}])

        # 水平外接框接近正方形，但实际长宽比 100:10，应保持条形
        self.assertEqual(strip["class_name"], "条形缺陷")
        self.assertEqual(strip["aspect_ratio"], 10.0)
        self.assertEqual(strip["size"], f"{math.hypot(99, 9):.2f}px")
        self.assertEqual(round_["class_name"], "圆形缺陷")
        self.assertEqual(round_["aspect_ratio"], 2.8)
        # 检测模式只有水平框，无法还原倾斜方向，沿用外接框长宽比
        self.assertEqual(bbox_only["class_name"], "圆形缺陷")

    def test_crack_keeps_class_and_uses_diagonal_and_polygon_feret(self):
        rois = [
            {
                "roi_index": 0,
                "detections": [
                    # 30x40 裂纹 aspect=1.33 <= 3，但非圆形/条形，不改判；长度取对角线 50.00px
                    {"class_name": "裂纹", "bbox": [0.0, 0.0, 30.0, 40.0], "confidence": 0.92},
                    # 未熔合 取长边 80.00px
                    {"class_name": "未熔合", "bbox": [10.0, 10.0, 90.0, 30.0], "confidence": 0.88},
                    # 带多边形的未焊透，取 Feret 直径 sqrt(60^2 + 80^2) = 100.00px
                    {
                        "class_name": "未焊透",
                        "bbox": [0.0, 0.0, 60.0, 80.0],
                        "polygon": [[0.0, 0.0], [60.0, 0.0], [60.0, 80.0], [0.0, 80.0]],
                        "confidence": 0.9,
                    },
                ],
            }
        ]
        apply_standard_defect_sizing(rois)
        d_crack, d_fusion, d_pen = rois[0]["detections"]

        self.assertEqual(d_crack["class_name"], "裂纹")
        self.assertEqual(d_crack["size"], f"{math.hypot(30.0, 40.0):.2f}px")
        self.assertEqual(d_fusion["size"], "80.00px")
        self.assertEqual(d_pen["size"], "100.00px")

    def test_detection_pipeline_anti_stretch_and_cross_class_guard(self):
        dp = _load_detection_pipeline()
        if dp is None:
            self.skipTest("detection_pipeline optional runtime deps not installed in host python")

        # 低置信度超大框不应把高置信度小框拉长
        dets = [
            {"class_id": 3, "class_name": "条形缺陷", "confidence": 0.90, "bbox": [100.0, 10.0, 150.0, 20.0], "source": "primary"},
            {"class_id": 3, "class_name": "条形缺陷", "confidence": 0.40, "bbox": [95.0, 5.0, 300.0, 25.0], "source": "primary"},
        ]
        merged = dp._merge_classwise_overlapping_boxes(dets, iou_threshold=0.5)
        self.assertEqual(len(merged), 1)
        self.assertEqual(merged[0]["bbox"], [100.0, 10.0, 150.0, 20.0])

        # 跨类别大框（面积 > 3x）不应吞并高置信度局部真实缺陷
        mixed = [
            {"class_id": 1, "class_name": "未熔合", "confidence": 0.30, "bbox": [0.0, 0.0, 100.0, 100.0]},
            {"class_id": 4, "class_name": "圆形缺陷", "confidence": 0.85, "bbox": [20.0, 20.0, 30.0, 30.0]},
        ]
        suppressed = dp._suppress_contained_boxes(mixed)
        self.assertEqual(len(suppressed), 2)


if __name__ == "__main__":
    unittest.main()
