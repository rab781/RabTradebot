# Runs RabTradebot on the lab computer, from this laptop, over Tailscale and SSH.
# Tutorial: scripts/lab/README.md
param(
    [Parameter(Position = 0)]
    [ValidateSet('help', 'setup', 'check', 'install', 'move', 'back', 'deploy', 'status', 'logs', 'restart', 'dashboard', 'shell')]
    [string]$Command = 'help',
    [string]$User = 'lab-ai',
    [string]$HostName = 'lab-ai',
    [int]$Port = 22,
    [string]$SshDir = (Join-Path $HOME '.ssh'),
    [switch]$Yes
)

$ErrorActionPreference = 'Stop'
$alias = 'lab'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$config = Join-Path $SshDir 'config'
$key = Join-Path $SshDir 'rabtradebot_lab'
$pm2 = Join-Path $root 'node_modules\pm2\bin\pm2'

function Stop-WithMessage([string]$Text) { Write-Host "`nGAGAL: $Text" -ForegroundColor Red; exit 1 }

function Confirm-Step([string]$Text) {
    if ($Yes) { return }
    if ((Read-Host "$Text`nKetik YA untuk lanjut") -cne 'YA') { Write-Host 'Dibatalkan, tidak ada yang berubah.'; exit 0 }
}

# Copies one file to or from the lab. Returns $true when it worked.
function Copy-Lab([string]$From, [string]$To) {
    & scp -q -F $config $From $To
    return ($LASTEXITCODE -eq 0)
}

function Invoke-Lab([string]$RemoteCommand, [switch]$Terminal) {
    $options = @('-F', $config)
    if ($Terminal) { $options += '-t' }
    & ssh @options $alias "bash ~/.rabtradebot/remote.sh $RemoteCommand" | Out-Host
    return ($LASTEXITCODE -eq 0)
}

# Git on Windows checks files out with CRLF, which bash rejects.
function Send-RemoteScript {
    if (-not (Test-Path -LiteralPath $config) -or -not (Select-String -LiteralPath $config -Pattern "^Host $alias$" -Quiet)) {
        Stop-WithMessage 'SSH belum disiapkan. Jalankan dulu: .\scripts\lab\lab.ps1 setup'
    }
    & ssh -F $config -o BatchMode=yes $alias 'mkdir -p ~/.rabtradebot && chmod 700 ~/.rabtradebot'
    if ($LASTEXITCODE -ne 0) { Stop-WithMessage 'Tidak bisa masuk ke komputer lab. Cek Tailscale di kedua komputer, atau ulangi: lab.ps1 setup' }
    if (-not (Copy-Lab (Join-Path $PSScriptRoot 'remote.sh') "${alias}:.rabtradebot/remote.new")) { Stop-WithMessage 'Script tidak terkirim.' }
    & ssh -F $config $alias "tr -d '\r' < ~/.rabtradebot/remote.new > ~/.rabtradebot/remote.sh && rm ~/.rabtradebot/remote.new"
    if ($LASTEXITCODE -ne 0) { Stop-WithMessage 'Script tidak terpasang.' }
}

function Start-LaptopBot {
    Set-Location -LiteralPath $root
    & node $pm2 start ecosystem.config.js --env production | Out-Null
    & node $pm2 save --force | Out-Null
}

function Stop-LaptopBot {
    Set-Location -LiteralPath $root
    & node $pm2 delete rabtradebot | Out-Null
    & node $pm2 save --force | Out-Null
}

