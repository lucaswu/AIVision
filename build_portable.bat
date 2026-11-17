@echo off
rem ===============================================================
rem 一键打包构建 AIVision 绿色独立便携发行版 (window_exe)
rem ===============================================================
chcp 65001 >nul
cd /d "%~dp0"

if exist "%LOCALAPPDATA%\Programs\Python\Python310\python.exe" (
    set "PYTHON_EXE=%LOCALAPPDATA%\Programs\Python\Python310\python.exe"
) else if exist "C:\Users\lucas\AppData\Local\Programs\Python\Python310\python.exe" (
    set "PYTHON_EXE=C:\Users\lucas\AppData\Local\Programs\Python\Python310\python.exe"
) else (
    set "PYTHON_EXE=python"
)

"%PYTHON_EXE%" "%~dp0build_window_exe.py" %*
if errorlevel 1 (
    echo.
    echo [错误] 打包执行出错，退出码: %errorlevel%
    pause
    exit /b %errorlevel%
)
