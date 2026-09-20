@echo off
REM Week1 IoT - start the local ingest server (your PC acts as the VPS)
REM ASCII-only file to avoid Windows console codepage issues.

cd /d "%~dp0"

set NODE_EXE=C:\Users\user\.workbuddy-ai\binaries\node\versions\22.22.2-2\node.exe
if not exist "%NODE_EXE%" set NODE_EXE=node

echo.
echo ============================================================
echo  Week1 IoT Server  (this PC = your VPS)
echo ------------------------------------------------------------
echo  Board must POST to : http://10.1.41.11:3000/api/ingest
echo  Open dashboard     : http://10.1.41.11:3000/?device=709C
echo  (replace 709C if your board's MAC tail differs)
echo ============================================================
echo.

"%NODE_EXE%" server.js

pause
