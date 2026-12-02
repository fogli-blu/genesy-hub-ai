@echo off
setlocal
cd /d "%~dp0\.."

set GIT="C:\Program Files\Git\cmd\git.exe"
if not exist %GIT% set GIT="%LOCALAPPDATA%\Microsoft\WinGet\Packages\Git.MinGit_Microsoft.Winget.Source_8wekyb3d8bbwe\cmd\git.exe"
if not exist %GIT% (
    for /f "delims=" %%i in ('where git 2^>nul') do set GIT="%%i"
)
set NODE="C:\Program Files\nodejs\node.exe"
if not exist %NODE% (
    for /f "delims=" %%i in ('where node 2^>nul') do set NODE="%%i"
)

if not exist %GIT% exit /b 1
if not exist %NODE% exit /b 1
if not exist "data" mkdir "data"

echo [%date% %time%] Avvio sync automatico Nuovo Cruscotto + AI Cloud... >> data\auto_sync.log
%NODE% scripts\sync_cruscotto_local.mjs >> data\auto_sync.log 2>&1
%NODE% scripts\build_cloud_snapshot.js >> data\auto_sync.log 2>&1
if errorlevel 1 (
    echo [%date% %time%] ERRORE build_cloud_snapshot >> data\auto_sync.log
    exit /b 1
)

%GIT% add -A
%GIT% diff --cached --quiet
if %errorlevel%==0 (
    echo [%date% %time%] Nessuna modifica da inviare. >> data\auto_sync.log
    exit /b 0
)

%GIT% commit -m "Auto-sync Genesy Hub Cloud" >> data\auto_sync.log 2>&1
%GIT% push origin main >> data\auto_sync.log 2>&1
if errorlevel 1 (
    echo [%date% %time%] ERRORE git push >> data\auto_sync.log
    exit /b 1
)
echo [%date% %time%] Sync completato con successo. >> data\auto_sync.log
exit /b 0
