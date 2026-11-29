@echo off
setlocal
cd /d "%~dp0"
title Hub AI - Commesse, Cantieri e Giobby

echo Cartella: %CD%
echo Controllo eventuale server attivo sulla porta 4180...
for /f "tokens=5" %%a in ('"%SystemRoot%\System32\netstat.exe" -ano ^| "%SystemRoot%\System32\findstr.exe" ":4180 "') do (
    if not "%%a"=="0" (
        echo Chiudo processo precedente PID %%a...
        "%SystemRoot%\System32\taskkill.exe" /F /PID %%a >nul 2>&1
    )
)

echo Avvio Hub AI su http://127.0.0.1:4180 ...
start "" "http://127.0.0.1:4180"
"C:\Program Files\nodejs\node.exe" server.js
echo.
echo Server terminato. Premi un tasto per chiudere.
pause >nul