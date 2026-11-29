$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
Write-Host "Avvio Hub AI Commesse & Cantieri su http://127.0.0.1:4180 ..." -ForegroundColor Cyan
Start-Process "http://127.0.0.1:4180"
node server.js
