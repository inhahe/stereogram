# Known issues & technical debt

Current status: **13 engine tests, 5 pattern tests, 28 depth-source tests,
59 server tests, 30 end-to-end checks, 31 post-install checks (32 for a public
install) — all passing.**
Nothing below is a known failure; these are limitations and debts.

---

## Limitations (understood, accepted, documented)

### Settling after a scene stops is geometric, not instant
`js/sirds.js`, singleton branch of the class loop.

A frozen scene reaches *exactly* zero churn and stays there, but takes ~50 frames
to get the last stragglers. Unconstrained pixels are pulled back to canonical
wallpaper phase by a per-frame coin flip (probability `heal`), so the tail decays
as `(1-heal)^n`. One frame absorbs the stop, then a dribble of 1–2 px/frame.

Not a bug — it's a scene finishing its self-repair, and it's invisible. But it
means any assertion of the form "pause, wait a moment, expect 0.00%" is testing
luck. Both test suites now wait for the condition instead of a duration.

Could be made deterministic by healing singletons in a fixed round-robin rather
than by coin flip. Not obviously better: the randomisation is what stops the heal
from being spatially correlated.

### Churn is measured on 5-bit luminance
`_paint()` in `js/sirds.js`.

A change that alters hue but not luminance is not counted as visible churn. Fine
for the shipped wallpapers (all effectively greyscale), wrong for a strongly
coloured pattern. Proper fix: compare packed RGB words instead — the paint loop
already has them, so this is cheap if it ever matters.

### The depth range is only 24 distinguishable levels, and widening it steepens everything
`SIRDS_DEFAULTS` in `js/sirds.js`; the derivation is at the top of
`js/depth/procedural.js`.

Separation is an integer pixel count, so at the shipping `tileWidth = 120` and
`mu = 1/3` the whole [0,1] height range spans `s(0) - s(1) = 120 - 96 = 24`
steps. One step is ~32 px of relief, and a smooth surface is quantised into
terraces that size no matter how large or how carefully shaped it is — which is
why `blobs` uses four big blobs instead of six small ones.

The range scales with `E = 2·tileWidth`, so a wider tile buys more levels. It
also buys proportionally more relief per unit height, which multiplies every
disparity gradient by the same factor: at `tileWidth = 240` the scenes are at
gradient ~1.2, i.e. past the fusion limit. Any future change to `tileWidth`
must rescale `RELIEF_PX` and re-check the gradients — the two are not
independent knobs. `depthScale` is the safe one; it trades range for slope in
the right direction.

### Temporal coherence leaks the object to one eye
`npm run monocular` (`tests/monocular.mjs`).

