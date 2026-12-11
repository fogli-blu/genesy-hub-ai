@echo off
setlocal
cd /d "%~dp0"
if exist "%ProgramFiles%\nodejs\node.exe" (
  "%ProgramFiles%\nodejs\node.exe" "%~dp0avvia-prova-merce.mjs" %*
) else (
  node "%~dp0avvia-prova-merce.mjs" %*
)
if errorlevel 1 pause
