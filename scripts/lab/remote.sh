#!/usr/bin/env bash
# Runs on the lab computer. lab.ps1 copies it to ~/.rabtradebot/remote.sh and calls it over SSH.
# Works without sudo. A PM2 home of its own keeps it away from other PM2 apps of this account.
set -eo pipefail

APP=rabtradebot
APP_DIR="$HOME/rabtradebot"
TOOLS_DIR="$HOME/.rabtradebot"
REPO=https://github.com/rab781/RabTradebot.git
NVM_VERSION=v0.40.3
export PM2_HOME="$TOOLS_DIR/pm2"
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"

say() { printf '\n==> %s\n' "$*"; }
die() { printf '\nGAGAL: %s\n' "$*" >&2; exit 1; }

use_node() {
  [ -s "$NVM_DIR/nvm.sh" ] || die "Node belum terpasang. Jalankan dulu: lab.ps1 install"
  # shellcheck disable=SC1091
  . "$NVM_DIR/nvm.sh" --no-use
  cd "$APP_DIR" 2>/dev/null || die "Bot belum terpasang. Jalankan dulu: lab.ps1 install"
  nvm use --silent >/dev/null || die "Versi Node di .nvmrc belum terpasang. Jalankan: lab.ps1 install"
}
pm2() { node "$APP_DIR/node_modules/pm2/bin/pm2" "$@"; }
app_pid() { pm2 pid "$APP" 2>/dev/null | grep -E '^[1-9][0-9]*$' | tail -1 || true; }
web_port() { { grep -E '^WEB_PORT=' "$APP_DIR/.env" 2>/dev/null || echo WEB_PORT=3000; } | tail -1 | cut -d= -f2 | tr -cd '0-9'; }
# Two running bots with one Telegram token block each other, so an old copy must be found first.
other_bots() {
  local mine
  mine="$(app_pid 2>/dev/null || true)"
  ps -eo pid=,user=,args= | grep '[e]nhancedBot' | awk -v mine="${mine:-0}" '$1 != mine' || true
}
backup_db() {
  [ -f "$APP_DIR/prisma/dev.db" ] || return 0
  mkdir -p "$APP_DIR/backups"
  cp "$APP_DIR/prisma/dev.db" "$APP_DIR/backups/dev-$(date +%Y%m%d-%H%M%S).db"
}

cmd_check() {
  say "Komputer"
  echo "user $(whoami) di $(hostname), $(. /etc/os-release && echo "$PRETTY_NAME"), $(uname -m)"
  echo "zona waktu $(date +%Z), menyala sejak $(uptime -s 2>/dev/null || echo '?')"
  free -h | awk '/^Mem/ {print "memori bebas " $7 " dari " $2}'
  df -h "$HOME" | awk 'NR==2 {print "disk bebas " $4 " dari " $2}'
  for tool in git curl crontab; do
    if command -v "$tool" >/dev/null; then echo "$tool: ada"; else echo "$tool: TIDAK ADA, minta admin lab memasangnya"; fi
  done
  echo "font untuk tulisan di chart: $(fc-list 2>/dev/null | wc -l) (0 berarti tulisan chart bisa kosong)"
  for host in api.telegram.org testnet.binance.vision data-api.binance.vision github.com; do
    if curl -s -o /dev/null -m 10 "https://$host"; then echo "koneksi $host: ok"; else echo "koneksi $host: GAGAL"; fi
  done
  say "Bot lama di komputer ini"
  local found=0 old="$HOME/jupyterhub-server/test/RabTradebot"
  if [ -n "$(other_bots)" ]; then found=1; echo "SEDANG BERJALAN:"; other_bots; fi
  if [ -d "$old" ]; then found=1; echo "folder lama: $old (tidak disentuh)"; fi
  if systemctl is-enabled rabtradebot >/dev/null 2>&1; then found=1; echo "service systemd 'rabtradebot' aktif saat boot"; fi
  [ "$found" = 1 ] || echo "tidak ada"
  say "Instalasi baru"
  if [ -d "$APP_DIR/.git" ]; then echo "$APP_DIR, versi $(git -C "$APP_DIR" log -1 --format='%h %s')"; else echo "belum terpasang"; fi
}

build() {
  if [ ! -d node_modules ] || [ "$(cat "$TOOLS_DIR/lock.sha" 2>/dev/null)" != "$(sha256sum package-lock.json)" ]; then
    say "Memasang paket npm (beberapa menit)"
    # Finished downloads stay in the npm cache, so a retry after a dropped connection is short.
    local try
    for try in 1 2 3; do
      npm ci --include=dev --no-audit --no-fund --loglevel=error && break
      [ "$try" -lt 3 ] || die "Paket npm tidak terpasang. Cek koneksi komputer lab, lalu ulangi perintah ini."
      echo "Gagal, mencoba lagi ($try/3)"
    done
    sha256sum package-lock.json > "$TOOLS_DIR/lock.sha"
  fi
  say "Build"
  npm run build
}

cmd_install() {
  for tool in git curl; do command -v "$tool" >/dev/null || die "$tool tidak ada, minta admin lab memasangnya"; done
  if [ -d "$APP_DIR/.git" ]; then
    say "Memperbarui kode"
    git -C "$APP_DIR" pull --ff-only
  else
    [ ! -e "$APP_DIR" ] || die "$APP_DIR sudah ada tapi bukan hasil instalasi ini. Pindahkan dulu foldernya."
    say "Mengambil kode"
    git clone "$REPO" "$APP_DIR"
  fi
  chmod 700 "$APP_DIR" "$TOOLS_DIR"
  if [ ! -s "$NVM_DIR/nvm.sh" ]; then
    say "Memasang nvm $NVM_VERSION"
    mkdir -p "$NVM_DIR"
    curl -fsSL "https://raw.githubusercontent.com/nvm-sh/nvm/$NVM_VERSION/install.sh" -o "$TOOLS_DIR/nvm-install.sh"
    PROFILE=/dev/null bash "$TOOLS_DIR/nvm-install.sh" >/dev/null
  fi
  # shellcheck disable=SC1091
  . "$NVM_DIR/nvm.sh" --no-use
  cd "$APP_DIR"
  say "Memasang Node $(cat .nvmrc)"
  nvm install >/dev/null
  build
  say "Terpasang di $APP_DIR. Bot belum dijalankan."
}

