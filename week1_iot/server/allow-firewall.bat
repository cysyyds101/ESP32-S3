@echo off
REM ============================================================
REM  Week1 IoT - allow the ESP32-S3 board to reach this PC
REM  Run ONCE: right-click this file -> "Run as administrator"
REM  ASCII-only file to avoid Windows console codepage issues.
REM ============================================================

netsh advfirewall firewall delete rule name="Week1-IoT-3000" >nul 2>&1

netsh advfirewall firewall add rule name="Week1-IoT-3000" dir=in action=allow protocol=TCP localport=3000 profile=any

if "%errorlevel%"=="0" (
    echo.
    echo [OK] Inbound rule added on TCP 3000.
    echo      The board can now reach this PC.
) else (
    echo.
    echo [FAIL] Please right-click this file and choose
    echo        "Run as administrator", then try again.
)
echo.
pause
