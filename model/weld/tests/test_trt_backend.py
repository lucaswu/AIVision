"""YOLO engine 输入尺寸选择、构建落盘与加载校验的单元测试（不依赖 GPU/真实权重/ultralytics）。

运行：cd model/weld && python3 -m unittest tests.test_trt_backend
"""

from __future__ import annotations

import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

_PATH = Path(__file__).resolve().parents[1] / "utils" / "trt_backend.py"
_SPEC = importlib.util.spec_from_file_location("trt_backend_under_test", _PATH)
trt_backend = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(trt_backend)


class YoloImgszTest(unittest.TestCase):
    def _load(self, torch_load, **kwargs):
        """加载一个假权重，返回 (查缓存用的尺寸, 后台构建用的尺寸)。"""
        with tempfile.TemporaryDirectory() as tmp:
            weight = Path(tmp) / "m.pt"
            weight.write_bytes(b"x")
            modules = {
                "torch": SimpleNamespace(load=torch_load),
                "ultralytics": SimpleNamespace(YOLO=mock.Mock()),
            }
            with mock.patch.dict(sys.modules, modules), \
                    mock.patch.dict("os.environ", {"INFERENCE_USE_TENSORRT": "true"}), \
                    mock.patch.object(trt_backend, "_lookup_yolo_engine_cache", return_value=None) as lookup, \
                    mock.patch.object(trt_backend, "_build_yolo_engine_now", return_value=None) as build, \
                    mock.patch.object(trt_backend, "_submit_background", side_effect=lambda fn: fn()):
                trt_backend.load_yolo_model(str(weight), **kwargs)
        return lookup.call_args.args[1], build.call_args.args[1]

    def test_defaults_to_training_size(self):
        load = mock.Mock(return_value={"train_args": {"imgsz": 1536}})
        self.assertEqual(self._load(load), (1536, 1536))

    def test_explicit_size_wins(self):
        load = mock.Mock(return_value={"train_args": {"imgsz": 1024}})
        self.assertEqual(self._load(load, imgsz=640), (640, 640))
        load.assert_not_called()

    def test_falls_back_when_size_is_unavailable(self):
        for load in (
            mock.Mock(side_effect=RuntimeError("bad file")),
            mock.Mock(return_value={}),
            mock.Mock(return_value={"train_args": {"imgsz": None}}),
        ):
            self.assertEqual(self._load(load), (640, 640))


class YoloEngineFileTest(unittest.TestCase):
    """engine 文件的构建落盘与加载校验。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.yolo = mock.Mock()
        for patcher in (
            mock.patch.dict(sys.modules, {
                "ultralytics": SimpleNamespace(YOLO=self.yolo),
                "tensorrt": SimpleNamespace(),
                "numpy": mock.MagicMock(),
            }),
            mock.patch.dict("os.environ", {"TRT_ENGINE_CACHE_DIR": str(self.root / "cache")}),
            mock.patch.object(trt_backend, "_ensure_cudart_loadable"),
            mock.patch.object(trt_backend, "_gpu_tag", return_value="gpu"),
            mock.patch.object(trt_backend, "_trt_version_tag", return_value="1"),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def _weight(self, version, content, mtime):
        path = self.root / version / "m.pt"
        path.parent.mkdir()
        path.write_bytes(content)
        os.utime(path, (mtime, mtime))
        return path

    def _fake_export(self, staged):
        """导出产物的内容等于被导出的权重，用来核对到底导出了哪个版本。"""
        def export(**kwargs):
            self.assertTrue(kwargs["dynamic"], "固定尺寸 engine 的补边方式与 PyTorch 不一致")
            out = Path(staged).with_suffix(".engine")
            out.write_bytes(Path(staged).read_bytes())
            return str(out)

        return SimpleNamespace(task="pose", export=export)

    def test_rollback_to_older_weight_exports_that_weight(self):
        self.yolo.side_effect = self._fake_export
        newer = self._weight("v2", b"new!", 2_000_000)
        older = self._weight("v1", b"old", 1_000_000)
        self.assertEqual(Path(trt_backend._build_yolo_engine_now(newer, 640, True)).read_bytes(), b"new!")
        self.assertEqual(Path(trt_backend._build_yolo_engine_now(older, 640, True)).read_bytes(), b"old")

    def test_interrupted_write_is_not_treated_as_cached(self):
        self.yolo.side_effect = self._fake_export
        weight = self._weight("v1", b"w", 1_000_000)
        with mock.patch.object(trt_backend.os, "replace", side_effect=OSError("killed")):
            self.assertIsNone(trt_backend._build_yolo_engine_now(weight, 640, True))
        self.assertIsNone(trt_backend._lookup_yolo_engine_cache(weight, 640, True))
        built = Path(trt_backend._build_yolo_engine_now(weight, 640, True))
        self.assertEqual(built.with_suffix(".task.txt").read_text(), "pose")

    def test_unusable_cached_engine_is_rebuilt(self):
        weight = self._weight("v1", b"good", 1_000_000)
        cached = trt_backend._yolo_engine_cache_path(weight, 640, True)
        cached.write_bytes(b"broken")
        cached.with_suffix(".task.txt").write_text("pose")

        def yolo(path, task=None):
            if task is None:
                return self._fake_export(path)
            broken = Path(path).read_bytes() == b"broken"
            predict = mock.Mock(side_effect=RuntimeError("deserialize failed") if broken else None)
            return SimpleNamespace(overrides={}, predict=predict, backend="engine")

        self.yolo.side_effect = yolo
        with mock.patch.object(trt_backend, "_submit_background", side_effect=lambda fn: fn()), \
                mock.patch.dict("os.environ", {"INFERENCE_USE_TENSORRT": "true"}):
            model = trt_backend.load_yolo_model(str(weight), imgsz=640)
        self.assertEqual(cached.read_bytes(), b"good")
        self.assertEqual(model.backend, "engine")

    def _engine(self, task="pose"):
        engine = self.root / "m.engine"
        engine.write_bytes(b"x")
        if task:
            engine.with_suffix(".task.txt").write_text(task)
        return engine

    def test_broken_engine_is_rejected_at_load_time(self):
        self.yolo.return_value.overrides = {}
        self.yolo.return_value.predict.side_effect = RuntimeError("deserialize failed")
        self.assertIsNone(trt_backend._load_yolo_engine_file(self._engine(), Path("m.pt"), 1536))

    def test_engine_without_task_record_is_rejected(self):
        self.assertIsNone(trt_backend._load_yolo_engine_file(self._engine(task=None), Path("m.pt"), 1536))
        self.yolo.assert_not_called()

    def test_good_engine_uses_recorded_task(self):
        self.yolo.return_value.overrides = {}
        engine = self._engine()
        self.assertIs(trt_backend._load_yolo_engine_file(engine, Path("m.pt"), 1536), self.yolo.return_value)
        self.yolo.assert_called_once_with(str(engine), task="pose")
        self.assertEqual(self.yolo.return_value.overrides["imgsz"], 1536)


if __name__ == "__main__":
    unittest.main()
