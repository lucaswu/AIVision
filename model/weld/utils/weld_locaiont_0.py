#!/usr/bin/env python3
# -*- coding: utf-8 -*-

"""
Weld Seam Location Detection Utility

This module provides functionality to detect the weld seam position in
corrected weld film images using a YOLO pose model (location_0.pt).

The model predicts up to 12 keypoints on the weld seam and supports two
detection classes:
  - 'ellipse'  : elliptical / curved weld seam
  - 'vertical' : straight / vertical weld seam

Pre-processing mirrors the training pipeline:
    AdaptiveImageProcessor(use_negative=True) → negative + windowing on BGR image.
"""

import os
import importlib.util
from pathlib import Path
from typing import Any, Dict, List, Optional, Union

import cv2
import numpy as np

def _import_film_density():
    if __package__:
        from . import film_density as _fd
        return _fd
    try:
        import utils.film_density as _fd
        return _fd
    except ImportError:
        _fd_path = Path(__file__).resolve().parent / "film_density.py"
        _spec = importlib.util.spec_from_file_location("utils_film_density", _fd_path)
        _mod = importlib.util.module_from_spec(_spec)
        assert _spec and _spec.loader
        _spec.loader.exec_module(_mod)
        return _mod


_film_density = _import_film_density()
summarize_density_patches = _film_density.summarize_density_patches
to_negative_16bit_gray = _film_density.to_negative_16bit_gray


# Default model weight path relative to the weld module root (model/weld/)
_MODULE_DIR = Path(__file__).resolve().parent          # model/weld/utils/
_WELD_ROOT  = _MODULE_DIR.parent                       # model/weld/
DEFAULT_LOCATION_MODEL_PATH = str(_WELD_ROOT / "weight" / "location_0.pt")


class WeldSeamLocator:
    """
    Weld seam position detector using a YOLO pose model.

    Input : color BGR image (corrected original, as returned by
            WeldOrientationCorrector).
    Pre-processing: AdaptiveImageProcessor(use_negative=True) – identical
            to the training pipeline.
    Output: list of detection dicts, each containing class name, bounding
            box, confidence score and visible keypoints.

    Detection dict schema::

        {
            "class":      str,            # 'ellipse' | 'vertical'
            "confidence": float,
            "bbox":       [x1, y1, x2, y2],   # int pixels
            "keypoints":  [
                {"id": 1..12, "x": float, "y": float}  # visible pts only
            ]
        }
    """

    def __init__(self,
                 model_path: Union[str, Path] = DEFAULT_LOCATION_MODEL_PATH,
                 conf_threshold: float = 0.6,
                 adaptive_processor_path: Optional[str] = None):
        """
        Initialize the weld seam locator.

        Args:
            model_path: Path to the YOLO pose model weights (.pt file).
            conf_threshold: Minimum confidence to keep a detection.
            adaptive_processor_path: Explicit path to adaptive-image-processor.py.
                If None, the module will search relative to the weld root and cwd.
        """
        from utils.trt_backend import load_yolo_model  # lazy – avoids top-level 'ultralytics' dep

        self.model_path = Path(model_path)
        self.conf_threshold = conf_threshold

        # Load adaptive preprocessor (negative + windowing)
        self.processor = self._load_processor(adaptive_processor_path)

        # Load YOLO pose model (TensorRT engine when available, safe fallback to .pt)
        self.model = load_yolo_model(str(self.model_path))

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    def _load_processor(self, filepath: Optional[str] = None):
        """
        Load AdaptiveImageProcessor from adaptive-image-processor.py.

        Search order:
          1. ``filepath`` (if provided)
          2. model/weld/adaptive-image-processor.py
          3. current working directory

        Returns:
            AdaptiveImageProcessor instance (use_negative=True), or None if
            the script cannot be found / loaded.
        """
        search_paths: List[str] = []
        if filepath:
            search_paths.append(filepath)
        # Sibling of model/weld/utils/ → model/weld/
        search_paths.append(str(_WELD_ROOT / "adaptive-image-processor.py"))
        search_paths.append(os.path.join(os.getcwd(), "adaptive-image-processor.py"))

        for path in search_paths:
            if os.path.exists(path):
                try:
                    spec = importlib.util.spec_from_file_location(
                        "adaptive_image_processor", path)
                    module = importlib.util.module_from_spec(spec)
                    spec.loader.exec_module(module)
                    processor = module.AdaptiveImageProcessor(use_negative=True)
                    print(f"[WeldSeamLocator] AdaptiveImageProcessor loaded: {path}")
                    return processor
                except Exception as exc:
                    print(f"[WeldSeamLocator] Warning: cannot load processor "
                          f"({path}): {exc}")

        print("[WeldSeamLocator] Warning: adaptive-image-processor.py not found, "
              "preprocessing will be skipped (accuracy may be reduced).")
        return None

    def _preprocess(self, image_bgr: np.ndarray) -> np.ndarray:
        """
        Apply adaptive preprocessing (negative + windowing) then return a
        3-channel BGR image suitable for YOLO inference.

        This exactly matches the training-time preprocessing pipeline.

        Args:
            image_bgr: Input image as numpy array in BGR format.

        Returns:
            Preprocessed image in BGR format (H × W × 3, uint8).
        """
        if self.processor is not None:
            processed = self.processor.process_image(image_bgr)
        else:
            processed = image_bgr

        # Ensure output is 3-channel BGR
        if len(processed.shape) == 2:
            processed = cv2.cvtColor(processed, cv2.COLOR_GRAY2BGR)

        return processed

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def predict(self, image_bgr: np.ndarray) -> List[Dict]:
        """
        Run weld seam location detection on a corrected BGR image.

        For 'vertical' class detections the x-coordinates of all visible
        keypoints are averaged and straightened to the mean x, mirroring the
        behaviour of the original ``location_0_predict.py`` script.

        Args:
            image_bgr: Input image as numpy array in BGR format (corrected
                       original, before any windowing).

        Returns:
            List of detection dicts (may be empty if nothing is detected)::

                [
                    {
                        "class":      "ellipse",
                        "confidence": 0.92,
                        "bbox":       [x1, y1, x2, y2],
                        "keypoints":  [{"id": 1, "x": 123.4, "y": 56.7}, ...]
                    },
                    ...
                ]
        """
        preprocessed = self._preprocess(image_bgr)
        results_all = self.model.predict(
            preprocessed,
            conf=self.conf_threshold,
            verbose=False
        )[0]

        detections: List[Dict] = []

        if results_all.boxes is None or len(results_all.boxes) == 0:
            return detections

        names = self.model.names
        for box, kps, cls_id in zip(
                results_all.boxes,
                results_all.keypoints,
                results_all.boxes.cls):

            class_name = names[int(cls_id)]
            pts = kps.xy[0].cpu().numpy()   # shape (12, 2)

            # Vertical weld: align all visible keypoints to the mean x
            if class_name == 'vertical':
                valid = pts[pts[:, 0] > 0]
                if len(valid) > 0:
                    cx = float(np.mean(valid[:, 0]))
                    mask = pts[:, 0] > 0
                    pts[mask, 0] = cx

            keypoints = [
                {"id": i + 1, "x": float(px), "y": float(py)}
                for i, (px, py) in enumerate(pts)
                if px > 1 and py > 1   # visible keypoints only
            ]

            detections.append({
                "class":      class_name,
                "confidence": float(box.conf[0]),
                "bbox":       [int(v) for v in box.xyxy[0].tolist()],
                "keypoints":  keypoints,
            })

        return detections


