@echo off
rem LOK Print: copies lokprint.exe to C:\Program Files\LOKPrint, links this PC to a store and starts the service.
rem Right-click this file and choose "Run as administrator".
setlocal
net session >nul 2>&1
if errorlevel 1 (
  echo Please right-click install.bat and choose "Run as administrator".
  pause
  exit /b 1
)
set "DEST=%ProgramFiles%\LOKPrint"
if not exist "%DEST%" mkdir "%DEST%"
"%DEST%\lokprint.exe" uninstall >nul 2>&1
copy /y "%~dp0lokprint.exe" "%DEST%\lokprint.exe" >nul || (echo Could not copy lokprint.exe & pause & exit /b 1)
echo.
echo On the POS admin open Printers, click "Connect print app" on this store's card
echo and type the 6-digit code here.
echo.
set /p CODE=6-digit code (press Enter to keep the current link): 
if not "%CODE%"=="" (
  "%DEST%\lokprint.exe" pair %CODE% || (pause & exit /b 1)
)
"%DEST%\lokprint.exe" install || (pause & exit /b 1)
echo.
echo Done. Status page: http://127.0.0.1:17800
start "" http://127.0.0.1:17800
pause
