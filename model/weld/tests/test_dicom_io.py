"""DICOM / DICONDE 统一读取测试。

暂无现场 DICONDE 样本，这里用 pydicom 生成未压缩文件，再用 gdcm 转码成设备常见的压缩传输语法，
覆盖：压缩解码一致性、MONOCHROME1、Rescale、多帧、无扩展名、无文件元信息、像素间距提取与定标开关。

只依赖 numpy / pydicom / python-gdcm，可在宿主机直接运行：
    python -m unittest tests.test_dicom_io
"""
from __future__ import annotations

import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.uid import (
    DigitalXRayImageStorageForPresentation,
    ExplicitVRLittleEndian,
    ImplicitVRLittleEndian,
    generate_uid,
)

WELD_ROOT = Path(__file__).resolve().parents[1]


def _load_dicom_io():
    # 按文件路径加载，避免 utils/__init__ 连带导入 sklearn 等重依赖
    spec = importlib.util.spec_from_file_location("utils_dicom_io", WELD_ROOT / "utils" / "dicom_io.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module  # dataclass 解析注解时需要模块已登记
    spec.loader.exec_module(module)
    return module


dicom_io = _load_dicom_io()

try:
    import gdcm  # noqa: F401

    HAS_GDCM = True
except ImportError:  # pragma: no cover
    HAS_GDCM = False


def _sample_pixels(rows: int = 64, cols: int = 96, max_value: int = 65000) -> np.ndarray:
    rng = np.random.default_rng(42)
    gradient = np.linspace(0, max_value * 0.8, cols, dtype=np.float64)[None, :].repeat(rows, axis=0)
    noise = rng.integers(0, int(max_value * 0.2), size=(rows, cols))
    return np.clip(gradient + noise, 0, max_value).astype(np.uint16)


def _make_dataset(pixels: np.ndarray, *, photometric: str = "MONOCHROME2", bits_stored: int = 16,
                  signed: bool = False, frames: int = 1, **extra) -> Dataset:
    ds = Dataset()
    ds.file_meta = FileMetaDataset()
    ds.file_meta.TransferSyntaxUID = ExplicitVRLittleEndian
    ds.file_meta.MediaStorageSOPClassUID = DigitalXRayImageStorageForPresentation
    ds.file_meta.MediaStorageSOPInstanceUID = generate_uid()
    ds.SOPClassUID = DigitalXRayImageStorageForPresentation
    ds.SOPInstanceUID = ds.file_meta.MediaStorageSOPInstanceUID
    ds.Modality = "DX"
    rows, cols = pixels.shape[-2:]
    ds.Rows, ds.Columns = rows, cols
    if frames > 1:
        ds.NumberOfFrames = frames
    ds.SamplesPerPixel = 1
    ds.PhotometricInterpretation = photometric
    ds.BitsAllocated = 16
    ds.BitsStored = bits_stored
    ds.HighBit = bits_stored - 1
    ds.PixelRepresentation = 1 if signed else 0
    ds.PixelData = pixels.tobytes()
    for keyword, value in extra.items():
        setattr(ds, keyword, value)
    return ds


def _save(ds: Dataset, path: Path) -> Path:
    ds.save_as(path, enforce_file_format=True)
    return path


def _gdcm_transcode(src: Path, dst: Path, transfer_syntax) -> Path:
    reader = gdcm.ImageReader()
    reader.SetFileName(str(src))
    if not reader.Read():
        raise RuntimeError(f"gdcm 读取失败: {src}")
    change = gdcm.ImageChangeTransferSyntax()
    change.SetTransferSyntax(gdcm.TransferSyntax(transfer_syntax))
    change.SetInput(reader.GetImage())
    if not change.Change():
        raise RuntimeError(f"gdcm 转码失败: {transfer_syntax}")
    writer = gdcm.ImageWriter()
    writer.SetFileName(str(dst))
    writer.SetFile(reader.GetFile())
    writer.SetImage(change.GetOutput())
    if not writer.Write():
        raise RuntimeError(f"gdcm 写入失败: {dst}")
    return dst


class _TmpDirTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()


class UncompressedReadTest(_TmpDirTest):
    def test_monochrome2_pixels_roundtrip(self):
        pixels = _sample_pixels()
        path = _save(_make_dataset(pixels), self.root / "a.dcm")

        image = dicom_io.read_dicom(path)

        np.testing.assert_array_equal(image.pixels, pixels.astype(np.float32))
        self.assertEqual(image.pixels.dtype, np.float32)
        self.assertFalse(image.invert)
        self.assertFalse(image.metadata["compressed"])
        self.assertEqual(image.metadata["bits_stored"], 16)
        self.assertEqual((image.metadata["rows"], image.metadata["columns"]), pixels.shape)

    def test_monochrome1_sets_invert(self):
        path = _save(_make_dataset(_sample_pixels(), photometric="MONOCHROME1"), self.root / "m1.dcm")
        self.assertTrue(dicom_io.read_dicom(path).invert)

    def test_rescale_slope_intercept_applied(self):
        pixels = _sample_pixels(max_value=4000)
        ds = _make_dataset(pixels, bits_stored=12, RescaleSlope="0.5", RescaleIntercept="-100")
        path = _save(ds, self.root / "rescale.dcm")

        image = dicom_io.read_dicom(path)

        np.testing.assert_allclose(image.pixels, pixels.astype(np.float32) * 0.5 - 100)

    def test_multiframe_returns_first_frame(self):
        frame0 = _sample_pixels(16, 24)
        frame1 = np.full_like(frame0, 7)
        ds = _make_dataset(np.stack([frame0, frame1]), frames=2)
        path = _save(ds, self.root / "multi.dcm")

        image = dicom_io.read_dicom(path)

        np.testing.assert_array_equal(image.pixels, frame0.astype(np.float32))
        self.assertEqual(image.metadata["number_of_frames"], 2)

    def test_read_from_bytes(self):
        pixels = _sample_pixels()
        path = _save(_make_dataset(pixels), self.root / "b.dcm")
        image = dicom_io.read_dicom(path.read_bytes())
        np.testing.assert_array_equal(image.pixels, pixels.astype(np.float32))

    def test_bare_dataset_without_file_meta_is_decoded(self):
        """部分设备导出无前导区、无文件元信息的裸数据集，缺 TransferSyntaxUID 时需按编码推断。"""
        pixels = _sample_pixels()
        ds = _make_dataset(pixels)
        del ds.file_meta
        path = self.root / "bare.dcm"
        ds.save_as(path, implicit_vr=True, little_endian=True, enforce_file_format=False)
        self.assertNotEqual(path.read_bytes()[128:132], b"DICM")

        image = dicom_io.read_dicom(path)

        np.testing.assert_array_equal(image.pixels, pixels.astype(np.float32))
        self.assertEqual(image.metadata["transfer_syntax_uid"], ImplicitVRLittleEndian)

    def test_missing_pixel_data_raises_decode_error(self):
        ds = _make_dataset(_sample_pixels())
        del ds.PixelData
        path = _save(ds, self.root / "nopix.dcm")
        with self.assertRaisesRegex(dicom_io.DicomDecodeError, "PixelData"):
            dicom_io.read_dicom(path)

    def test_garbage_raises_decode_error(self):
        path = self.root / "junk.dcm"
        path.write_bytes(b"\x00" * 10)
        with self.assertRaises(dicom_io.DicomDecodeError):
            dicom_io.read_dicom(path)

    def test_decode_error_is_value_error(self):
        """缩略图接口把 ValueError 映射为 400，单张解码失败不能变成 500。"""
        self.assertTrue(issubclass(dicom_io.DicomDecodeError, ValueError))


@unittest.skipUnless(HAS_GDCM, "需要 python-gdcm")
class CompressedReadTest(_TmpDirTest):
    """DICONDE 设备常见的无损压缩：解码结果必须与原始像素逐点一致。"""

    def _assert_lossless(self, transfer_syntax, expected_uid: str):
        pixels = _sample_pixels()
        src = _save(_make_dataset(pixels, PixelSpacing=[0.05, 0.05]), self.root / "src.dcm")
        dst = _gdcm_transcode(src, self.root / "compressed.dcm", transfer_syntax)

        image = dicom_io.read_dicom(dst)

        self.assertEqual(image.metadata["transfer_syntax_uid"], expected_uid)
        self.assertTrue(image.metadata["compressed"])
        np.testing.assert_array_equal(image.pixels, pixels.astype(np.float32))
        self.assertAlmostEqual(image.metadata["file_pixel_spacing_mm"], 0.05)

    def test_jpeg_lossless_sv1(self):
        self._assert_lossless(gdcm.TransferSyntax.JPEGLosslessProcess14_1, "1.2.840.10008.1.2.4.70")

    def test_jpeg_ls_lossless(self):
        self._assert_lossless(gdcm.TransferSyntax.JPEGLSLossless, "1.2.840.10008.1.2.4.80")

    def test_jpeg2000_lossless(self):
        self._assert_lossless(gdcm.TransferSyntax.JPEG2000Lossless, "1.2.840.10008.1.2.4.90")

    def test_rle_lossless(self):
        self._assert_lossless(gdcm.TransferSyntax.RLELossless, "1.2.840.10008.1.2.5")


class CompressedDecodeFailureTest(_TmpDirTest):
    def test_missing_codec_message_points_to_gdcm(self):
        path = _save(_make_dataset(_sample_pixels()), self.root / "a.dcm")
        from pydicom.uid import JPEG2000Lossless

        def fake_ensure(ds):
            ds.file_meta.TransferSyntaxUID = JPEG2000Lossless

        with mock.patch.object(dicom_io, "_ensure_transfer_syntax", side_effect=fake_ensure), \
                mock.patch.object(Dataset, "pixel_array", new_callable=mock.PropertyMock,
                                  side_effect=RuntimeError("no plugin")):
            with self.assertRaisesRegex(dicom_io.DicomDecodeError, "python-gdcm"):
                dicom_io.read_dicom(path)


class DicomDetectionTest(_TmpDirTest):
    def test_extensionless_file_detected_by_magic(self):
        path = _save(_make_dataset(_sample_pixels()), self.root / "a.dcm")
        renamed = path.rename(self.root / "IMG0001")
        self.assertTrue(dicom_io.is_dicom_file(renamed))

    def test_vendor_extension_detected_by_magic(self):
        path = _save(_make_dataset(_sample_pixels()), self.root / "a.dcm")
        renamed = path.rename(self.root / "scan.xrd")
        self.assertTrue(dicom_io.is_dicom_file(renamed))

    def test_known_extensions(self):
        for ext in (".dcm", ".DICOM", ".dic", ".diconde"):
            self.assertTrue(dicom_io.is_dicom_file(self.root / f"missing{ext}"), ext)

    def test_non_dicom_rejected(self):
        png = self.root / "a.png"
        png.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 200)
        self.assertFalse(dicom_io.is_dicom_file(png))
        self.assertFalse(dicom_io.is_dicom_file(self.root / "not-exist"))


