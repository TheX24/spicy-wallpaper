#!/usr/bin/env python3
"""Spicy Wallpaper on Linux: serves the wallpaper and fakes Wallpaper Engine's media/audio hooks.

  - static files: the wallpaper itself (index.html lives in linux/, the rest in the repo root)
  - /linux/events: Server-Sent Events with audio spectrum (cava), now-playing info and
    position (MPRIS over busctl), the same things WE's listeners would deliver
  - /linux/props.json: project.json's property defaults overlaid with ~/.config/spicy-wallpaper/config.json
  - /linux/proxy: forwards the few Spotify requests spotify.js makes (a normal web page is CORS-blocked)
  - /linux/img: serves the custom idle image from a local path

Only stdlib, plus `cava` and `busctl` on PATH. Binds to loopback only.
"""
import base64
import json
import mimetypes
import os
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HOST = "127.0.0.1"
PORT = int(os.environ.get("SPICY_PORT", "8767"))
ROOT = Path(__file__).resolve().parent.parent
CONFIG = Path(os.environ.get("SPICY_CONFIG", Path.home() / ".config/spicy-wallpaper/config.json"))
AUDIO_FPS = 30  # sync.js's Aligner assumes WE's ~30 callbacks/s
# cava's autosens pushes every song to "loud": spectrum RMS ~0.43-0.58, where WE sits ~0.30-0.42,
# so main.js' liveLoudness (tuned on WE) pinned at 1.0 on ~77% of frames. 0.35 put the live sphere
# at ~0.38-0.62 against the analysis curve's 0.31-0.66 on the same song (measured 2026-12-04).
AUDIO_GAIN = 0.35

STATIC_ROOT_FILES = {"main.js", "sync.js", "spotify.js", "visualizer.js", "style.css"}
STATIC_LINUX_FILES = {"index.html", "shim.js", "span.js"}
PROXY_HOSTS = {"open.spotify.com", "api-partner.spotify.com", "spclient.wg.spotify.com"}
PROXY_HEADERS = {"authorization", "app-platform", "content-type", "accept"}
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif"}
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"


def log(*a):
    print("[spicy]", *a, file=sys.stderr, flush=True)


# ---------------------------------------------------------------------------
# Fan-out to SSE clients, with the latest state replayed to newcomers
# ---------------------------------------------------------------------------

class Hub:
    def __init__(self, on_first=None, on_empty=None):
        self.lock = threading.Lock()
        self.clients = set()
        self.state = {}  # event type -> last payload, for new subscribers
        self.on_first, self.on_empty = on_first, on_empty

    def subscribe(self):
        q = queue.Queue(maxsize=200)
        with self.lock:
            first = not self.clients
            self.clients.add(q)
            for payload in self.state.values():
                q.put_nowait(payload)
        if first and self.on_first:
            self.on_first()
        return q

    def unsubscribe(self, q):
        with self.lock:
            self.clients.discard(q)
            empty = not self.clients
        if empty and self.on_empty:
            self.on_empty()

    def publish(self, kind, data, remember=True):
        payload = json.dumps({"t": kind, **data}, separators=(",", ":"))
        with self.lock:
            if remember:
                self.state[kind] = payload
            for q in list(self.clients):
                try:
                    q.put_nowait(payload)
                except queue.Full:  # a stuck client shouldn't hold up the rest
                    pass

    def has_clients(self):
        with self.lock:
            return bool(self.clients)


# ---------------------------------------------------------------------------
# Audio: cava -> 128 bins (64 "left" then 64 "right", like WE), 0..1
# ---------------------------------------------------------------------------

class Audio:
    def __init__(self, hub):
        self.hub = hub
        self.proc = None
        self.lock = threading.Lock()
        self.cfg_dir = None

    def start(self):
        with self.lock:
            if self.proc or not shutil.which("cava"):
                if not shutil.which("cava"):
                    log("cava not found: no audio reactivity (install it, e.g. `sudo dnf install cava`)")
                return
            self.cfg_dir = tempfile.mkdtemp(prefix="spicy-cava-")
            cfg = Path(self.cfg_dir) / "config"
            # Mono, 64 bars, copied into both halves: cava's stereo layout isn't WE's, and
            # main.js reads bass from both bin 0..5 and 64..69.
            cfg.write_text(
                f"[general]\nbars = 64\nframerate = {AUDIO_FPS}\nautosens = 1\n"
                "[input]\nmethod = pulse\nsource = auto\n"  # Fedora's cava has no native pipewire; pipewire-pulse covers it
                "[output]\nmethod = raw\nraw_target = /dev/stdout\ndata_format = ascii\n"
                "ascii_max_range = 1000\nbar_delimiter = 59\nframe_delimiter = 10\nchannels = mono\n"
                "[smoothing]\nnoise_reduction = 35\n"
            )
            self.proc = subprocess.Popen(["cava", "-p", str(cfg)], stdout=subprocess.PIPE,
                                         stderr=subprocess.DEVNULL, text=True, bufsize=1)
            threading.Thread(target=self._read, args=(self.proc,), daemon=True).start()
            log("cava started")

    def stop(self):
        with self.lock:
            proc, self.proc = self.proc, None
            cfg_dir, self.cfg_dir = self.cfg_dir, None
        if proc:
            proc.terminate()
            log("cava stopped")
        if cfg_dir:
            shutil.rmtree(cfg_dir, ignore_errors=True)

    def _read(self, proc):
        for line in proc.stdout:
            try:
                vals = [int(v) / 1000 for v in line.strip().strip(";").split(";")]
            except ValueError:
                continue
            if len(vals) != 64:
                continue
            bars = [round(min(v, 1.0) * AUDIO_GAIN, 3) for v in vals]
            self.hub.publish("audio", {"bars": bars + bars}, remember=False)
        # cava died on its own (no PipeWire yet, etc.): retry while anyone's listening
        with self.lock:
            if self.proc is proc:
                self.proc = None
        if self.hub.has_clients():
            time.sleep(3)
            self.start()


