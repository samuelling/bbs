#!/usr/bin/env python3
"""MEGAzine BBS file drive: the board's shared files, kept on the SysOp's own computer.

The board (a Cloudflare Worker) talks to this over a Cloudflare Tunnel. It only ever does:

  GET    /<key>          send a file           HEAD /<key>   is it here, and how big
  PUT    /<key>          store a file          DELETE /<key> remove it
  POST   /_fetch         {"key": "...", "url": "https://..."}: download a file from its outside home
                         into <key> (in the background); used to bring linked files home
  GET    /_status        free space, file count, fetches still running

Every request needs "Authorization: Bearer <token>". The token lives in ~/.bbs-files/token
(made by install.sh) and the same value is set as FILE_SERVER_TOKEN on the Worker.
Listens on 127.0.0.1 only, so nothing on the local network can reach it; only the tunnel can.

Standard library only. Python 3.9 or later.
"""
import hmac, json, os, shutil, sys, tempfile, threading, time, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse

HOME = os.path.expanduser("~")
CONF_DIR = os.environ.get("BBS_FILES_CONF", os.path.join(HOME, ".bbs-files"))
ROOT = os.path.realpath(os.environ.get("BBS_FILES_ROOT", os.path.join(HOME, "BBSFiles")))
PORT = int(os.environ.get("BBS_FILES_PORT", "8787"))
MAX_FILE = int(os.environ.get("BBS_FILES_MAX_MB", "4096")) * 1048576     # largest single file
KEEP_FREE = int(os.environ.get("BBS_FILES_KEEP_FREE_GB", "20")) * 1073741824  # refuse writes below this
CHUNK = 1 << 20
DEV_HTTP = os.environ.get("BBS_FILES_DEV") == "1"   # testing only: lets _fetch pull from a local board

def load_token():
    t = os.environ.get("BBS_FILES_TOKEN")
    if not t:
        with open(os.path.join(CONF_DIR, "token")) as f:
            t = f.read().strip()
    if len(t) < 32:
        sys.exit("bbs_files: token is too short (want 32+ characters). Run install.sh again.")
    return t

TOKEN = load_token().encode()
FETCHES = {}            # key -> {"url", "state": running|done|failed, "error", "bytes"}
FETCH_LOCK = threading.Lock()
FETCH_SLOTS = threading.Semaphore(3)

def log(*a):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), *a, flush=True)

def path_for(key):
    """Map a key like f/12/GAME.ZIP to a file under ROOT, refusing anything that escapes it."""
    key = key.lstrip("/")
    parts = key.split("/")
    if not key or len(key) > 400 or any(p in ("", ".", "..") or p.startswith(".") or "\\" in p or "\0" in p for p in parts):
        return None
    p = os.path.realpath(os.path.join(ROOT, *parts))
    return p if p.startswith(ROOT + os.sep) else None

def volume_of(path):
    """The external disk a path lives on (/Volumes/MEGA for /Volumes/MEGA/BBSFiles), or None for the Mac's own disk."""
    parts = path.split(os.sep)
    return os.sep.join(parts[:3]) if len(parts) > 2 and parts[1] == "Volumes" else None

VOLUME = volume_of(ROOT)

def drive_ready():
    """Is the files folder really there? On an external disk that isn't plugged in, /Volumes/<name> is missing
    or is just an empty folder on the Mac's own disk: never write there, or files would land on the wrong disk."""
    if VOLUME and not os.path.ismount(VOLUME):
        return False
    return os.path.isdir(ROOT)

NOT_MOUNTED = "the files disk isn't plugged in\n"

def free_bytes():
    return shutil.disk_usage(ROOT).free

def write_stream(dest, read, size):
    """Copy `size` bytes from read() into dest, atomically: a half-written file never shows up."""
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".part-", dir=os.path.dirname(dest))
    got = 0
    try:
        with os.fdopen(fd, "wb") as out:
            while size is None or got < size:
                chunk = read(CHUNK if size is None else min(CHUNK, size - got))
                if not chunk:
                    break
                got += len(chunk)
                if got > MAX_FILE:
                    raise ValueError("file is bigger than the drive takes")
                out.write(chunk)
        if size is not None and got != size:
            raise ValueError("short transfer (%d of %d bytes)" % (got, size))
        os.replace(tmp, dest)
        return got
    except BaseException:
        try: os.unlink(tmp)
        except OSError: pass
        raise

def fetch_job(key, url, dest):
    with FETCH_SLOTS:
        try:
            req = urllib.request.Request(url, headers={"user-agent": "MEGAzine-BBS file drive"})
            with urllib.request.urlopen(req, timeout=60) as r:
                n = r.headers.get("content-length")
                n = int(n) if n and n.isdigit() else None
                if n and n > MAX_FILE: raise ValueError("file is bigger than the drive takes")
                if not drive_ready(): raise ValueError("the files disk isn't plugged in")
                if free_bytes() - (n or 0) < KEEP_FREE: raise ValueError("drive is nearly full")
                got = write_stream(dest, r.read, n)
            with FETCH_LOCK: FETCHES[key].update(state="done", bytes=got)
            log("fetched", key, got, "bytes from", url)
        except Exception as e:
            with FETCH_LOCK: FETCHES[key].update(state="failed", error=str(e)[:200])
            log("fetch failed", key, url, e)

