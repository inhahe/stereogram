"""ASGI front end for the stereogram, so it can run under uvicorn (or any other
ASGI server) instead of the stdlib `http.server` loop in server.py.

    uvicorn asgi:app --port 8000

Why this file exists at all
--------------------------
`server.py` keeps its logic in module-level functions and only the last 90 lines
are `http.server`-specific, so everything that matters -- the proxy allow-list,
the disk cache, the scraped pattern index, the model index -- is imported here
rather than reimplemented.  There is exactly one copy of each rule.  If you add
a prefix to ALLOWED_PREFIXES, both servers get it.

What is *not* just a translation
--------------------------------
`ThreadingHTTPServer` gave every request its own thread, so a 20-second network
timeout inside `fetch()` blocked one client.  An ASGI server runs everything on
one event loop, where the same blocking call stops *every* connection --
including the animation frames the page is trying to render.  So every call into
server.py goes through `asyncio.to_thread`.  This is the whole reason you cannot
simply wrap the old handler and call it done.

Static files
------------
Served from here by default so that `uvicorn asgi:app` alone is a working app.
It is a deliberately thin implementation -- no range requests, no conditional
GETs -- because the assets are a handful of small text files on localhost.  Put
nginx in front (see deploy/nginx.conf) and set STEREO_STATIC=0 if you want a
real static server; then this process only answers /api/.

Environment:
    STEREO_STATIC=0     don't serve static files, only /api/ (nginx does the rest)
"""

from __future__ import annotations

import asyncio
import json
import mimetypes
import os
import posixpath
import threading
import urllib.error
import urllib.parse

from server import (
    CACHE_DIR,
    INDEX_TTL,
    PROXY_HEADERS,
    ROOT,
    build_model_index,
    build_pattern_index,
    ensure_index,
    fetch,
    memoized,
    path_allowed,
    proxy_type,
    url_allowed,
)

SERVE_STATIC = os.environ.get("STEREO_STATIC", "1") != "0"

# realpath once, at import: this is the fence every static request is checked
# against, so it must not be recomputed from anything a request controls.
_ROOT_REAL = os.path.realpath(ROOT)

# mimetypes reads /etc/mime.types, which varies by distro and has been known to
# omit .mjs or to call .js "application/x-javascript".  A browser will refuse a
# module script whose type is not a JavaScript MIME type, so pin the ones the
# app actually loads instead of hoping.
_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".ico": "image/x-icon",
    ".glb": "model/gltf-binary",
    ".wasm": "application/wasm",
}


def content_type(path: str) -> str:
    ext = os.path.splitext(path)[1].lower()
    if ext in _TYPES:
        return _TYPES[ext]
    guess, _ = mimetypes.guess_type(path)
    return guess or "application/octet-stream"


def resolve_static(url_path: str) -> str | None:
    """Map a URL path to a file under ROOT, or None if it is not the app's."""
    # Decoded exactly once, here; path_allowed() must not decode again.
    path = urllib.parse.unquote(url_path.split("?", 1)[0])
    # normpath collapses ".." *before* the join, so "/../../etc/passwd" becomes
    # "/etc/passwd" and then resolves under ROOT.  The realpath check below is
    # the actual guarantee -- this just stops the obvious cases early and, more
    # importantly, keeps symlinks from being a way out.
    path = posixpath.normpath(path)
    # Two independent fences, and both are needed.  path_allowed() says which
    # paths are the app's at all (server.py's source and a .venv sitting next to
    # it are not); the realpath check below says the resolved file is really
    # inside ROOT.  The first is policy, the second is containment.
    if not path_allowed(path):
        return None
    if path in ("", "/", "."):
        path = "/index.html"
    full = os.path.join(_ROOT_REAL, *[p for p in path.split("/") if p not in ("", ".", "..")])
    real = os.path.realpath(full)
    if real != _ROOT_REAL and not real.startswith(_ROOT_REAL + os.sep):
        return None
    if os.path.isdir(real):
        real = os.path.join(real, "index.html")
    return real if os.path.isfile(real) else None