function Install-Key {
    New-Item -ItemType Directory -Force -Path $SshDir | Out-Null
    if (-not (Test-Path -LiteralPath $key)) {
        & ssh-keygen -q -t ed25519 -f $key -N '""' -C 'rabtradebot-laptop'
        if ($LASTEXITCODE -ne 0) { Stop-WithMessage 'Kunci SSH tidak terbuat.' }
    }
    # Written again on every setup, so a wrong -User can be corrected by repeating it.
    $entry = "Host $alias`n    HostName $HostName`n    User $User`n    Port $Port`n" +
        "    IdentityFile `"$($key -replace '\\', '/')`"`n    IdentitiesOnly yes`n    ServerAliveInterval 30`n"
    $current = if (Test-Path -LiteralPath $config) { [IO.File]::ReadAllText($config) } else { '' }
    $block = [regex]::Match($current, "(?m)^Host $alias\r?\n(?:[ \t]+.*(?:\r?\n|\z))*")
    if ($block.Success -and $block.Value -notmatch 'rabtradebot_lab') {
        Stop-WithMessage "Sudah ada 'Host $alias' lain di $config. Ganti namanya dulu supaya tidak tertimpa."
    }
    $rest = if ($block.Success) { $current.Remove($block.Index, $block.Length) } else { $current }
    if ($rest.Trim()) { $entry = $rest.TrimEnd() + "`n`n" + $entry }
    [IO.File]::WriteAllText($config, $entry)   # no BOM: ssh cannot read one
    & ssh -F $config -o BatchMode=yes -o LogLevel=QUIET $alias 'exit 0'
    if ($LASTEXITCODE -ne 0) {
        Write-Host "Masukkan password user '$User' di komputer lab. Ini hanya sekali."
        $public = (Get-Content -LiteralPath "$key.pub" -Raw).Trim()
        & ssh -F $config $alias "umask 077; mkdir -p ~/.ssh; echo '$public' >> ~/.ssh/authorized_keys"
        & ssh -F $config -o BatchMode=yes $alias 'exit 0'
        if ($LASTEXITCODE -ne 0) { Stop-WithMessage "Login dengan kunci belum berhasil. Cek nama user (-User) dan password. Pengaturan ada di $config" }
    }
    Write-Host "Berhasil. Masuk ke komputer lab sekarang cukup dengan: ssh $alias"
}

function Move-ToLab {
    foreach ($file in '.env', 'prisma\dev.db') {
        if (-not (Test-Path -LiteralPath (Join-Path $root $file))) { Stop-WithMessage "$file tidak ada di laptop." }
    }
    # Everything that can fail is tried before the bot on the laptop stops.
    if (-not (Invoke-Lab 'prepare')) { Stop-WithMessage 'Komputer lab belum siap. Bot di laptop tidak disentuh.' }
    Confirm-Step ("Bot di laptop akan dihentikan, lalu .env (berisi API key dan token) dan database disalin ke komputer lab.`n" +
        'Sesi live terputus. Admin komputer lab secara teknis bisa membaca file itu.')
    Stop-LaptopBot
    $ok = (Copy-Lab (Join-Path $root '.env') "${alias}:.rabtradebot/incoming/.env") -and
        (Copy-Lab (Join-Path $root 'prisma\dev.db') "${alias}:.rabtradebot/incoming/dev.db")
    $wal = Join-Path $root 'prisma\dev.db-wal'
    if ($ok -and (Test-Path -LiteralPath $wal)) { $ok = Copy-Lab $wal "${alias}:.rabtradebot/incoming/dev.db-wal" }
    if ($ok) { $ok = (Invoke-Lab 'receive') -and (Invoke-Lab 'start') }
    if (-not $ok) {
        if (Invoke-Lab 'stop') {
            Start-LaptopBot
            Stop-WithMessage 'Pemindahan gagal. Bot di laptop sudah dinyalakan lagi.'
        }
        Stop-WithMessage 'Pemindahan gagal dan komputer lab tidak bisa dihubungi. Pastikan bot di sana mati, lalu nyalakan yang di laptop: npm run pm2:start'
    }
    if (Get-ScheduledTask -TaskName 'RabTradebot Autostart' -ErrorAction SilentlyContinue) {
        & (Join-Path $root 'scripts\install-windows-autostart.ps1') -Remove
    }
    Write-Host "`nSelesai. Bot sekarang berjalan di komputer lab. Mulai lagi sesi live di Telegram: /livetrade start BTCUSDT confirm"
}