Dynamic random-dot stereograms re-randomise every frame precisely so the shape
is visible *only* to binocular fusion. Minimising churn does the opposite: the
pixels that change are by construction the ones the moving geometry forced to
change, so the change map traces the silhouette. Measured on `solo`: a pixel on
the ball is **2.5×** likelier to change than one on the background (3.0× with
healing off; 1.0× for the classic re-randomising engine, as expected). Absolute
rates are low — 1.2 % vs 0.5 % per frame — so it is a faint shimmer rather than
a giveaway, and it is inherent to the brief ("only change as much as
necessary"), not a defect. Recorded because it is the cost of the central
design choice and anyone comparing this to the vision-science literature should
know it is there.

### The ASGI path duplicates routing, and the static server is thin
`asgi.py`.

The business logic is imported from `server.py`, so there is one allow-list, one
cache and one scraper. The *routing* is written twice, though — a chain of `if
path ==` in each file — and a fourth endpoint would have to be added in both.
Small enough to leave; the moment it is not, `server.py`'s handler should
delegate to a shared table.

`asgi.py`'s static half is deliberately minimal: no range requests, no
`If-Modified-Since`, no directory listings. `SimpleHTTPRequestHandler` does
support conditional GETs, so `uvicorn asgi:app` re-sends `main.js` on every
reload where `python server.py` would answer 304. Irrelevant for a few KB over
loopback, and the answer for anything else is nginx, which does all of it
properly.

Two more things the ASGI path does not do that `server.py` does: no
`--no-browser`/browser-opening, and no per-request logging beyond uvicorn's own
access log.

### A proxied URL is fetched once per concurrent request, not once
`fetch()` in `server.py`, on both front ends.

The disk cache is checked at the start of a fetch and written at the end, with
no in-flight registry between them, so N simultaneous requests for the same
uncached URL all go to the network and all write the same file. The write is
atomic (`os.replace`), so the result is correct — just wasteful. The terrain
source requests a batch of tiles at once, which is exactly the shape that
triggers it. Proper fix is a per-URL `asyncio.Lock`/`threading.Lock` keyed by
`cache_path(url)`, dropped once the entry lands. Pre-dates the ASGI work and is
unchanged by it.

### A stalling upstream outlasts nginx's patience
`NET_TIMEOUT` in `server.py`; `proxy_read_timeout` in `deploy/nginx.conf`.

`NET_TIMEOUT` (20 s) bounds each socket operation of a fetch, not the fetch:
connecting, the TLS handshake and each read may take up to 20 s apiece. nginx
gives `/api/` 30 s in all. So an upstream that is slow rather than down outlasts
nginx, and the client gets a 504 even though the server goes on to answer —
for `/api/patterns`, with the stale gallery page it falls back to. Seen once on
2026-10-20, when transparenttextures.com stalled: `refresh failed … The read
operation timed out` in the log, a 504 from `verify.sh`, and the same request a
minute later back to 0.16 s. Proper fix: an overall deadline per fetch, under
nginx's 30 s, rather than a per-operation timeout.

### Public, a stranger can still make the proxy fetch terrain
`/api/proxy`; `deploy/nginx.conf`.

The proxy fetches only the app's own URLs now, and `.cache/` is capped — but
the terrain is a billion tiles at full zoom, every one of them an allowed URL.
So on a public install anyone can still have the box download tiles one after
another: it spends the box's bandwidth, and past the cap each new tile evicts
an entry someone actually used. The disk can no longer fill. A `limit_req` on
`/api/proxy` in the public nginx block would bound the rate; it needs a burst
generous enough for the terrain source, which fetches a batch of tiles at once.

### Only `install.sh`'s happy path has been exercised
`deploy/install.sh`.

The script has now been run for real, on a box already serving three unrelated
sites: the unit came up (`NRestarts=0`), the site installed, nginx reloaded
without disturbing anything else, and `deploy/verify.sh` passes 27/27 against
the result. So the main path is not theoretical. The public mode has been run
for real too (2026-10-20, `PUBLIC_NAME=inhahe.com`, 28/28 then, 32/32 now),
and a plain rerun of it kept the public mode and both ports, reloaded, and saw
the new worker that shows the reload took. Some refusals have run as well, each
before anything is touched: a `PUBLIC_NAME` that is not a host name, one with
no certificate on the box, a `CERT_NAME` with a `/` in it, a `PORT` or
`API_PORT` that is not a port number, `PUBLIC_NAME` together with `--local`,
and a switch to local without `--restart`. The error log the reload watch
reads is the one `nginx -T` names (here `/var/log/nginx/error.log`). The
renewal-reload warning's test was run against simulated setups (no installer
and empty hook directories warns; a hook script or `installer = nginx` does
not), since this box's certificates all reload. (The very first public
install, before the switch check existed, showed why it is needed: nginx kept
its loopback socket and the old config, and `systemctl reload` reported
success.)

Its other *failure* paths still have not executed:

- the rollback when `nginx -t` rejects the site (restore the old unit and
  `sites-available` file, or remove the pair, and reload nothing);
- the rollback when a reload logs an `[emerg]`, the "cannot tell" report that
  keeps the previous files in `/var/backups/`, and `--restart`, including its
  rollback if nginx will not start;
- the two port-collision refusals;
- the `www-data`-cannot-read-the-project check, which is the one most likely to
  be wrong, since it turns on `sudo -u` semantics and on which user nginx
  actually parses out of `nginx.conf`;
- venv creation — the install found one already there;
- `--uninstall`.

Exercise them on a scratch box: a deliberately broken `nginx.conf` for the
rollback, `nc -l` on 8000 for the collision, `chmod o-x` on a parent directory
for the readability probe.