class PixelSpacingTest(_TmpDirTest):
    def _spacing(self, **tags):
        path = _save(_make_dataset(_sample_pixels(8, 8), **tags), self.root / "s.dcm")
        return dicom_io.read_dicom(path).metadata

    def test_pixel_spacing_has_priority(self):
        meta = self._spacing(PixelSpacing=[0.042, 0.042], ImagerPixelSpacing=[0.1, 0.1])
        self.assertAlmostEqual(meta["file_pixel_spacing_mm"], 0.042)
        self.assertEqual(meta["file_pixel_spacing_tag"], "PixelSpacing")

    def test_imager_spacing_divided_by_magnification(self):
        meta = self._spacing(ImagerPixelSpacing=[0.1, 0.1], EstimatedRadiographicMagnificationFactor="1.25")
        self.assertAlmostEqual(meta["file_pixel_spacing_mm"], 0.08)
        self.assertEqual(meta["file_pixel_spacing_tag"], "ImagerPixelSpacing")

    def test_imager_spacing_without_magnification(self):
        meta = self._spacing(ImagerPixelSpacing=[0.1, 0.1])
        self.assertAlmostEqual(meta["file_pixel_spacing_mm"], 0.1)

    def test_nominal_scanned_spacing_for_digitized_film(self):
        meta = self._spacing(NominalScannedPixelSpacing=[0.05, 0.05])
        self.assertAlmostEqual(meta["file_pixel_spacing_mm"], 0.05)
        self.assertEqual(meta["file_pixel_spacing_tag"], "NominalScannedPixelSpacing")

    def test_anisotropic_spacing_rejected(self):
        meta = self._spacing(PixelSpacing=[0.05, 0.1])
        self.assertIsNone(meta["file_pixel_spacing_mm"])
        self.assertEqual(meta["raw_pixel_spacing"]["PixelSpacing"], [0.05, 0.1])

    def test_out_of_range_spacing_rejected(self):
        self.assertIsNone(self._spacing(PixelSpacing=[0, 0])["file_pixel_spacing_mm"])
        self.assertIsNone(self._spacing(PixelSpacing=[50, 50])["file_pixel_spacing_mm"])

    def test_invalid_pixel_spacing_falls_back_to_imager(self):
        meta = self._spacing(PixelSpacing=[0, 0], ImagerPixelSpacing=[0.1, 0.1])
        self.assertAlmostEqual(meta["file_pixel_spacing_mm"], 0.1)

    def test_no_spacing(self):
        meta = self._spacing()
        self.assertIsNone(meta["file_pixel_spacing_mm"])
        self.assertIsNone(meta["file_pixel_spacing_tag"])


