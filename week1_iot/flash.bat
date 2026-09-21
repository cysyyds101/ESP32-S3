@echo off
REM ============================================================
REM  Week1-IoT  自动找串口 -> 烧录 -> 打开串口监视
REM  双击运行即可，不用再猜板子是 COM 几。
REM  退出监视器：Ctrl + ]
REM ============================================================
setlocal enabledelayedexpansion

set "IDF_PATH=D:\ESP32\esp\6.0.3\esp-idf"
set "VENV=C:\Users\user\.espressif\python_env\idf6.0_py3.13_env\Scripts\python.exe"
set "RUNNER=D:\ESP32\.workbuddy-ai\idf_run.py"
set "PROJ=D:\ESP32\week1_iot\firmware"
set "DETECT=D:\ESP32\week1_iot\detect-port.py"
set "PORTFILE=%TEMP%\week1_port.txt"
set "SCANFILE=%TEMP%\week1_ports.txt"

if not exist "%VENV%" (
    echo [ERROR] 找不到 IDF Python 虚拟环境: %VENV%
    pause
    exit /b 1
)

echo.
echo === 正在扫描串口 ===
"%VENV%" "%DETECT%" > "%PORTFILE%" 2> "%SCANFILE%"

if errorlevel 1 (
    echo [ERROR] 没有发现 ESP32 开发板。
    echo.
    echo 当前存在的串口：
    type "%SCANFILE%"
    echo.
    echo 请检查：
    echo   1. 板子是否已用 USB 线接上电脑（数据线，不是纯充电线）
    echo   2. 设备管理器里是否出现带黄色感叹号的未知设备（需要装驱动）
    echo   3. ESP32-S3 原生 USB 口要接标注 USB 的那个，不是 UART 那个
    echo.
    pause
    exit /b 1
)

set /p PORT=<"%PORTFILE%"
echo 选定串口: %PORT%
echo.

cd /d "%PROJ%"
"%VENV%" "%RUNNER%" "%IDF_PATH%\tools\idf.py" -p %PORT% flash monitor

echo.
echo === 结束（返回码 %ERRORLEVEL%）===
pause
