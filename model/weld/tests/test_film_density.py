#!/usr/bin/env python3
# -*- coding: utf-8 -*-

"""film_density 与负片黑度转换流程的单元测试与真图校验。"""
from __future__ import annotations

import importlib.util
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import cv2
import numpy as np

WELD_ROOT = Path(__file__).resolve().parent.parent


def _load_util_module(name: str, filename: str):
    """按文件路径加载，避免 utils/__init__ 连带导入 sklearn 等重依赖。"""
    mod_name = f"utils_{name}"
    if mod_name in sys.modules:
        return sys.modules[mod_name]
    spec = importlib.util.spec_from_file_location(mod_name, WELD_ROOT / "utils" / filename)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    sys.modules[mod_name] = module
    spec.loader.exec_module(module)
    return module


_film_density = _load_util_module("film_density", "film_density.py")
_loc0 = _load_util_module("weld_locaiont_0", "weld_locaiont_0.py")
_loc1 = _load_util_module("weld_locaiont_1", "weld_locaiont_1.py")

CALIBRATION_PATH_ENV = _film_density.CALIBRATION_PATH_ENV
DEFAULT_CALIBRATION_DENSITY = _film_density.DEFAULT_CALIBRATION_DENSITY
DEFAULT_CALIBRATION_GRAY_NEG = _film_density.DEFAULT_CALIBRATION_GRAY_NEG
FilmDensityCalibrator = _film_density.FilmDensityCalibrator
clear_calibrator_cache = _film_density.clear_calibrator_cache
get_default_calibrator = _film_density.get_default_calibrator
gray_to_optical_density = _film_density.gray_to_optical_density
to_negative_16bit_gray = _film_density.to_negative_16bit_gray
compute_loc0 = _loc0.compute_grayscale_density_with_regions
compute_loc1 = _loc1.compute_grayscale_density_with_regions


RAW_CALIBRATION_TIF = Path("/home/lucas/项目/密度片底片.tif")
REVERT_CALIBRATION_TIF = Path("/home/lucas/项目/密度片底图_revert.tif")


class FilmDensityCalibratorTest(unittest.TestCase):
    def setUp(self) -> None:
        clear_calibrator_cache()

    def tearDown(self) -> None:
        clear_calibrator_cache()

    def test_exact_knots_monotonic_and_boundaries(self) -> None:
        cal = get_default_calibrator()
        for g, d in zip(DEFAULT_CALIBRATION_GRAY_NEG, DEFAULT_CALIBRATION_DENSITY):
            self.assertAlmostEqual(cal.gray_to_density(g), d, places=9)

        full_grid = np.arange(0, 65536, dtype=np.float64)
        vals = cal.gray_to_density(full_grid)
        self.assertEqual(vals.shape, (65536,))
        self.assertTrue(np.all(np.diff(vals) > 0.0), "PCHIP 曲线在 [0, 65535] 必须严格单调递增")

        # 低端钳位
        self.assertAlmostEqual(cal.gray_to_density(-500.0), 0.22, places=9)
        self.assertAlmostEqual(cal.gray_to_density(0.0), 0.22, places=9)

        # 高端切线外推（平滑高于 4.40，接近 ~4.73）
        d_top = cal.gray_to_density(65535.0)
        self.assertGreater(d_top, 4.40)
        self.assertAlmostEqual(d_top, 4.734931193974286, places=6)

        # 便捷函数结果一致
        self.assertAlmostEqual(gray_to_optical_density(35806.0), 2.07, places=9)

    def test_matches_scipy_pchip_if_available(self) -> None:
        try:
            from scipy.interpolate import PchipInterpolator
        except ImportError:
            self.skipTest("scipy 未安装，跳过对照校验")

        cal = get_default_calibrator()
        sp = PchipInterpolator(DEFAULT_CALIBRATION_GRAY_NEG, DEFAULT_CALIBRATION_DENSITY)
        grid = np.linspace(0.0, DEFAULT_CALIBRATION_GRAY_NEG[-1], 10000)
        max_diff = float(np.max(np.abs(cal.gray_to_density(grid) - sp(grid))))
        self.assertLess(max_diff, 1e-12)

    def test_json_loading_and_validation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p1 = Path(tmp) / "cal_arrays.json"
            p1.write_text(
                json.dumps({
                    "certificate_no": "TEST-CERT-01",
                    "gray_neg": [0.0, 30000.0, 65535.0],
                    "density": [0.2, 1.8, 4.2],
                }),
                encoding="utf-8",
            )
            cal1 = FilmDensityCalibrator.from_json(p1)
            self.assertEqual(cal1.certificate_no, "TEST-CERT-01")
            self.assertAlmostEqual(cal1.gray_to_density(30000.0), 1.8, places=9)

            with mock.patch.dict(os.environ, {CALIBRATION_PATH_ENV: str(p1)}):
                clear_calibrator_cache()
                env_cal = get_default_calibrator()
                self.assertEqual(env_cal.certificate_no, "TEST-CERT-01")

            p2 = Path(tmp) / "cal_points.json"
            p2.write_text(
                json.dumps({
                    "points": [
                        {"gray_neg": 0, "density": 0.2},
                        {"gray_neg": 32768, "density": 2.0},
                        {"gray_neg": 65535, "density": 4.5},
                    ]
                }),
                encoding="utf-8",
            )
            cal2 = FilmDensityCalibrator.from_json(p2)
            self.assertAlmostEqual(cal2.gray_to_density(32768.0), 2.0, places=9)

        # 非单调点应抛出 ValueError
        with self.assertRaises(ValueError):
            FilmDensityCalibrator([0.0, 100.0, 90.0], [0.2, 1.0, 2.0])
        with self.assertRaises(ValueError):
            FilmDensityCalibrator([0.0, 100.0, 200.0], [0.2, 1.5, 1.2])


