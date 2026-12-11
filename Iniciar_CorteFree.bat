@echo off
cd /d "%~dp0"
set PORT=8095

netstat -ano | findstr ":8095 " | findstr "LISTENING" >nul
if errorlevel 1 (
  start "" /B node serve.cjs
  timeout /t 1 /nobreak >nul
)

if exist "C:\Program Files\Google\Chrome\Application\chrome.exe" (
  start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" --app="http://localhost:8095" --window-size=1360,820
) else if exist "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" (
  start "" "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --app="http://localhost:8095" --window-size=1360,820
) else (
  start "" "http://localhost:8095"
)