function Move-ToLaptop {
    Confirm-Step 'Bot di komputer lab akan dihentikan, database-nya disalin ke laptop, lalu bot menyala di laptop. Sesi live terputus.'
    if (-not (Invoke-Lab 'stop')) { Stop-WithMessage 'Bot di komputer lab tidak bisa dihentikan. Tidak ada yang dipindahkan.' }
    $db = Join-Path $root 'prisma\dev.db'
    if (-not (Copy-Lab "${alias}:rabtradebot/prisma/dev.db" "$db.new")) {
        Stop-WithMessage 'Database tidak tersalin. Nyalakan lagi bot di lab: lab.ps1 restart'
    }
    & ssh -F $config $alias 'test -s ~/rabtradebot/prisma/dev.db-wal'
    if ($LASTEXITCODE -eq 0 -and -not (Copy-Lab "${alias}:rabtradebot/prisma/dev.db-wal" "$db.new-wal")) {
        Stop-WithMessage 'Database tidak tersalin lengkap. Nyalakan lagi bot di lab: lab.ps1 restart'
    }
    if (Test-Path -LiteralPath $db) { Move-Item -LiteralPath $db -Destination "$db.$(Get-Date -Format 'yyyyMMdd-HHmmss').db" }
    Remove-Item -LiteralPath "$db-wal", "$db-shm" -ErrorAction SilentlyContinue
    Move-Item -LiteralPath "$db.new" -Destination $db
    if (Test-Path -LiteralPath "$db.new-wal") { Move-Item -LiteralPath "$db.new-wal" -Destination "$db-wal" }
    Start-LaptopBot
    Write-Host "`nSelesai. Bot berjalan di laptop lagi. Supaya menyala otomatis: npm run autostart:install"
}

if ($Command -eq 'help') {
    Write-Host @'
.\scripts\lab\lab.ps1 <perintah>

  setup      sekali saja: buat kunci SSH supaya masuk tanpa password
  check      periksa komputer lab, tidak mengubah apa pun
  install    pasang bot di komputer lab, belum dijalankan
  move       pindahkan bot dari laptop ke komputer lab
  back       pindahkan bot kembali ke laptop

  status     apakah bot hidup dan versi berapa
  logs       log langsung (Ctrl+C untuk keluar)
  restart    nyalakan ulang bot
  deploy     ambil kode terbaru dari GitHub, build, restart
  dashboard  buka dashboard lab di browser laptop
  shell      masuk ke terminal komputer lab
'@
    exit 0
}
if ($Command -eq 'setup') { Install-Key; exit 0 }

Send-RemoteScript
switch ($Command) {
    'move' { Move-ToLab }
    'back' { Move-ToLaptop }
    'shell' { & ssh -F $config $alias; exit 0 }
    'logs' { Invoke-Lab 'logs' -Terminal | Out-Null }
    'dashboard' {
        $webPort = "$(& ssh -F $config $alias 'bash ~/.rabtradebot/remote.sh port')".Trim()
        if ($webPort -notmatch '^\d+$') { Stop-WithMessage 'Port dashboard tidak terbaca.' }
        Write-Host "Kirim /dashboard di Telegram, lalu buka link-nya di laptop ini (http://localhost:$webPort/dashboard/)."
        Write-Host 'Biarkan jendela ini terbuka. Ctrl+C untuk menutup.'
        & ssh -F $config -N -o ExitOnForwardFailure=yes -L "${webPort}:127.0.0.1:${webPort}" $alias
        if ($LASTEXITCODE -ne 0) { Stop-WithMessage "Sambungan dashboard terputus, atau port $webPort sedang dipakai di laptop." }
    }
    default {
        $remote = if ($Command -eq 'deploy') { 'update' } else { $Command }
        if (-not (Invoke-Lab $remote)) { exit 1 }
    }
}
