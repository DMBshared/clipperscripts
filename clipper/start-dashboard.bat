@echo off
REM Pipeline monitor: the status dashboard (default http://localhost:8787: done / pending / held per
REM channel, recent long-form thumbnails, disk) + the disk guard (Telegram alert when the Videos drive
REM runs low; prune of the oldest confirmed-posted outputs only if config.diskGuard.prune is on).
REM Crash-restart via _supervise.bat. start-clipper.bat and start-longform.bat call it for you.
REM No-op if it's already up, so it never starts a second server or opens an extra tab; the browser
REM opens only when it had to start it. Port follows config.dashboard.port.
setlocal
cd /d "%~dp0"
set "PORT=8787"
for /f "usebackq delims=" %%p in (`node -e "console.log((require('./config').dashboard||{}).port||8787)" 2^>nul`) do set "PORT=%%p"
netstat -an | find ":%PORT%" | find "LISTENING" >nul 2>&1
if %errorlevel%==0 (
  echo [monitor] already running on port %PORT% - leaving it.
  exit /b 0
)
echo [monitor] starting on port %PORT% ...
start "monitor" cmd /k call "%~dp0_supervise.bat" monitor "%~dp0monitor.js"
ping -n 3 127.0.0.1 >nul
start "" "http://localhost:%PORT%"
exit /b 0
