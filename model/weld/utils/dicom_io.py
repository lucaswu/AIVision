"""DICOM / DICONDE 统一读取。

DICONDE（ASTM E2339）与 DICOM 文件结构相同，这里统一处理：
- 未压缩与压缩传输语法（JPEG 基线/无损、JPEG-LS、JPEG 2000、RLE）；压缩格式依赖 python-gdcm 解码插件。
- 无扩展名或厂商自定义扩展名的文件，按第 128 字节处的 "DICM" 标记识别。
- 缺少文件元信息（无前导区）的裸数据集。
- 像素间距元数据。是否用于缺陷定标由环境变量 DICOM_TRUST_FILE_PIXEL_SIZE 控制，默认关闭。

本模块只依赖 numpy / pydicom，推理服务和缩略图接口共用，不要在这里引入重依赖。
"""
from __future__ import annotations

import io
import math
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, BinaryIO, Dict, List, Optional, Tuple, Union

import numpy as np

DICOM_EXTS = {".dcm", ".dicom", ".dic", ".diconde"}
DICOM_MAGIC_OFFSET = 128
DICOM_MAGIC = b"DICM"

TRUST_FILE_PIXEL_SIZE_ENV = "DICOM_TRUST_FILE_PIXEL_SIZE"
_TRUE_VALUES = {"1", "true", "yes", "on"}

# 合理的像素尺寸范围（mm）。超出范围视为文件写错，不参与定标。
_MIN_PIXEL_SIZE_MM = 0.001
_MAX_PIXEL_SIZE_MM = 5.0
# 行/列间距相对差超过该比例时视为非方形像素，无法用单一标量定标。
_ISOTROPY_TOLERANCE = 0.01


class DicomDecodeError(ValueError):
    """DICOM/DICONDE 文件本身无法解码（单张底片问题，不是环境问题）。"""


@dataclass
class DicomImage:
    pixels: np.ndarray
    """已应用 Modality LUT（Rescale Slope/Intercept）的像素数组，float32。"""
    invert: bool
    """MONOCHROME1：数值越大显示越亮，转显示图时需要反相。"""
    metadata: Dict[str, Any] = field(default_factory=dict)

    @property
    def file_pixel_spacing_mm(self) -> Optional[float]:
        return self.metadata.get("file_pixel_spacing_mm")


def trust_file_pixel_size() -> bool:
    """是否信任文件内的像素尺寸用于缺陷定标。默认 False。"""
    return os.environ.get(TRUST_FILE_PIXEL_SIZE_ENV, "false").strip().lower() in _TRUE_VALUES


def has_dicom_magic(header: bytes) -> bool:
    return len(header) >= DICOM_MAGIC_OFFSET + 4 and \
        header[DICOM_MAGIC_OFFSET:DICOM_MAGIC_OFFSET + 4] == DICOM_MAGIC


def is_dicom_file(path: Union[str, Path]) -> bool:
    """按扩展名或 "DICM" 标记判断是否为 DICOM/DICONDE 文件。"""
    p = Path(path)
    if p.suffix.lower() in DICOM_EXTS:
        return True
    try:
        with open(p, "rb") as f:
            return has_dicom_magic(f.read(DICOM_MAGIC_OFFSET + 4))
    except OSError:
        return False


