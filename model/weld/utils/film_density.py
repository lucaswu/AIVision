#!/usr/bin/env python3
# -*- coding: utf-8 -*-

"""
底片负片灰度 → 光学黑度（D）标定与转换模块。

极性约定（已确认）：
    - 扫描底片先做负片处理：16-bit 满量程下 ``G_neg = 65535 - raw``
      （黑度越高、透光越少 → 负片灰度值越高）。
    - 对于 DICOM ``MONOCHROME1``（原始数值本身高值=亮），在 ``dicom_io.read_dicom``
      中会标记 ``invert=True``。此处通过 ``already_inverted=True`` 避免二次反相，
      且绝不使用 ``(img_max + img_min) - arr`` 破坏绝对灰度基线。

标定来源：
    - 标准密度片底片：``密度片底片.tif``（4790×1104，16-bit uint16，600 DPI），
      做 ``65535 - raw`` 负片处理（与 ``密度片底图_revert.tif`` 一致）。
    - 校准证书：中国测试技术研究院 ``校准字第202608103746号``，13 阶梯标准黑度值。
      按 2..8 清晰阶梯拟合直线中心网格（``cx = -354.70*k + 4810.77``,
      ``cy = -6.23*k + 635.23``），每阶取中心 ``50×50`` 像素中位数。
    - 阶梯 1..11（D=0.22..4.40）严格单调递增，用于纯 NumPy PCHIP
      （Fritsch-Carlson / Brodlie 分段三次 Hermite 保形单调插值）拟合。
    - 阶梯 12（D=4.67）与 13（D=5.09）因超出扫描仪暗端动态范围及左侧杂散光抬升
      导致负片灰度非单调回落，仅保留在审计记录中，不参与单调拟合。
"""
from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple, Union

import cv2
import numpy as np


CALIBRATION_CERTIFICATE_NO = "校准字第202608103746号"
CALIBRATION_METHOD = "pchip_negative_16bit"
CALIBRATION_PATH_ENV = "FILM_DENSITY_CALIBRATION_PATH"

# 全部 13 阶梯审计记录（阶梯 1 处于亮端饱和边界；阶梯 12..13 超扫描仪动态范围已剔除）
CALIBRATION_STEPS_ALL: Tuple[Dict[str, Any], ...] = (
    {"step": 1, "density": 0.22, "gray_neg": 0.0, "used_in_fit": True, "note": "raw=65535 满量程饱和边界"},
    {"step": 2, "density": 0.71, "gray_neg": 6825.0, "used_in_fit": True, "note": "有效单调点"},
    {"step": 3, "density": 1.04, "gray_neg": 14052.0, "used_in_fit": True, "note": "有效单调点"},
    {"step": 4, "density": 1.55, "gray_neg": 24964.0, "used_in_fit": True, "note": "有效单调点"},
    {"step": 5, "density": 2.07, "gray_neg": 35806.0, "used_in_fit": True, "note": "有效单调点"},
    {"step": 6, "density": 2.39, "gray_neg": 43197.5, "used_in_fit": True, "note": "有效单调点"},
    {"step": 7, "density": 2.72, "gray_neg": 49776.5, "used_in_fit": True, "note": "有效单调点"},
    {"step": 8, "density": 3.06, "gray_neg": 55104.0, "used_in_fit": True, "note": "有效单调点"},
    {"step": 9, "density": 3.52, "gray_neg": 60619.5, "used_in_fit": True, "note": "有效单调点"},
    {"step": 10, "density": 4.00, "gray_neg": 63784.0, "used_in_fit": True, "note": "有效单调点"},
    {"step": 11, "density": 4.40, "gray_neg": 64797.0, "used_in_fit": True, "note": "有效单调上限（Dmax≈4.4）"},
    {"step": 12, "density": 4.67, "gray_neg": 63745.0, "used_in_fit": False, "note": "暗端杂散光/量程回落，剔除"},
    {"step": 13, "density": 5.09, "gray_neg": 63174.0, "used_in_fit": False, "note": "暗端杂散光/量程回落，剔除"},
)

DEFAULT_CALIBRATION_GRAY_NEG: Tuple[float, ...] = tuple(
    float(item["gray_neg"]) for item in CALIBRATION_STEPS_ALL if item["used_in_fit"]
)
DEFAULT_CALIBRATION_DENSITY: Tuple[float, ...] = tuple(
    float(item["density"]) for item in CALIBRATION_STEPS_ALL if item["used_in_fit"]
)

