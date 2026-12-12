"""单张底片失败必须如实返回错误条目，环境问题（磁盘满等）必须让整批失败。

背景：网关会把推理服务没返回结果的底片当成失败；以前单张出错时这里只打印警告并丢弃，
既看不到原因，旧版网关还会把它补成“无缺陷”结果造成漏检。

依赖推理镜像中的 torch/ultralytics 等环境，可在推理容器内运行：
    python -m unittest tests.test_inference_error_results
"""
from __future__ import annotations

import errno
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