### Fixed 16:9 output
`layout()` in `js/main.js` hard-codes the aspect ratio. Portrait or ultrawide
displays get letterboxed rather than filled.

### The engine worker is one worker, not many
The engine now runs off the main thread (see Resolved), so a frame costs
`max(depth, engine)` — but the engine half is still one thread at ~35 ns/pixel,
and it is the larger half. Scanlines are independent, so banding the solve across
several workers would parallelise nearly perfectly; the persistent `tex` buffer
and the per-row health sampling would have to be sharded and reduced. Not worth
it below ~2 MP. design.md §7.

### The worker is a small net loss for cheap depth sources
With the procedural source, depth costs 0.6 ms, so there is nothing to overlap
and the transfer plus CPU contention makes it ~5 % slower than inline
(37.8 → 35.8 fps measured). Accepted: the app ships on glTF, where the same
change is worth ~25 %, and switching backends per source would mean tearing down
and re-creating the canvas — which `transferControlToOffscreen()` makes
impossible anyway.

### `OffscreenCanvas` is a hard dependency of two unrelated paths
`pattern.js` (`loadTile`) and `depth/terrain.js` both construct an
`OffscreenCanvas` unconditionally, quite apart from the engine worker. A browser
without it loses net wallpaper tiles and the terrain source entirely, not just
the worker path — `renderer.js` would correctly fall back to inline, but the app
would be much more degraded than that fallback suggests. Noticed while forcing
the inline path for benchmarking: deleting `OffscreenCanvas` broke terrain, and
the honest way to force it turned out to be deleting
`HTMLCanvasElement.prototype.transferControlToOffscreen` instead. In practice
`OffscreenCanvas` has shipped everywhere since Safari 16.4, so this is recorded
rather than fixed.

---

## Dependencies on third parties

These are load-bearing and outside our control. All but jsDelivr are proxied
through `server.py`, by an allow-list of exact URL prefixes, and cached to
`.cache/`.

- **transparenttextures.com** — the wallpaper index is *scraped* from the
  homepage HTML with a regex. A markup change breaks it. Fails soft: the UI
  reports "tile index unavailable" and locally generated dots keep working.
- **AWS `elevation-tiles-prod`** — public S3 bucket, no SLA. Fails soft: status
  line reports missing tiles.
- **Khronos glTF-Sample-Assets** — model paths are pinned to `main`, so an
  upstream reorganisation would break them. Fails soft.
- **jsDelivr** — three.js 0.180.0 is pinned by exact version in the importmap.
  This one does *not* fail soft: no CDN, no glTF depth source at all.

None of these have offline fallbacks beyond the procedural source. That's a
deliberate scope choice (the brief explicitly asked for net-sourced material),
but it does mean the E2E suite requires network access.

Since the app now *opens* on the glTF source and a net tile, all four are on the
startup path. Both fall back (procedural source, locally generated dots) and the
E2E suite pins the glTF one by aborting `cdn.jsdelivr.net` and asserting the app
still boots on a live height map. **The pattern fallback is not tested the same
way** — `rebuildPattern()` catches a failed tile and substitutes dots, but no
test blocks transparenttextures.com to prove it.

---

## Test debt

- **`tests/browser.test.mjs` needs a server already running.** It does not start
  `server.py` itself; run it separately or pass `--url`. Should probably spawn
  and tear down its own server.
- **The scrapers behind `/api/patterns` and `/api/models` are untested.** They
  need network, and they already fail soft. `tests/test_server.py` covers the
  URL allow-list (every URL the indices produce passes; other buckets and
  repositories, lookalike hosts, loopback, `file://`, credentials, query
  strings, encodings and traversal do not), redirects, the content types a
  proxied body goes out as, the cache's expiry policy, cap and eviction order,
  and the body-size cap — the parts that are security-relevant or were
  actually wrong.
- **E2E is slow** (~3 min) because it does real network fetches of terrain tiles
  and glTF models, and now boots three separate pages (default, CDN-blocked,
  worker-disabled). The disk cache helps on re-runs.
- **`tests/sweep.mjs` and `tests/monocular.mjs` are tools, not tests** — they
  print a table and assert nothing. That's intentional (`sweep` exists to
  *choose* the heal default, `monocular` to quantify a known trade-off), but it
  means a regression in the churn/fidelity tradeoff would not fail CI. The
  "churn stays bounded and far below classic" engine test is the guard.

