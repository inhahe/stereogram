# Animated stereogram

A single-image stereogram regenerated every frame from a moving height map —
that only ever changes the pixels the new geometry actually forces it to change.

Freeze the scene and it settles to **0.00 % of pixels changed per frame**. The
classic algorithm sits near 100 % forever.

![the fox model, as a stereogram in the knitted-netting tile](.shots/00-default.png)

**Live preview:** [inhahe.com:8080](https://inhahe.com:8080/)

## Run it

```
python server.py          # serves http://127.0.0.1:8777/ and opens a browser
```

Python 3.10+, stdlib only. The server is also a CORS proxy — see below.

It opens on the Khronos **Fox** — a real skinned run cycle, pulled off GitHub —
rendered into the **knitted-netting** tile from transparenttextures.com. Both
come off the net; if either is unreachable it drops to the local procedural
source and locally generated dots, and says so in the status line.

Then relax your eyes past the screen (wall-eyed / parallel viewing) until the two
guide dots above the image merge into three. The image is in focus when they do.

**Keys** — `space` pause · `c` toggle coherence · `d` depth view · `h` panel ·
`r` re-seed wallpaper.

The single most interesting thing to do: pause with `space`, watch the churn
readout fall to `0.00 %`, then press `c`. Same still image, same depth map — the
classic algorithm immediately starts rewriting ~100 % of the pixels every frame.

### Running it under uvicorn or nginx

`asgi.py` is an ASGI front end over the same logic — it imports `server.py`
rather than reimplementing it, so there is one copy of each rule:

```
python -m venv .venv && .venv/bin/pip install uvicorn
.venv/bin/uvicorn asgi:app --port 8000        # app + API; uvicorn is the only dependency
```

For nginx in front — static files from disk, `/api/` reverse-proxied — tell the
API that nginx owns the static files and point a site at the project:

```
STEREO_STATIC=0 .venv/bin/uvicorn asgi:app --port 8000
```

nginx **cannot** replace the API. `/api/proxy` checks a URL allow-list, caps the
body, and keeps a disk cache keyed by the target URL; `/api/patterns` scrapes
HTML with a regex. A `proxy_pass` to a client-supplied URL would need a resolver
and would relay anywhere, which is the thing the allow-list exists to prevent.

Both servers serve only `/`, `css/` and `js/` — the project directory also holds
their own source, the docs, the tests and any `.venv`, and none of that is the
app. That barely mattered while the bind was loopback; it matters as soon as
nginx is in front.

Under WSL: `python3 -m venv` on a `/mnt/...` path took 45 s here against ~3 s on
a native Linux path, `sendfile` on drvfs can serve a stale file after an edit (so
`deploy/nginx.conf` turns it off), and a project path containing spaces — which
a Windows drive almost always has — has to be quoted in the nginx `root` and in
the unit's `ExecStart=` and `RequiresMountsFor=`, or nginx reports "invalid
number of arguments" and systemd silently runs the wrong command. WSL forwards
`localhost`, so a server bound inside WSL is reachable from a Windows browser at
the same address.

### Installing it as a service

None of the above survives a reboot on its own — `deploy/install.sh` is what
makes it start by itself:

```
sudo bash deploy/install.sh              # then open http://127.0.0.1:8080/
sudo bash deploy/install.sh --uninstall
```

It creates the venv if there isn't one, fills the placeholders in
`deploy/stereogram.service` and `deploy/nginx.conf` with the real project path,
user and ports, enables the systemd unit, and installs the nginx site. Ports are
`PORT=8080` (nginx) and `API_PORT=8000` (uvicorn, loopback only); both can be
overridden in the environment. It refuses rather than fighting for a port that
is already taken, and it checks that nginx's own user can actually read the
project — a `root` under a 0750 home directory is otherwise a wall of 403s with
nothing in the error log to explain them.

Nothing is reloaded until `nginx -t` passes, and a config it rejects is rolled
back: a broken file left in `sites-enabled` would break the *next* reload of
every other site on the box, whenever that happens and whoever it happens to.

The site listens on **127.0.0.1 only** by default. It's a demo with no
authentication and its `root` is the project directory, so publishing it is a
deliberate choice, not the default:

```
sudo PUBLIC_NAME=example.com bash deploy/install.sh   # then https://example.com:8080/
```

listens on every interface with TLS, using the Let's Encrypt certificate for
that name, which must already be on the box (the installer checks; if certbot
files it under another name, give that as `CERT_NAME`). A plain
`http://` request on the port is redirected to `https://` — which matters,
because that is what a browser tries first for an address typed without a
scheme. Opening the port in any firewall or router in front of the box is up to
you.

What is installed is remembered — the mode and both ports: run the installer
again without `PUBLIC_NAME` and it stays public, without `PORT` and it keeps
its port; `--local` takes it back to loopback. Switching either way moves the
port between addresses, which nginx can do only on a restart, not a reload —
and a restart drops every site's connections for a moment — so a switch also
needs `--restart` (which restarts nginx instead of reloading it); without it
the installer refuses before changing anything. Every reload is watched for its
outcome: if nginx logs that it failed and keeps its old config, the previous
unit and site are put back to match.

Afterwards, `bash deploy/verify.sh` checks the result over HTTP — that the app
is served, that `server.py`, the docs, the tests and the `.venv` are *not*, that
traversal is refused, and that the proxy still enforces its allow-list through
nginx — other hosts, other buckets and repositories on the allowed ones, query
strings — and serves what it fetches with `nosniff`. Read-only, so it is safe against a live install. A public
install it recognises from the installed site, and asks the same questions of
this box's nginx over `https://` under the real name — so the certificate is
checked too — plus whether plain `http://` redirects.

Under WSL, systemd only runs if you have asked for it: `[boot] systemd=true` in
`/etc/wsl.conf`, then `wsl --shutdown` from Windows. The installer checks and
says so rather than failing obscurely.

By hand instead: both files are templates with `@PROJECT@`, `@PORT@` and
`@API_PORT@` placeholders, and each carries the `sed` line for it at the top;
`deploy/nginx.conf` also marks its local-only and public lines, and gives the
`sed` for each.

## Tests

```
npm test                      # engine, wallpaper and height-field properties; headless, no network
python tests/test_server.py   # proxy allow-list and redirects, static allow-list, cache policy and cap; offline
npm run bench                 # throughput and cost breakdown
npm run sweep                 # heal-rate vs. churn/fidelity table
npm run test:browser          # end-to-end; needs `python server.py` running, and network
```

`npm run test:browser` needs Playwright and a full Chromium build
(`npx playwright install chromium`) — the headless shell has no WebGL, which the
glTF depth source requires.

## What's actually happening

Depth in a stereogram is encoded as horizontal repetition: the depth at a point
forces two pixels a computed distance apart to be the same colour. Those
constraints partition each scanline into equivalence classes, and *what colour
each class gets is entirely free*.

The classic algorithm re-randomises every class every frame, so an animated
version boils violently even where nothing moved. This one instead keeps a
persistent texel buffer and gives each class the **mode** of its members'
previous values — provably the fewest rewrites any valid stereogram of that frame
could need.

That much is optimal but not sufficient: copying texels around is a voter model,
so the wallpaper slowly coalesces into stripes and stops carrying depth. Two
cheap mechanisms push back — a free rarity tie-break, and healing that only
touches classes already being rewritten (which is what keeps a still image at
exactly zero cost).

Full write-up, including the optimality argument and the performance work, in
[design.md](design.md). Limitations in [known-issues.md](known-issues.md).

## Where the material comes from

The brief called for both height maps *and* patterns to come off the net.

| | source | licence / terms |
|---|---|---|
| **Wallpaper tiles** | [transparenttextures.com](https://www.transparenttextures.com/) — 397 seamless tiles, index scraped hourly | free for commercial use, per the site |
| **Animated models** | [Khronos glTF-Sample-Assets](https://github.com/KhronosGroup/glTF-Sample-Assets) — Fox, CesiumMan, BrainStem, RiggedFigure and friends, with real skeletal animation | per-model, mostly CC0 / CC-BY |
| **Terrain** | [AWS Open Data — `elevation-tiles-prod`](https://registry.opendata.aws/terrain-tiles/), Terrarium-encoded | public domain / open data |
| **three.js** | 0.180.0 via jsDelivr, pinned in the importmap | MIT |

There is also a local procedural source (ripples, dunes, blobs, tunnel, lattice,
and a single gliding sphere) which needs no network and is the clearest
demonstration of the coherence property: only the pixels near the moving ball
change at all.

### Why there's a proxy

AWS S3 and transparenttextures.com send no `Access-Control-Allow-Origin`, so
drawing their images to a canvas taints it and `getImageData` throws — and
reading pixels back is the whole point. Everything remote therefore goes through
`/api/proxy?url=…`. It fetches only what the app uses: URLs under three exact
prefixes (the S3 terrain tiles, the Khronos sample models, the transparenttextures
patterns), with nothing but plain path segments after them — no query string,
no percent-encoding, no `..` — and follows a redirect only to a URL that passes
the same test. It caps a response at 32 MB, serves it only as an image or model
type (with `nosniff`), and caches it in `.cache/` — permanently for assets,
hourly for the scraped tile index — up to 512 MB of disk and 20 000 entries
(`STEREO_CACHE_MAX_MB`, `STEREO_CACHE_MAX_ENTRIES`), past which the least
recently used entries go.

## Layout

```
server.py          static files + CORS proxy + live source indices
asgi.py            the same, as an ASGI app (uvicorn); imports server.py
deploy/nginx.conf  nginx site: static from disk, /api/ to uvicorn
deploy/stereogram.service   systemd unit for the uvicorn half
deploy/install.sh  fills both templates in and installs them
deploy/verify.sh   smoke-tests a running install over HTTP
deploy/site.sh     reads an installed site back, for both scripts
index.html
css/styles.css
js/sirds.js        the engine — no DOM, no imports, runs under Node
js/renderer.js     runs the engine in a worker, or inline if it can't
js/engine-worker.js
js/pattern.js      wallpaper strips
js/main.js         wiring, layout, controls, render loop
js/depth/*.js      procedural / terrain / glTF height-map sources
tests/*.mjs
```

The engine runs in a Web Worker painting into an `OffscreenCanvas`, so the frame
costs `max(depth, engine)` rather than their sum — the main thread computes the
next height map while the worker is still drawing the current one. Height maps
are handed over by transfer through a two-buffer pool, never copied. If workers
or `OffscreenCanvas` are unavailable it falls back to running inline, with the
same API. Numbers in [design.md §4](design.md).


## License

MIT - see [LICENSE](LICENSE). Free to use, modify and redistribute; provided
as-is, with no warranty.