_CALIBRATOR_CACHE: Dict[str, "FilmDensityCalibrator"] = {}


def _edge_slope(h0: float, h1: float, m0: float, m1: float) -> float:
    """SciPy PchipInterpolator 一致的非中心三点边界斜率公式。"""
    val = ((2.0 * h0 + h1) * m0 - h0 * m1) / (h0 + h1)
    if np.sign(val) != np.sign(m0):
        return 0.0
    if np.sign(m0) != np.sign(m1) and abs(val) > abs(3.0 * m0):
        return 3.0 * m0
    return float(val)


def _compute_pchip_slopes(xk: np.ndarray, yk: np.ndarray) -> np.ndarray:
    """计算 Fritsch-Carlson / Brodlie 保形单调分段三次 Hermite 斜率。"""
    n = len(xk)
    if n == 2:
        slope = float((yk[1] - yk[0]) / (xk[1] - xk[0]))
        return np.array([slope, slope], dtype=np.float64)

    h = np.diff(xk)
    delta = np.diff(yk) / h
    slopes = np.zeros(n, dtype=np.float64)

    for k in range(1, n - 1):
        if delta[k - 1] * delta[k] > 0.0:
            w1 = 2.0 * h[k] + h[k - 1]
            w2 = h[k] + 2.0 * h[k - 1]
            slopes[k] = (w1 + w2) / (w1 / delta[k - 1] + w2 / delta[k])
        else:
            slopes[k] = 0.0

    slopes[0] = _edge_slope(float(h[0]), float(h[1]), float(delta[0]), float(delta[1]))
    slopes[-1] = _edge_slope(float(h[-1]), float(h[-2]), float(delta[-1]), float(delta[-2]))
    return slopes