# ---------------------------------------------------------------------------
# Media: MPRIS via busctl (no python dbus dependency)
# ---------------------------------------------------------------------------

MPRIS = "org.mpris.MediaPlayer2."
PLAYER_IF = "org.mpris.MediaPlayer2.Player"


def busctl(*args, timeout=3):
    out = subprocess.run(["busctl", "--user", "--json=short", *args], capture_output=True, text=True, timeout=timeout)
    if out.returncode != 0:
        return None
    try:
        return json.loads(out.stdout)
    except ValueError:
        return None


def unwrap(v):
    """busctl JSON wraps variants as {"type":..,"data":..}."""
    if isinstance(v, dict) and set(v) == {"type", "data"}:
        return unwrap(v["data"])
    if isinstance(v, dict):
        return {k: unwrap(x) for k, x in v.items()}
    if isinstance(v, list):
        return [unwrap(x) for x in v]
    return v


class Media:
    def __init__(self, hub):
        self.hub = hub
        self.player = None
        self.track_key = None
        self.art_cache = (None, None)  # (url, data uri)
        self.running = False

    def start(self):
        if self.running:
            return
        self.running = True
        threading.Thread(target=self._loop, daemon=True).start()

    def _players(self):
        names = busctl("list") or []
        return [n["name"] for n in names if str(n.get("name", "")).startswith(MPRIS)]

    def _props(self, name):
        got = busctl("call", name, "/org/mpris/MediaPlayer2", "org.freedesktop.DBus.Properties",
                     "GetAll", "s", PLAYER_IF)
        if not got:
            return None
        data = got.get("data")
        d = data[0] if isinstance(data, list) else data
        return unwrap(d)

    def _pick(self):
        best = None
        for name in self._players():
            props = self._props(name)
            if not props or not props.get("Metadata", {}).get("xesam:title"):
                continue
            # A paused player only counts if it's the one we were already following (so pausing
            # freezes as expected); a never-played stale one (e.g. KDE Connect) must not be adopted.
            if props.get("PlaybackStatus") == "Playing":
                rank = 0
            elif name == self.player:
                rank = 1
            else:
                continue
            # KDE Connect mirrors the phone, and it can sit on "Playing" with a stale track long
            # after the phone stopped. It ties with Spotify, wins on bus order, and then the cover,
            # the lookup and the timeline all come from the phone. So any local player wins.
            if ".kdeconnect." in name:
                rank += 2
            if best is None or rank < best[0]:
                best = (rank, name, props)
        return best

    def _art(self, url):
        if not url:
            return None
        if self.art_cache[0] == url:
            return self.art_cache[1]
        data = None
        try:
            if url.startswith("file://"):
                p = Path(urllib.parse.unquote(urllib.parse.urlparse(url).path))
                mime = mimetypes.guess_type(p.name)[0] or "image/png"
                data = f"data:{mime};base64,{base64.b64encode(p.read_bytes()).decode()}"
            elif url.startswith(("http://", "https://")):
                req = urllib.request.Request(url, headers={"User-Agent": UA})
                with urllib.request.urlopen(req, timeout=6) as r:
                    body = r.read(8 * 1024 * 1024)
                    mime = r.headers.get_content_type() or "image/jpeg"
                data = f"data:{mime};base64,{base64.b64encode(body).decode()}"
        except Exception as e:  # noqa: BLE001
            log("cover fetch failed:", e)
        self.art_cache = (url, data)
        return data

    def _loop(self):
        last_status = None
        while True:
            if not self.hub.has_clients():
                time.sleep(1)
                continue
            try:
                best = self._pick()
                if not best:
                    if self.track_key is not None or last_status != "none":
                        self.hub.publish("status", {"enabled": False})
                        self.track_key, self.player, last_status = None, None, "none"
                else:
                    _, name, props = best
                    self.player = name
                    meta = props.get("Metadata", {})
                    title = meta.get("xesam:title", "")
                    artists = meta.get("xesam:artist") or []
                    artist = ", ".join(artists) if isinstance(artists, list) else str(artists)
                    album = meta.get("xesam:album", "")
                    length = meta.get("mpris:length", 0) / 1e6
                    key = (name, title, artist, album, round(length))
                    if key != self.track_key or last_status == "none":
                        self.track_key = key
                        self.hub.publish("status", {"enabled": True})
                        self.hub.publish("media", {"title": title, "artist": artist, "album": album,
                                                   "art": self._art(meta.get("mpris:artUrl"))})
                    status = props.get("PlaybackStatus")
                    last_status = status
                    self.hub.publish("playback", {"playing": status == "Playing"})
                    # WE reports whole seconds; sync.js is built around that, so do the same.
                    self.hub.publish("timeline", {"position": int(props.get("Position", 0) / 1e6), "duration": length})
            except Exception as e:  # noqa: BLE001
                log("media poll failed:", e)
            time.sleep(1)


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------

