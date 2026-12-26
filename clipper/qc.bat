@echo off
REM QC controls for both editor and poster.
REM   qc reprocess "<vod>"  clear a long-form VOD marker so the next sweep edits it again
REM   qc seed-processed     rebuild the processed-replays ledger from existing outputs
REM   qc digest             send the held-clips digest to Telegram right now
REM   qc sweep              move clips parked in QC-hold to _review
cd /d "%~dp0"
node qc.js %*
