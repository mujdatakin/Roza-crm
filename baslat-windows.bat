@echo off
echo Roza CRM baslatiliyor... (ilk seferde birkac dakika surebilir)
cd /d "%~dp0"
start "" cmd /c "timeout /t 40 >nul & start http://localhost:3000"
docker compose up --build
pause