class FilmDensityCalibrator:
    """基于 16-bit 负片灰度（``65535 - raw``）与标准黑度节点的 PCHIP 转换器。"""

    def __init__(
        self,
        gray_knots: Sequence[float],
        density_knots: Sequence[float],
        *,
        certificate_no: str = CALIBRATION_CERTIFICATE_NO,
        source: str = "builtin",
    ) -> None:
        xk = np.asarray(gray_knots, dtype=np.float64)
        yk = np.asarray(density_knots, dtype=np.float64)

        if xk.ndim != 1 or yk.ndim != 1 or len(xk) != len(yk):
            raise ValueError("gray_knots 与 density_knots 必须为等长一维序列")
        if len(xk) < 2:
            raise ValueError("标定点数量至少需要 2 个")
        if not (np.all(np.isfinite(xk)) and np.all(np.isfinite(yk))):
            raise ValueError("标定点必须全部为有限数值")
        if not np.all(np.diff(xk) > 0.0):
            raise ValueError("gray_knots 必须严格单调递增")
        if not np.all(np.diff(yk) > 0.0):
            raise ValueError("density_knots 必须严格单调递增")

        self.gray_knots = xk
        self.density_knots = yk
        self.certificate_no = certificate_no
        self.source = source
        self._slopes = _compute_pchip_slopes(xk, yk)

    @property
    def slopes(self) -> np.ndarray:
        return self._slopes.copy()

    def gray_to_density(self, gray_neg: Union[float, int, np.floating, np.integer, np.ndarray]) -> Union[float, np.ndarray]:
        """将 16-bit 负片灰度（``[0, 65535]``）转换为光学黑度 ``D``。"""
        is_scalar = np.ndim(gray_neg) == 0
        xq = np.asarray(gray_neg, dtype=np.float64)
        xq_1d = np.atleast_1d(xq)

        out = np.empty_like(xq_1d, dtype=np.float64)
        x_min, x_max = self.gray_knots[0], self.gray_knots[-1]
        y_min, y_max = self.density_knots[0], self.density_knots[-1]

        lo = xq_1d <= x_min
        hi = xq_1d >= x_max
        mid = ~(lo | hi)

        out[lo] = y_min
        if np.any(hi):
            out[hi] = y_max + self._slopes[-1] * (xq_1d[hi] - x_max)

        if np.any(mid):
            xm = xq_1d[mid]
            idx = np.clip(np.searchsorted(self.gray_knots, xm, side="right") - 1, 0, len(self.gray_knots) - 2)
            h = self.gray_knots[idx + 1] - self.gray_knots[idx]
            t = (xm - self.gray_knots[idx]) / h
            t2 = t * t
            t3 = t2 * t
            h00 = 2.0 * t3 - 3.0 * t2 + 1.0
            h10 = t3 - 2.0 * t2 + t
            h01 = -2.0 * t3 + 3.0 * t2
            h11 = t3 - t2
            out[mid] = (
                h00 * self.density_knots[idx]
                + h10 * h * self._slopes[idx]
                + h01 * self.density_knots[idx + 1]
                + h11 * h * self._slopes[idx + 1]
            )

        out = out.reshape(xq.shape)
        if is_scalar:
            return float(out.item())
        return out

    @classmethod
    def from_json(cls, path: Union[str, Path]) -> "FilmDensityCalibrator":
        """从外部 JSON 文件加载年度复校后的标定曲线。

        支持两种格式：
        1. ``{"gray_neg": [...], "density": [...], "certificate_no": "..."}``
        2. ``{"points": [{"gray_neg": ..., "density": ...}, ...], "certificate_no": "..."}``
        """
        p = Path(path)
        with p.open("r", encoding="utf-8") as f:
            payload = json.load(f)

        if not isinstance(payload, dict):
            raise ValueError(f"标定 JSON 根节点必须为对象: {p}")

        if "points" in payload and isinstance(payload["points"], list):
            gray_knots = [float(pt["gray_neg"]) for pt in payload["points"]]
            density_knots = [float(pt["density"]) for pt in payload["points"]]
        elif "gray_neg" in payload and "density" in payload:
            gray_knots = [float(v) for v in payload["gray_neg"]]
            density_knots = [float(v) for v in payload["density"]]
        else:
            raise ValueError(f"标定 JSON 缺少 points 或 gray_neg/density 字段: {p}")

        cert = str(payload.get("certificate_no") or CALIBRATION_CERTIFICATE_NO)
        return cls(gray_knots, density_knots, certificate_no=cert, source=str(p))

    def to_dict(self) -> Dict[str, Any]:
        return {
            "certificate_no": self.certificate_no,
            "method": CALIBRATION_METHOD,
            "source": self.source,
            "gray_neg": [float(v) for v in self.gray_knots],
            "density": [float(v) for v in self.density_knots],
            "slopes": [float(v) for v in self._slopes],
        }

    def metadata(self) -> Dict[str, Any]:
        return {
            "certificate_no": self.certificate_no,
            "method": CALIBRATION_METHOD,
            "source": self.source,
            "num_knots": int(len(self.gray_knots)),
            "valid_gray_neg_range": [float(self.gray_knots[0]), float(self.gray_knots[-1])],
            "valid_density_range": [float(self.density_knots[0]), float(self.density_knots[-1])],
        }


def get_default_calibrator() -> FilmDensityCalibrator:
    """获取默认标定器；若设置了 ``FILM_DENSITY_CALIBRATION_PATH`` 则加载外部 JSON。"""
    env_path = os.environ.get(CALIBRATION_PATH_ENV, "").strip()
    cache_key = env_path or "__builtin__"
    cached = _CALIBRATOR_CACHE.get(cache_key)
    if cached is not None:
        return cached

    if env_path:
        calibrator = FilmDensityCalibrator.from_json(env_path)
    else:
        calibrator = FilmDensityCalibrator(
            DEFAULT_CALIBRATION_GRAY_NEG,
            DEFAULT_CALIBRATION_DENSITY,
            certificate_no=CALIBRATION_CERTIFICATE_NO,
            source="builtin",
        )
    _CALIBRATOR_CACHE[cache_key] = calibrator
    return calibrator


def clear_calibrator_cache() -> None:
    """清空标定器缓存（主要用于测试或热更新环境变量后）。"""
    _CALIBRATOR_CACHE.clear()


def gray_to_optical_density(
    gray_neg: Union[float, int, np.floating, np.integer, np.ndarray],
    calibrator: Optional[FilmDensityCalibrator] = None,
) -> Union[float, np.ndarray]:
    """便捷函数：使用指定或默认标定器将 16-bit 负片灰度转换为光学黑度 ``D``。"""
    cal = calibrator if calibrator is not None else get_default_calibrator()
    return cal.gray_to_density(gray_neg)


