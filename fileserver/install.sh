#!/bin/bash
# Sets up the MEGAzine BBS file drive on this Mac: a folder for the files, a secret token,
# and a background service (launchd) that starts the file server at login and keeps it running.
# Run it from this folder:  ./install.sh      (run it again any time; it keeps your files and token)
set -euo pipefail
cd "$(dirname "$0")"

PY="$(command -v python3 || true)"
if [ -z "$PY" ] || ! "$PY" -c 'import sys; sys.exit(sys.version_info < (3, 9))' 2>/dev/null; then
  echo "Needs Python 3.9+. Run:  xcode-select --install   then run this again."; exit 1
fi

CONF="$HOME/.bbs-files"
ROOT="${BBS_FILES_ROOT:-$HOME/BBSFiles}"
APP="$HOME/Library/Application Support/MEGAzine BBS"
PLIST="$HOME/Library/LaunchAgents/org.megazine.bbs-files.plist"
mkdir -p "$CONF" "$ROOT" "$APP" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
chmod 700 "$CONF"

if [ ! -s "$CONF/token" ]; then
  ( umask 077; openssl rand -hex 32 > "$CONF/token" )
  echo "Made a new token in $CONF/token"
fi
cp bbs_files.py "$APP/bbs_files.py"

sed -e "s#__PY__#$PY#g" -e "s#__APP__#$APP#g" -e "s#__ROOT__#$ROOT#g" -e "s#__HOME__#$HOME#g" \
  org.megazine.bbs-files.plist > "$PLIST"
launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
sleep 1

if curl -fsS -H "Authorization: Bearer $(cat "$CONF/token")" http://127.0.0.1:8787/_status >/dev/null; then
  echo "File drive is running: $ROOT, on 127.0.0.1:8787 (log: ~/Library/Logs/bbs-files.log)"
else
  echo "The file drive didn't answer. Look in ~/Library/Logs/bbs-files.log"; exit 1
fi
pbcopy < "$CONF/token"
echo
echo "The token is on your clipboard. Paste it into Cloudflare as the Worker secret FILE_SERVER_TOKEN"
echo "(dash.cloudflare.com > Workers & Pages > bbs > Settings > Variables and Secrets > Add, type Secret)."
echo "Next: the tunnel. See README.md, step 3."