def read_dicom(source: Union[str, Path, bytes, BinaryIO]) -> DicomImage:
    """读取 DICOM/DICONDE，返回首帧像素、反相标记与元数据。"""
    try:
        import pydicom
    except ImportError as exc:  # pragma: no cover - 推理镜像必装
        raise RuntimeError("pydicom 未安装，无法读取 DICOM/DICONDE") from exc

    if isinstance(source, (bytes, bytearray)):
        source = io.BytesIO(source)
    elif isinstance(source, Path):
        source = str(source)

    try:
        ds = pydicom.dcmread(source, force=True)
    except Exception as exc:
        raise DicomDecodeError(f"DICOM 文件解析失败: {exc}") from exc

    if "PixelData" not in ds:
        raise DicomDecodeError("DICOM 缺少 PixelData")

    _ensure_transfer_syntax(ds)
    ts_uid = ds.file_meta.TransferSyntaxUID

    try:
        arr = ds.pixel_array
    except Exception as exc:
        raise DicomDecodeError(_describe_decode_failure(ts_uid, exc)) from exc

    samples_per_pixel = int(ds.get("SamplesPerPixel", 1) or 1)
    arr = _first_frame(arr, ds, samples_per_pixel)

    if samples_per_pixel == 1:
        from pydicom.pixels import apply_modality_lut

        arr = apply_modality_lut(arr, ds)
    arr = np.asarray(arr, dtype=np.float32)

    photometric = str(ds.get("PhotometricInterpretation", "") or "").upper()
    metadata = _build_metadata(ds, ts_uid, photometric, arr)
    return DicomImage(pixels=arr, invert=photometric == "MONOCHROME1", metadata=metadata)


def to_uint16_for_display(image: DicomImage) -> Tuple[np.ndarray, float, float]:
    """把像素转成 16 位灰度，供前端审图器显示（浏览器无法解码压缩 DICOM 时由服务端代解）。

    MONOCHROME1 先反相（保持数值范围），与推理端灰度采样的极性一致。
    返回 (uint16 数组, offset, scale)：真实值 = 存储值 * scale + offset。
    整数且跨度不超过 65535 时无损（scale=1）；否则线性量化到 0..65535。
    """
    arr = image.pixels.astype(np.float64, copy=False)
    if arr.ndim == 3:  # 彩色按亮度转灰度
        arr = arr[..., :3] @ np.array([0.299, 0.587, 0.114])
    low, high = float(np.min(arr)), float(np.max(arr))
    if image.invert:
        arr = (high + low) - arr

    if high <= low:
        return np.zeros(arr.shape, dtype=np.uint16), low, 1.0

    if np.array_equal(arr, np.round(arr)) and high - low <= 65535:
        offset = 0.0 if low >= 0 and high <= 65535 else low
        return (arr - offset).astype(np.uint16), offset, 1.0

    scale = (high - low) / 65535.0
    return np.round((arr - low) / scale).astype(np.uint16), low, scale


def resolve_pixel_size_mm(metadata: Optional[Dict[str, Any]]) -> Tuple[Optional[float], Optional[str]]:
    """返回 (用于缺陷定标的像素尺寸, 来源)。开关关闭或文件无有效值时返回 (None, None)。"""
    if not trust_file_pixel_size() or not metadata:
        return None, None
    value = metadata.get("file_pixel_spacing_mm")
    if value is None:
        return None, None
    return float(value), "file"


# ──────────────────────────────────────────────────────────────────────────────
# 内部实现
# ──────────────────────────────────────────────────────────────────────────────

def _ensure_transfer_syntax(ds) -> None:
    """裸数据集（无文件元信息）没有 TransferSyntaxUID，按读取时识别到的编码补上，否则 pydicom 无法解码像素。"""
    from pydicom.dataset import FileMetaDataset
    from pydicom.uid import ExplicitVRBigEndian, ExplicitVRLittleEndian, ImplicitVRLittleEndian

    if getattr(ds, "file_meta", None) is None:
        ds.file_meta = FileMetaDataset()
    if "TransferSyntaxUID" in ds.file_meta:
        return

    is_implicit, is_little = ds.original_encoding
    if is_implicit is None:
        is_implicit, is_little = True, True
    if is_implicit:
        ds.file_meta.TransferSyntaxUID = ImplicitVRLittleEndian
    else:
        ds.file_meta.TransferSyntaxUID = ExplicitVRLittleEndian if is_little else ExplicitVRBigEndian


def _describe_decode_failure(ts_uid, exc: Exception) -> str:
    ts_name = getattr(ts_uid, "name", None) or str(ts_uid)
    if getattr(ts_uid, "is_compressed", False):
        return (
            f"DICOM 像素解码失败（压缩格式 {ts_name}）: {exc}；"
            "请确认推理镜像已安装 python-gdcm"
        )
    return f"DICOM 像素解码失败（{ts_name}）: {exc}"