# ---------------------------------------------------------------------------
# Factory and convenience functions
# ---------------------------------------------------------------------------

def create_locator(model_path: Union[str, Path, None] = None,
                   **kwargs) -> WeldSeamLocator:
    """
    Factory function to create a WeldSeamLocator instance.

    Args:
        model_path: Path to the YOLO pose model weights.
                    Defaults to ``weight/location_0.pt`` relative to the
                    weld module root.
        **kwargs: Additional keyword arguments forwarded to
                  :class:`WeldSeamLocator`.

    Returns:
        WeldSeamLocator instance.
    """
    if model_path is None:
        model_path = DEFAULT_LOCATION_MODEL_PATH
    return WeldSeamLocator(model_path=str(model_path), **kwargs)


def locate_weld_seam(image_bgr: np.ndarray,
                     model_path: Union[str, Path, None] = None,
                     conf_threshold: float = 0.6) -> List[Dict]:
    """
    Convenience function to run weld seam location on a single image.

    Args:
        image_bgr: Corrected original image used for sampling. May be uint8,
            uint16, float32 grayscale, or multi-channel image.
        model_path: Path to model weights (uses default if None).
        conf_threshold: Minimum detection confidence.

    Returns:
        List of detection dicts (see :meth:`WeldSeamLocator.predict`).
    """
    locator = create_locator(model_path=model_path, conf_threshold=conf_threshold)
    return locator.predict(image_bgr)


