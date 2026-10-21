# design.md — animated stereogram

The brief (`todo.txt`):

> make an animated stereogram. takes a constantly changing height map and makes
> a constantly changing stereogram to match it. the stereogram should only
> change as much over time as necessary to accommodate the changing scene. but
> somehow we need to find both sources of animated height maps and stereogram
> patterns on the 'net.

Four requirements, and the third is the interesting one: **the image must change
only as much as the geometry forces it to.** The other three are plumbing.

---

## 1. The idea

A single-image stereogram encodes depth as horizontal repetition. For a scanline
at depth `z`, the classic geometry (Thimbleby, Inglis & Witten 1994) says the
pixels at `x - s/2` and `x - s/2 + s` must be the same colour, where

```
s(z) = round( (1 - mu*z) * E / (2 - mu*z) )       mu = 1/3,  E = 2 * tileWidth
```

Those "must be equal" links partition each scanline into **equivalence classes**.
Everything else — what colour each class actually gets — is completely free.

The classic algorithm throws that freedom away: it picks a fresh random colour
for every class on every frame. Correct, but an animated version boils
violently, even in regions where nothing is moving.

**This project spends that freedom on temporal coherence instead.**

A persistent per-pixel buffer `tex` (one texel index per pixel) survives across
frames. Each frame we rebuild the classes and then re-use the previous frame's
texels: each class adopts the **mode** of its members' previous values.

### Why the mode is the right answer

Picking the mode minimises the number of members that have to change. The
classes are disjoint, and a class's cost depends only on its own members, so
minimising each class independently minimises the total. That makes the result
**globally optimal for the frame**: no valid stereogram of this depth map differs
from the previous frame in fewer pixels. The requirement "only change as much as
necessary" is met exactly, not approximately.

### The failure mode this creates

Texels are only ever *copied* between pixels, never invented. That is a voter
model, and voter models coalesce: entropy leaks away, the wallpaper smears into
stripes, and the depth cue eventually dies. Measured, unmitigated: after 400
animated frames the tile coverage fell to 0.074 and blind-decode correlation to
r = 0.72.

Two mechanisms push back.

- **Rarity tie-breaking — free.** Most classes have all-distinct members, so
  every candidate ties for the mode and costs identically. That freedom is spent
  on whichever texel is currently rarest in the row (per-row `usage` histogram,
  maintained incrementally). Zero extra churn.
- **Healing — nearly free.** Classes *already being rewritten this frame*
  (`bestCount < k`) are sometimes re-phased onto the pristine wallpaper instead
  of onto the mode, costing at most one extra pixel each.

  The gate is the whole trick. Healing only classes that were already changing is
  what preserves the headline property: a still image still costs zero. An
  earlier attempt healed only *unconstrained* pixels, which in a fully-moving
  scene is almost none of them — so it never fired at all.

`heal = 0.1` was chosen from a measured sweep (`tests/sweep.mjs`), not guessed:

| heal | churn % | entropy | coverage | decode r |
|-----:|--------:|--------:|---------:|---------:|
| 0.00 | 4.0 | 0.35 | 0.07 | 0.72 |
| 0.04 | 8.7 | 0.57 | 0.21 | 0.94 |
| **0.10** | **~15** | **~0.65** | **~0.33** | **0.99** |
| 0.30 | 27.8 | 0.82 | 0.63 | 0.999 |
| classic | 49.4 | 0.86 | 0.64 | 0.999 |

Coherent rendering reaches classic's *fidelity* at a third of classic's churn.

### The precise convergence claim

A frozen scene converges to exactly zero churn **and stays there** — but
converges, rather than arriving instantly. Singleton (unconstrained) pixels are
walked back to canonical wallpaper phase by a per-frame coin flip, so the tail is
geometric: one frame absorbs the stop, then a handful of stragglers heal over the
next ~50 frames, after which churn is bit-exactly zero forever. With `heal = 0`
it is immediate.

