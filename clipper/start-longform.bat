@echo off
REM Starts the long-form daemon: trims full VODs into long-form during quiet hours and posts them.
REM /k keeps the window open if node exits, so you can see any error.
call "%~dp0start-dashboard.bat"
start "longform" cmd /k call "%~dp0_supervise.bat" longform "%~dp0longform.js"