---

## Resolved (kept for the record — each was a real bug)

- **Public, the proxy was a relay, a page host and a way to fill the disk.**
  Its allow-list was by host, so `s3.amazonaws.com` admitted every public
  bucket and `raw.githubusercontent.com` every file on GitHub; each body was
  served with the upstream's Content-Type and cached forever, keyed by the full
  URL, query string included. Harmless on loopback, but once the site was
  public (`PUBLIC_NAME`) anyone could fill `.cache/` with one 30 MB file asked
  for as `?n=1`, `?n=2`, …, and — found by the review of the public install —
  serve a page from their own bucket as `text/html` in this site's origin,
  where its script would run as the site's. Fixed by allowing exact URL
  prefixes followed only by plain path segments, following redirects only
  within the same rule, serving bodies only as image or model types with
  `nosniff` and a CSP sandbox, and capping the cache with least-recently-used
  eviction.

- **The server handed out the whole project directory.** `SimpleHTTPRequestHandler`
  serves its `directory=` argument, which here is the repository root — so
  `/server.py`, `/design.md`, `/tests/test_server.py`, `/package.json` and a
  `/.venv/pyvenv.cfg` were all live URLs alongside `index.html`. Loopback-only
  binding kept it academic, and writing `deploy/nginx.conf` is what made it stop
  being academic: the entire point of that file is to put the app on a port that
  is not loopback. Fixed with `STATIC_DIRS`/`STATIC_FILES` — an allow-list of
  `/`, `index.html`, `css/**`, `js/**`, which is exactly what `index.html`
  loads — shared by `server.py` and `asgi.py` and restated in the nginx config
  as prefix locations plus `location / { return 404; }`. Found by curling the
  paths rather than by reading the code, which is also how the nginx half turned
  up a second bug: a `location ~ \.mjs$` written for the MIME type outranks
  every prefix location, so it silently re-exposed `tests/*.mjs` through an
  allow-list that still looked correct. Anchored to `^/js/`. Nine new tests in
  `tests/test_server.py`.
- **Every scene was vertically exaggerated 11–17×, because nothing had ever
  worked out what one unit of height is worth.** The scenes were written to
  "use the depth range", which is the natural thing to do when a height field
  is just a number in [0,1] — but the medium fixes the exchange rate. A point
  of height `z` sits `D(1 - mu·z)` behind the screen, so the whole range is
  `mu·D` deep; with `E = 2·tileWidth = 240 px` standing in for a 63 mm eye
  separation (0.2625 mm/px, ~97 dpi) a viewer at 600 mm is `D = 2286 px`, and
  at `mu = 1/3` **one height unit is 762 px of relief** (`RELIEF_PX` in
  `js/depth/procedural.js`; plausible displays and viewing distances move it
  between ~450 and ~950, so it is good to a factor of two). A blob 40 px across
  was therefore entitled to about 5 % of the range and was taking 70 %. The
  measured aspect of `solo` was 5.6:1 and of `blobs` 12:1–18:1 against its own
  isosurface — spheres modelled correctly and then stretched into spires, which
  is exactly what "they just look taller now" describes. Fixed by deriving each
  scene's amplitude from `RELIEF_PX` instead of from the range: `solo` rises
  `R/RELIEF_PX`, `blobs` scales each pixel by the field-weighted radius
  `rEff = Σ(qᵢrᵢ)/Σqᵢ` so a merged pair keeps both balls' true sizes, and the
  1/d² outer glow — the wide cone the spire stood on — is gone. Both now
  measure 0.99:1 and 0.96:1. `blobs` also went from six small blobs to four
  large ones, because the disparity budget is only 24 integer pixels for the
  whole height range (`s(0) - s(1) = 120 - 96`): one step is ~32 px of relief
  *regardless of the object's size*, so a small ball is terraced no matter how
  carefully it is shaped. Pinned by "a ball is as deep as it is wide" in
  `tests/depth.test.mjs`, which measures the aspect ratio rather than trusting
  the formula.