This distinction is load-bearing for tests: asserting "zero churn" one frame
after pausing measures luck, not correctness.

---

## 2. Architecture

```
server.py            static files + CORS proxy + live source indices
asgi.py              the same API as an ASGI app, for uvicorn; imports server.py
deploy/
  nginx.conf         nginx site: static from disk, /api/ reverse-proxied
  stereogram.service systemd unit for the uvicorn half
  install.sh         fills both templates in and installs them, validating first
  verify.sh          31 HTTP checks against a running install, 32 if public (read-only)
  site.sh            readers of an installed site file, sourced by both
index.html           single page; importmap pins three.js 0.180.0
css/styles.css       dark theme; #view uses image-rendering: pixelated
js/
  sirds.js           the engine (no DOM, no imports — testable in Node)
  renderer.js        two-backend façade: worker or main thread, same API
  engine-worker.js   message plumbing + the OffscreenCanvas the engine paints
  pattern.js         wallpaper strips: local dots + net tiles
  main.js            wiring, layout, controls, stats, render loop
  depth/
    base.js          DepthSource contract + resampleBilinear
    procedural.js    local fallback scenes (also the clearest coherence demo)
    terrain.js       AWS Terrarium elevation tiles
    gltf.js          animated glTF models via three.js depth capture
tests/
  engine.test.mjs    13 engine properties, headless
  pattern.test.mjs   5 wallpaper legibility properties, headless
  depth.test.mjs     28 height-field properties (continuity, scale, motion)
  test_server.py     29 proxy / static allow-list / cache / size-cap tests, offline
  browser.test.mjs   30 end-to-end checks (Playwright + real Chromium)
  bench.mjs          throughput + cost breakdown
  sweep.mjs          heal-rate sweep
  monocular.mjs      how much the change map leaks the object to one eye
```

Note that `main.js` never touches `StereogramEngine` directly — it talks to
`renderer.js`, which is either a `WorkerRenderer` or an `InlineRenderer`. Nothing
above that file knows which one it got. See §4.

### Data contracts

- **Depth source** → `Float32Array(w*h)`, `0` = far, `1` = near. Two extra
  constraints the medium imposes, neither of which anything downstream checks:

  *Slope.* Depth here is disparity, so a step between adjacent pixels on a
  scanline asks the eye to fuse two very different offsets side by side. Burt &
  Julesz put the disparity-gradient limit at ~1.0 and comfortable fusion below
  ~0.5. The whole [0,1] range is worth `s(0) - s(1) = 24` px of separation at
  the shipping settings, so gradient 1.0 *is* a height step of `1/24` per pixel
  and the bound is resolution-dependent — the same scene is steeper on a
  smaller canvas. A shaded renderer would draw the same field as a crisp edge
  and nobody would notice, which is why this has to be stated. There is no
  occluding-contour exemption: a hemisphere on a plane meets it at zero height
  with a vertical tangent, a break in slope and not in depth.
  `tests/depth.test.mjs` bounds every procedural scene at `1/24` per pixel.

  *Scale.* [0,1] is not a free choice of units. One unit of height is
  `mu·D ≈ 762` screen px of relief (derived at the top of
  `js/depth/procedural.js`), so an object's height must be set from its size in
  pixels, not from the depth budget. "Fill the range" is the assumption that
  turned every ball in the procedural scenes into a spire. `depth.test.mjs`
  measures the aspect ratio of `solo` and `blobs` rather than their range.

  §"Resolved" in known-issues.md records the scenes that violated each.
- **Wallpaper strip** → `{w, h, data: Uint8ClampedArray}` RGBA, where `w` **must**
  equal `engine.tileWidth` (the far-plane separation) or the background will not
  tile flat.