def load_props():
    props = {}
    pj = json.loads((ROOT / "project.json").read_text())
    for key, spec in pj.get("general", {}).get("properties", {}).items():
        if "value" in spec:
            props[key] = spec["value"]
    try:
        props.update({k.lower(): v for k, v in json.loads(CONFIG.read_text()).items()})
    except FileNotFoundError:
        pass
    except ValueError as e:
        log("config.json is not valid JSON, ignoring it:", e)
    return props


hub = Hub()
audio = Audio(hub)
media = Media(hub)
hub.on_first = lambda: (audio.start(), media.start())
hub.on_empty = lambda: threading.Timer(5, lambda: None if hub.has_clients() else audio.stop()).start()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "SpicyWallpaper"

    def log_message(self, *a):
        pass

    def _send(self, status, body=b"", ctype="text/plain; charset=utf-8", extra=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _file(self, path):
        try:
            body = path.read_bytes()
        except OSError:
            return self._send(404, b"not found")
        ctype = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype.endswith("javascript"):
            ctype += "; charset=utf-8"
        self._send(200, body, ctype, {"Cache-Control": "no-cache"})

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        p, qs = url.path, urllib.parse.parse_qs(url.query)
        if p == "/":
            return self._send(302, b"", extra={"Location": "/linux/index.html"})
        if p == "/linux/events":
            return self._events()
        if p == "/linux/props.json":
            return self._send(200, json.dumps(load_props()).encode(), "application/json")
        if p == "/linux/proxy":
            return self._proxy(qs.get("u", [""])[0])
        if p == "/linux/img":
            return self._img(qs.get("path", [""])[0])
        name = p.lstrip("/")
        if name in STATIC_ROOT_FILES:
            return self._file(ROOT / name)
        if p.startswith("/linux/") and p[7:] in STATIC_LINUX_FILES:
            return self._file(ROOT / "linux" / p[7:])
        if p.startswith("/vendor/") and ".." not in p:
            f = (ROOT / name).resolve()
            if ROOT / "vendor" in f.parents:
                return self._file(f)
        self._send(404, b"not found")

    def do_POST(self):
        url = urllib.parse.urlparse(self.path)
        if url.path == "/linux/proxy":
            return self._proxy(urllib.parse.parse_qs(url.query).get("u", [""])[0])
        self._send(404, b"not found")

    def _events(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self.end_headers()
        q = hub.subscribe()
        try:
            while True:
                try:
                    payload = q.get(timeout=15)
                    self.wfile.write(f"data: {payload}\n\n".encode())
                except queue.Empty:
                    self.wfile.write(b": keepalive\n\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            hub.unsubscribe(q)

    def _proxy(self, target):
        host = urllib.parse.urlparse(target).hostname
        if urllib.parse.urlparse(target).scheme != "https" or host not in PROXY_HOSTS:
            return self._send(403, b"host not allowed")
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else None
        headers = {k: v for k, v in self.headers.items() if k.lower() in PROXY_HEADERS}
        headers["User-Agent"] = UA
        req = urllib.request.Request(target, data=body, headers=headers, method=self.command)
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                status, data, ctype = r.status, r.read(), r.headers.get("Content-Type", "application/octet-stream")
        except urllib.error.HTTPError as e:
            status, data, ctype = e.code, e.read(), e.headers.get("Content-Type", "text/plain")
        except Exception as e:  # noqa: BLE001
            return self._send(502, str(e).encode())
        self._send(status, data, ctype)

    def _img(self, path):
        f = Path(path).expanduser()
        if f.suffix.lower() not in IMAGE_EXTS or not f.is_file():
            return self._send(404, b"not an image")
        self._file(f)


def main():
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    srv.daemon_threads = True
    log(f"serving http://{HOST}:{PORT}/linux/index.html  (config: {CONFIG})")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        audio.stop()


if __name__ == "__main__":
    main()
