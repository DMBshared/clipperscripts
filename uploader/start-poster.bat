@echo off
REM Standalone posting process — drains each channel's upload-queue on its own cadence and posts.
REM Run this alongside start-clipper.bat. Restart it freely (e.g. to re-auth a service) without
REM touching capture. cmd /k keeps the window open so you can see any error.
cd /d "%~dp0"
start "poster" cmd /k call "%~dp0..\clipper\_supervise.bat" poster "%~dp0poster.js"
