@echo off
chcp 65001 >nul
REM ============================================================
REM  一键拉起五周链路 + 课程控制台（每个服务独立窗口，方便看日志）
REM  端口：week1 3000 / week2-3 VPS 3001 / week4 助手 3002 / week5 语音 3003 / 门户 3010
REM  可选：把 DEMO_COPY=1 设上，week2 与 week4 会改用真实库的副本，
REM        当堂演示产生的请求与求助事件就不会写进 week2/server/data.sqlite
REM  语音：先在本窗口设好 SPEECH_API_KEY / SPEECH_BASE_URL / ASR_MODEL / TTS_MODEL 再运行，
REM        week5 窗口会继承；没设也能起，只是语音入口报「未配置」，文字入口照常可用
REM ============================================================
set ROOT=%~dp0..
if "%PORTAL_PORT%"=="" set PORTAL_PORT=3010

if "%DEMO_COPY%"=="1" (
  if not exist "%ROOT%\portal\data" mkdir "%ROOT%\portal\data"
  copy /Y "%ROOT%\week2\server\data.sqlite" "%ROOT%\portal\data\demo.sqlite" >nul
  set WEEK2_DB=%ROOT%\portal\data\demo.sqlite
  echo [start-all] week2/week4 使用库副本 %WEEK2_DB% （真实库不动）
)

start "week1 :3000"        cmd /k "cd /d "%ROOT%\week1_iot\server" && node server.js"
start "week2-3 VPS :3001"  cmd /k "cd /d "%ROOT%\week2\server" && node server.js"
timeout /t 2 >nul
start "week4 助手 :3002"   cmd /k "cd /d "%ROOT%\week4\server" && set "TOOL_BASE_URL=http://127.0.0.1:3001" && set "ALLOWED_DEVICES=709C" && set "LLM_MODE=rule" && set "LOCATION_WRITE_TOKEN=class-demo-token" && node server.js"
timeout /t 2 >nul
start "week5 语音 :3003"   cmd /k "cd /d "%ROOT%\week5\server" && set "WEEK4_BASE_URL=http://127.0.0.1:3002" && node server.js"
timeout /t 2 >nul
start "课程控制台 :3010"    cmd /k "cd /d "%ROOT%\portal" && node server.js"
timeout /t 3 >nul
start "" http://127.0.0.1:%PORTAL_PORT%/
echo [start-all] 门户已开：http://127.0.0.1:%PORTAL_PORT%/   （五个窗口关掉即可停止）