- **`ripples` and `tunnel` were steeper than the eye can fuse.** Burt & Julesz
  (1980) put the disparity-gradient limit at ~1.0, comfortable below ~0.5; with
  a 24-px budget that is a height step of `1/24 = 0.042` per pixel, so the bound
  is *resolution-dependent* — the same scene is steeper on a smaller canvas. At
  1040×585, `ripples` exceeded gradient 1.0 over 0.50 % of the frame (peak 2.0)
  and `tunnel` over 1.46 % (peak 5.8), and `solo` and `blobs` peaked at 6.4 and
  3.9. `tunnel`'s band-limiting was the tell: it faded amplitude as phase-per-
  pixel approached *Nyquist*, which is the bound for not aliasing the sampling
  grid, when the binding constraint is fusion — about 14× stricter. Both now
  derive their amplitude from a shared `MAX_SLOPE` (gradient 0.6). Every scene
  is now under 0.6 with **zero** pixels over the limit, at 1040×585 and
  640×360; `dunes` and `lattice` were already at 0.2 and are untouched.
- **All seven `ripples` drops synchronised whenever the scene was selected more
  than ~11 s after startup, and the pond went flat.** The recycle branch snapped
  any drop with `age > 2·DROP_LIFE` to `d.t0 = t`. A source created at t=0 but
  first updated at, say, t=30 has all seven drops stale on that one frame, so
  all seven restarted together and stayed in lockstep forever: one pulse every
  5.5 s with dead flat between, depth range decaying 0.210 → 0.001 → 0.000.
  Since `ripples` is one scene of six, its first rendered frame is essentially
  always many lifetimes in, so the scene was broken almost every time it was
  chosen — found by screenshotting the running app, not by the tests, which
  built each source at t=0. Fixed by splitting the branch: an ordinary expiry
  (`age > DROP_LIFE`) restarts one drop at age 0, while a time jump re-staggers
  it across the past exactly as the constructor does. Verified at t₀ = 0, 30
  and 300 and across a backwards jump.
- **Two procedural scenes were discontinuous, so they could not be fused.**
  Depth here is horizontal disparity, so a height field that steps hard between
  adjacent pixels asks the eye to fuse two very different offsets side by side —
  something a shaded renderer would draw as a crisp edge and nobody would
  notice. `blobs` mapped its metaball field with a jump across the isosurface
  (0.300 → 0.675) and saturated at 1.0 inside, making every blob a flat-topped
  mesa ringed by a cliff 40 % of the depth range tall — they read as discs
  stamped out of card, and merged pairs as flat capsules. Replaced with the
  exact hemisphere `sqrt(1 - 1/f)`, which is what an inverse-square field
  implies, costs the same, and meets the outer glow with no step. `tunnel`
  phase-aliased at the vanishing point: ring frequency goes as `1/r²`, so past
  Nyquist adjacent pixels landed on opposite phases and the centre of the frame
  was noise. Band-limited by fading amplitude as phase-per-pixel approaches
  Nyquist. Worst single-pixel step went 0.398 → 0.208 and 0.983 → 0.233.
  This fixed the *profile* but not the *scale* — see the next entry — and the
  claim recorded here at the time, that `solo`'s remaining 0.2 step was "a
  genuine occluding contour" and therefore exempt, was wrong: a hemisphere
  resting on a plane meets it at zero height with a vertical *tangent*. That is
  a discontinuity in slope, not in depth, so there is no occluding contour
  anywhere in these scenes and nothing was entitled to the exemption.
- **`ripples` could open on an empty pond.** Its seven drops were seeded with
  `t0 = Math.random() * 6` — every start time in the *future*, each gated off by
  `if (age < 0) continue` until it arrived. Selecting "rain ripples" therefore
  showed a dead-flat 0.5 plane until the first drop's turn came, up to six
  seconds later, and with all seven unlucky (~9 % of the time) nothing happened
  for the first two. Found because it made two of the new depth tests flaky
  rather than by looking at it. Fixed by seeding `t0` across one lifetime in the
  past, so `t = 0` *is* the steady state. Pinned by "no scene opens on a flat
  frame", which builds 40 independent sources per scene and checks the first
  frame of each — the per-scene tests catch it too, but only with the same 9 %
  chance, and a guard that fails one run in eleven is not a guard.
