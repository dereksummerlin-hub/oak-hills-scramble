#!/usr/bin/env bash
# Oak Hills Scramble: run by the server (as root) every two minutes. Looks at the GitHub repository; when there is a
# commit this server does not have, installs it. If the new version does not start, the previous one is put back.
# Scores, cell numbers and the host PIN live in /opt/golf/data and are never touched by an update.
set -uo pipefail
APP=/opt/golf/app
PORT=3100
SRC="$(cat /opt/golf/source 2>/dev/null || true)"
STATUS=/opt/golf/fetch-status.txt
[ -n "$SRC" ] || exit 0
exec 9>/run/golf-fetch.lock
flock -n 9 || exit 0
say() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*" > "$STATUS"; }
answers() { for i in $(seq 1 15); do [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/health" || true)" = 200 ] && return 0; sleep 1; done; return 1; }

# The golf address in the web front door. The events app's own scripts rewrite that file when its address changes,
# so this is checked on every run and put back if it has gone. A bad file is never loaded: the old one is restored.
ensure_address() {
  local host cf=/etc/caddy/Caddyfile
  host="$(cat /opt/golf/host 2>/dev/null || true)"
  [ -n "$host" ] && [ -f "$cf" ] || return 0
  grep -q "^$host {" "$cf" && return 0
  cp -a "$cf" /opt/golf/Caddyfile.before
  printf '\n# Oak Hills Scramble\n%s {\n\tencode gzip\n\treverse_proxy 127.0.0.1:%s\n}\n' "$host" "$PORT" >> "$cf"
  if caddy validate --config "$cf" --adapter caddyfile >/dev/null 2>&1; then systemctl reload caddy || systemctl restart caddy
  else cp -a /opt/golf/Caddyfile.before "$cf"; echo "The golf address could not be added to Caddy; the file was left as it was."; fi
}
ensure_address

REMOTE="$(git ls-remote "$SRC" HEAD 2>/tmp/golf-fetch.err | cut -f1)"
if [ -z "$REMOTE" ]; then say "cannot-reach $(tr '\n' ' ' < /tmp/golf-fetch.err | head -c 160)"; exit 0; fi
LAST="$(cat /opt/golf/last-commit 2>/dev/null || true)"
if [ "$REMOTE" = "$LAST" ] && [ -f "$APP/server.js" ]; then
  systemctl is-active -q oak-hills-golf || systemctl start oak-hills-golf
  say "up-to-date"; exit 0
fi

rm -rf /opt/golf/incoming
if ! git clone -q --depth 1 "$SRC" /opt/golf/incoming 2>/tmp/golf-fetch.err; then say "cannot-download $(tr '\n' ' ' < /tmp/golf-fetch.err | head -c 160)"; exit 0; fi
# Remember this commit whatever happens next, so a version that fails is not retried every two minutes.
echo "$REMOTE" > /opt/golf/last-commit
NEW="$(cat /opt/golf/incoming/VERSION 2>/dev/null || echo "${REMOTE:0:7}")"
if [ ! -f /opt/golf/incoming/server.js ] || [ ! -f /opt/golf/incoming/public/index.html ] || ! node --check /opt/golf/incoming/server.js 2>/dev/null; then
  rm -rf /opt/golf/incoming; say "failed $NEW (incomplete or broken, nothing was changed)"; exit 1
fi

say "installing $NEW"
rm -rf /opt/golf/app.new && mkdir -p /opt/golf/app.new
cp -a /opt/golf/incoming/server.js /opt/golf/incoming/public /opt/golf/incoming/deploy /opt/golf/app.new/
[ -f /opt/golf/incoming/VERSION ] && cp -a /opt/golf/incoming/VERSION /opt/golf/app.new/
rm -rf /opt/golf/incoming
chown -R root:root /opt/golf/app.new && chmod -R a+rX /opt/golf/app.new
systemctl stop oak-hills-golf 2>/dev/null || true
[ -f /opt/golf/data/scores.json ] && cp -a /opt/golf/data/scores.json "/opt/golf/data/scores-before-update.json"
rm -rf /opt/golf/app.prev
[ -d "$APP" ] && mv "$APP" /opt/golf/app.prev
mv /opt/golf/app.new "$APP"
systemctl start oak-hills-golf
if answers; then
  install -m 755 -o root -g root "$APP/deploy/golf-fetch.sh" /usr/local/sbin/golf-fetch.sh
  say "installed $NEW"; exit 0
fi
systemctl stop oak-hills-golf 2>/dev/null || true
rm -rf "$APP"
if [ -d /opt/golf/app.prev ]; then
  mv /opt/golf/app.prev "$APP"; systemctl start oak-hills-golf
  say "failed $NEW (the previous version is running again)"
else
  say "failed $NEW (the app did not start)"
fi
exit 1
