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
APP="$HOME/Library/Application Support/MEGAzine BBS"
PLIST="$HOME/Library/LaunchAgents/org.megazine.bbs-files.plist"
# Keep the files where they already are (move-to-disk.sh may have put them on another disk), unless told otherwise.
CUR="$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:BBS_FILES_ROOT' "$PLIST" 2>/dev/null || true)"
ROOT="${BBS_FILES_ROOT:-${CUR:-$HOME/BBSFiles}}"
# Files on an external disk: it must be plugged in now, or mkdir would quietly make the folder on the Mac's own disk.
case "$ROOT" in /Volumes/*)
  VOL="/Volumes/$(echo "${ROOT#/Volumes/}" | cut -d/ -f1)"
  if ! mount | grep -q " on $VOL ("; then echo "$VOL isn't plugged in. Plug it in, then run this again."; exit 1; fi ;;
esac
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

# On another disk, macOS first asks whether python3 may use a removable volume, and the server's first look at the
# disk waits on that answer: give it a while, then restart the server once so it starts fresh with the permission.
ok=""
for try in 1 2; do
  if curl -fsS -m 60 -H "Authorization: Bearer $(cat "$CONF/token")" http://127.0.0.1:8787/_status >/dev/null; then ok=1; break; fi
  [ "$try" = 1 ] && { echo "Waiting on the file drive. If macOS asks whether python3 can use files on a removable volume, click Allow."
                      launchctl kickstart -k "gui/$(id -u)/org.megazine.bbs-files"; sleep 2; }
done
if [ -n "$ok" ]; then
  echo "File drive is running: $ROOT, on 127.0.0.1:8787 (log: ~/Library/Logs/bbs-files.log)"
else
  echo "The file drive didn't answer. Look in ~/Library/Logs/bbs-files.log"; exit 1
fi
pbcopy < "$CONF/token"
echo
echo "The token is on your clipboard. Paste it into Cloudflare as the Worker secret FILE_SERVER_TOKEN"
echo "(dash.cloudflare.com > Workers & Pages > bbs > Settings > Variables and Secrets > Add, type Secret)."
echo "Next: the tunnel. See README.md, step 3."
