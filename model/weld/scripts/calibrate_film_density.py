#!/usr/bin/env python3
# -*- coding: utf-8 -*-

"""
可复现的密度片负片灰度 → 光学黑度标定与校验脚本。

用法：
    python3 scripts/calibrate_film_density.py
    python3 scripts/calibrate_film_density.py \
        --tif /home/lucas/项目/密度片底片.tif \
        --output-json /tmp/film_density_cal.json \
        --sample-dir /home/lucas/项目/16bit
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import cv2
import numpy as np

WELD_ROOT = Path(__file__).resolve().parent.parent


def _load_util_module(name: str, filename: str):
    """按路径加载 utils 模块，避免 utils/__init__ 连带导入 sklearn 等重依赖。"""
    mod_name = f"utils_{name}"
    if mod_name in sys.modules:
        return sys.modules[mod_name]
    spec = importlib.util.spec_from_file_location(mod_name, WELD_ROOT / "utils" / filename)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    sys.modules[mod_name] = module
    spec.loader.exec_module(module)
    return module


_dicom_io = _load_util_module("dicom_io", "dicom_io.py")
_film_density = _load_util_module("film_density", "film_density.py")
_weld_loc1 = _load_util_module("weld_locaiont_1", "weld_locaiont_1.py")

is_dicom_file = _dicom_io.is_dicom_file
read_dicom = _dicom_io.read_dicom
CALIBRATION_CERTIFICATE_NO = _film_density.CALIBRATION_CERTIFICATE_NO
DEFAULT_CALIBRATION_DENSITY = _film_density.DEFAULT_CALIBRATION_DENSITY
DEFAULT_CALIBRATION_GRAY_NEG = _film_density.DEFAULT_CALIBRATION_GRAY_NEG
FilmDensityCalibrator = _film_density.FilmDensityCalibrator
to_negative_16bit_gray = _film_density.to_negative_16bit_gray
compute_grayscale_density_with_regions = _weld_loc1.compute_grayscale_density_with_regions


# 中国测试技术研究院 校准字第202608103746号（13 阶梯标准光学黑度值）
DEFAULT_STEP_DENSITIES: Tuple[float, ...] = (
    0.22, 0.71, 1.04, 1.55, 2.07, 2.39, 2.72, 3.06, 3.52, 4.00, 4.40, 4.67, 5.09
)


def _find_bright_run_centers(raw: np.ndarray, y0: int = 580, y1: int = 630, threshold: float = 4500.0) -> List[float]:
    profile = np.median(raw[y0:y1, :], axis=0)
    above = profile > threshold
    centers: List[float] = []
    in_run = False
    start = 0
    for x, val in enumerate(above):
        if val and not in_run:
            in_run = True
            start = x
        elif not val and in_run:
            in_run = False
            if x - start > 30:
                centers.append(0.5 * (start + x))
    if in_run and len(profile) - start > 30:
        centers.append(0.5 * (start + len(profile)))
    return [c for c in centers if 1000.0 < c < raw.shape[1] - 190.0]


def extract_step_measurements(
    raw: np.ndarray,
    densities: Tuple[float, ...] = DEFAULT_STEP_DENSITIES,
    patch_half: int = 25,
) -> Tuple[List[Dict[str, Any]], Tuple[float, float], Tuple[float, float]]:
    """从原始 16-bit 密度片底片中执行负片转换并提取 13 个阶梯中心灰度统计。"""
    neg = to_negative_16bit_gray(raw, already_inverted=False)
    centers = _find_bright_run_centers(raw)
    if len(centers) < 8:
        raise RuntimeError(f"仅检测到 {len(centers)} 个有效阶梯亮区，无法自动拟合网格")

    c_right = centers[-1]
    dx_init = float(np.median(np.diff(centers)))

    ks_clean: List[int] = []
    cxs_clean: List[float] = []
    cys_clean: List[float] = []
    for k in range(2, 9):
        ax = int(round(c_right - (k - 1) * dx_init))
        x_lo = max(0, ax - 130)
        x_hi = min(raw.shape[1], ax + 130)
        roi = raw[450:720, x_lo:x_hi]
        bg = float(np.percentile(roi, 15))
        fg = float(np.percentile(roi, 92))
        thr = 0.5 * (bg + fg)
        ys, xs = np.where(roi > thr)
        if xs.size == 0:
            continue
        x0, x1 = int(xs.min()) + x_lo, int(xs.max()) + x_lo
        y0, y1 = int(ys.min()) + 450, int(ys.max()) + 450
        ks_clean.append(k)
        cxs_clean.append(0.5 * (x0 + x1))
        cys_clean.append(0.5 * (y0 + y1))

    if len(ks_clean) < 5:
        raise RuntimeError(f"可用于直线拟合的清晰阶梯过少: {len(ks_clean)}")

    mx, bx = (float(v) for v in np.polyfit(ks_clean, cxs_clean, 1))
    my, by = (float(v) for v in np.polyfit(ks_clean, cys_clean, 1))

    rows: List[Dict[str, Any]] = []
    prev_med = -1.0
    in_monotone_prefix = True
    for k, d_std in enumerate(densities, 1):
        cx = int(round(mx * k + bx))
        cy = int(round(my * k + by))
        patch_neg = neg[cy - patch_half:cy + patch_half, cx - patch_half:cx + patch_half]
        patch_raw = raw[cy - patch_half:cy + patch_half, cx - patch_half:cx + patch_half]
        g_med = float(np.median(patch_neg))
        g_mean = float(np.mean(patch_neg))
        g_std = float(np.std(patch_neg))
        r_med = float(np.median(patch_raw))
        if k == 1 or (in_monotone_prefix and g_med > prev_med):
            used = True
            prev_med = g_med
        else:
            in_monotone_prefix = False
            used = False
        rows.append({
            "step": k,
            "density": float(d_std),
            "cx": cx,
            "cy": cy,
            "gray_neg": g_med,
            "gray_neg_mean": g_mean,
            "gray_neg_std": g_std,
            "raw_median": r_med,
            "used_in_fit": used,
        })
    return rows, (mx, bx), (my, by)


def compute_loo_cv(gray_knots: np.ndarray, density_knots: np.ndarray) -> Tuple[float, float, List[Tuple[int, float, float]]]:
    """对内部标定点执行留一交叉验证（LOO-CV）。"""
    n = len(gray_knots)
    details: List[Tuple[int, float, float]] = []
    errs: List[float] = []
    for i in range(1, n - 1):
        mask = np.ones(n, dtype=bool)
        mask[i] = False
        cal = FilmDensityCalibrator(gray_knots[mask], density_knots[mask])
        pred = float(cal.gray_to_density(float(gray_knots[i])))
        err = pred - float(density_knots[i])
        details.append((i + 1, float(density_knots[i]), err))
        errs.append(err)
    ea = np.asarray(errs, dtype=np.float64)
    return float(np.sqrt(np.mean(ea ** 2))), float(np.max(np.abs(ea))), details


def _load_sample_negative(path: Path) -> Tuple[np.ndarray, Optional[int]]:
    if is_dicom_file(path):
        dcm = read_dicom(path)
        bits_stored = dcm.metadata.get("bits_stored") or None
        return to_negative_16bit_gray(dcm.pixels, already_inverted=dcm.invert, bits_stored=bits_stored), bits_stored
    img = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
    if img is None:
        raise RuntimeError(f"无法读取图像: {path}")
    return to_negative_16bit_gray(img, already_inverted=False), None


def run_sample_check(sample_dir: Path, calibrator: FilmDensityCalibrator) -> None:
    exts = {".tif", ".tiff", ".png", ".bmp", ".dcm", ".dicom"}
    files = sorted(p for p in sample_dir.iterdir() if p.is_file() and p.suffix.lower() in exts)
    if not files:
        print(f"\n[提示] 样本目录无可用图像: {sample_dir}")
        return

    print(f"\n=== 真实底片端到端黑度验证 ({sample_dir}) ===")
    print(f"{'文件名':22s} | {'尺寸':11s} | {'负片中位灰度(三区)':20s} | {'换算黑度 D':12s} | {'左 / 中 / 右 D'}")
    for path in files:
        try:
            neg, bits = _load_sample_negative(path)
            detail = compute_grayscale_density_with_regions(neg, is_negative_16bit=True)
            if detail is None:
                continue
            ds = [r["density"] for r in detail["regions"]]
            d_str = " / ".join(f"{d:.2f}" for d in ds)
            h, w = neg.shape[:2]
            tag = f"{w}x{h}" + (f"({bits}b)" if bits else "")
            print(f"{path.name:22s} | {tag:11s} | {detail['gray_value']:20s} | {detail['value']:12s} | {d_str}")
        except Exception as exc:
            print(f"{path.name:22s} | ERROR: {exc}")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="密度片负片灰度-黑度标定与校验脚本")
    parser.add_argument(
        "--tif",
        type=Path,
        default=Path("/home/lucas/项目/密度片底片.tif"),
        help="标准密度片原始 16-bit TIFF 路径",
    )
    parser.add_argument(
        "--output-json",
        type=Path,
        default=None,
        help="可选：导出标定曲线 JSON 文件路径",
    )
    parser.add_argument(
        "--sample-dir",
        type=Path,
        default=None,
        help="可选：对指定目录下真实底片执行黑度转换 sanity check",
    )
    parser.add_argument(
        "--patch-half",
        type=int,
        default=25,
        help="阶梯中心采样半宽（默认 25，即 50×50 像素）",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    raw = cv2.imread(str(args.tif), cv2.IMREAD_UNCHANGED)
    if raw is None:
        print(f"错误：无法读取密度片文件 {args.tif}", file=sys.stderr)
        return 1

    rows, (mx, bx), (my, by) = extract_step_measurements(raw, patch_half=args.patch_half)
    used_rows = [r for r in rows if r["used_in_fit"]]
    gray_knots = np.array([r["gray_neg"] for r in used_rows], dtype=np.float64)
    density_knots = np.array([r["density"] for r in used_rows], dtype=np.float64)

    cal = FilmDensityCalibrator(
        gray_knots,
        density_knots,
        certificate_no=CALIBRATION_CERTIFICATE_NO,
        source=str(args.tif),
    )

    print(f"标定证书: {CALIBRATION_CERTIFICATE_NO}")
    print(f"底片路径: {args.tif} (shape={raw.shape}, dtype={raw.dtype})")
    print(f"网格拟合: cx = {mx:.2f}*k + {bx:.2f},  cy = {my:.2f}*k + {by:.2f}")
    print("\n=== 13 阶梯提取结果（负片 = 65535 - raw，中心 50×50 中位数）===")
    print("阶梯 |  标准D |   cx  |  cy | 负片灰度中位 | 负片灰度均值 |   std  | 原图中位 | 拟合")
    for r in rows:
        flag = "使用" if r["used_in_fit"] else "剔除"
        print(
            f"{r['step']:4d} | {r['density']:6.2f} | {r['cx']:5d} | {r['cy']:3d} | "
            f"{r['gray_neg']:12.1f} | {r['gray_neg_mean']:12.1f} | {r['gray_neg_std']:6.1f} | "
            f"{r['raw_median']:8.1f} | {flag}"
        )

    rmse, max_abs, details = compute_loo_cv(gray_knots, density_knots)
    print(f"\n=== PCHIP 内部阶梯留一交叉验证（LOO-CV，阶梯 2..{len(used_rows) - 1}）===")
    print(f"RMSE = {rmse:.4f},  MaxAbs = {max_abs:.4f}")
    for step, d_std, err in details:
        print(f"  Step {step:2d} (D={d_std:.2f}): err = {err:+.4f}")

    # 与内置标定常量一致性校验
    if len(gray_knots) == len(DEFAULT_CALIBRATION_GRAY_NEG) and np.allclose(density_knots, DEFAULT_CALIBRATION_DENSITY):
        max_g_diff = float(np.max(np.abs(gray_knots - np.asarray(DEFAULT_CALIBRATION_GRAY_NEG))))
        print(f"\n与 film_density.py 内置常量最大灰度差异: {max_g_diff:.1f}")
    else:
        print("\n[提示] 检测到的有效节点数与内置默认常量不同，请人工复核")

    if args.output_json is not None:
        args.output_json.parent.mkdir(parents=True, exist_ok=True)
        payload = cal.to_dict()
        payload["all_steps"] = rows
        payload["loo_cv"] = {"rmse": rmse, "max_abs": max_abs}
        with args.output_json.open("w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
        print(f"\n已导出标定 JSON: {args.output_json}")

    if args.sample_dir is not None:
        run_sample_check(args.sample_dir, cal)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
