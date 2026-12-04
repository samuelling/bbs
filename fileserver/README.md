# The file drive: board files on your own computer

The board itself stays on Cloudflare, but with this set up, its file areas live in a folder on a
Mac you keep at home (the Mac mini). Think of Cloudflare as the shop counter and the Mini as the
stockroom out back: callers only ever see the counter, and the counter runs to the back for each
file.

- **The file server** (`bbs_files.py`) keeps files in `~/BBSFiles`. It listens only on the Mac
  itself (127.0.0.1), and nothing works without the secret token.
- **A Cloudflare Tunnel** (`cloudflared`) gives the board a private way in. No ports are opened on
  your router.
- **The board** sends uploads to the drive and streams downloads from it. If the Mini is asleep or
  off-line, downloads fall back to a back-up copy (see below), and uploads say the drive is napping.

What you need: the Mini, logged in and set not to sleep, plus a domain whose DNS is on Cloudflare
for the tunnel's address (for example `files.yourdomain.com`). Any domain works. If yours is
registered elsewhere, you can add it to Cloudflare for free and only change its nameservers;
sites it already serves (GitHub Pages, say) keep working once the same DNS records are copied over.

## 1. Get the Mini ready

1. **Python.** In Terminal, run `python3 --version`. If macOS offers to install the developer
   tools, say yes. You need 3.9 or later.
2. **Homebrew** (for `cloudflared`). If you don't have it, follow https://brew.sh.
3. **Keep it awake.** Open System Settings > Energy and turn on *Prevent automatic sleeping when
   the display is off* and *Start up automatically after a power failure*.
4. **Stay logged in.** The file server and the tunnel start when you log in. After a restart
   (an update, a power cut), log back in, or turn on automatic login in System Settings > Users &
   Groups. FileVault blocks automatic login; that's your call.

## 2. Install the file server

```
git clone https://github.com/samuelling/BBS.git ~/BBS
cd ~/BBS/fileserver
./install.sh
```

This script:
- makes `~/BBSFiles` and a random token in `~/.bbs-files/token`, readable only by you;
- installs a background service that starts at login and restarts the server if it stops;
- checks that the server answers, then copies the token to your clipboard.

To store the files on another disk from the start, run `BBS_FILES_ROOT=/Volumes/Big/BBSFiles ./install.sh`
instead. To move them there later, see *Moving the files to another disk* below.

## 3. Open the tunnel

The quick way:

```
brew install cloudflared
cloudflared tunnel login                      # a browser opens: pick the domain
./tunnel.sh files.yourdomain.com              # creates the tunnel, its DNS record and config, starts it
```

`tunnel.sh` does the manual steps below for you. By hand:

```
cloudflared tunnel create bbs-files           # prints a tunnel ID
cloudflared tunnel route dns bbs-files files.yourdomain.com
```

Copy `cloudflared-config.yml` to `~/.cloudflared/config.yml`, then fill in:
- the tunnel ID, in two places;
- your Mac username, in the credentials path;
- the hostname.

Then start the tunnel for good with a login service that runs `cloudflared tunnel run bbs-files`
(`tunnel.sh` writes it as `~/Library/LaunchAgents/org.megazine.bbs-tunnel.plist`; log in
`~/Library/Logs/bbs-tunnel.log`). Don't use `cloudflared service install`: it starts cloudflared without
naming the tunnel, and newer versions just print "use cloudflared tunnel run" and quit.

To check it, run this. A reply of `no` means the tunnel works, since you didn't send the token:

```
curl https://files.yourdomain.com/_status
```

## 4. Connect the board

1. **Token.** In the Cloudflare dashboard, open Workers & Pages > **bbs** > Settings > Variables
   and Secrets, and click Add. Set the type to **Secret** and the name to `FILE_SERVER_TOKEN`, and
   paste the token (it's still on your clipboard; if not, run `pbcopy < ~/.bbs-files/token`).
   Secrets stay in place when the board redeploys.
2. **Address.** In `wrangler.jsonc`, set `"FILE_STORE": "http"`, add
   `"FILE_SERVER_URL": "https://files.yourdomain.com"`, set `STORAGE_QUOTA_MB` to `"0"` (no cap;
   the Mini guards its own disk), and raise `MAX_UPLOAD_MB` if you like (Cloudflare's own limit
   is 100). Push. The board redeploys in about a minute.

## 5. Move the files over

Call the board, log in as SysOp, go to the SysOp console, and press **{D} File drive**. It shows
whether the drive is on-line, how much space is free, and where every file lives.

- **{M} Move the KV uploads onto the drive** copies everything callers have uploaded so far. The
  old Cloudflare copies stay as a back-up. The board only reads them if the drive is missing a
  file or is off-line.
- **{H} Bring the linked files home** has the Mini download every linked file (the Game Packs,
  music, demos, ANSI packs, shipped zips and Image Board pictures) from its original home. This is
  the "make it all local" step. Each file remembers where it came from, which keeps the credit and
  gives a fallback: if the Mini is off-line, the board fetches the file from there instead.
  Big files take a while. If the screen says it's still going, come back later and press {H}
  again.

## Day to day

| What | Where |
| --- | --- |
| The files | `~/BBSFiles`, or `<disk>/BBSFiles` after a move (back it up like anything else) |
| Log | `~/Library/Logs/bbs-files.log` |
| Token | `~/.bbs-files/token` |
| Restart the server | `launchctl kickstart -k gui/$(id -u)/org.megazine.bbs-files` |
| Update the server after a `git pull` | `./install.sh` again (keeps the files, where they are, and the token) |
| Stop it for good | `launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/org.megazine.bbs-files.plist` |

## Moving the files to another disk

Plug the disk in, then:

```
cd ~/BBS/fileserver
./move-to-disk.sh /Volumes/MEGA
```

It stops the file server, copies everything into `/Volumes/MEGA/BBSFiles`, checks that every file
arrived at the same size, and starts the server again on the new folder. If the copy doesn't match,
nothing is switched. The old folder becomes `~/BBSFiles-moved-<date>`; delete it yourself once the
board looks right. While it copies, the board says the drive is off-line and serves its back-up copies.

macOS may ask whether python3 can use files on a removable volume: click **Allow**.

With the files on an external disk, the server checks that the disk is really there before every
request. If it's unplugged, the board says the drive is off-line (and serves back-ups) instead of
the server writing files onto the Mac's own disk. Plug it back in and it carries on, no restart needed.

The server refuses new files once the disk gets below 20 GB free (`BBS_FILES_KEEP_FREE_GB`), and
callers see "hard drive full".

To go back to Cloudflare storage, set `FILE_STORE` back to `"kv"`. Uploads made while the drive was
in charge exist only on the Mini, so copy them back first, or keep the Mini running.