def to_negative_16bit_gray(
    image: np.ndarray,
    *,
    already_inverted: bool = False,
    bits_stored: Optional[int] = None,
) -> np.ndarray:
    """将原始扫描底片/DICOM 数组统一转换为 16-bit 负片灰度域 ``[0, 65535]``（float32）。

    参数：
        image: 单通道或多通道图像（uint8 / uint16 / float）。
        already_inverted: True 表示输入已为“高值=暗/高黑度”极性（如已执行
            ``65535 - raw`` 的负片图，或 ``MONOCHROME1`` DICOM 原始值），此时不二次反相。
        bits_stored: DICOM ``BitsStored``（如 12、14、16），仅在 ``8 <= bits_stored <= 16``
            时用于确定满量程上限 ``(1 << bits_stored) - 1``。

    说明：
        严格按位深满量程反相（16-bit 为 ``65535.0 - raw``），绝不使用图像自身
        min/max 做翻转，以免破坏标定曲线的绝对灰度基准。
    """
    if image is None or image.size == 0:
        raise ValueError("输入图像为空，无法执行负片转换")

    orig_dtype = image.dtype
    if image.ndim == 3:
        if orig_dtype in (np.uint8, np.uint16):
            gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
        else:
            b, g, r = image[..., 0], image[..., 1], image[..., 2]
            gray = 0.114 * b + 0.587 * g + 0.299 * r
    elif image.ndim == 2:
        gray = image
    else:
        raise ValueError(f"不支持的图像维度: {image.shape}")

    arr = gray.astype(np.float32, copy=False)

    if bits_stored is not None and 8 <= int(bits_stored) <= 16:
        max_val = float((1 << int(bits_stored)) - 1)
    elif orig_dtype == np.uint16:
        max_val = 65535.0
    elif orig_dtype == np.uint8:
        max_val = 255.0
    else:
        arr_max = float(np.max(arr))
        if arr_max <= 255.0:
            max_val = 255.0
        elif arr_max <= 65535.0:
            max_val = 65535.0
        else:
            max_val = arr_max

    if already_inverted:
        neg = arr
    else:
        neg = max_val - arr

    if max_val > 0.0 and max_val != 65535.0:
        neg = neg * (65535.0 / max_val)

    return np.clip(neg, 0.0, 65535.0).astype(np.float32)


def summarize_density_patches(
    patches: Sequence[np.ndarray],
    regions: List[Dict[str, Any]],
    *,
    calibrator: Optional[FilmDensityCalibrator] = None,
) -> Optional[Dict[str, Any]]:
    """汇总采样区域负片灰度统计并转换为光学黑度结果。

    每个 ``20×50`` 采样块使用中位数负片灰度查 PCHIP 曲线得到该块黑度 ``density``
    （抗单像素坏点/噪点），并汇总全部采样块得到 ``"Dmin-Dmax"`` 字符串。
    """
    if not patches:
        return None
    if len(patches) != len(regions):
        raise ValueError("patches 与 regions 数量必须一致")

    cal = calibrator if calibrator is not None else get_default_calibrator()
    enriched_regions: List[Dict[str, Any]] = []
    region_densities: List[float] = []
    region_medians: List[float] = []

    for patch, region in zip(patches, regions):
        vals = np.asarray(patch, dtype=np.float64).ravel()
        if vals.size == 0:
            continue
        g_med = float(np.median(vals))
        g_mean = float(np.mean(vals))
        g_min = float(np.min(vals))
        g_max = float(np.max(vals))
        d_val = float(cal.gray_to_density(g_med))

        item = dict(region)
        item.update({
            "gray_neg_median": round(g_med, 1),
            "gray_neg_mean": round(g_mean, 1),
            "gray_neg_min": round(g_min, 1),
            "gray_neg_max": round(g_max, 1),
            "density": round(d_val, 2),
        })
        enriched_regions.append(item)
        region_densities.append(d_val)
        region_medians.append(g_med)

    if not enriched_regions:
        return None

    d_low = min(region_densities)
    d_high = max(region_densities)
    g_low = int(round(min(region_medians)))
    g_high = int(round(max(region_medians)))

    return {
        "value": f"{d_low:.2f}-{d_high:.2f}",
        "gray_value": f"{g_low}-{g_high}",
        "regions": enriched_regions,
        "calibration": cal.metadata(),
    }