- **Engine and depth capture were serial on one thread.** Both are pure CPU work
  and they simply added up: 13.9 ms of glTF depth readback plus 23.4 ms of engine
  gave 26 fps. The engine moved into a Web Worker with an `OffscreenCanvas`
  (`js/renderer.js`, `js/engine-worker.js`); a frame now costs
  `max(depth, engine)` and the glTF default runs at 32.5 fps. Height maps are
  *transferred* through a two-buffer pool rather than copied. design.md §4.
- **`tests/bench.mjs` disagreed with itself.** It measured the shipping
  configuration once for the table and again for the ns/pixel summary, then
  printed both — two independent samples that differed by up to 25 % on a loaded
  machine, which is how a spurious "~50 ns/pixel" got into the notes. It also
  printed negative component costs when a difference of two noisy runs came out
  below zero. The summary now reuses the table's measurement, and sub-noise
  components say so.
- **Entropy collapse.** Copying texels is a voter model; the wallpaper coalesced
  into stripes and stopped carrying depth (coverage 0.034, decode r = 0.72 after
  400 frames). Fixed with free rarity tie-breaking plus class-level healing gated
  on `bestCount < k`. Now r = 0.99. The gate is what preserves zero-churn-when-still.
- **`postProcess` ordering.** Auto-levels ran *before* the noise blend, so the
  blend dragged contrast straight back down; dark tiles ended up uniformly murky
  with no fusable structure. Fixed: stretch → blend → stretch again. The stretch
  also now uses percentile clipping, because plain min/max is pinned wide open by
  a single outlier pixel and then does nothing.
- **Occlusion search cost.** 110 ms/frame uncapped. Fixed with an exact
  conservative pre-pass (design.md §4); 21 ms and the perf-motivated
  `maxHiddenSteps` cap could be removed entirely.
- **Constraint checker disagreed with the engine** by ±1 px near rounding
  boundaries — the test didn't replicate the engine's 1024-level `z`
  quantisation. Test was wrong, engine was right.
- **The "live" pattern index was scraped exactly once, ever.** `fetch()` had no
  expiry, so `build_pattern_index()` read a permanently cached copy of the
  scraped HTML off disk and the 1-hour memo above it re-parsed the same bytes
  forever. Documented as live, in practice frozen for the life of `.cache/`.
  Fixed with a `max_age` argument: assets keep the permanent cache (content at a
  fixed URL), the scraped index expires hourly, and a refresh that fails falls
  back to the stale copy rather than to nothing.
- **The proxy allow-list was wider than the app.** A bare `amazonaws.com`
  entry admitted every AWS *service* endpoint, not just the S3 bucket the
  terrain tiles come from; `cdn.jsdelivr.net`, `unpkg.com` and
  `upload.wikimedia.org` were listed but never proxied at all (three.js loads
  from the importmap directly, which works because jsDelivr sends CORS). Now
  three hosts, exactly the ones the app reads pixels back from.
- **No cap on a proxied body.** `resp.read()` pulled an arbitrary upstream
  response entirely into memory. Now 32 MB, enforced on bytes actually read
  rather than on the `Content-Length` the upstream controls.
- **Disposed glTF source was never re-initialised.** `GltfDepth.dispose()` tore
  down the renderer but left `ready === true`, and `main.js` only calls `init()`
  when `ready` is false — so switching away from the glTF source and back gave a
  dead source silently emitting an all-zero height map. Latent until the app
  started *booting* into glTF, which made "glTF → terrain → glTF" a normal path.
  Fixed by clearing `ready` (plus `_dw`/`_dh`, or `_allocTargets()` early-outs
  and the new renderer gets no render targets) and documenting the contract on
  `DepthSource.dispose()`.
- **Tiny seamless tiles were magnified, not repeated.** `loadTile()` scaled one
  copy of the source image up to the strip width. `knitted-netting.png` is 8×8,
  so that was a 15× magnification: all the high-frequency detail the eye locks
  onto was gone and the output was a soft checkerboard. Fixed by repeating the
  tile at near-native scale with a period that divides the strip width exactly.
- **favicon 404** polluted the console-error assertions. Now an inline SVG data
  URI in `index.html`, so no request is made.
