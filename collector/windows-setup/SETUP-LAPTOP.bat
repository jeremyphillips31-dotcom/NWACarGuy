@echo off
setlocal EnableExtensions
title NWA Car Guy Collector - Spare Laptop Setup

REM =====================================================================
REM  SETUP-LAPTOP.bat - one-click setup for the dedicated collector
REM  laptop. Double-click this file, then click YES on the Windows
REM  permission prompt. It will:
REM    1. Put the Chrome keep-alive script in C:\NWACollector
REM    2. Create the hourly keep-alive task in Task Scheduler
REM    3. Set the laptop to never sleep while plugged in, and to
REM       keep running with the lid closed while plugged in
REM       (battery settings are NOT touched)
REM    4. Put a Chrome shortcut in the Startup folder, so Chrome
REM       opens by itself after every sign-in
REM
REM  NOTE: automatic sign-in (auto-login) is deliberately NOT set up
REM  by this file - storing a Windows password in the registry is a
REM  separate, manual choice (see SETUP.md). And if the Windows
REM  account has no password at all, Windows already signs straight
REM  in after a reboot, so there is nothing to set up anyway.
REM =====================================================================

REM ---------- First: get administrator permission ----------
fltmc >nul 2>&1
if not errorlevel 1 goto :HaveAdmin
if /i "%~1"=="elevated" goto :NoAdmin
echo.
echo This setup needs administrator permission.
echo Windows is about to ask - please click YES on the prompt.
echo.
set "SELF=%~f0"
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath $env:SELF -ArgumentList 'elevated' -Verb RunAs"
exit /b

:NoAdmin
echo.
echo Windows did not grant administrator permission, so setup
echo cannot continue. Please right-click SETUP-LAPTOP.bat and
echo choose "Run as administrator", then click YES.
echo.
pause
exit /b 1

:HaveAdmin
cd /d "%~dp0"
set "SRC=%~dp0"
set "R_SCRIPT=NOT DONE"
set "R_TASK=NOT DONE"
set "R_SLEEP=NOT DONE"
set "R_LID=NOT DONE"
set "R_START=NOT DONE"

echo.
echo NWA Car Guy collector - setting up this laptop.
echo This takes a few seconds...
echo.

REM ---------- 1. Keep-alive script into C:\NWACollector ----------
if not exist "C:\NWACollector" mkdir "C:\NWACollector"
copy /y "%SRC%check-chrome.ps1" "C:\NWACollector\check-chrome.ps1" >nul 2>&1
if exist "C:\NWACollector\check-chrome.ps1" set "R_SCRIPT=OK"

REM ---------- 2. Hourly keep-alive task in Task Scheduler ----------
set "R_TASKHOW="
schtasks /create /tn "NWA-Collector-KeepAlive" /xml "%SRC%NWA-Collector-KeepAlive.xml" /f
if not errorlevel 1 set "R_TASK=OK"
if not errorlevel 1 set "R_TASKHOW=file"
if /i "%R_TASK%"=="OK" goto :TaskDone
echo The task file would not import - adding the task with
echo the direct command instead...
schtasks /create /tn "NWA-Collector-KeepAlive" /tr "powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\NWACollector\check-chrome.ps1" /sc HOURLY /mo 1 /f
if not errorlevel 1 set "R_TASK=OK"
if not errorlevel 1 set "R_TASKHOW=command"
:TaskDone

REM ---------- 3. Power settings (plugged in only) ----------
powercfg /change standby-timeout-ac 0 >nul 2>&1
if not errorlevel 1 set "R_SLEEP=OK"
powercfg /setacvalueindex SCHEME_CURRENT 4f971e89-eebd-4455-a8de-9e59040e7347 5ca83367-6e45-459f-a27b-476b1d01c936 0 >nul 2>&1
if not errorlevel 1 set "R_LID=OK"
powercfg /setactive SCHEME_CURRENT >nul 2>&1

REM ---------- 4. Chrome shortcut in the Startup folder ----------
set "CHROME="
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not defined CHROME if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "CHROME=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not defined CHROME if exist "%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe" set "CHROME=%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"
if not defined CHROME goto :SkipShortcut
set "CHROME_PATH=%CHROME%"
set "SHORTCUT_PATH=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\NWA Chrome Autostart.lnk"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$w=(New-Object -ComObject WScript.Shell).CreateShortcut($env:SHORTCUT_PATH); $w.TargetPath=$env:CHROME_PATH; $w.WorkingDirectory=Split-Path $env:CHROME_PATH; $w.Save()"
if exist "%SHORTCUT_PATH%" set "R_START=OK"
:SkipShortcut

REM ---------- Friendly summary ----------
echo.
echo ============================================================
echo  Setup finished. Here is what happened:
echo ============================================================
echo.
echo  1. Keep-alive script in place .......... %R_SCRIPT%
echo  2. Hourly Chrome keep-alive task ....... %R_TASK%
echo  3. Never sleeps while plugged in ....... %R_SLEEP%
echo  4. Lid closed while plugged in: on ..... %R_LID%
echo  5. Chrome opens by itself at sign-in ... %R_START%
if /i "%R_TASKHOW%"=="command" echo     (the task file would not import, so the task was
if /i "%R_TASKHOW%"=="command" echo      added with the direct command instead - same result)
echo.
if /i "%R_TASK%"=="NOT DONE" echo  Note: the keep-alive task did not go in. SETUP.md has a
if /i "%R_TASK%"=="NOT DONE" echo  short by-hand section that adds it - or just ask Muse.
if not defined CHROME echo  Note: Chrome was not found on this laptop. Install it
if not defined CHROME echo  from google.com/chrome, then run this file once more.
echo  Still to do, whenever you are ready: load the collector
echo  extension in Chrome and tick "Enable automatic runs" on
echo  the collector page. SETUP.md walks you through it. Then
echo  this laptop is on duty.
echo.
pause
endlocal
exit /b 0