- **Engine invariant**: every entry of `tex` is in `[0, tileWidth)`. Established
  by `reseed()`, preserved by every write (values are either copied from another
  entry or already reduced). `set()` and `resize()` reseed whenever `tileWidth`
  changes. This is what lets the inner loops index `usage`/`cnt` directly with no
  modulo per pixel.

### Why a local proxy is mandatory

Verified empirically: AWS S3 elevation tiles and transparenttextures.com send no
`Access-Control-Allow-Origin`, so drawing them to a canvas taints it and
`getImageData` throws — and reading pixels back is the entire point. So all
remote assets are routed through `/api/proxy?url=…`, which enforces an
allow-list and caches to `.cache/`. (raw.githubusercontent.com *does* send CORS
headers but goes through the proxy anyway, for the caching. jsDelivr does not:
three.js is resolved straight from the importmap by the browser, so the proxy
never sees it and jsDelivr is deliberately absent from the allow-list.)

`ALLOWED_PREFIXES` is exactly the three places the app reads pixels from — the
`elevation-tiles-prod/terrarium/` tiles on S3, the Khronos sample models, the
transparenttextures patterns directory — and a URL must start with one of them,
as a string, followed only by path segments of `[A-Za-z0-9._-]` that do not
start with a dot. It was a list of hosts until the site went public, and a host
admits far too much: `s3.amazonaws.com` is every public bucket, and
`raw.githubusercontent.com` every file on GitHub. Matching the string means a
lookalike host, a port, userinfo (`…@example.com`), `http://` or a capitalised
host simply fails to match. The segment rule shuts the other door: one file
under endless URLs, each its own cache entry — a query string or fragment,
percent-encoding (`%46ox.glb` is `Fox.glb`), an empty segment, and `.`/`..`,
which an upstream may also resolve out of the prefix. `test_server.py` checks
that every URL the model and pattern indices can produce passes, and that the
terrain prefix is the `TILE_URL` in `js/depth/terrain.js`, since a mismatch would
show only as a 403 in the network panel.

A redirect is followed only to a URL the same rule admits (`_CheckedRedirects`),
or an allowed URL could hand the fetch on to anywhere. And a proxied body goes
out only as one of the types those sources send for those files (`proxy_type`:
images, `model/gltf-binary`, `application/octet-stream`), with `nosniff` and a
CSP `sandbox`: served as `text/html` or `image/svg+xml` in this site's origin, a
body's script would run as the site's own.

The disk cache is capped twice, because the terrain alone is a billion tiles at
full zoom: by the disk it takes (`CACHE_MAX_BYTES`, 512 MB unless
`STEREO_CACHE_MAX_MB` says otherwise) and by its number of entries
(`CACHE_MAX_ENTRIES`, 20 000). Disk is counted as whole 4 KiB blocks, plus one
for each entry's `.type` — a few-hundred-byte tile takes two blocks, so counting
bytes would let tiny bodies take many times the cap — and the entry count bounds
the directory each startup scans. Past either cap, the least recently *used*
entries go until it is under 90% of both.

