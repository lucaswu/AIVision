"""模型空跑预热与惰性预处理的单元测试（不依赖 GPU/真实权重）。

运行：cd model/weld && python3 -m unittest tests.test_runtime_warmup
"""

from __future__ import annotations

import importlib.util
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

_PATH = Path(__file__).resolve().parents[1] / "utils" / "runtime_warmup.py"
_SPEC = importlib.util.spec_from_file_location("runtime_warmup_under_test", _PATH)
runtime_warmup = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(runtime_warmup)


def _bundle():
    iqi = mock.Mock()
    return {
        "corrector": mock.Mock(),
        "locator": mock.Mock(),
        "detector": mock.Mock(),
        "roi_detector": mock.Mock(),
        "runner": SimpleNamespace(primary_model=mock.Mock()),
        "iqi_inferencer": iqi,
    }


class WarmUpBundleTest(unittest.TestCase):
    def test_every_model_is_run_once(self):
        bundle = _bundle()
        runtime_warmup.warm_up_bundle(bundle)
        iqi = bundle["iqi_inferencer"]
        for call in (
            bundle["corrector"].correct_image,
            bundle["locator"].predict,
            bundle["detector"].predict,
            bundle["roi_detector"].detect_boxes,
            bundle["runner"].primary_model.predict_patch,
            iqi.ocr_text_corrector.correct_image,
            iqi.ocr_backend.detect,
            iqi.ocr_backend.recognize,
            iqi.fclip_inferencer.infer,
            iqi.infer_image_path,
        ):
            call.assert_called_once()

    def test_one_failure_does_not_stop_the_rest(self):
        bundle = _bundle()
        bundle["corrector"].correct_image.side_effect = RuntimeError("boom")
        timings = runtime_warmup.warm_up_bundle(bundle)
        self.assertNotIn("方向矫正", timings)
        bundle["iqi_inferencer"].infer_image_path.assert_called_once()

    def test_disabled_models_are_skipped(self):
        bundle = {"runner": SimpleNamespace(primary_model=object())}
        self.assertEqual(runtime_warmup.warm_up_bundle(bundle), {})


if __name__ == "__main__":
    unittest.main()
