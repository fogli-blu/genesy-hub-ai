@echo off
setlocal
cd /d "%~dp0"
title Aggiorna Genesy Hub su GitHub e Render

set GIT="C:\Program Files\Git\cmd\git.exe"
if not exist %GIT% set GIT="%LOCALAPPDATA%\Microsoft\WinGet\Packages\Git.MinGit_Microsoft.Winget.Source_8wekyb3d8bbwe\cmd\git.exe"
if not exist %GIT% (
    for /f "delims=" %%i in ('where git 2^>nul') do set GIT="%%i"
)
set NODE="C:\Program Files\nodejs\node.exe"

if not exist %GIT% (
    echo ERRORE: Git non trovato.
    pause
    exit /b 1
)

echo [1/4] Sync Nuovo Cruscotto (Genesy + Giobby) e snapshot dati locali...
%NODE% scripts\sync_cruscotto_local.mjs
%NODE% scripts\build_cloud_snapshot.js
if errorlevel 1 (
    echo Errore durante la creazione dello snapshot.
    pause
    exit /b 1
)

if not exist ".git" (
    echo [2/4] Inizializzazione repository Git...
    %GIT% init -b main
    %GIT% config user.name "fogli-blu"
    %GIT% config user.email "fulfagio56@gmail.com"
    %GIT% remote add origin https://github.com/fogli-blu/genesy-hub-ai.git
    echo Sincronizzo cronologia da GitHub...
    %GIT% fetch origin main
    %GIT% reset --soft origin/main
)

echo [3/4] Preparazione commit (escluso .env.local)...
%GIT% add -A
%GIT% commit -m "Aggiornamento Genesy Hub Cloud"

echo [4/4] Invio su GitHub (Render si aggiornera automaticamente)...
%GIT% push -u origin main
if errorlevel 1 (
    echo.
    echo Se e la prima volta, completa il login GitHub nella finestra del browser e riprova.
) else (
    echo.
    echo FATTO! GitHub aggiornato: Render sta facendo il deploy automatico.
)
echo.
pause