def compute_grayscale_density_with_regions(image_bgr: np.ndarray,
                                           detections: List[Dict],
                                           region_w: int = 20,
                                           region_h: int = 50,
                                           *,
                                           is_negative_16bit: bool = False) -> Optional[Dict[str, Any]]:
    """
    Compute optical film density from weld location detections on negative
    (``65535 - raw``) grayscale values and return the sampled regions.

    For 'ellipse' class detections:
        Samples 20x50 px regions at the actual 12, 3, 6, and 9 o'clock
        keypoint IDs emitted by the model.
        - 12 & 6 o'clock: base material / heat-affected zone
        - 3 & 9 o'clock: weld seam zone

    For 'vertical' class (or no detections), falls back to horizontal
    sampling at x*20%, x/2, x*80% along the image mid-height.

    Args:
        image_bgr: Corrected original image used for sampling. May be uint8,
            uint16, float32 grayscale, or multi-channel image.
        detections: List of detection dicts from WeldSeamLocator.predict().
        region_w: Width of the sampling region in pixels (default 20).
        region_h: Height of the sampling region in pixels (default 50).
        is_negative_16bit: Set True if ``image_bgr`` has already been converted
            to the 16-bit negative domain (high value = high optical density).

    Returns:
        A dict ``{"value": "Dmin-Dmax", "gray_value": "gmin-gmax", "regions": [...],
        "calibration": {...}}``, or None if sampling fails or no valid regions
        are found. Region coordinates are in the corrected image coordinate system
        used by the model output.
    """
    if image_bgr is None or image_bgr.size == 0:
        return None

    if is_negative_16bit:
        gray = image_bgr if image_bgr.ndim == 2 else cv2.cvtColor(image_bgr, cv2.COLOR_BGR2GRAY)
    else:
        gray = to_negative_16bit_gray(image_bgr)
    h, w = gray.shape[:2]

    half_w = region_w // 2
    half_h = region_h // 2

    def _sample(cx: float, cy: float, label: str, source: str) -> Optional[np.ndarray]:
        """Extract a region_w x region_h patch centred at (cx, cy)."""
        x1 = max(0, int(cx) - half_w)
        y1 = max(0, int(cy) - half_h)
        x2 = min(w, x1 + region_w)
        y2 = min(h, y1 + region_h)
        if x2 <= x1 or y2 <= y1:
            return None
        regions.append({
            "x": int(x1),
            "y": int(y1),
            "w": int(x2 - x1),
            "h": int(y2 - y1),
            "bbox": [int(x1), int(y1), int(x2), int(y2)],
            "center_x": float(cx),
            "center_y": float(cy),
            "label": label,
            "source": source,
        })
        return gray[y1:y2, x1:x2]

    patches = []
    regions: List[Dict[str, Any]] = []

    # Determine the best detection to use (highest confidence)
    ellipse_det = None
    vertical_det = None
    for det in detections:
        cls = det.get('class', '')
        if cls == 'ellipse' and ellipse_det is None:
            ellipse_det = det
        elif cls == 'vertical' and vertical_det is None:
            vertical_det = det

    if ellipse_det is not None:
        # The model keypoint IDs are the clock numbers shown in the visualizer.
        target_ids = (12, 3, 6, 9)
        kp_map = {kp['id']: kp for kp in ellipse_det.get('keypoints', [])}

        for kid in target_ids:
            kp = kp_map.get(kid)
            if kp is not None:
                patch = _sample(kp['x'], kp['y'], f"keypoint_{kid}", "location_0_ellipse_keypoint")
                if patch is not None:
                    patches.append(patch)

        # Fallback: if fewer than 2 keypoints found, supplement with bbox corners
        if len(patches) < 2:
            bbox = ellipse_det.get('bbox', [])
            if len(bbox) == 4:
                x1b, y1b, x2b, y2b = bbox
                cx_e = (x1b + x2b) / 2
                cy_e = (y1b + y2b) / 2
                for label, (px, py) in [
                    ("bbox_top", (cx_e, y1b)),
                    ("bbox_bottom", (cx_e, y2b)),
                    ("bbox_left", (x1b, cy_e)),
                    ("bbox_right", (x2b, cy_e)),
                ]:
                    patch = _sample(px, py, label, "location_0_ellipse_bbox")
                    if patch is not None:
                        patches.append(patch)

    else:
        # Vertical weld or no detections: sample at 20%, 50%, 80% of width along mid-height
        cy = h / 2.0
        for label, frac in (("left", 0.2), ("center", 0.5), ("right", 0.8)):
            patch = _sample(w * frac, cy, label, "location_0_linear_fallback")
            if patch is not None:
                patches.append(patch)

    return summarize_density_patches(patches, regions)


def compute_grayscale_density(image_bgr: np.ndarray,
                              detections: List[Dict],
                              region_w: int = 20,
                              region_h: int = 50,
                              *,
                              is_negative_16bit: bool = False) -> Optional[str]:
    """
    Compute optical film density from weld location detections.

    For 'ellipse' class detections:
        Samples 20x50 px regions at the actual 12, 3, 6, and 9 o'clock
        keypoint IDs emitted by the model.
        - 12 & 6 o'clock: base material / heat-affected zone
        - 3 & 9 o'clock: weld seam zone

    For 'vertical' class (or no detections), falls back to horizontal
    sampling at x*20%, x/2, x*80% along the image mid-height.

    Args:
        image_bgr: Corrected original image used for sampling. May be uint8,
            uint16, float32 grayscale, or multi-channel image.
        detections: List of detection dicts from WeldSeamLocator.predict().
        region_w: Width of the sampling region in pixels (default 20).
        region_h: Height of the sampling region in pixels (default 50).
        is_negative_16bit: Set True if ``image_bgr`` has already been converted
            to the 16-bit negative domain (high value = high optical density).

    Returns:
        A string formatted as "Dmin-Dmax" (e.g. "2.64-3.81"), or None if
        sampling fails or no valid regions are found.
    """
    detail = compute_grayscale_density_with_regions(
        image_bgr,
        detections,
        region_w=region_w,
        region_h=region_h,
        is_negative_16bit=is_negative_16bit,
    )
    return detail.get("value") if detail else None
