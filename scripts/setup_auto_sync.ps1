$ErrorActionPreference = 'Stop'
$taskName = 'GenesyHub_AutoSync_Cloud'
$scriptPath = Join-Path $PSScriptRoot 'sync_cloud_silenzioso.bat'
if (-not (Test-Path $scriptPath)) {
  throw "Script non trovato: $scriptPath"
}

$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$scriptPath`""
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).Date.AddHours(8) -RepetitionInterval (New-TimeSpan -Hours 2) -RepetitionDuration (New-TimeSpan -Days 3650)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 5)

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description 'Aggiorna snapshot e fa push automatico su GitHub/Render per Genesy Hub AI ogni 2 ore' -Force | Out-Null
Write-Host "✅ Task pianificato '$taskName' registrato (esecuzione ogni 2 ore)."
