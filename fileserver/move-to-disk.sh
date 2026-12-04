#!/bin/bash
# Moves the board's files to another disk and points the file server there.
#   ./move-to-disk.sh /Volumes/MEGA
# Copies everything into <disk>/BBSFiles, checks the copy, restarts the file server on it, and keeps the
# old folder as ~/BBSFiles-moved-<date> until you delete it yourself. Run it again any time: it picks up where it left off.
set -euo pipefail
cd "$(dirname "$0")"
DISK="${1:?Which disk? e.g.  ./move-to-disk.sh /Volumes/MEGA}"
DISK="${DISK%/}"
PLIST="$HOME/Library/LaunchAgents/org.megazine.bbs-files.plist"
OLD="$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:BBS_FILES_ROOT' "$PLIST" 2>/dev/null || echo "$HOME/BBSFiles")"
NEW="$DISK/BBSFiles"

mount | grep -q " on $DISK (" || { echo "$DISK isn't plugged in."; exit 1; }
[ "$OLD" != "$NEW" ] || { echo "The board's files are already on $DISK."; exit 0; }
[ -d "$OLD" ] || { echo "Can't find the current files folder ($OLD)."; exit 1; }
need=$(du -sk "$OLD" | cut -f1); free=$(df -k "$DISK" | awk 'NR==2{print $4}')
[ "$free" -gt $((need + 20*1024*1024)) ] || { echo "$DISK doesn't have room (needs $((need/1024)) MB plus 20 GB spare)."; exit 1; }
echo "Moving the board's files: $OLD → $NEW ($((need/1024)) MB)"

# Stop the server so nothing changes mid-copy; the board says "off-line" and uses its back-up copies meanwhile.
launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
mkdir -p "$NEW"
rsync -rt --exclude '.part-*' --exclude '.DS_Store' "$OLD/" "$NEW/"   # -rt: exFAT keeps no owners or permissions
sync

# Check: same files, same sizes.
list() { (cd "$1" && find . -type f ! -name '.part-*' ! -name '.DS_Store' ! -name '._*' -exec stat -f '%z %N' {} + | sort); }
if ! diff <(list "$OLD") <(list "$NEW") >/dev/null; then
  echo "The copy doesn't match the original. Nothing was switched; the files are still in $OLD."
  launchctl bootstrap "gui/$(id -u)" "$PLIST"; exit 1
fi
echo "Copied and checked: $(list "$NEW" | wc -l | tr -d ' ') files."

BBS_FILES_ROOT="$NEW" ./install.sh
KEEP="$HOME/BBSFiles-moved-$(date +%Y%m%d)"
[ "$OLD" = "$HOME/BBSFiles" ] && mv "$OLD" "$KEEP" && echo "The old folder is now $KEEP. Delete it once you're happy."
echo
echo "Done: the board's files live on $DISK. If macOS asks whether python3 may use files on a removable"
echo "volume, click Allow, or the board can't reach them."
