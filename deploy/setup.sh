#!/usr/bin/env bash
# Oak Hills Scramble: one-time setup on an Ubuntu server on Google Cloud. Run with sudo.
# Works on a fresh server of its own (installs Node.js and the Caddy web front door), and also beside another app
# that already uses Caddy (it then only adds the golf address and leaves the rest alone).
# Safe to run again. Optional first argument: the address to use (golf.example.com) once that name points here.
set -euo pipefail
REPO="${GOLF_REPO:-https://github.com/dereksummerlin-hub/oak-hills-scramble.git}"
PORT=3100
log() { echo; echo "==> $*"; }

[ "$(id -u)" = 0 ] || { echo "Please run with sudo."; exit 1; }
export DEBIAN_FRONTEND=noninteractive

if [ "$(awk '/MemTotal/{print int($2/1024)}' /proc/meminfo)" -lt 1500 ] && ! swapon --show | grep -q .; then
  log "Memory: adding swap space (the server is small)"
  fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

NEED=""
command -v git >/dev/null || NEED="$NEED git"
command -v curl >/dev/null || NEED="$NEED curl"
command -v gpg >/dev/null || NEED="$NEED gnupg"
if [ -n "$NEED" ] || ! command -v node >/dev/null || ! command -v caddy >/dev/null; then
  log "Installing what the app needs (Node.js, Caddy, git)"
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl gnupg git debian-keyring debian-archive-keyring apt-transport-https >/dev/null
fi
if ! command -v node >/dev/null || [ "$(node -v | cut -c2-3)" -lt 22 ]; then
  if [ -d /opt/lvd ]; then echo "Node.js 22 is missing on a server that runs another app. Stopping rather than changing it."; exit 1; fi
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
FRESH_CADDY=no
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq && apt-get install -y -qq caddy >/dev/null
  FRESH_CADDY=yes
fi
echo "Node $(node -v), $(caddy version | cut -d' ' -f1)"
if ss -ltn 2>/dev/null | grep -q ":$PORT " && ! systemctl is-active -q oak-hills-golf; then echo "Port $PORT is already used by something else on this server."; exit 1; fi

HOST="${1:-}"
if [ -z "$HOST" ] && [ -f /opt/golf/host ]; then HOST="$(cat /opt/golf/host)"; fi
if [ -z "$HOST" ]; then
  IP="$(curl -fs -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip || true)"
  [ -n "$IP" ] || { echo "Could not read this server's public IP. Run again with an address: sudo bash setup.sh golf.example.com"; exit 1; }
  HOST="golf.${IP//./-}.sslip.io"
fi
[[ "$HOST" =~ ^[a-z0-9.-]+\.[a-z]{2,}$ ]] || { echo "Give the address in lower case without https://, for example golf.example.com"; exit 1; }

log "Folders and a user for the golf app"
id golf >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin golf
mkdir -p /opt/golf/data
echo "$HOST" > /opt/golf/host
echo "$REPO" > /opt/golf/source
if [ ! -s /opt/golf/data/host-pin ]; then shuf -i 100000-999999 -n 1 > /opt/golf/data/host-pin; fi
chown -R golf:golf /opt/golf/data
chmod 700 /opt/golf/data; chmod 600 /opt/golf/data/host-pin

if [ "$FRESH_CADDY" = yes ]; then
  log "Web address https://$HOST"
  printf '# Oak Hills Scramble\n%s {\n\tencode gzip\n\treverse_proxy 127.0.0.1:%s\n}\n' "$HOST" "$PORT" > /etc/caddy/Caddyfile
  systemctl enable -q caddy; systemctl restart caddy
fi
timedatectl set-timezone America/New_York 2>/dev/null || true

log "Checking GitHub can be read"
if ! git ls-remote "$REPO" HEAD >/dev/null 2>&1; then
  echo "This server cannot read $REPO."
  echo "Make the repository public on GitHub (Settings, General, Danger zone, Change visibility), then run this again."
  echo "The repository holds only the app's code. Scores, cell numbers and the host PIN stay on this server."
  exit 1
fi

log "Service and updater"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
git clone -q --depth 1 "$REPO" "$TMP/src"
install -m 755 -o root -g root "$TMP/src/deploy/golf-fetch.sh" /usr/local/sbin/golf-fetch.sh
cat > /etc/systemd/system/oak-hills-golf.service <<UNIT
[Unit]
Description=Oak Hills Scramble
After=network-online.target
Wants=network-online.target

[Service]
User=golf
WorkingDirectory=/opt/golf/app
Environment=NODE_ENV=production
Environment=PORT=$PORT
Environment=BIND=127.0.0.1
Environment=DATA_DIR=/opt/golf/data
Environment=NODE_OPTIONS=--max-old-space-size=96
ExecStart=/usr/bin/node /opt/golf/app/server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/opt/golf/data

[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/systemd/system/golf-fetch.service <<UNIT
[Unit]
Description=Oak Hills Scramble: look for a newer version on GitHub
After=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/golf-fetch.sh
UNIT
cat > /etc/systemd/system/golf-fetch.timer <<UNIT
[Unit]
Description=Oak Hills Scramble: look for a newer version every two minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=2min
AccuracySec=15s

[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable -q oak-hills-golf
rm -f /opt/golf/last-commit

log "Installing the app and opening its address"
/usr/local/sbin/golf-fetch.sh || true
systemctl enable -q --now golf-fetch.timer

echo
if [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/health" || true)" = 200 ]; then
  echo "DONE. The golf app is running."
  echo "Link to text to the teams: https://$HOST"
  echo "Host PIN: $(cat /opt/golf/data/host-pin)"
  echo "(The secure padlock can take a minute to appear the first time.)"
else
  echo "The golf app did not start. Last lines of the log:"
  cat /opt/golf/fetch-status.txt 2>/dev/null || true
  journalctl -u oak-hills-golf -n 20 --no-pager || true
  exit 1
fi
