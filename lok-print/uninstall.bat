@echo off
rem LOK Print: stops and removes the service. Right-click and choose "Run as administrator".
net session >nul 2>&1
if errorlevel 1 (
  echo Please right-click uninstall.bat and choose "Run as administrator".
  pause
  exit /b 1
)
"%ProgramFiles%\LOKPrint\lokprint.exe" uninstall
echo The link to the store is kept in %ProgramData%\LOKPrint (delete that folder to remove it too).
pause
