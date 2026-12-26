@echo off
REM Launch the clipper once and leave it running while you record. To switch channels, record into a
REM channel folder or run set-channel.bat first. cmd /k keeps the window open so you can see any error.
cd /d "%~dp0"
call "%~dp0start-dashboard.bat"
start "clipper" cmd /k call "%~dp0_supervise.bat" clipper "%~dp0clipper.js"
