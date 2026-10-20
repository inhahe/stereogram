"""Local server for the animated stereogram.

Serves the static app and provides a small API:

  GET /api/proxy?url=<encoded>   fetch an allow-listed remote URL, add CORS headers,
                                 cache the body on disk (net assets are immutable-ish;
                                 the cache is capped, least recently used goes first)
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

# The three places the app reads pixels from, and so the only URLs the proxy
# will fetch: each must start with one of these, exactly.
TERRAIN_TILES = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/"  # TILE_URL in js/depth/terrain.js
GLTF_BASE = "https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models"
TT_PATTERNS = "https://www.transparenttextures.com/patterns/"
ALLOWED_PREFIXES = (TERRAIN_TILES, GLTF_BASE + "/", TT_PATTERNS)

# What may follow a prefix: path segments of letters, digits, `.`, `_` and `-`,
# none starting with a dot.  Prefixes rather than hosts, because a host admits
# far more than the app uses -- `s3.amazonaws.com` is every public bucket and
# `raw.githubusercontent.com` every file on GitHub, each up to MAX_BYTES and each
# cached.  And nothing else in the segments, because anything else lets one
# file arrive under endless different URLs, each its own cache entry: a query
# string or fragment (`?n=1`, `?n=2`, ...), percent-encoding (`%46ox.glb` is
# `Fox.glb`), an empty segment (`a//b`), or `.` and `..`, which a server may
# also resolve out of the prefix altogether.  Every URL the app sends fits.
_SEGMENT = re.compile(r"[A-Za-z0-9_-][A-Za-z0-9._-]*\Z")

# The types a proxied body may go out as: what those sources send for what the
# app fetches (GitHub serves .glb as octet-stream).  Anything else -- above all
# text/html or image/svg+xml, which a browser would run script from in this
# site's origin -- goes out as application/octet-stream.  And with every
# proxied body: nosniff, so a browser does not second-guess the type, and a CSP
# sandbox, so a body opened as a page anyway runs nothing and gets an origin of
# its own.  The app reads these bodies with fetch(), which neither affects.
PROXY_TYPES = ("image/png", "image/jpeg", "image/webp", "image/gif",
               "model/gltf-binary", "application/octet-stream")
PROXY_HEADERS = (("X-Content-Type-Options", "nosniff"),
                 ("Content-Security-Policy", "sandbox; default-src 'none'"))


def proxy_type(ctype: str) -> str:
    """The Content-Type to serve a proxied body as, given the upstream's."""
    base = (ctype or "").split(";", 1)[0].strip().lower()
    return base if base in PROXY_TYPES else "application/octet-stream"

# The only paths the app itself loads: "/", index.html, and everything under
# css/ and js/.  Nothing else in this directory belongs to the app -- the source
# of both servers, the docs, the test suite, .cache/, and a .venv/ if you made
# one are all sitting right here, and serving the project directory wholesale
# hands every one of them out.
#
# That is tolerable while the default bind is 127.0.0.1, and it stops being
# tolerable the moment anyone puts this behind nginx or passes --host 0.0.0.0,
# which is exactly what deploy/nginx.conf is for.  Same principle as
# ALLOWED_PREFIXES above: say what is public, rather than trying to think of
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

# Cap on .cache/ as a whole, in bytes of cached bodies (each body's few-byte
# `.type` beside it is not counted).  Past it, the entries used least recently
# are deleted until the cache is back under 90% of it.  Everything the app can
# fetch fits many times over -- the models are a few MB each, a pattern or a
# terrain tile tens of KB -- but the terrain alone is a billion tiles at full
# zoom, so without a cap a stranger asking for them one by one fills the disk.
CACHE_MAX_BYTES = int(os.environ.get("STEREO_CACHE_MAX_MB", "512")) * 1024 * 1024

_mem_lock = threading.Lock()
_mem_cache: dict[str, tuple[float, bytes, str]] = {}  # key -> (expiry, body, ctype)


def url_allowed(url: str) -> bool:
    """May the proxy fetch `url`, exactly as the client sent it (decoded once
    from the query string, never again)?"""
    for prefix in ALLOWED_PREFIXES:
        if url.startswith(prefix):
            rest = url[len(prefix):]
            return bool(rest) and all(_SEGMENT.match(s) for s in rest.split("/"))
    return False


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


# Least recently used is tracked in each body file's access time, set by hand
# on every hit (`_touch`): its modification time is the age of the content,
# which `fetch()`'s max_age reads, and the file system's own access times are
# often not kept at all (noatime, relatime, drvfs).
_cache_lock = threading.Lock()
_cache_bytes: int | None = None  # running total of cached bodies; None: not yet counted


def _touch(path: str) -> None:
    try:
        os.utime(path, (time.time(), os.stat(path).st_mtime))
    except OSError:
        pass  # evicted meanwhile, or a file system that refuses: recency is a hint


def _cache_entries() -> list[tuple[float, int, str]]:
    """(last use, size, path) of every cached body in CACHE_DIR."""
    out = []
    try:
        scan = list(os.scandir(CACHE_DIR))
    except FileNotFoundError:
        return out
    for entry in scan:
        if "." in entry.name:
            continue  # a `.type`, or a `.tmp<pid>` still being written
        try:
            st = entry.stat()
        except FileNotFoundError:
            continue
        out.append((st.st_atime, st.st_size, entry.path))
    return out