def _first_frame(arr: np.ndarray, ds, samples_per_pixel: int) -> np.ndarray:
    frames = int(ds.get("NumberOfFrames", 1) or 1)
    if arr.ndim == 4:
        return arr[0]
    if arr.ndim == 3 and samples_per_pixel == 1 and frames > 1:
        return arr[0]
    return arr


def _float_list(value: Any) -> List[float]:
    if value is None:
        return []
    is_scalar = isinstance(value, (str, bytes)) or not hasattr(value, "__iter__")
    items = [value] if is_scalar else value
    out: List[float] = []
    for item in items:
        try:
            out.append(float(item))
        except (TypeError, ValueError):
            return []
    return out


def _valid_size(value: float) -> bool:
    return math.isfinite(value) and _MIN_PIXEL_SIZE_MM <= value <= _MAX_PIXEL_SIZE_MM


def _scalar_spacing(spacing: List[float]) -> Optional[float]:
    """[行间距, 列间距] → 单一像素尺寸；非方形或数值异常时返回 None。"""
    if len(spacing) == 1:
        spacing = spacing * 2
    if len(spacing) != 2:
        return None
    row, col = spacing
    if not (_valid_size(row) and _valid_size(col)):
        return None
    if abs(row - col) / max(row, col) > _ISOTROPY_TOLERANCE:
        return None
    return round((row + col) / 2.0, 6)


def _extract_pixel_spacing(ds) -> Tuple[Optional[float], Optional[str], Dict[str, List[float]]]:
    """按优先级取被检工件平面的像素尺寸。

    1. Pixel Spacing (0028,0030)：已换算到被检物平面。
    2. Imager Pixel Spacing (0018,1164) ÷ Estimated Radiographic Magnification Factor (0018,1114)：
       探测器平面间距按几何放大换算；无放大倍数时按 1。
    3. Nominal Scanned Pixel Spacing (0018,2010)：胶片数字化的扫描间距。
    """
    raw: Dict[str, List[float]] = {}
    for keyword in ("PixelSpacing", "ImagerPixelSpacing", "NominalScannedPixelSpacing"):
        values = _float_list(ds.get(keyword))
        if values:
            raw[keyword] = values

    if "PixelSpacing" in raw:
        value = _scalar_spacing(raw["PixelSpacing"])
        if value is not None:
            return value, "PixelSpacing", raw

    if "ImagerPixelSpacing" in raw:
        magnification = _float_list(ds.get("EstimatedRadiographicMagnificationFactor"))
        factor = magnification[0] if magnification and math.isfinite(magnification[0]) and magnification[0] > 0 else 1.0
        value = _scalar_spacing([v / factor for v in raw["ImagerPixelSpacing"]])
        if value is not None:
            return value, "ImagerPixelSpacing", raw

    if "NominalScannedPixelSpacing" in raw:
        value = _scalar_spacing(raw["NominalScannedPixelSpacing"])
        if value is not None:
            return value, "NominalScannedPixelSpacing", raw

    return None, None, raw


def _build_metadata(ds, ts_uid, photometric: str, arr: np.ndarray) -> Dict[str, Any]:
    spacing, spacing_tag, raw_spacing = _extract_pixel_spacing(ds)
    return {
        "transfer_syntax_uid": str(ts_uid),
        "transfer_syntax_name": getattr(ts_uid, "name", "") or "",
        "compressed": bool(getattr(ts_uid, "is_compressed", False)),
        "modality": str(ds.get("Modality", "") or ""),
        "photometric_interpretation": photometric,
        "bits_stored": int(ds.get("BitsStored", 0) or 0),
        "rows": int(arr.shape[0]),
        "columns": int(arr.shape[1]) if arr.ndim >= 2 else 0,
        "number_of_frames": int(ds.get("NumberOfFrames", 1) or 1),
        "file_pixel_spacing_mm": spacing,
        "file_pixel_spacing_tag": spacing_tag,
        "raw_pixel_spacing": raw_spacing,
    }