class DisplayUint16Test(unittest.TestCase):
    """服务端代解给审图器的 16 位图：真实值 = 存储值 * scale + offset，必须能还原。"""

    def _image(self, pixels, invert=False):
        return dicom_io.DicomImage(pixels=np.asarray(pixels, dtype=np.float32), invert=invert)

    def test_unsigned_16bit_is_lossless_without_offset(self):
        pixels = _sample_pixels()
        out, offset, scale = dicom_io.to_uint16_for_display(self._image(pixels))
        self.assertEqual((offset, scale), (0.0, 1.0))
        np.testing.assert_array_equal(out, pixels)

    def test_signed_values_shifted_by_offset(self):
        pixels = np.array([[-1000, 0], [500, 3000]])
        out, offset, scale = dicom_io.to_uint16_for_display(self._image(pixels))
        self.assertEqual((offset, scale), (-1000.0, 1.0))
        np.testing.assert_array_equal(out * scale + offset, pixels)

    def test_monochrome1_inverted_within_value_range(self):
        pixels = np.array([[100, 200], [300, 400]])
        out, offset, scale = dicom_io.to_uint16_for_display(self._image(pixels, invert=True))
        np.testing.assert_array_equal(out * scale + offset, [[400, 300], [200, 100]])

    def test_fractional_values_quantized(self):
        pixels = np.array([[0.0, 0.25], [0.5, 1.0]]) * 10 - 3.3
        out, offset, scale = dicom_io.to_uint16_for_display(self._image(pixels))
        self.assertEqual(out.dtype, np.uint16)
        self.assertEqual((int(out.min()), int(out.max())), (0, 65535))
        np.testing.assert_allclose(out * scale + offset, pixels, atol=scale)

    def test_constant_image(self):
        out, offset, scale = dicom_io.to_uint16_for_display(self._image(np.full((2, 2), 7)))
        np.testing.assert_array_equal(out * scale + offset, np.full((2, 2), 7))


