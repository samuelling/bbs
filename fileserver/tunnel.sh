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

cloudflared service uninstall >/dev/null 2>&1 || true
cloudflared service install
echo "Waiting for the tunnel..."
for i in $(seq 1 30); do
  if [ "$(curl -s -o /dev/null -w '%{http_code}' "https://$HOST/_status")" = "401" ]; then
    echo "Tunnel is up: https://$HOST (it refused you without the token, which is right)."
    exit 0
  fi
  sleep 2
done
echo "The tunnel didn't answer yet. Give it a minute and try:  curl https://$HOST/_status   (want: no)"