Recency lives in memory (`_index`), built from one scan of the directory and
kept up to date by every write, hit and eviction, so evicting never rescans —
on drvfs, where the deployed cache lives, each stat is a round trip. The scan
starts in the background when either front end starts (or at the first write,
if that comes sooner) and runs without the lock, so no request waits on it; it
also sweeps up what no entry accounts for and so nothing would ever evict — a
`.type` whose body is gone, a `.tmp` a crash left. Victims leave the index under
the lock and are deleted after it, so a big eviction holds up only the request
that triggered it. Each is checked again just before its files go, in case a
request fetched it anew meanwhile, and its `.type` goes first, so a deletion cut
short leaves an entry that is refetched, never one served half-way; one Windows
will not delete (open elsewhere) goes back in the index and the next in line
goes instead. The bookkeeping never fails a request: the body is already in
hand by then. To survive a restart, recency is also written to
each body file's access time on every hit, through the open file where the
platform allows (so a refresh that replaced the file meanwhile cannot get the
old file's time). Not the modification time, which is what `max_age` reads:
bumping it would keep an index "fresh" for as long as anyone asked for it. A
second process sharing the directory is not seen until this one restarts.

### What is served, and what is merely present

`STATIC_DIRS`/`STATIC_FILES` in `server.py` are the second allow-list: `/`,
`index.html`, `css/**`, `js/**`, and nothing else. The project directory is also
the document root, and it holds both servers' source, the docs, the test suite,
`.cache/` and any `.venv` — serving it wholesale hands all of that out. Both
front ends share the one policy (`asgi.py` imports `path_allowed`), and
`deploy/nginx.conf` restates it as prefix locations plus `location / { return
404; }`, because nginx serves those files itself and never consults Python.

The percent-decode happens exactly once, in the caller; `path_allowed` must not
decode again, or `%252e%252e` would survive the first pass as `%2e%2e` and reach
the filesystem as `..`. In `asgi.py` there are then two independent fences: the
allow-list says which paths are the app's, and a `realpath` prefix check says the
resolved file is genuinely inside `ROOT`. The first is policy, the second is
containment against symlinks.

### Running under another server

`server.py` keeps its logic in module-level functions, with only the `Handler`
class tied to `http.server`. `asgi.py` therefore imports `fetch`, `url_allowed`,
`proxy_type`, `path_allowed`, `build_pattern_index` and `build_model_index` rather than
restating them, and adds routing plus static serving on top.

The one thing that is *not* a translation: `ThreadingHTTPServer` gave every
request a thread, so a 20-second `NET_TIMEOUT` inside `fetch()` blocked one
client. ASGI runs on a single event loop, where the same call blocks every
connection — including the frames the page is trying to render. Every entry into
`server.py` from `asgi.py` goes through `asyncio.to_thread` for that reason.
Measured with eight terrain fetches in flight, an unrelated static request still
returns in 0.02 s.

nginx can serve the static half and reverse-proxy `/api/`, but it cannot replace
`/api/`: the proxy is an allow-list plus a size cap plus a disk cache keyed by
the *target* URL, and `/api/patterns` scrapes HTML. `proxy_pass` to a
client-supplied URL needs a resolver and relays anywhere.

### Surviving a reboot

`deploy/nginx.conf` and `deploy/stereogram.service` are templates with
`@PROJECT@`, `@USER@`, `@GROUP@`, `@PORT@`, `@API_PORT@`, `@PUBLIC_NAME@` and
`@CERT_NAME@` in them, and `deploy/install.sh` is the only thing that fills them
in — there is no hand-edited copy to drift. Values are escaped for `sed`, so a
path holding `&`, `\` or `|` comes through as itself. It derives the project
directory from its own location, so the same script works from a checkout
anywhere.

The site has two modes, and the template holds both: lines marked
`# local-only` (loopback, the default) and lines commented `#public ` (every
interface, TLS with the Let's Encrypt certificate certbot files as
`CERT_NAME` — normally `PUBLIC_NAME` itself — and `error_page 497` turning plain
HTTP on the TLS port into a redirect). The installer keeps one set. The mode
and both ports are read back from the installed site, so a plain rerun keeps
them — a rerun that quietly made a public install local again, or moved it off
the port the router forwards, would take the site off the net — and only
`PUBLIC_NAME`, `--local`, `PORT` or `API_PORT` changes them.

Four decisions in it are worth stating, because each is a failure that has a
misleading symptom:

- **Validate before reloading.** The site is written, symlinked, and then run
  through `nginx -t`; on failure the previous file is restored (or the pair
  removed) and nothing is reloaded. A broken file in `sites-enabled` does not
  fail *now* — it fails the next `systemctl reload nginx`, for every unrelated
  site on the box, at a time nobody will connect to this install.
