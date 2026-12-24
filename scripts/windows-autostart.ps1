# Starts RabTradebot under PM2 when it is not running. Run at Windows logon by the
# scheduled task that install-windows-autostart.ps1 creates. It never restarts a running bot.
param(
    [string]$AppName = 'rabtradebot',
    [string]$Ecosystem = 'ecosystem.config.js',
    [int]$NetworkWaitSeconds = 180
)

$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
$logDir = Join-Path $root 'logs'
if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir | Out-Null }
$log = Join-Path $logDir 'autostart.log'

function Write-Log([string]$Text) {
    "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $Text" | Out-File -LiteralPath $log -Append -Encoding utf8
}

function Get-AppPid {
    $lines = & node $pm2 pid $AppName
    $last = @($lines | Where-Object { $_ -match '^\s*\d+\s*$' }) | Select-Object -Last 1
    if ($last) { return [int]$last }
    return 0
}

$pm2 = Join-Path $root 'node_modules\pm2\bin\pm2'
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Write-Log 'FAILED: node is not on PATH'; exit 1 }
if (-not (Test-Path -LiteralPath $pm2)) { Write-Log 'FAILED: PM2 is missing, run npm install'; exit 1 }

$running = Get-AppPid
if ($running -gt 0) { Write-Log "$AppName already running (pid $running), nothing to do"; exit 0 }

# Wi-Fi often connects after logon. Start anyway when the wait runs out.
$deadline = (Get-Date).AddSeconds($NetworkWaitSeconds)
while ((Get-Date) -lt $deadline) {
    try { [System.Net.Dns]::GetHostEntry('api.telegram.org') | Out-Null; break } catch { Start-Sleep -Seconds 5 }
}

Write-Log "starting $AppName"
& node $pm2 start $Ecosystem --env production | Out-Null
Start-Sleep -Seconds 10
$started = Get-AppPid
if ($started -gt 0) { Write-Log "$AppName started (pid $started)"; exit 0 }
Write-Log "FAILED: $AppName did not start, see: npm run pm2:logs"
exit 1
