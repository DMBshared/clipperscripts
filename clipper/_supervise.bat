@echo off
REM Crash-restart supervisor (manual use only; NOT wired to Windows startup). Runs a node
REM script and relaunches it if it exits non-zero. A clean exit (code 0) stops. Stop it any
REM time with Ctrl+C then Y, or just close the window.
REM Args: %1 = label (clipper|poster|longform), %2 = full path to the .js to run (it runs from that file's folder).
setlocal
set "LABEL=%~1"
set "SCRIPT=%~2"
set "LOG=%~dp0logs\restart-%LABEL%.log"
title %LABEL%
cd /d "%~dp2"
:loop
echo [%date% %time%] starting %LABEL% ...>> "%LOG%"
node "%SCRIPT%"
set "CODE=%errorlevel%"
if "%CODE%"=="0" (
  echo [%date% %time%] %LABEL% exited cleanly ^(code 0^); not restarting.>> "%LOG%"
  echo.
  echo %LABEL% exited cleanly. Press any key to close.
  pause >nul
  goto :eof
)
echo [%date% %time%] %LABEL% crashed ^(exit %CODE%^); restarting in 5s.>> "%LOG%"
echo.
echo [%LABEL%] crashed ^(exit %CODE%^) - restarting in 5s ... ^(Ctrl+C then Y to stop^)
node "%~dp0common.js" notify --fail crash-%LABEL% "%LABEL% crashed (exit %CODE%), restarting." >nul 2>&1
ping -n 6 127.0.0.1 >nul
goto loop