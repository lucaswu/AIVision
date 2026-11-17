#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AIVision 焊缝智能检测桌面端 (model/weld/desktop) - 一键打包脚本
将所有运行依赖、可执行程序 (AIVision.exe) 及全部模型权重打包至根目录下的 window_exe 目录。
直接拷贝 window_exe 到任意其他 Windows 64 位电脑即可免安装独立运行。
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


def run_robocopy(src: Path, dst: Path, extra_args: list[str] | None = None) -> None:
    dst.mkdir(parents=True, exist_ok=True)
    cmd = ["robocopy", str(src), str(dst), "/E", "/XO", "/MT:4", "/NFL", "/NDL", "/NJH", "/NJS", "/NP"]
    if extra_args:
        cmd.extend(extra_args)
    res = subprocess.run(cmd)
    if res.returncode >= 8:
        raise RuntimeError(f"robocopy 失败 (退出码 {res.returncode}): {src} -> {dst}")


def main() -> int:
    print("=" * 68)
    print("   AIVision 焊缝缺陷智能识别系统 - Windows 独立可执行包构建工具")
    print("=" * 68)

    root_dir = Path(__file__).resolve().parent
    weld_dir = root_dir / "model" / "weld"
    target_dir = root_dir / "window_exe"
    if len(sys.argv) > 1:
        target_dir = Path(sys.argv[1]).resolve()

    if sys.platform == "win32":
        subprocess.run(["taskkill", "/F", "/IM", "AIVision.exe"], capture_output=True)

    python_exe = sys.executable
    print(f"-> Python 解释器: {python_exe}")
    print(f"-> 源码目录:     {weld_dir}")
    print(f"-> 目标交付目录: {target_dir}")

    print("\n[1/5] 检测当前编译环境与核心依赖...")
    test_script = (
        "import PyInstaller, torch, torchvision, PyQt6, rfdetr, ultralytics, timm, kornia, "
        "transformers, peft, supervision, pydantic, pydantic_settings, pydicom, shapely, cv2, scipy, skimage; "
        "print('-> PyTorch:', torch.__version__, '| CUDA 构建:', torch.version.cuda); "
        "print('-> 核心依赖全部就绪！')"
    )
    res = subprocess.run([python_exe, "-c", test_script])
    if res.returncode != 0:
        print("[错误] 依赖检测失败，请确认所有依赖已安装！")
        return res.returncode

    spec_file = weld_dir / "aivision_desktop.spec"
    if not spec_file.exists():
        print(f"[错误] 未找到打包配置文件: {spec_file}")
        return 1

    # 在本机高速临时盘中进行源码暂存与 PyInstaller 编译，彻底避免网络/共享盘 I/O 拖慢分析与构建
    tmp_root = Path(tempfile.gettempdir()) / "aivision_pyi_work"
    src_stage = tmp_root / "src_stage"
    work_dir = tmp_root / "build"
    dist_root = tmp_root / "dist"
    if tmp_root.exists():
        shutil.rmtree(tmp_root, ignore_errors=True)
    src_stage.mkdir(parents=True, exist_ok=True)
    work_dir.mkdir(parents=True, exist_ok=True)
    dist_root.mkdir(parents=True, exist_ok=True)

    print("\n[2/5] 暂存源码至本机高速盘并启动 PyInstaller 编译...", flush=True)
    for fname in (
        "aivision_desktop.spec",
        "run_inference_pipeline.py",
        "adaptive-image-processor.py",
        "location_0_predict.py",
        "config.yaml",
        "params.yaml",
    ):
        fsrc = weld_dir / fname
        if fsrc.exists():
            shutil.copy2(fsrc, src_stage / fname)
    for dname in ("desktop", "competition", "utils", "convert", "configs", "launcher"):
        dsrc = weld_dir / dname
        if dsrc.exists():
            run_robocopy(dsrc, src_stage / dname, ["/XD", "__pycache__"])
    for iqi_sub in ("src", "config"):
        isrc = weld_dir / "IQIDDET" / iqi_sub
        if isrc.exists():
            run_robocopy(isrc, src_stage / "IQIDDET" / iqi_sub, ["/XD", "__pycache__"])
    if (weld_dir / "IQIDDET" / "params.yaml").exists():
        (src_stage / "IQIDDET").mkdir(parents=True, exist_ok=True)
        shutil.copy2(weld_dir / "IQIDDET" / "params.yaml", src_stage / "IQIDDET" / "params.yaml")

    pyi_env = os.environ.copy()
    pyi_env.pop("PYTHONPATH", None)
    pyi_env["PYTHONUNBUFFERED"] = "1"
    cmd = [
        python_exe,
        "-m",
        "PyInstaller",
        "-y",
        "--workpath",
        str(work_dir),
        "--distpath",
        str(dist_root),
        str(src_stage / "aivision_desktop.spec"),
    ]
    res = subprocess.run(cmd, cwd=str(src_stage), env=pyi_env)
    if res.returncode != 0:
        print("\n[错误] PyInstaller 编译失败！")
        return res.returncode

    built_dir = dist_root / "AIVision"
    if not (built_dir / "AIVision.exe").exists():
        print(f"\n[错误] 未找到编译产物: {built_dir / 'AIVision.exe'}")
        return 1

    print("\n[3/5] 整理 PyQt6 核心动态库并剔除冲突组件...")
    internal_root = built_dir / "_internal"
    qt6_bin_src = internal_root / "PyQt6" / "Qt6" / "bin"
    if qt6_bin_src.exists():
        for dll_file in qt6_bin_src.glob("*.dll"):
            dst_dll = internal_root / dll_file.name
            if not dst_dll.exists():
                try:
                    shutil.copy2(dll_file, dst_dll)
                except Exception:
                    pass
        print("-> PyQt6 核心 DLL 已同步至 _internal 根目录")

    for bad_icu in internal_root.glob("icuuc*.dll"):
        try:
            bad_icu.unlink()
            print(f"-> 已剔除冲突的第三方 {bad_icu.name}")
        except Exception:
            pass

    # 确保含 @torch.jit.script 的 rfdetr 在 _internal 下保留完整 .py 源文件供 TorchScript 编译读取
    import site

    site_pkgs = [Path(p) for p in site.getsitepackages() if "site-packages" in p.lower()]
    if site_pkgs:
        sp = site_pkgs[0]
        for jit_pkg in ("rfdetr",):
            pkg_src = sp / jit_pkg
            if pkg_src.exists():
                run_robocopy(
                    pkg_src,
                    internal_root / jit_pkg,
                    ["*.py", "*.json", "*.yaml", "*.txt", "/XD", "__pycache__"],
                )
        print("-> TorchScript 相关包 (rfdetr .py 源码) 已完整同步至 _internal", flush=True)

    print("\n[自检] 正在本机高速盘验证 AIVision.exe 推理管线与 TorchScript 模块加载...", flush=True)
    test_env = os.environ.copy()
    test_env["AIVISION_WEIGHTS_DIR"] = str(weld_dir / "weight")
    test_env["AIVISION_IQIDDET_DIR"] = str(weld_dir / "IQIDDET")
    self_test_res = subprocess.run(
        [str(built_dir / "AIVision.exe"), "--self-test"],
        env=test_env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if self_test_res.stdout:
        print(self_test_res.stdout.strip(), flush=True)
    if self_test_res.stderr:
        print(self_test_res.stderr.strip(), flush=True)
    if self_test_res.returncode != 0:
        print(f"[警告] 自检返回非零退出码: {self_test_res.returncode}", flush=True)
    else:
        print("-> AIVision.exe 自检通过！", flush=True)

    print(f"\n[4/5] 同步可执行程序、运行依赖与全部模型权重至 {target_dir} ...", flush=True)
    target_dir.mkdir(parents=True, exist_ok=True)

    # 1) 同步 PyInstaller 编译产物 (AIVision.exe + _internal)
    print("  + 同步主程序 AIVision.exe 与 _internal 运行库...", flush=True)
    if (target_dir / "_internal" / "torch" / "lib" / "torch_cpu.dll").exists():
        shutil.copy2(built_dir / "AIVision.exe", target_dir / "AIVision.exe")
        if (built_dir / "_internal" / "base_library.zip").exists():
            shutil.copy2(
                built_dir / "_internal" / "base_library.zip",
                target_dir / "_internal" / "base_library.zip",
            )
        for fname in (
            "run_inference_pipeline.py",
            "adaptive-image-processor.py",
            "location_0_predict.py",
            "config.yaml",
            "params.yaml",
        ):
            src_f = built_dir / "_internal" / fname
            if src_f.exists():
                shutil.copy2(src_f, target_dir / "_internal" / fname)
        for sub in ("desktop", "utils", "competition", "convert", "configs", "rfdetr", "IQIDDET"):
            src_sub = built_dir / "_internal" / sub
            if src_sub.exists():
                run_robocopy(src_sub, target_dir / "_internal" / sub)
    else:
        run_robocopy(built_dir, target_dir)

    # 清理临时构建目录以释放 C 盘空间
    shutil.rmtree(tmp_root, ignore_errors=True)

    # 2) 同步主模型权重目录 (model/weld/weight -> window_exe/weight)
    weight_src = weld_dir / "weight"
    weight_dst = target_dir / "weight"
    if weight_src.exists() and not (weight_dst / "0208primary.pth").exists():
        print("  + 同步焊缝检测模型权重 (weight/)...", flush=True)
        run_robocopy(weight_src, weight_dst)
    elif (weight_src / "0208primary.pth.args.json").exists():
        weight_dst.mkdir(parents=True, exist_ok=True)
        shutil.copy2(
            weight_src / "0208primary.pth.args.json",
            weight_dst / "0208primary.pth.args.json",
        )

    # 3) 同步 IQIDDET 模型与配置 (model/weld/IQIDDET/models, config, params.yaml -> window_exe/IQIDDET)
    iqi_src = weld_dir / "IQIDDET"
    iqi_dst = target_dir / "IQIDDET"
    if (iqi_src / "models").exists() and not (iqi_dst / "models" / "fclip67.pth.tar").exists():
        print("  + 同步像质计/OCR 模型权重 (IQIDDET/models/)...", flush=True)
        run_robocopy(iqi_src / "models", iqi_dst / "models")
    if (iqi_src / "config").exists():
        run_robocopy(iqi_src / "config", iqi_dst / "config")
    if (iqi_src / "params.yaml").exists():
        iqi_dst.mkdir(parents=True, exist_ok=True)
        shutil.copy2(iqi_src / "params.yaml", iqi_dst / "params.yaml")

    # 4) 创建默认输出目录
    (target_dir / "output_result").mkdir(parents=True, exist_ok=True)

    # 5) 校验所有必需模型文件是否齐全
    required_files = [
        target_dir / "AIVision.exe",
        target_dir / "weight" / "0208primary.pth",
        target_dir / "weight" / "weldROI4.pt",
        target_dir / "weight" / "weld_orientation_model.pth",
        target_dir / "weight" / "location_0.pt",
        target_dir / "weight" / "location_1.pt",
        target_dir / "IQIDDET" / "models" / "guagerotation.pt",
        target_dir / "IQIDDET" / "models" / "fclip67.pth.tar",
        target_dir / "IQIDDET" / "models" / "fclip_config.yaml",
        target_dir / "IQIDDET" / "models" / "ocr_orientation_model.pth",
        target_dir / "IQIDDET" / "params.yaml",
    ]
    missing = [str(p.relative_to(target_dir)) for p in required_files if not p.exists()]
    if missing:
        print(f"\n[错误] 交付目录缺少以下关键文件: {missing}")
        return 1

    print("\n[5/5] 生成辅助启动脚本与使用说明...")
    start_bat = (
        "@echo off\r\n"
        "chcp 65001 > nul\r\n"
        "cd /d \"%~dp0\"\r\n"
        "start \"\" \"%~dp0AIVision.exe\"\r\n"
    )
    (target_dir / "启动软件.bat").write_text(start_bat, encoding="utf-8")

    debug_bat = (
        "@echo off\r\n"
        "chcp 65001 > nul\r\n"
        "title AIVision 焊缝检测桌面端 (控制台排错模式)\r\n"
        "cd /d \"%~dp0\"\r\n"
        "echo 正在以控制台调试模式启动 AIVision.exe，日志将实时显示并记录到 debug_run.log...\r\n"
        "echo ==========================================================================\r\n"
        "powershell -NoProfile -Command \"& '%~dp0AIVision.exe' 2>&1 | Tee-Object -FilePath '%~dp0debug_run.log'\"\r\n"
        "if %errorlevel% neq 0 (\r\n"
        "    echo.\r\n"
        "    echo 程序异常退出，退出码: %errorlevel%\r\n"
        "    pause\r\n"
        ")\r\n"
    )
    (target_dir / "调试模式(查看报错).bat").write_text(debug_bat, encoding="utf-8")

    cli_bat = (
        "@echo off\r\n"
        "chcp 65001 > nul\r\n"
        "cd /d \"%~dp0\"\r\n"
        "\"%~dp0AIVision.exe\" --cli %*\r\n"
    )
    (target_dir / "命令行推理.bat").write_text(cli_bat, encoding="utf-8")

    readme_txt = (
        "====================================================================\r\n"
        "       AIVision 焊缝缺陷智能识别系统 - Windows 绿色独立版\r\n"
        "====================================================================\r\n\r\n"
        "【简介】\r\n"
        "本目录 (window_exe) 已完整内置可执行程序、Python 运行时、PyTorch + CUDA 12.1、\r\n"
        "PyQt6 桌面界面、RF-DETR / YOLO 推理依赖以及全部深度学习模型权重。\r\n"
        "直接将整个 window_exe 文件夹拷贝到其他 Windows 10/11 (64位) 电脑即可运行，\r\n"
        "无需在目标电脑安装 Python、Conda 或配置任何环境变量。\r\n\r\n"
        "【启动方式】\r\n"
        "1. 图形界面启动：直接双击 `AIVision.exe` 或 `启动软件.bat`\r\n"
        "2. 调试排错模式：双击 `调试模式(查看报错).bat` 可实时查看控制台日志并保存至 debug_run.log\r\n"
        "3. 命令行批处理：`命令行推理.bat <输入图像目录> -o <输出目录> --spec <默认规格>`\r\n\r\n"
        "【目录结构说明】\r\n"
        "- AIVision.exe        : 桌面端主程序可执行文件\r\n"
        "- _internal/          : 打包内置的 Python 运行时、CUDA/PyQt6 动态库与算法模块\r\n"
        "- weight/             : 核心焊缝检测与方向/位置模型权重 (0208primary.pth, weldROI4.pt 等)\r\n"
        "- IQIDDET/            : 像质计与 OCR 识别模型权重及配置\r\n"
        "- output_result/      : 默认结果输出目录\r\n"
        "====================================================================\r\n"
    )
    (target_dir / "使用说明.txt").write_text(readme_txt, encoding="utf-8")

    print("\n" + "=" * 68, flush=True)
    print(" [成功] window_exe 绿色独立包构建完成！", flush=True)
    print(f" 输出目录: {target_dir}", flush=True)
    print(" 可直接将 window_exe 拷贝至任意其他 Windows 电脑双击 AIVision.exe 运行。", flush=True)
    print("=" * 68, flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