class NegativeConversionTest(unittest.TestCase):
    def test_uint16_raw_inversion(self) -> None:
        raw = np.array([[0, 10000, 65535]], dtype=np.uint16)
        neg = to_negative_16bit_gray(raw, already_inverted=False)
        self.assertEqual(neg.dtype, np.float32)
        np.testing.assert_allclose(neg, [[65535.0, 55535.0, 0.0]], atol=1e-4)

    def test_monochrome1_no_double_invert_and_no_baseline_shift(self) -> None:
        # 故意不包含 0 和 65535，验证不会按局部 min/max 平移基线
        m1 = np.array([[20000.0, 35000.0, 40000.0]], dtype=np.float32)
        neg = to_negative_16bit_gray(m1, already_inverted=True)
        np.testing.assert_allclose(neg, [[20000.0, 35000.0, 40000.0]], atol=1e-4)

    def test_uint8_and_bgr_and_12bit(self) -> None:
        raw8 = np.array([[0, 128, 255]], dtype=np.uint8)
        neg8 = to_negative_16bit_gray(raw8, already_inverted=False)
        np.testing.assert_allclose(neg8, [[65535.0, (255.0 - 128.0) * (65535.0 / 255.0), 0.0]], atol=1e-2)

        bgr = np.full((10, 10, 3), 100, dtype=np.uint8)
        neg_bgr = to_negative_16bit_gray(bgr, already_inverted=False)
        np.testing.assert_allclose(neg_bgr, (255.0 - 100.0) * 257.0, atol=1e-2)

        raw12 = np.array([[0, 2048, 4095]], dtype=np.float32)
        neg12 = to_negative_16bit_gray(raw12, already_inverted=False, bits_stored=12)
        np.testing.assert_allclose(neg12, [[65535.0, (4095.0 - 2048.0) * (65535.0 / 4095.0), 0.0]], atol=1e-2)


