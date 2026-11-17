"""入口：python -m desktop.app 或 PyInstaller 打包后的 AIVision.exe"""

from __future__ import annotations

import multiprocessing
import os
import sys
from pathlib import Path


def _setup_runtime_env() -> Path:
    """配置路径、Windows DLL 搜索目录、Qt 插件目录与离线运行保护。"""
    if getattr(sys, "frozen", False):
        exe_dir = Path(sys.executable).resolve().parent
        internal_dir = Path(getattr(sys, "_MEIPASS", exe_dir / "_internal")).resolve()
        base_dir = internal_dir if (internal_dir / "run_inference_pipeline.py").exists() else exe_dir
    else:
        exe_dir = Path(__file__).resolve().parents[1]
        internal_dir = exe_dir
        base_dir = exe_dir

    iqi_dir = exe_dir / "IQIDDET" if (exe_dir / "IQIDDET").exists() else base_dir / "IQIDDET"
    iqi_src = iqi_dir / "src"

    for p in (str(base_dir), str(iqi_dir), str(iqi_src), str(exe_dir)):
        if p and os.path.exists(p) and p not in sys.path:
            sys.path.insert(0, p)

    if getattr(sys, "frozen", False):
        qt6_bin = internal_dir / "PyQt6" / "Qt6" / "bin"
        qt6_plugins = internal_dir / "PyQt6" / "Qt6" / "plugins"
        torch_lib = internal_dir / "torch" / "lib"

        if hasattr(os, "add_dll_directory"):
            for dll_dir in (internal_dir, qt6_bin, torch_lib):
                if dll_dir.exists():
                    try:
                        os.add_dll_directory(str(dll_dir))
                    except Exception:
                        pass

        extra_paths = [str(d) for d in (qt6_bin, torch_lib, internal_dir) if d.exists()]
        if extra_paths:
            curr_path = os.environ.get("PATH", "")
            new_path = ";".join(extra_paths) + (";" + curr_path if curr_path else "")
            if len(new_path) < 32000:
                os.environ["PATH"] = new_path

        if qt6_plugins.exists():
            os.environ["QT_PLUGIN_PATH"] = str(qt6_plugins)

    # 离线运行保护：目标机器可能无外网，禁用自动下载与版本检查
    os.environ.setdefault("YOLO_AUTOINSTALL", "False")
    os.environ.setdefault("YOLO_VERBOSE", "False")
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
    os.environ.setdefault("INFERENCE_USE_TENSORRT", "false")
    os.environ.setdefault("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK", "True")

    return exe_dir


def _setup_stdio() -> None:
    """Windows GUI (console=False) 下确保标准流有效且为 UTF-8，避免 print/日志重定向崩溃或乱码。"""
    for name in ("stdin", "stdout", "stderr"):
        stream = getattr(sys, name, None)
        if stream is None:
            try:
                fallback = open(
                    os.devnull,
                    "r" if name == "stdin" else "w",
                    encoding="utf-8",
                )
                setattr(sys, name, fallback)
            except Exception:
                pass
        elif hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(
                    encoding="utf-8",
                    errors="replace",
                    line_buffering=(name != "stdin"),
                )
            except Exception:
                pass

    if getattr(sys, "__stdout__", None) is None:
        sys.__stdout__ = sys.stdout
    if getattr(sys, "__stderr__", None) is None:
        sys.__stderr__ = sys.stderr


def _run_self_test() -> int:
    """快速验证打包环境中推理流水线、RF-DETR TorchScript 函数及模型文件完整性。"""
    import traceback

    try:
        os.environ["AIVISION_GUI_ACTIVE"] = "1"
        from desktop import paths
        from desktop.engine import InferenceEngine

        eng = InferenceEngine()
        rip = eng._load_pipeline_module()
        import rfdetr.models.lwdetr as lwdetr
        import rfdetr.models.matcher as matcher

        m = paths.ModelPaths.defaults()
        missing = m.missing()
        print(
            f"[SelfTest] Pipeline loaded OK! batch_dice_loss_jit={matcher.batch_dice_loss_jit}, dice_loss_jit={lwdetr.dice_loss_jit}",
            flush=True,
        )
        print(f"[SelfTest] IQI available={rip._IQI_AVAILABLE}, GPU={eng.gpu}", flush=True)
        print(f"[SelfTest] Missing models: {missing}", flush=True)
        return 0 if not missing else 1
    except Exception:
        traceback.print_exc()
        return 1


def main() -> int:
    multiprocessing.freeze_support()
    exe_dir = _setup_runtime_env()
    _setup_stdio()

    if len(sys.argv) > 1 and sys.argv[1] == "--self-test":
        return _run_self_test()

    # 1. 子进程 OCR Worker 路由（当 IQI 唤起 sys.executable ocr_paddle_worker.py 时避免重复拉起 GUI）
    if len(sys.argv) > 1 and (
        sys.argv[1].endswith("ocr_paddle_worker.py") or sys.argv[1] == "--ocr-worker"
    ):
        sys.argv = [sys.argv[1]] + sys.argv[2:]
        from gauge.runtime.ocr_paddle_worker import main as ocr_worker_main

        ocr_worker_main()
        return 0

    # 2. 命令行无界面推理路由：AIVision.exe --cli <inputs...> -o <output_dir>
    if len(sys.argv) > 1 and sys.argv[1] in ("--cli", "-i", "--help", "-h"):
        from desktop.cli import main as cli_main

        cli_args = sys.argv[2:] if sys.argv[1] == "--cli" else sys.argv[1:]
        return cli_main(cli_args)

    # 3. 防止未知子进程递归重复打开 GUI 窗口
    if os.environ.get("AIVISION_GUI_ACTIVE") == "1" and getattr(sys, "frozen", False):
        return 0
    os.environ["AIVISION_GUI_ACTIVE"] = "1"

    from PyQt6.QtGui import QIcon
    from PyQt6.QtWidgets import QApplication
    from desktop.ui.main_window import MainWindow

    app = QApplication(sys.argv)
    app.setApplicationName("AIVision 焊缝检测（桌面版）")

    for ico_cand in (
        exe_dir / "app.ico",
        exe_dir / "_internal" / "launcher" / "app.ico",
        exe_dir / "launcher" / "app.ico",
    ):
        if ico_cand.exists():
            app.setWindowIcon(QIcon(str(ico_cand)))
            break

    win = MainWindow()
    win.show()
    return app.exec()


if __name__ == "__main__":
    sys.exit(main())