- **Quote the project path everywhere systemd splits on whitespace.** A project
  on a Windows drive lives under `/mnt/d/visual studio projects/…`. `ExecStart=`
  is a command line and `RequiresMountsFor=` is a list, so both are quoted;
  `WorkingDirectory=` takes the whole rest of the line and must *not* be.
  Unquoted, `systemd-analyze verify` reports `RequiresMountsFor= path is not
  absolute, ignoring: studio` — which is at least visible; the `ExecStart=`
  version just runs the wrong argv.
- **Check nginx's own user can read the project.** nginx serves the files as
  `www-data`, and a checkout under a 0750 home directory produces 403s with
  nothing in the error log. The installer tests it up front and says so.
- **Check the reload took.** When nginx cannot apply a new config — it could
  not bind a socket, say — it keeps running the old one, and `systemctl reload`
  succeeds anyway. A switch between local and public always does this, since a
  port cannot move from `127.0.0.1` to every interface while the old socket
  holds it; so a switch is recognised before anything is written, by comparing
  the installed site's `listen` with the new one, and refused without
  `--restart`, which restarts nginx instead of reloading it (a restart drops
  every site's connections, so it is never done unasked). Any other reload is
  watched for its outcome: one that took starts a worker that was not there
  before, one that failed logs an `[emerg]` — to the error log nginx's own
  config names (read from `nginx -T`), not an assumed path. On a failure the
  previous unit and site go back — the unit too, because the old site points
  at its API port — so the files and the running config agree, and the next
  reload (certbot's, say) is not the one that trips over them. When neither
  outcome can be seen (no workers to watch, a log that is not a file, or 30 s
  of a slow re-parse), nothing is rolled back, since the reload may yet take,
  but the previous files are kept in `/var/backups/stereogram-<time>/` with
  the commands to put them back. A switch with nginx not running is not
  refused: starting it drops nothing. And `--restart` is also the way out if
  nginx's sockets ever disagree with its files.

  `deploy/site.sh` holds the readers of an installed site file (its listen,
  its public name and certificate, its API port), which `install.sh` and
  `verify.sh` both source, so the two agree on what is installed.

`deploy/verify.sh` is the counterpart: it asks the *running* install the
questions the config is supposed to answer. Reading a config is not evidence —
an early version of `nginx.conf` had a bare `location ~ \.mjs$`, which outranks
every prefix location including `location / { return 404; }`, so the allow-list
looked correct while quietly serving `tests/depth.test.mjs` to anyone who asked.
Curling it found that; reading it had not.

`RequiresMountsFor=` also exists for the 9p case: a `/mnt` project is not
necessarily mounted when `multi-user.target` is reached, and without it the unit
starts, fails to find `asgi.py`, and `Restart=` converts that into a crash loop
that outlives the mount appearing.

### Cache policy

Two layers, and the distinction between them matters:

- **Assets never expire.** A glTF model or a terrain tile is content at a fixed
  URL; re-validating it is pure cost. `fetch(url)` with no `max_age` returns the
  disk copy forever.
- **Scraped indices expire hourly.** `fetch(url, max_age=INDEX_TTL)`. Originally
  there was no expiry at all, which quietly made the "live" tile index a
  one-shot scrape frozen for the life of `.cache/` — the memo above it kept
  re-parsing the same permanently-cached bytes.

A refresh that fails falls back to the stale copy, so the app degrades to
last-known-good rather than to nothing, and keeps working offline once it has
run online. A *first* fetch that fails still raises, which is what becomes the
proxy's 502.

Bodies are capped at 32 MB, enforced by reading `MAX_BYTES + 1` and checking the
length — not by trusting the upstream's `Content-Length`, which is exactly the
value an oversized response would lie about.

---

## 3. Net sources

| what | where | how it animates |
|---|---|---|
| **Wallpaper tiles** | transparenttextures.com — index scraped, re-scraped hourly, 397 seamless tiles | static; animation comes from the depth side |
| **Animated models** | Khronos glTF-Sample-Assets on GitHub — Fox, CesiumMan, BrainStem, RiggedFigure, … | real skeletal animation clips, played by three.js `AnimationMixer` |
| **Terrain** | AWS Open Data `elevation-tiles-prod`, Terrarium encoding | a rotating/zooming Lissajous window flies over a stitched 4×4 mosaic |

Terrarium decoding: `elevation_m = R*256 + G + B/256 - 32768`.

glTF depth capture renders to a `WebGLRenderTarget` with a real
`THREE.DepthTexture`, then runs a linearising fullscreen pass that packs 16-bit
normalised depth into R/G for `readRenderTargetPixels` (GL rows come back
bottom-up and must be flipped). Chosen over `scene.overrideMaterial =
MeshDepthMaterial` because it is agnostic to skinning and morph targets — which
matters, since every model here is skinned.

---

## 4. Performance

The engine is a pure CPU pass over typed arrays. Measured at 1042×586 (0.61 MP):

| | before | after |
|---|---:|---:|
| uncapped hidden-surface removal | 110.4 ms | **21.4 ms** |
| capped at 12 steps | 67.3 ms | 24.4 ms |
| classic | — | 21.7 ms |

≈35 ns/pixel, and **coherent now costs the same as classic** — the coherence is
free in time as well as optimal in churn. Three changes got there:

1. **Conservative occlusion pre-pass** (the big one). The exact hidden-surface
   test walks outward from every pixel asking whether `zrow[x±t] < z + hk*t` for
   all `t`. Rewriting the left half as `max_t(zrow[x-t] - hk*t) < z` and
   substituting the row-wide minimum `hkMin` (legal, because `hk` only decreases
   with `z`, so this can only inflate the maximum) turns it into a one-step
   running recurrence:

   ```
   occL[x] = max(zrow[x-1], occL[x-1]) - hkMin
   ```

   O(1) per pixel, covers all `t` at once. If `occL[x] < z` and `occR[x] < z` the
   pixel is *provably* visible and the walk is skipped; anything else falls
   through to the exact test, so results are bit-identical. This is pure
   early-out, not an approximation.

   Side effect: uncapped removal became *faster* than the capped version, because
   culling more pixels leaves fewer equality links to resolve downstream. So
   `maxHiddenSteps` now defaults to 0 — the textbook-correct algorithm is also
   the fast one, and the cap (a pure perf compromise) is gone.

2. **Histogrammed mode selection.** Classes hold ~`w/tileWidth` members, so the
   naive pairwise O(k²) scan cost more than the rest of the row combined.
   Replaced with a `cnt` histogram: O(k), touched and cleared only at used
   indices.

3. **32-bit paint.** The pattern strip is repacked into whole words plus a
   parallel 5-bit luminance table, so painting is one store per pixel instead of
   four, and the visible-churn metric is a table lookup. (Repacking writes bytes
   through a `Uint8Array` view of the same buffer, so it stays endian-agnostic.)

Plus removal of all per-pixel modulo, which the `tex` range invariant makes safe.

`MAXPX = 1_000_000` in `layout()` is really a frame-time budget: at 35 ns/px that
is ~35 ms worst case. The resolution slider can exceed it deliberately.

A caution about `tests/bench.mjs`: it used to measure the shipping configuration
*twice* — once for the table, once for the ns/pixel line — and print both. On a
loaded machine those two independent samples disagreed by up to 25 %, which is
how the "~50 ns/pixel" reading that briefly appeared in these notes was produced.
The summary line now reuses the table's own measurement. Run-to-run spread is
still ±15 %, so treat 35 ns/px as a round number, not a constant.

### Getting the engine off the main thread

Once the app booted into glTF, the frame was two serial CPU costs on one thread.
Measured in Chromium/SwiftShader at 0.61 MP, averaged over ~200 frames:

| depth source | depth | engine | serial fps | worker fps |
|---|---:|---:|---:|---:|
| glTF (Fox) | 13.9 ms | 23.4 ms | 26.3 | **32.5** |
| terrain | 13.0 ms | 25.6 ms | 25.4 | **32.8** |
| procedural | 0.6 ms | 25.1 ms | 37.8 | 35.8 |

The engine is the bulk and is constant across sources; the two net-backed sources
cost another ~13 ms each — glTF because `readRenderTargetPixels` is a synchronous
GPU→CPU stall, terrain because it resamples a rotated window per output pixel.
Both of those *need* the main thread. The engine does not: `sirds.js` was written
with no DOM access and no imports precisely so it could move.

So it did, into a worker with an `OffscreenCanvas`. The frame time becomes
`max(depth, engine)` instead of `depth + engine`, and the measured numbers match
that model to within a frame in all three rows. The gain is ~25 % where depth is
expensive; where it is already free (procedural) the worker is a slight *net loss*
— transfer plus genuine CPU contention, which also shows up as the engine itself
measuring 2–5 ms slower under the worker on a core-starved VM. That is the
expected shape of the tradeoff and it is not worth switching backends per source.

Three things made this contained rather than invasive:

- **Buffers are transferred, not copied.** A 0.61 MP `Float32Array` is 2.4 MB;
  copying it twice per frame would eat most of the win. Transfer detaches the
  sender's view, so ownership is explicit: `acquire()` → `source.update()` →
  `submit()`, after which the caller must not touch the buffer.
- **The pool is exactly two.** One being filled, one being rendered. A third only
  adds latency; one serialises the halves again and gives back the whole benefit.
  `acquire()` returning `null` — both buffers spoken for — is the flow control:
  the producer skips that tick, so in-flight work is capped at one frame and a
  slow engine degrades the loop to its own rate rather than to a growing lag.
- **The fallback probes before committing.** `transferControlToOffscreen()` is
  one-way: afterwards the main thread can never get a 2D context or set `.width`
  on that canvas again. And a module worker whose import graph fails reports it
  *asynchronously*, so "it constructed" is not evidence it works. The worker is
  therefore spawned and required to answer `ready` before the canvas is handed
  over; anything else builds `InlineRenderer` against an untouched canvas.

Consequences elsewhere, all in `main.js`: the backing-store size lives in
`state.w/h` rather than being read off `view` (which is frozen at its markup
default once transferred); the height-map thumbnail is drawn from the buffer
*before* `submit()` detaches it; the pattern is kept in `state.pattern` for the
tile preview because the engine's copy may be on another thread; and the frame
rate is now measured on completed frames rather than rAF ticks. The E2E suite
reads painted pixels through a `grab(rows)` round trip for the same reason.

---

## 5. Verification

The interesting question is not "does it run" but "is the image still a
stereogram". Three independent levels:

1. **Constraint checking** — every equality link implied by the depth map
   actually holds in the output. Note that a checker must replicate the engine's
   1024-level quantisation of `z`, or it will disagree by ±1 pixel near rounding
   boundaries. (This bit me: the *test* was wrong, not the engine — the
   quantisation is a deliberate, self-consistent choice.)
2. **Blind decoding** — recover the height map from the rendered pixels alone, by
   finding for each pixel the largest horizontal shift that self-matches over a
   17px window and inverting `z = (2s - E) / (mu*(s - E))`, writing the result at
   `x + s/2` (a matching pair encodes depth at its midpoint). Correlated against
   ground truth. After 400 violent frames at the shipping settings: **r = 0.99**.
   This is the test that caught the entropy collapse.
3. **End-to-end** — real Chromium, real network, screenshots.

### Metric design notes

Two test metrics had to be fixed because they measured the wrong thing:

- **Legibility must be threshold-free.** Counting pixels above a fixed level
  reports a legitimately dark wallpaper (`asfalt-dark`) as blank. Counting
  against the *median* is nearly as bad: real tiles pile a spike of pixels on
  exactly one luminance value, and a strict comparison lands that whole spike on
  one side — making the measure change under inversion, which obviously cannot
  affect how well a strip fuses. The measure used instead is the fraction of
  horizontally adjacent pairs differing by more than a quarter of the image's own
  span: exactly inversion-invariant, and a more direct statement of what is
  actually wanted (high-frequency structure).
- **Waits must be in frames, not milliseconds.** The E2E suite runs under
  SwiftShader at ~5 fps, so `sleep(900)` is ~5 frames — not enough for anything
  to converge. Waits now count rendered frames via the `window.__stereo` hook,
  and settling waits poll for the condition (30 consecutive zero-churn frames)
  rather than guessing a duration.

---

## 6. UI

Stage: the stereogram canvas, two convergence guide dots spaced exactly one
`tileWidth` apart (in CSS px, so they track the resolution scale), a depth
preview and a live churn plot.

**The default view is the Khronos Fox in the `knitted-netting` tile.** Both are
net-sourced, which is the brief, and a skinned run cycle in a dense weave is the
most direct demonstration of the coherence property; the procedural source is
better for *seeing* it isolated, but worse as a first impression. Because that
makes the app's first action a CDN fetch, `boot()` checks the return of
`selectSource("gltf")` and falls back to the procedural source with the reason
in the status line. Two consequences worth recording:

- `DepthSource.dispose()` is called when the user switches away, but the
  instance is kept and reused, and `main.js` only re-runs `init()` when `ready`
  is false. So any `dispose()` that tears down what `init()` built **must** clear
  `ready`. `GltfDepth` did not, which was invisible while glTF was only ever
  selected once — booting into it made "glTF → terrain → glTF" a normal path,
  and the second selection returned a dead source emitting an all-zero height
  map. It must also reset `_dw`/`_dh`, or `_allocTargets()` early-outs and the
  fresh renderer never gets render targets.
- `loadTile()` **repeats** the source tile rather than scaling one copy to the
  strip width. Many transparenttextures tiles are tiny — knitted-netting is
  8×8 — so the old resample magnified it 15×, wiping out exactly the
  high-frequency detail a stereogram needs and leaving a checkerboard. Repeat
  count is `round(w / tileW)`, and each cell is sized `w / nx` so the period
  divides `w` exactly; anything else would stop the wallpaper tiling flat at the
  far-plane separation. Same construction vertically, since `_paint()` indexes
  the strip with `y % h`.

Panel: height-map source + its per-source controls; wallpaper source, tile,
dot mix, contrast, backing colour, invert; **coherence** (the toggle that makes
the whole point visible) + heal rate; stereogram geometry; live numbers; credits.

Keys: `space` pause · `c` coherence · `d` depth view · `h` panel · `r` re-seed.
The handler ignores keys aimed at form controls, so shortcuts don't fire while
typing in a control — worth knowing, because it also means a test that has just
clicked a checkbox must move focus before pressing a key.

`#view` is `image-rendering: pixelated`; without it the browser resamples the
dots and the stereogram stops fusing.

---

## 7. Things that would change if requirements changed

- **Higher resolution / higher frame rate** → the single-worker move (§4) has
  been made, and it bought the parallelism between depth and engine. The next
  step would be *splitting the engine itself* across several workers. Scanlines
  are independent — the equivalence classes never span rows — so the solve
  parallelises almost perfectly by horizontal band. What does not is the
  persistent `tex` buffer and the per-row wallpaper-health sampling, which would
  need to be sharded by band and reduced. Worth it only above ~2 MP.
- **Colour wallpapers with strong hue structure** → the churn metric quantises to
  5-bit luminance and would under-report hue-only changes.
- **Non-16:9 or portrait output** → `layout()` hard-codes the aspect.
