@echo off
REM Manual runs. Default is REVIEW ONLY; add --post at the end to publish.
REM   run clipper [<clip.mp4 or folder> ...] <channel> [--post]
REM       push replay clips through the clipper -> <channel>\_review\ (with --post: the live queue)
REM   run longform [<vod.mp4 or folder> ...] <channel> [--post]
REM       trim backlog VODs -> FullVideos\<channel>\ (with --post: READY for the poster)
REM   run now
REM       long-form sweep now, outside the quiet window (starts within ~5s if longform.js is running)
REM EASIEST: give just the channel, e.g. "run clipper channel-1", then paste paths (Explorer "Copy as
REM path", one per line) and press Ctrl+Z then Enter, or leave a blank line.
REM Paths can also go on the command line, channel LAST:
REM   run clipper "C:\path\Replay a.mp4" "C:\path\Replay b.mp4" channel-1
REM   run longform "C:\path\BacklogFolder" channel-2 --post
setlocal
cd /d "%~dp0"
set "WHAT=%~1"
if /i "%WHAT%"=="now" goto :now
if /i "%WHAT%"=="clipper" goto :collect
if /i "%WHAT%"=="longform" goto :collect
echo usage: run clipper^|longform [paths ...] ^<channel^> [--post]   ^|   run now
exit /b 1

:now
type nul >"%~dp0run-now.flag"
echo Long-form: manual run triggered (starts within ~5s if longform.js is running).
exit /b 0

REM Everything after the first word goes to "node <what>.js run", quotes kept.
:collect
shift
set ARGS=
:next
if "%~1"=="" goto :go
set ARGS=%ARGS% %1
shift
goto :next
:go
node "%WHAT%.js" run %ARGS%
