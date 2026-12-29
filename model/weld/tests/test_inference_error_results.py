"""单张底片失败必须如实返回错误条目，环境问题（磁盘满等）必须让整批失败。

背景：网关会把推理服务没返回结果的底片当成失败；以前单张出错时这里只打印警告并丢弃，
既看不到原因，旧版网关还会把它补成“无缺陷”结果造成漏检。

依赖推理镜像中的 torch/ultralytics 等环境，可在推理容器内运行：
    python -m unittest tests.test_inference_error_results
"""
from __future__ import annotations

import errno
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import run_inference_pipeline as rip  # noqa: E402


def _make_runner(process_image):
    """绕过模型加载，只保留 run() 用到的属性。"""
    runner = rip.InferencePipelineRunner.__new__(rip.InferencePipelineRunner)
    runner.mode = "det"
    runner.output_dir = None
    runner.iqi_inferencer = None
    runner._process_image = process_image
    return runner


class PrepareImageInputsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_corrupt_image_becomes_error_entry_and_others_continue(self):
        good = self.root / "good.png"
        cv2.imwrite(str(good), np.zeros((8, 8), dtype=np.uint8))
        bad = self.root / "bad.png"
        bad.write_bytes(b"not an image")

        prepared, failures = rip.prepare_image_inputs([good, bad], self.root / "prepared", "det")

        self.assertEqual([p.original_path for p in prepared], [good])
        self.assertEqual(len(failures), 1)
        self.assertEqual(failures[0]["image_path"], str(bad))
        self.assertIn("无法读取图像", failures[0]["error"])

    def test_iter_image_inputs_prepares_only_what_is_consumed(self):
        paths = [self.root / f"{i}.png" for i in range(3)]
        with mock.patch.object(rip, "_prepare_image_input", side_effect=lambda path, _root: path) as prepare:
            inputs = rip.iter_image_inputs(paths, self.root / "prepared", [])
            self.assertEqual(next(inputs), paths[0])
            self.assertEqual(prepare.call_count, 1)
            self.assertEqual(list(inputs), paths[1:])

    def test_write_failure_aborts_whole_batch(self):
        img = self.root / "a.png"
        cv2.imwrite(str(img), np.zeros((8, 8), dtype=np.uint8))
        with mock.patch.object(rip, "_prepare_image_input",
                               side_effect=rip.PreparedInputWriteError("写入预处理 8bit 图像失败（磁盘空间可能不足）")):
            with self.assertRaises(rip.PreparedInputWriteError):
                rip.prepare_image_inputs([img], self.root / "prepared")

    def test_disk_full_oserror_aborts_whole_batch(self):
        img = self.root / "a.png"
        img.write_bytes(b"x")
        with mock.patch.object(rip, "_prepare_image_input",
                               side_effect=OSError(errno.ENOSPC, "No space left on device")):
            with self.assertRaises(OSError):
                rip.prepare_image_inputs([img], self.root / "prepared")


def _write_dicom(path: Path, pixels: np.ndarray, **extra) -> Path:
    from pydicom.dataset import Dataset, FileMetaDataset
    from pydicom.uid import DigitalXRayImageStorageForPresentation, ExplicitVRLittleEndian, generate_uid

    ds = Dataset()
    ds.file_meta = FileMetaDataset()
    ds.file_meta.TransferSyntaxUID = ExplicitVRLittleEndian
    ds.file_meta.MediaStorageSOPClassUID = DigitalXRayImageStorageForPresentation
    ds.file_meta.MediaStorageSOPInstanceUID = generate_uid()
    ds.SOPClassUID = DigitalXRayImageStorageForPresentation
    ds.SOPInstanceUID = ds.file_meta.MediaStorageSOPInstanceUID
    ds.Modality = "DX"
    ds.Rows, ds.Columns = pixels.shape
    ds.SamplesPerPixel = 1
    ds.PhotometricInterpretation = "MONOCHROME2"
    ds.BitsAllocated = ds.BitsStored = 16
    ds.HighBit = 15
    ds.PixelRepresentation = 0
    ds.PixelData = pixels.astype(np.uint16).tobytes()
    for keyword, value in extra.items():
        setattr(ds, keyword, value)
    ds.save_as(path, enforce_file_format=True)
    return path


class PrepareDicomInputTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_diconde_converted_to_8bit_with_metadata(self):
        pixels = np.arange(64 * 48, dtype=np.uint16).reshape(64, 48) * 20
        src = _write_dicom(self.root / "weld.diconde", pixels, PixelSpacing=[0.05, 0.05])

        prepared, failures = rip.prepare_image_inputs([src], self.root / "prepared", "det")

        self.assertEqual(failures, [])
        self.assertTrue(prepared[0].converted_to_8bit)
        self.assertAlmostEqual(prepared[0].dicom_metadata["file_pixel_spacing_mm"], 0.05)
        out = cv2.imread(str(prepared[0].processing_path), cv2.IMREAD_UNCHANGED)
        self.assertEqual(out.dtype, np.uint8)
        self.assertEqual(out.shape, pixels.shape)

    def test_extensionless_dicom_detected_by_magic(self):
        src = _write_dicom(self.root / "a.dcm", np.full((8, 8), 1000, dtype=np.uint16))
        renamed = src.rename(self.root / "IMG0001")

        prepared, failures = rip.prepare_image_inputs([renamed], self.root / "prepared", "det")

        self.assertEqual(failures, [])
        self.assertTrue(prepared[0].converted_to_8bit)
        self.assertIsNotNone(prepared[0].dicom_metadata)

    def test_collect_images_accepts_extensionless_dicom(self):
        dicom = _write_dicom(self.root / "a.dcm", np.full((8, 8), 1000, dtype=np.uint16)).rename(self.root / "IMG0001")
        vendor = _write_dicom(self.root / "b.dcm", np.full((8, 8), 1000, dtype=np.uint16)).rename(self.root / "scan.xrd")
        png = self.root / "c.png"
        cv2.imwrite(str(png), np.zeros((8, 8), dtype=np.uint8))
        notes = self.root / "notes.txt"
        notes.write_text("not an image")
        file_list = self.root / "list.txt"
        file_list.write_text("\n".join(str(p) for p in (dicom, vendor, png, notes)))

        from_list = rip.collect_images(None, file_list, None)
        from_dir = rip.collect_images(self.root, None, None)

        self.assertEqual(set(from_list), {dicom, vendor, png})
        self.assertEqual(set(from_dir), {dicom, vendor, png})

    def test_png_has_no_dicom_metadata(self):
        img = self.root / "a.png"
        cv2.imwrite(str(img), np.zeros((8, 8), dtype=np.uint8))
        prepared, _ = rip.prepare_image_inputs([img], self.root / "prepared", "det")
        self.assertIsNone(prepared[0].dicom_metadata)


class RunnerPixelSizeTest(unittest.TestCase):
    """文件内像素尺寸仅在 DICOM_TRUST_FILE_PIXEL_SIZE 开启时参与缺陷定标，默认关闭。"""

    def _run(self, env, metadata):
        process = mock.Mock(return_value=([], [], None, 8, 8, {"label": 0}, None))
        runner = _make_runner(process)
        image_input = rip.PreparedImageInput(
            original_path=Path("/app/data/files/p/a.dcm"),
            processing_path=Path("/app/data/files/p/a.png"),
            converted_to_8bit=True,
            dicom_metadata=metadata,
        )
        with mock.patch.dict(os.environ), \
                mock.patch.object(rip, "apply_standard_defect_sizing") as sizing:
            os.environ.pop("DICOM_TRUST_FILE_PIXEL_SIZE", None)
            os.environ.update(env)
            result = runner.run([image_input])[0]
        return result, sizing.call_args.args

    def test_default_off_reports_file_value_but_does_not_calibrate(self):
        result, args = self._run({}, {"file_pixel_spacing_mm": 0.05})

        self.assertEqual(args[1], None)
        self.assertEqual(result["file_pixel_spacing_mm"], 0.05)
        self.assertIsNone(result["pixel_size_mm"])
        self.assertIsNone(result["pixel_size_source"])

    def test_on_calibrates_with_file_value(self):
        result, args = self._run({"DICOM_TRUST_FILE_PIXEL_SIZE": "true"}, {"file_pixel_spacing_mm": 0.05})

        self.assertEqual(args[1], 0.05)
        self.assertEqual(result["pixel_size_mm"], 0.05)
        self.assertEqual(result["pixel_size_source"], "file")

    def test_non_dicom_fields_are_null(self):
        result, args = self._run({"DICOM_TRUST_FILE_PIXEL_SIZE": "true"}, None)

        self.assertIsNone(args[1])
        self.assertIsNone(result["file_pixel_spacing_mm"])
        self.assertIsNone(result["pixel_size_mm"])


class RunnerErrorEntryTest(unittest.TestCase):
    def _inputs(self, *names):
        return [rip.PreparedImageInput(original_path=Path(f"/app/data/files/p/{n}"),
                                       processing_path=Path(f"/app/data/files/p/{n}"),
                                       converted_to_8bit=False) for n in names]

    def test_per_image_exception_is_reported_not_dropped(self):
        runner = _make_runner(mock.Mock(side_effect=ValueError("解码失败")))

        results = runner.run(self._inputs("a.dcm"))

        self.assertEqual(len(results), 1)
        self.assertEqual(results[0]["image_path"], "/app/data/files/p/a.dcm")
        self.assertEqual(results[0]["error"], "ValueError: 解码失败")

    def test_disk_full_during_inference_aborts(self):
        runner = _make_runner(mock.Mock(side_effect=OSError(errno.ENOSPC, "No space left on device")))

        with self.assertRaises(OSError):
            runner.run(self._inputs("a.dcm", "b.dcm"))

    def test_environment_error_classification(self):
        self.assertTrue(rip._is_environment_error(OSError(errno.ENOSPC, "full")))
        self.assertTrue(rip._is_environment_error(MemoryError()))
        self.assertTrue(rip._is_environment_error(rip.PreparedInputWriteError("x")))
        self.assertFalse(rip._is_environment_error(OSError(errno.ENOENT, "missing")))
        self.assertFalse(rip._is_environment_error(ValueError("bad image")))


if __name__ == "__main__":
    unittest.main()
