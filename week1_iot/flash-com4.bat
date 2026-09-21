@echo off
REM ============================================================
REM  Week1-IoT  一键烧录 + 串口监视  (ESP32-S3 @ COM4)
REM  双击运行即可。串口号不对就改下面的 PORT。
REM ============================================================
setlocal

set "PORT=COM4"
set "IDF_PATH=D:\ESP32\esp\6.0.3\esp-idf"
set "VENV=C:\Users\user\.espressif\python_env\idf6.0_py3.13_env\Scripts\python.exe"
set "RUNNER=D:\ESP32\.workbuddy-ai\idf_run.py"

if not exist "%VENV%" (
    echo [ERROR] 找不到 IDF Python 虚拟环境: %VENV%
    pause
    exit /b 1
)

echo.
echo === 烧录到 %PORT% 并打开串口监视 ===
echo    退出监视器: Ctrl + ]
echo.

"%VENV%" "%RUNNER%" "%IDF_PATH%\tools\idf.py" -p %PORT% flash monitor

echo.
echo === 结束 ===
pause
