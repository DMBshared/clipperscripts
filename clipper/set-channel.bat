@echo off
REM Sets the channel for recordings that aren't in a channel folder. Run it BEFORE you record.
REM   set-channel channel-2      or double-click it and type the name
cd /d "%~dp0"
set "CH=%~1"
if not defined CH (
  echo Your channels:
  node -e "Object.keys(require('./config').channels).forEach(c=>console.log('  '+c))"
  set /p "CH=Record for which channel? "
)
node -e "const c=require('./config').channels;process.exit(c[process.argv[1]]?0:1)" "%CH%" || (
  echo "%CH%" isn't a channel in config.json. Nothing changed.
  if "%~1"=="" pause
  exit /b 1
)
>"%~dp0current-profile.txt" echo %CH%
powershell -NoProfile -Command "Add-Content -LiteralPath '%~dp0profile-log.txt' -Value ((Get-Date -Format 'yyyy-MM-dd HH-mm-ss') + ' %CH%')"
echo Now recording for %CH%.