async def send_bytes(send, status: int, body: bytes, ctype: str, *, cors=False, max_age=None,
                     extra=()):
    """Send a whole response.  `extra`: more (name, value) header pairs."""
    headers = [
        (b"content-type", ctype.encode("latin-1")),
        (b"content-length", str(len(body)).encode("ascii")),
        (b"cache-control", (f"public, max-age={max_age}" if max_age else "no-cache").encode("ascii")),
    ]
    headers += [(name.lower().encode("ascii"), value.encode("latin-1")) for name, value in extra]
    if cors:
        # Only on /api/.  The page is normally same-origin with the API and does
        # not need this, but it lets the app be hosted somewhere else and still
        # point at a local instance -- which is what the old server allowed.
        headers.append((b"access-control-allow-origin", b"*"))
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({"type": "http.response.body", "body": body})


async def send_error(send, status: int, msg: str):
    await send_bytes(send, status, json.dumps({"error": msg}).encode("utf-8"),
                     "application/json", cors=True)


async def handle_proxy(query: str, send) -> None:
    qs = urllib.parse.parse_qs(query)
    url = (qs.get("url") or [""])[0]
    if not url:
        return await send_error(send, 400, "missing url")
    if not url_allowed(url):
        return await send_error(send, 403, "url not allowed")
    try:
        # Blocking: DNS, a TLS handshake, up to NET_TIMEOUT seconds of transfer,
        # and a disk write.  Off the event loop it goes.
        body, ctype = await asyncio.to_thread(fetch, url)
    except urllib.error.HTTPError as exc:
        return await send_error(send, exc.code, "upstream %s" % exc.code)
    except Exception as exc:
        return await send_error(send, 502, "fetch failed: %r" % (exc,))
    await send_bytes(send, 200, body, proxy_type(ctype), cors=True, max_age=86400, extra=PROXY_HEADERS)


async def handle_index(name: str, build, send) -> None:
    # memoized() takes the module lock and may fall through to a scrape, so it
    # is blocking too -- the memo hit is fast, the miss is a network round trip.
    body, ctype = await asyncio.to_thread(memoized, name, INDEX_TTL, build)
    await send_bytes(send, 200, body, ctype, cors=True)


async def handle_static(path: str, method: str, send) -> None:
    real = resolve_static(path)
    if real is None:
        return await send_error(send, 404, "not found")
    body = await asyncio.to_thread(_read, real)
    if method == "HEAD":
        body_out, length = b"", len(body)
        headers = [
            (b"content-type", content_type(real).encode("latin-1")),
            (b"content-length", str(length).encode("ascii")),
            (b"cache-control", b"no-cache"),
        ]
        await send({"type": "http.response.start", "status": 200, "headers": headers})
        return await send({"type": "http.response.body", "body": body_out})
    await send_bytes(send, 200, body, content_type(real))


def _read(path: str) -> bytes:
    with open(path, "rb") as fh:
        return fh.read()


async def app(scope, receive, send):
    if scope["type"] == "lifespan":
        while True:
            message = await receive()
            if message["type"] == "lifespan.startup":
                os.makedirs(CACHE_DIR, exist_ok=True)
                # In the background: on a big cache over 9p the scan takes a while.
                threading.Thread(target=ensure_index, daemon=True).start()
                await send({"type": "lifespan.startup.complete"})
            elif message["type"] == "lifespan.shutdown":
                return await send({"type": "lifespan.shutdown.complete"})
        return

    if scope["type"] != "http":
        return

    method = scope["method"]
    path = scope["path"]
    query = scope["query_string"].decode("latin-1")

    if method not in ("GET", "HEAD"):
        return await send_error(send, 405, "method not allowed")

    if path == "/api/proxy":
        return await handle_proxy(query, send)
    if path == "/api/patterns":
        return await handle_index("patterns", build_pattern_index, send)
    if path == "/api/models":
        return await handle_index("models", build_model_index, send)
    if path.startswith("/api/"):
        return await send_error(send, 404, "no such endpoint")

    if not SERVE_STATIC:
        # nginx owns everything that is not /api/; if a request for a static
        # file reaches us here, the nginx config is wrong and a 404 that says
        # so is more useful than silently serving it anyway.
        return await send_error(send, 404, "static files are served by nginx (STEREO_STATIC=0)")

    return await handle_static(path, method, send)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("asgi:app", host=os.environ.get("STEREO_HOST", "127.0.0.1"),
                port=int(os.environ.get("STEREO_PORT", "8000")))