# Creates the target first, so the secrets never exist with open permissions.
cmd_prepare() {
  use_node
  [ -z "$(other_bots)" ] || { other_bots; die "Bot lain sedang berjalan di komputer ini. Hentikan dulu."; }
  [ -z "$(app_pid)" ] || die "Bot sudah berjalan di komputer lab."
  umask 077
  rm -rf "$TOOLS_DIR/incoming"
  mkdir -p "$TOOLS_DIR/incoming"
}

cmd_receive() {
  use_node
  local in="$TOOLS_DIR/incoming"
  [ -s "$in/.env" ] && [ -s "$in/dev.db" ] || die "File .env atau database belum terkirim lengkap."
  backup_db
  umask 077
  # The lab network is shared: the dashboard listens on this computer only, and is opened through SSH.
  { tr -d '\r' < "$in/.env" | grep -v '^WEB_HOST='; echo 'WEB_HOST=127.0.0.1'; } > "$APP_DIR/.env"
  rm -f "$APP_DIR/prisma/dev.db-wal" "$APP_DIR/prisma/dev.db-shm"
  mv "$in/dev.db" "$APP_DIR/prisma/dev.db"
  if [ -s "$in/dev.db-wal" ]; then mv "$in/dev.db-wal" "$APP_DIR/prisma/dev.db-wal"; fi
  rm -rf "$in"
  chmod 600 "$APP_DIR/.env" "$APP_DIR/prisma/dev.db"
}

cmd_start() {
  use_node
  [ -f .env ] || die ".env belum ada di komputer lab. Jalankan: lab.ps1 move"
  [ -z "$(other_bots)" ] || { other_bots; die "Bot lain sedang berjalan di komputer ini. Hentikan dulu."; }
  npx prisma migrate deploy
  mkdir -p logs
  if [ -n "$(app_pid)" ]; then pm2 restart "$APP" --update-env >/dev/null; else pm2 start ecosystem.config.js --env production >/dev/null; fi
  pm2 save --force >/dev/null
  if command -v crontab >/dev/null; then
    { crontab -l 2>/dev/null | grep -v "$TOOLS_DIR/remote.sh" || true; echo "@reboot bash $TOOLS_DIR/remote.sh boot >> $TOOLS_DIR/boot.log 2>&1"; } | crontab -
  else
    echo "PERINGATAN: crontab tidak ada, bot tidak menyala sendiri setelah komputer lab restart."
  fi
  say "Menunggu bot siap"
  local first port i
  first="$(app_pid)"
  port="$(web_port)"
  for i in $(seq 1 45); do
    if curl -s -o /dev/null -m 3 "http://127.0.0.1:$port/dashboard/"; then break; fi
    sleep 1
  done
  sleep 5
  if [ -z "$first" ] || [ "$(app_pid)" != "$first" ] || ! curl -s -o /dev/null -m 5 "http://127.0.0.1:$port/dashboard/"; then
    tail -n 25 logs/pm2-error.log 2>/dev/null || true
    die "Bot tidak menyala dengan benar."
  fi
  echo "Bot menyala (pid $first)."
}

cmd_stop() {
  use_node
  pm2 delete "$APP" >/dev/null 2>&1 || true
  pm2 save --force >/dev/null
  if command -v crontab >/dev/null; then { crontab -l 2>/dev/null | grep -v "$TOOLS_DIR/remote.sh" || true; } | crontab -; fi
  echo "Bot di komputer lab berhenti dan tidak menyala lagi saat boot."
}

cmd_update() {
  use_node
  local before
  before="$(git log -1 --format=%h)"
  say "Mengambil kode terbaru"
  git pull --ff-only
  nvm install >/dev/null
  build
  if [ -n "$(app_pid)" ]; then
    backup_db
    cmd_start
  else
    echo "Bot tidak sedang berjalan, jadi tidak dijalankan."
  fi
  say "Versi $before -> $(git log -1 --format='%h %s')"
}

cmd_status() {
  use_node
  echo "versi: $(git log -1 --format='%h %s')"
  if [ -z "$(app_pid)" ]; then echo "bot: MATI"; return 0; fi
  pm2 describe "$APP" | grep -E 'status|uptime|restarts' | tr -d '│' | sed 's/  */ /g'
  echo "dashboard: $(curl -s -o /dev/null -m 5 -w '%{http_code}' "http://127.0.0.1:$(web_port)/dashboard/" || true)"
}

cmd_boot() {
  date
  use_node
  [ -z "$(app_pid)" ] || { echo "sudah berjalan"; return 0; }
  # The bot does not retry Telegram by itself, so wait for the network.
  for _ in $(seq 1 60); do curl -s -o /dev/null -m 5 https://api.telegram.org && break; sleep 5; done
  cmd_start
}

case "${1:-}" in
  check | install | prepare | receive | start | stop | update | status | boot) "cmd_$1" ;;
  restart) cmd_start ;;
  logs) use_node; pm2 logs "$APP" --lines "${2:-50}" ;;
  port) web_port ;;
  *) die "Perintah tidak dikenal: ${1:-kosong}" ;;
esac