class WeldDensitySamplingTest(unittest.TestCase):
    def _make_step_image(self) -> tuple[np.ndarray, np.ndarray]:
        raw = np.full((200, 500), 65535 - 35806, dtype=np.uint16)  # 负片 35806 -> D=2.07
        raw[:, 0:200] = 65535 - 24964   # 负片 24964 -> D=1.55
        raw[:, 300:500] = 65535 - 55104 # 负片 55104 -> D=3.06
        neg = (65535.0 - raw.astype(np.float32))
        return raw, neg

    def test_loc0_ellipse_and_fallback_polarity_and_outlier_resistance(self) -> None:
        raw, neg = self._make_step_image()
        # 注入单个 raw=0 坏点（若用 min-max 会拉爆黑度，中位数不受影响）
        raw[100, 100] = 0
        neg[100, 100] = 65535.0

        det_ellipse = [{
            "class": "ellipse",
            "keypoints": [
                {"id": 12, "x": 100.0, "y": 100.0},
                {"id": 3, "x": 250.0, "y": 100.0},
                {"id": 6, "x": 400.0, "y": 100.0},
                {"id": 9, "x": 250.0, "y": 100.0},
            ],
        }]

        res_raw = compute_loc0(raw, det_ellipse, is_negative_16bit=False)
        res_neg = compute_loc0(neg, det_ellipse, is_negative_16bit=True)
        self.assertIsNotNone(res_raw)
        self.assertEqual(res_raw["value"], res_neg["value"])
        self.assertEqual(res_raw["value"], "1.55-3.06")
        self.assertEqual(res_raw["gray_value"], "24964-55104")
        self.assertEqual(len(res_raw["regions"]), 4)
        for key in ("x", "y", "w", "h", "bbox", "center_x", "center_y", "label", "source", "density", "gray_neg_median"):
            self.assertIn(key, res_raw["regions"][0])

        # 直线兜底
        res_fb_raw = compute_loc0(raw, [], is_negative_16bit=False)
        res_fb_neg = compute_loc0(neg, [], is_negative_16bit=True)
        self.assertEqual(res_fb_raw["value"], "1.55-3.06")
        self.assertEqual(res_fb_raw["value"], res_fb_neg["value"])

    def test_loc1_linear_polarity_and_metadata(self) -> None:
        raw, neg = self._make_step_image()
        res_raw = compute_loc1(raw, is_negative_16bit=False)
        res_neg = compute_loc1(neg, is_negative_16bit=True)
        self.assertIsNotNone(res_raw)
        self.assertEqual(res_raw["value"], res_neg["value"])
        self.assertEqual(res_raw["value"], "1.55-3.06")
        self.assertEqual(res_raw["gray_value"], "24964-55104")
        self.assertIn("calibration", res_raw)
        self.assertEqual(len(res_raw["regions"]), 3)


@unittest.skipUnless(
    RAW_CALIBRATION_TIF.exists() and REVERT_CALIBRATION_TIF.exists(),
    "缺少本地密度片底片/反相图，跳过真图集成测试",
)
class CalibrationRealImageIntegrationTest(unittest.TestCase):
    def test_negative_matches_revert_tif_and_steps_match_certificate(self) -> None:
        raw = cv2.imread(str(RAW_CALIBRATION_TIF), cv2.IMREAD_UNCHANGED)
        revert = cv2.imread(str(REVERT_CALIBRATION_TIF), cv2.IMREAD_UNCHANGED)
        self.assertIsNotNone(raw)
        self.assertIsNotNone(revert)

        neg = to_negative_16bit_gray(raw, already_inverted=False)
        max_diff = float(np.max(np.abs(neg - revert.astype(np.float32))))
        self.assertEqual(max_diff, 0.0)

        # 验证 run_inference_pipeline._load_density_image（若当前环境依赖齐全）
        try:
            import run_inference_pipeline as rip  # type: ignore
            loaded = rip._load_density_image(RAW_CALIBRATION_TIF, 0)
            self.assertEqual(float(np.max(np.abs(loaded - revert.astype(np.float32)))), 0.0)
        except ImportError:
            pass

        # 验证全部 11 个有效阶梯在反相底片上换算出的黑度与校准证书误差 < 0.01
        mx, bx = -354.70, 4810.77
        my, by = -6.23, 635.23
        for k, d_std in enumerate(DEFAULT_CALIBRATION_DENSITY, 1):
            cx = int(round(mx * k + bx))
            cy = int(round(my * k + by))
            g_med = float(np.median(neg[cy - 25:cy + 25, cx - 25:cx + 25]))
            d_pred = gray_to_optical_density(g_med)
            self.assertLess(abs(d_pred - d_std), 0.01, f"Step {k} 误差超限: pred={d_pred}, std={d_std}")


if __name__ == "__main__":
    unittest.main()
