# Registers (or, with -Remove, deletes) the logon task that starts RabTradebot.
param([switch]$Remove)

$ErrorActionPreference = 'Stop'
$taskName = 'RabTradebot Autostart'

if ($Remove) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    "Removed: $taskName"
    exit 0
}

$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$script = Join-Path $PSScriptRoot 'windows-autostart.ps1'
# conhost --headless: no console window that could be closed halfway through the start.
$action = New-ScheduledTaskAction -Execute 'conhost.exe' `
    -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$script`"" `
    -WorkingDirectory (Split-Path -Parent $PSScriptRoot)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
# The defaults would skip the start on battery power, and run the bot below normal priority
# (7): on a busy laptop it then gets no CPU time and stops watching prices. 4 is normal.
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -Priority 4 -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 15)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings `
    -Principal $principal -Description 'Starts RabTradebot with PM2 at logon.' -Force | Out-Null
"Installed: $taskName (runs when $user signs in)"