class TrustFlagTest(unittest.TestCase):
    META = {"file_pixel_spacing_mm": 0.05}

    def test_default_off(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertFalse(dicom_io.trust_file_pixel_size())
            self.assertEqual(dicom_io.resolve_pixel_size_mm(self.META), (None, None))

    def test_explicit_false(self):
        with mock.patch.dict(os.environ, {dicom_io.TRUST_FILE_PIXEL_SIZE_ENV: "false"}):
            self.assertEqual(dicom_io.resolve_pixel_size_mm(self.META), (None, None))

    def test_on_uses_file_value(self):
        for value in ("true", "1", "YES", " on "):
            with mock.patch.dict(os.environ, {dicom_io.TRUST_FILE_PIXEL_SIZE_ENV: value}):
                self.assertEqual(dicom_io.resolve_pixel_size_mm(self.META), (0.05, "file"), value)

    def test_on_without_file_value(self):
        with mock.patch.dict(os.environ, {dicom_io.TRUST_FILE_PIXEL_SIZE_ENV: "true"}):
            self.assertEqual(dicom_io.resolve_pixel_size_mm({"file_pixel_spacing_mm": None}), (None, None))
            self.assertEqual(dicom_io.resolve_pixel_size_mm(None), (None, None))


if __name__ == "__main__":
    unittest.main()
