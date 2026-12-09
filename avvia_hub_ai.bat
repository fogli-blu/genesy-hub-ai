@echo off
setlocal
cd /d "%~dp0"
title Nexus - Parquet Romagna

echo Cartella: %CD%
echo Controllo eventuale server attivo sulla porta 4180...
powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 4180 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique | Where-Object { $_ -gt 0 } | ForEach-Object { Write-Host ('Chiudo processo precedente PID ' + $_ + '...'); Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }"
timeout /t 1 /nobreak >nul

echo Avvio Nexus su http://127.0.0.1:4180 ...
start "" "http://127.0.0.1:4180"
"C:\Program Files\nodejs\node.exe" server.js
echo.
echo Server terminato. Premi un tasto per chiudere.
pause >nul