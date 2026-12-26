@echo off
REM QC controls (same as clipper\qc.bat; one qc.js in the clipper folder).
REM   qc sweep            move clips parked in QC-hold to _review
REM   qc digest           send the QC digest to Telegram right now
cd /d "%~dp0"
node "%~dp0..\clipper\qc.js" %*
