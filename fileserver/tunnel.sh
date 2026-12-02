#!/bin/bash
# Opens the Cloudflare Tunnel for the MEGAzine BBS file drive and keeps it running at login.
# Run after install.sh:   ./tunnel.sh files.megazine.org
# (Run `cloudflared tunnel login` first; it picks the domain in your browser.)
set -euo pipefail
HOST="${1:?usage: ./tunnel.sh files.yourdomain.com}"
command -v cloudflared >/dev/null || { echo "Install it first:  brew install cloudflared"; exit 1; }
[ -f "$HOME/.cloudflared/cert.pem" ] || { echo "Log in first:  cloudflared tunnel login"; exit 1; }

NAME=bbs-files
tid() { cloudflared tunnel list -o json 2>/dev/null | /usr/bin/python3 -c "import sys,json; t=[x['id'] for x in json.load(sys.stdin) or [] if x['name']=='$NAME']; print(t[0] if t else '')"; }
ID="$(tid)"
if [ -z "$ID" ]; then cloudflared tunnel create "$NAME" >/dev/null; ID="$(tid)"; fi
echo "Tunnel $NAME: $ID"

cloudflared tunnel route dns "$NAME" "$HOST" || echo "(DNS record for $HOST may already exist; carrying on)"

cat > "$HOME/.cloudflared/config.yml" <<CONF
tunnel: $ID
credentials-file: $HOME/.cloudflared/$ID.json
ingress:
  - hostname: $HOST
    service: http://127.0.0.1:8787
  - service: http_status:404
CONF

# Run the tunnel as our own login service. (`cloudflared service install` starts cloudflared without
# naming the tunnel, which newer versions refuse to run, so it loops printing "use cloudflared tunnel run".)
cloudflared service uninstall >/dev/null 2>&1 || true
CF="$(command -v cloudflared)"
PLIST="$HOME/Library/LaunchAgents/org.megazine.bbs-tunnel.plist"
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>org.megazine.bbs-tunnel</string>
  <key>ProgramArguments</key>
  <array><string>$CF</string><string>tunnel</string><string>--config</string><string>$HOME/.cloudflared/config.yml</string><string>run</string><string>$NAME</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/bbs-tunnel.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/bbs-tunnel.log</string>
</dict>
</plist>
PL
launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Waiting for the tunnel..."
for i in $(seq 1 30); do
  if [ "$(curl -s -o /dev/null -w '%{http_code}' "https://$HOST/_status")" = "401" ]; then
    echo "Tunnel is up: https://$HOST (it refused you without the token, which is right)."
    exit 0
  fi
  sleep 2
done
echo "Last lines of ~/Library/Logs/bbs-tunnel.log:"; tail -5 "$HOME/Library/Logs/bbs-tunnel.log" 2>/dev/null
echo "The tunnel didn't answer yet. Give it a minute and try:  curl https://$HOST/_status   (want: no)"