def _cached(path: str, grew_by: int) -> None:
    """Account for a body just written to `path`, `grew_by` bytes bigger than
    what it replaced, and evict down to 90% of CACHE_MAX_BYTES if that puts the
    cache over it.

    The running total is counted from disk once, then kept up to date here; a
    second process sharing the directory makes it drift, and each eviction
    recounts.  `path` itself is never evicted: it is the newest entry, and the
    caller is about to return its body."""
    global _cache_bytes
    with _cache_lock:
        if _cache_bytes is None:
            _cache_bytes = sum(size for _, size, _ in _cache_entries())
        else:
            _cache_bytes += grew_by
        if _cache_bytes <= CACHE_MAX_BYTES:
            return
        entries = sorted(_cache_entries())
        total = sum(size for _, size, _ in entries)
        for _, size, victim in entries:
            if total <= CACHE_MAX_BYTES * 0.9:
                break
            if victim == path:
                continue
            for f in (victim, victim + ".type"):
                try:
                    os.remove(f)
                except FileNotFoundError:
                    pass
            total -= size
        _cache_bytes = total


class _CheckedRedirects(urllib.request.HTTPRedirectHandler):
    """Follow a redirect only to a URL that `allow` admits too -- else a URL
    on the allow-list could hand the fetch on to one that is not."""

    def __init__(self, allow):
        super().__init__()
        self._allow = allow

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not self._allow(newurl):
            raise urllib.error.HTTPError(newurl, 403, "redirect to a URL not allowed", headers, fp)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _urlopen(req: urllib.request.Request, timeout: float, allow):
    return urllib.request.build_opener(_CheckedRedirects(allow)).open(req, timeout=timeout)


def fetch_remote(url: str, allow=url_allowed) -> tuple[bytes, str]:
    """Fetch a URL over the network, refusing anything over MAX_BYTES and any
    redirect to a URL `allow` (a predicate on URLs) does not admit."""
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with _urlopen(req, NET_TIMEOUT, allow) as resp:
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


def fetch(url: str, max_age: float | None = None, allow=url_allowed) -> tuple[bytes, str]:
    """
    Fetch a URL, using the on-disk cache.

    `max_age` is the age in seconds past which the cached copy is refreshed;
    None means never expire, which is right for the assets themselves -- a glTF
    model or a terrain tile is content at a fixed URL.  It is *not* right for a
    scraped index, and originally this had no expiry at all, which quietly made
    the "live" pattern index a one-shot scrape that then persisted for the life
    of .cache/.  `allow` decides which redirects the network fetch may follow
    (see fetch_remote).

    If a refresh fails but a stale copy exists, the stale copy wins: an index
    from last week beats no index at all, and it keeps the app working offline
    once it has been run online.  An entry can be evicted between the check and
    the read; then it is fetched as if it had never been there.
    """
    path = cache_path(url)
    have, old_size = False, 0  # a usable cached copy; the size of the body file, usable or not
    try:
        st = os.stat(path)
    except FileNotFoundError:
        st = None
    if st is not None:
        old_size = st.st_size
        have = os.path.exists(path + ".type")
        if have and (max_age is None or time.time() - st.st_mtime < max_age):
            try:
                hit = _read_cache(path)
            except FileNotFoundError:
                have, old_size = False, 0
            else:
                _touch(path)
                return hit

    try:
        body, ctype = fetch_remote(url, allow)
    except Exception as exc:
        if have:
            try:
                stale = _read_cache(path)
            except FileNotFoundError:
                raise exc from None
            sys.stderr.write("refresh failed for %s (%r); serving stale copy\n" % (url, exc))
            return stale
        raise

    _write_cache(path, body, ctype)
    _cached(path, len(body) - old_size)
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
        # Not a proxied URL, so not on the allow-list; a redirect may stay on the site.
        body, _ = fetch(TT_INDEX, max_age=INDEX_TTL, allow=lambda u: u.startswith(TT_INDEX))
        html = body.decode("utf-8", "replace")
        # Names the proxy will fetch, and only those (see _SEGMENT).
        names = sorted(set(re.findall(r"patterns/([A-Za-z0-9_-][A-Za-z0-9._-]*\.png)", html)))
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
        "base": TT_PATTERNS,
        "featured": featured,
        "all": names,
    }
    return json.dumps(payload).encode("utf-8"), "application/json"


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
            for name, value in PROXY_HEADERS:
                self.send_header(name, value)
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
            if urllib.parse.urlsplit(url).scheme not in ("http", "https"):
                return self._error(400, "bad scheme")
            if not url_allowed(url):
                return self._error(403, "url not allowed")
            try:
                body, ctype = fetch(url)
            except urllib.error.HTTPError as exc:
                return self._error(exc.code, "upstream %s" % exc.code)
            except Exception as exc:
                return self._error(502, "fetch failed: %r" % (exc,))
            return self._send_bytes(200, body, proxy_type(ctype))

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
    print("  proxy fetches only: %s" % ", ".join(p + "..." for p in ALLOWED_PREFIXES))
    print("  cache: %s (at most %d MB)" % (CACHE_DIR, CACHE_MAX_BYTES // (1024 * 1024)))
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
