@echo off
REM ============================================================
REM  Week1-IoT  一键编译固件
REM  串口号/上传地址不对时，改 firmware\sdkconfig.defaults 后重新双击本文件。
REM ============================================================
setlocal

set "IDF_PATH=D:\ESP32\esp\6.0.3\esp-idf"
set "VENV=C:\Users\user\.espressif\python_env\idf6.0_py3.13_env\Scripts\python.exe"
set "RUNNER=D:\ESP32\.workbuddy-ai\idf_run.py"
set "PROJ=D:\ESP32\week1_iot\firmware"

if not exist "%VENV%" (
    echo [ERROR] 找不到 IDF Python 虚拟环境: %VENV%
    pause
    exit /b 1
)

cd /d "%PROJ%"

"%VENV%" "%RUNNER%" "%IDF_PATH%\tools\idf.py" build

echo.
echo === 结束 ===
pause