class Handler(BaseHTTPRequestHandler):
    server_version = "MEGAzineFiles/1"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *a):
        pass  # requests are logged by hand, below, without query strings or tokens

    def reply(self, code, body=b"", ctype="text/plain", extra=None):
        if isinstance(body, (dict, list)):
            body, ctype = json.dumps(body).encode(), "application/json"
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(body)))
        for k, v in (extra or {}).items(): self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD": self.wfile.write(body)

    def authed(self):
        h = self.headers.get("authorization", "")
        ok = h.startswith("Bearer ") and hmac.compare_digest(h[7:].strip().encode(), TOKEN)
        if not ok:
            # Refuse, and hang up so an unread body can't confuse the next request.
            self.close_connection = True
            self.reply(401, "no\n")
        return ok

    def key(self):
        return unquote(urlparse(self.path).path)

    def ready(self):
        if drive_ready(): return True
        self.close_connection = True
        self.reply(503, NOT_MOUNTED)             # the board reads 5xx as "the drive is off-line" and falls back
        return False

    def do_HEAD(self): self.do_GET()

    def do_GET(self):
        if not self.authed() or not self.ready(): return
        k = self.key()
        if k == "/_status":
            with FETCH_LOCK:
                running = sum(1 for j in FETCHES.values() if j["state"] == "running")
                failed = {k2: j["error"] for k2, j in FETCHES.items() if j["state"] == "failed"}
            files = sum(len([f for f in fs if not f.startswith(".")]) for _, _, fs in os.walk(ROOT))
            return self.reply(200, {"ok": True, "free": free_bytes(), "files": files, "fetching": running, "failed": failed})
        p = path_for(k)
        if not p or not os.path.isfile(p): return self.reply(404, "not here\n")
        size = os.path.getsize(p)
        self.send_response(200)
        self.send_header("content-type", "application/octet-stream")
        self.send_header("content-length", str(size))
        self.end_headers()
        if self.command == "HEAD": return
        with open(p, "rb") as f:
            shutil.copyfileobj(f, self.wfile, CHUNK)
        log("sent", k, size)

    def do_PUT(self):
        if not self.authed() or not self.ready(): return
        k, p = self.key(), path_for(self.key())
        n = self.headers.get("content-length")
        if not p: return self.reply(400, "bad key\n")
        if not (n and n.isdigit()): return self.reply(411, "need a content-length\n")
        n = int(n)
        if n > MAX_FILE: return self.reply(413, "too big\n")
        if free_bytes() - n < KEEP_FREE: return self.reply(507, "drive is nearly full\n")
        try:
            write_stream(p, self.rfile.read, n)
        except Exception as e:
            self.close_connection = True
            return self.reply(400, "transfer failed: %s\n" % e)
        log("stored", k, n)
        self.reply(201, "ok\n")

    def do_DELETE(self):
        if not self.authed() or not self.ready(): return
        k, p = self.key(), path_for(self.key())
        if p and os.path.isfile(p):
            os.unlink(p)
            d = os.path.dirname(p)                   # tidy now-empty f/<id>/ folders
            while d != ROOT and not os.listdir(d):
                os.rmdir(d); d = os.path.dirname(d)
            log("deleted", k)
        self.reply(204)

    def do_POST(self):
        if not self.authed() or not self.ready(): return
        if self.key() != "/_fetch": return self.reply(404, "no\n")
        n = int(self.headers.get("content-length") or 0)
        try:
            req = json.loads(self.rfile.read(min(n, 8192)) or b"{}")
            key, url = str(req["key"]), str(req["url"])
        except Exception:
            return self.reply(400, "want {key, url}\n")
        p = path_for(key)
        if not p: return self.reply(400, "bad key\n")
        if not (url.startswith("https://") or (DEV_HTTP and url.startswith("http://127.0.0.1:"))): return self.reply(400, "https only\n")
        if os.path.isfile(p): return self.reply(200, {"state": "done", "bytes": os.path.getsize(p)})
        with FETCH_LOCK:
            job = FETCHES.get(key)
            if job and job["state"] == "running": return self.reply(202, {"state": "running"})
            FETCHES[key] = {"url": url, "state": "running", "error": None, "bytes": 0}
        threading.Thread(target=fetch_job, args=(key, url, p), daemon=True).start()
        self.reply(202, {"state": "running"})

class Server(ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        log("dropped a connection:", sys.exc_info()[1])     # a caller hung up mid-transfer; no traceback

def main():
    if not VOLUME:
        os.makedirs(ROOT, exist_ok=True)         # on the Mac's own disk: make the folder if it's new
    elif not drive_ready():
        log("waiting: %s isn't plugged in (or has no %s folder); answering 'off-line' until it is" % (VOLUME, ROOT))
    srv = Server(("127.0.0.1", PORT), Handler)
    srv.daemon_threads = True
    log("MEGAzine BBS file drive: %s on 127.0.0.1:%d" % (ROOT, PORT))
    srv.serve_forever()

if __name__ == "__main__":
    main()
