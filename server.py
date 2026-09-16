"""Local server for the animated stereogram.

Serves the static app and provides a small API:

  GET /api/proxy?url=<encoded>   fetch an allow-listed remote URL, add CORS headers,
                                 cache the body on disk (net assets are immutable-ish)
  GET /api/patterns              index of seamless tiles scraped from transparenttextures.com,
                                 re-scraped hourly
  GET /api/models                curated index of *animated* glTF models on GitHub

The proxy exists because two of our three net sources (the AWS elevation tiles and
transparenttextures.com) serve no Access-Control-Allow-Origin header, so a browser
canvas would be tainted and unreadable.  Everything the app draws has to be
readable pixel data, so it all comes through here.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
CACHE_DIR = os.path.join(ROOT, ".cache")

# Hosts the proxy will talk to.  Exact match, or a dot-prefixed suffix match.
#
# Deliberately only the three the app actually reads pixels back from.  In
# particular this is `s3.amazonaws.com` and NOT a bare `amazonaws.com`: the
# latter also admits every AWS *service* endpoint (ec2, sqs, ...), which is a
# much wider relay than anything here needs.  jsDelivr is absent for the same
# reason -- three.js is loaded straight from the importmap by the browser, which
# works because jsDelivr sends CORS headers, so the proxy is never involved.
ALLOWED_HOSTS = (
    "s3.amazonaws.com",
    "raw.githubusercontent.com",
    "transparenttextures.com",
)

# The only paths the app itself loads: "/", index.html, and everything under
# css/ and js/.  Nothing else in this directory belongs to the app -- the source
# of both servers, the docs, the test suite, .cache/, and a .venv/ if you made
# one are all sitting right here, and serving the project directory wholesale
# hands every one of them out.
#
# That is tolerable while the default bind is 127.0.0.1, and it stops being
# tolerable the moment anyone puts this behind nginx or passes --host 0.0.0.0,
# which is exactly what deploy/nginx.conf is for.  Same principle as
# ALLOWED_HOSTS above: say what is public, rather than trying to think of
# everything that is not.
STATIC_DIRS = ("css", "js")
STATIC_FILES = ("index.html",)

USER_AGENT = "animated-stereogram/1.0 (+local demo)"
NET_TIMEOUT = 20

# Cap on a single proxied body.  Everything the app fetches is far below this
# (the biggest glTF sample is a few MB, terrain tiles are tens of KB), and
# without a cap `resp.read()` will pull an arbitrarily large upstream response
# entirely into memory.
MAX_BYTES = 32 * 1024 * 1024

# How long a scraped index may be reused before we go and look again.  Assets
# fetched through /api/proxy have no expiry: they are content at a fixed URL and
# effectively immutable.
INDEX_TTL = 3600

_mem_lock = threading.Lock()
_mem_cache: dict[str, tuple[float, bytes, str]] = {}  # key -> (expiry, body, ctype)


def host_allowed(host: str) -> bool:
    host = (host or "").lower().split(":")[0]
    return any(host == h or host.endswith("." + h) for h in ALLOWED_HOSTS)


def path_allowed(url_path: str) -> bool:
    """Is this URL path part of the app?

    Takes an *already percent-decoded* path, exactly once.  Decoding again in
    here would be a bug rather than belt-and-braces: it would let "%252e%252e"
    survive the caller's decode as "%2e%2e" and arrive as "..".
    """
    parts = [p for p in url_path.split("/") if p not in ("", ".")]
    if not parts:
        return True  # "/" -> index.html
    if ".." in parts:
        return False
    if parts[0] in STATIC_DIRS:
        return True
    return len(parts) == 1 and parts[0] in STATIC_FILES


def cache_path(url: str) -> str:
    return os.path.join(CACHE_DIR, hashlib.sha1(url.encode("utf-8")).hexdigest())


def _read_cache(path: str) -> tuple[bytes, str]:
    with open(path, "rb") as fh:
        body = fh.read()
    with open(path + ".type", "r", encoding="utf-8") as fh:
        ctype = fh.read().strip()
    return body, ctype


def _write_cache(path: str, body: bytes, ctype: str) -> None:
    os.makedirs(CACHE_DIR, exist_ok=True)
    tmp = path + ".tmp%d" % os.getpid()
    with open(tmp, "wb") as fh:
        fh.write(body)
    os.replace(tmp, path)  # atomic, so a concurrent reader never sees a partial file
    with open(path + ".type", "w", encoding="utf-8") as fh:
        fh.write(ctype)


def fetch_remote(url: str) -> tuple[bytes, str]:
    """Fetch a URL over the network, refusing anything over MAX_BYTES."""
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=NET_TIMEOUT) as resp:
        declared = resp.headers.get("Content-Length") or ""
        if declared.isdigit() and int(declared) > MAX_BYTES:
            raise ValueError("upstream declared %s bytes, over the %d cap" % (declared, MAX_BYTES))
        # Read one byte past the cap: that is how we tell "exactly at the limit"
        # from "truncated", without trusting Content-Length.
        body = resp.read(MAX_BYTES + 1)
        if len(body) > MAX_BYTES:
            raise ValueError("upstream body exceeded the %d byte cap" % MAX_BYTES)
        ctype = resp.headers.get("Content-Type", "application/octet-stream")
    return body, ctype


def fetch(url: str, max_age: float | None = None) -> tuple[bytes, str]:
    """
    Fetch a URL, using the on-disk cache.

    `max_age` is the age in seconds past which the cached copy is refreshed;
    None means never expire, which is right for the assets themselves -- a glTF
    model or a terrain tile is content at a fixed URL.  It is *not* right for a
    scraped index, and originally this had no expiry at all, which quietly made
    the "live" pattern index a one-shot scrape that then persisted for the life
    of .cache/.

    If a refresh fails but a stale copy exists, the stale copy wins: an index
    from last week beats no index at all, and it keeps the app working offline
    once it has been run online.
    """
    path = cache_path(url)
    have = os.path.exists(path) and os.path.exists(path + ".type")
    if have and (max_age is None or time.time() - os.path.getmtime(path) < max_age):
        return _read_cache(path)

    try:
        body, ctype = fetch_remote(url)
    except Exception as exc:
        if have:
            sys.stderr.write("refresh failed for %s (%r); serving stale copy\n" % (url, exc))
            return _read_cache(path)
        raise

    _write_cache(path, body, ctype)
    return body, ctype


def memoized(key: str, ttl: float, produce):
    now = time.time()
    with _mem_lock:
        hit = _mem_cache.get(key)
        if hit and hit[0] > now:
            return hit[1], hit[2]
    body, ctype = produce()
    with _mem_lock:
        _mem_cache[key] = (now + ttl, body, ctype)
    return body, ctype


# --------------------------------------------------------------------------
# API payloads
# --------------------------------------------------------------------------

TT_INDEX = "https://www.transparenttextures.com/"

# Tiles from transparenttextures.com that actually make legible stereograms:
# high spatial frequency, decent alpha contrast.  The full scraped list is
# returned too; these are just floated to the top.
TT_FEATURED = [
    "asfalt-dark.png",
    "batthern.png",
    "black-scales.png",
    "brick-wall.png",
    "carbon-fibre.png",
    "cartographer.png",
    "checkered-pattern.png",
    "climpek.png",
    "crissxcross.png",
    "cubes.png",
    "dark-mosaic.png",
    "diagmonds.png",
    "escheresque-dark.png",
    "flowers.png",
    "food.png",
    "gplay.png",
    "hexellence.png",
    "inspiration-geometry.png",
    "knitted-netting.png",
    "maze-black.png",
    "moroccan-flower-dark.png",
    "nistri.png",
    "otis-redding.png",
    "pineapple-cut.png",
    "pw-maze-black.png",
    "random-grey-variations.png",
    "retina-dust.png",
    "skulls.png",
    "squared-metal.png",
    "tex2res5.png",
    "tiny-grid.png",
    "triangular.png",
    "wild-oliva.png",
    "y-so-serious.png",
    "zig-zag.png",
]


def build_pattern_index() -> tuple[bytes, str]:
    """Scrape the gallery for the list of seamless tiles."""
    try:
        body, _ = fetch(TT_INDEX, max_age=INDEX_TTL)
        html = body.decode("utf-8", "replace")
        names = sorted(set(re.findall(r"patterns/([A-Za-z0-9\-\_\.]+\.png)", html)))
    except Exception as exc:  # offline: still expose the featured set
        sys.stderr.write("pattern index fetch failed: %r\n" % (exc,))
        names = []

    known = set(names)
    featured = [n for n in TT_FEATURED if not known or n in known]
    if not names:
        names = list(TT_FEATURED)

    payload = {
        "source": "transparenttextures.com",
        "credit": "Seamless tiles by Atle Mo / transparenttextures.com",
        "base": "https://www.transparenttextures.com/patterns/",
        "featured": featured,
        "all": names,
    }
    return json.dumps(payload).encode("utf-8"), "application/json"


GLTF_BASE = "https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models"

# Every one of these has baked animation (skinned or keyframed), so the depth
# buffer we read back from them is a genuinely animated height map.
ANIMATED_MODELS = [
    {"name": "Fox", "file": "Fox.glb", "label": "Fox (skinned run cycle)", "scale": 0.012, "yaw": 0.6},
    {"name": "CesiumMan", "file": "CesiumMan.glb", "label": "Cesium Man (walk cycle)", "scale": 1.0, "yaw": 0.4},
    {"name": "BrainStem", "file": "BrainStem.glb", "label": "BrainStem (robot walk)", "scale": 0.55, "yaw": 0.5},
    {"name": "RiggedFigure", "file": "RiggedFigure.glb", "label": "Rigged Figure", "scale": 1.0, "yaw": 0.4},
    {"name": "RiggedSimple", "file": "RiggedSimple.glb", "label": "Rigged Simple (bending bar)", "scale": 0.3, "yaw": 0.5},
    {"name": "BoxAnimated", "file": "BoxAnimated.glb", "label": "Animated Boxes", "scale": 0.7, "yaw": 0.7},
    {"name": "AnimatedMorphCube", "file": "AnimatedMorphCube.glb", "label": "Morphing Cube", "scale": 12.0, "yaw": 0.8},
    {"name": "InterpolationTest", "file": "InterpolationTest.glb", "label": "Interpolation Test (14 bouncing balls)", "scale": 0.5, "yaw": 0.0},
]


def build_model_index() -> tuple[bytes, str]:
    payload = {
        "source": "KhronosGroup/glTF-Sample-Assets",
        "credit": "glTF Sample Assets, Khronos Group (see per-model licences)",
        "models": [
            dict(m, url="%s/%s/glTF-Binary/%s" % (GLTF_BASE, m["name"], m["file"]))
            for m in ANIMATED_MODELS
        ],
    }
    return json.dumps(payload).encode("utf-8"), "application/json"


# --------------------------------------------------------------------------
# HTTP handler
# --------------------------------------------------------------------------


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def log_message(self, fmt, *args):  # quieter
        if "/api/" in (self.path or ""):
            sys.stderr.write("  %s\n" % (fmt % args))

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        if self.path.startswith("/api/proxy"):
            self.send_header("Cache-Control", "public, max-age=86400")
        else:
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def _send_bytes(self, code: int, body: bytes, ctype: str):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            pass

    def _error(self, code: int, msg: str):
        self._send_bytes(code, json.dumps({"error": msg}).encode("utf-8"), "application/json")

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        route = parsed.path

        if route == "/api/proxy":
            qs = urllib.parse.parse_qs(parsed.query)
            url = (qs.get("url") or [""])[0]
            if not url:
                return self._error(400, "missing url")
            bits = urllib.parse.urlsplit(url)
            if bits.scheme not in ("http", "https"):
                return self._error(400, "bad scheme")
            if not host_allowed(bits.hostname or ""):
                return self._error(403, "host not allowed: %s" % bits.hostname)
            try:
                body, ctype = fetch(url)
            except urllib.error.HTTPError as exc:
                return self._error(exc.code, "upstream %s" % exc.code)
            except Exception as exc:
                return self._error(502, "fetch failed: %r" % (exc,))
            return self._send_bytes(200, body, ctype)

        if route == "/api/patterns":
            # Two expiries stack here: this memo skips the re-parse, and fetch()'s
            # own max_age skips the re-scrape.  Same constant, so worst-case
            # staleness is 2*INDEX_TTL rather than something hard to reason about.
            body, ctype = memoized("patterns", INDEX_TTL, build_pattern_index)
            return self._send_bytes(200, body, ctype)

        if route == "/api/models":
            body, ctype = memoized("models", INDEX_TTL, build_model_index)
            return self._send_bytes(200, body, ctype)

        if not path_allowed(urllib.parse.unquote(route)):
            return self._error(404, "not found")

        return super().do_GET()


def main():
    ap = argparse.ArgumentParser(description="Animated stereogram server")
    ap.add_argument("--port", type=int, default=8777)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--no-browser", action="store_true")
    args = ap.parse_args()

    os.makedirs(CACHE_DIR, exist_ok=True)
    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    url = "http://%s:%d/" % (args.host, args.port)
    print("animated stereogram -> %s" % url)
    print("  proxy hosts: %s" % ", ".join(ALLOWED_HOSTS))
    print("  cache: %s" % CACHE_DIR)
    if not args.no_browser:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
