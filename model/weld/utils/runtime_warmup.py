"""模型常驻后的真实推理预热。

只构造模型并不等于预热完成：TensorRT engine 的反序列化/执行上下文、CUDA kernel、
PaddleOCR 子进程的首次推理都是在第一次真正推理时才初始化的，累计可达十几秒，
会全部压在用户的第一张底片上。

这里对每个模型分别空跑一次，而不是拿一张合成图走整条流水线：流水线里有条件分支
（没检出焊缝 ROI 就不跑主检测模型，没检出像质计就不跑 FClip），合成图无法覆盖全部模型。

一律走各模型在正式流程里使用的同一个方法，避免预热参数残留影响正式推理
（ultralytics 的 predictor 会保留上一次调用的参数）。
"""

from __future__ import annotations

import tempfile
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Tuple

import cv2
import numpy as np


def _build_film_image(height: int = 1200, width: int = 3000) -> np.ndarray:
    """带噪声和字符的合成底片（BGR uint8），固定随机种子保证可复现。"""
    rng = np.random.default_rng(0)
    gray = np.tile(np.linspace(60, 180, width, dtype=np.float32), (height, 1))
    gray += rng.normal(0, 6, size=gray.shape).astype(np.float32)
    image = np.clip(gray, 0, 255).astype(np.uint8)
    cv2.putText(image, "10 FE JB", (width // 8, height // 3), cv2.FONT_HERSHEY_SIMPLEX, 4.0, 255, 10)
    return cv2.cvtColor(image, cv2.COLOR_GRAY2BGR)


def _build_text_crop() -> np.ndarray:
    crop = np.full((64, 256, 3), 40, dtype=np.uint8)
    cv2.putText(crop, "10 FE JB", (8, 46), cv2.FONT_HERSHEY_SIMPLEX, 1.4, (230, 230, 230), 3)
    return crop


def _infer_iqi_file(iqi_inferencer: Any, image: np.ndarray) -> None:
    with tempfile.TemporaryDirectory(prefix="runtime_warmup_") as tmp_dir:
        path = Path(tmp_dir) / "warmup.png"
        if not cv2.imwrite(str(path), image):
            raise RuntimeError(f"写入预热图失败: {path}")
        iqi_inferencer.infer_image_path(path, return_debug_artifacts=False)


def _collect_steps(bundle: Dict[str, Any]) -> List[Tuple[str, Callable[[], Any]]]:
    film = _build_film_image()
    crop = _build_text_crop()
    patch = film[:640, :640].copy()
    steps: List[Tuple[str, Callable[[], Any]]] = []

    corrector = bundle.get("corrector")
    if corrector is not None:
        steps.append(("方向矫正", lambda: corrector.correct_image(film)))
    locator = bundle.get("locator")
    if locator is not None:
        steps.append(("焊缝位置", lambda: locator.predict(film)))
    detector = bundle.get("detector")
    if detector is not None:
        steps.append(("缺陷定位", lambda: detector.predict(film)))
    roi_detector = bundle.get("roi_detector")
    if roi_detector is not None:
        steps.append(("焊缝ROI", lambda: roi_detector.detect_boxes(film)))

    primary = getattr(bundle.get("runner"), "primary_model", None)
    # 分割模型没有 predict_patch，首张图时再初始化
    if hasattr(primary, "predict_patch"):
        steps.append(("缺陷检测", lambda: primary.predict_patch(patch)))

    iqi = bundle.get("iqi_inferencer")
    if iqi is not None:
        text_corrector = getattr(iqi, "ocr_text_corrector", None)
        if text_corrector is not None:
            steps.append(("字符方向", lambda: text_corrector.correct_image(crop)))
        ocr_backend = getattr(iqi, "ocr_backend", None)
        if ocr_backend is not None:
            steps.append(("OCR检测", lambda: ocr_backend.detect(film)))
            steps.append(("OCR识别", lambda: ocr_backend.recognize(crop)))
        fclip = getattr(iqi, "fclip_inferencer", None)
        if fclip is not None:
            steps.append(("像质计丝线", lambda: fclip.infer(patch)))
        steps.append(("像质计流程", lambda: _infer_iqi_file(iqi, film)))
    return steps


def warm_up_bundle(bundle: Dict[str, Any]) -> Dict[str, float]:
    """对 bundle 内每个模型空跑一次，返回各步耗时（秒）。

    预热只是性能优化：单个模型失败只打印警告并继续，不影响服务启动或模型切换，
    该模型会退回到首张图时再初始化。
    """
    timings: Dict[str, float] = {}
    started = time.monotonic()
    for name, step in _collect_steps(bundle):
        step_started = time.monotonic()
        try:
            step()
        except Exception as exc:
            print(f"[runtime warmup] [警告] {name} 空跑失败，首张图时再初始化: {type(exc).__name__}: {exc}")
            continue
        timings[name] = time.monotonic() - step_started
    detail = ", ".join(f"{name}={seconds:.2f}s" for name, seconds in timings.items())
    print(f"[runtime warmup] 模型空跑完成，共 {time.monotonic() - started:.2f}s: {detail}")
    return timings
