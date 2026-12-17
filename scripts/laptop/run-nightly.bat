@echo off
rem Runs the nightly batch once by hand. Same script the scheduled task runs.
rem Example: run-nightly.bat -Mode CollectOnly
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0nightly.ps1" %*
echo.
pause
