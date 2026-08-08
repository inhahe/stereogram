/*
 * End-to-end browser test.  Starts nothing itself -- run `python server.py`
 * first (or pass --url), then:  node tests/browser.test.mjs
 *
 * Checks that the page boots clean, that every depth source actually produces
 * a moving height map, that a net-sourced wallpaper tile loads, and that the
 * churn numbers behave the way the engine tests say they should when the whole
 * thing is wired together.
 *
 * A note on timing.  This runs under SwiftShader, where a single frame can take
 * 200ms.  Anything phrased as "sleep N milliseconds, then assert" is therefore
 * really an assertion about how fast the VM is, and will flake.  So waits here
 * are expressed in *rendered frames* (via the page's __stereo hook) wherever
 * the thing being waited for is the renderer converging.
 */
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PAGE_URL = process.argv.includes("--url")
  ? process.argv[process.argv.indexOf("--url") + 1]
  : "http://127.0.0.1:8777/";
const SHOTS = fileURLToPath(new URL("../.shots/", import.meta.url));

let passed = 0;
let failed = 0;
const check = (name, ok, detail = "") => {
  if (ok) { passed++; console.log(`  ok   ${name}${detail ? "  " + detail : ""}`); }
  else { failed++; console.log(`  FAIL ${name}  ${detail}`); }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

mkdirSync(SHOTS, { recursive: true });

const browser = await chromium.launch({
  channel: "chromium", // full chromium: the headless shell has no WebGL
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
const page = await browser.newPage({ viewport: { width: 1400, height: 820 } });

const errors = [];
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
page.on("requestfailed", (r) => errors.push("requestfailed: " + r.url()));
page.on("response", (r) => {
  if (r.status() >= 400) errors.push(`HTTP ${r.status()} ${r.url()}`);
});

console.log("browser end-to-end  (" + PAGE_URL + ")");
await page.goto(PAGE_URL, { waitUntil: "networkidle" });
await page.waitForFunction(() => window.__stereo && window.__stereo.frames > 0, null, { timeout: 30000 });

// ---------------------------------------------------------------- helpers

/** Block until the render loop has completed `n` more frames. */
async function waitFrames(n, timeout = 60000) {
  const from = await page.evaluate(() => window.__stereo.frames);
  await page.waitForFunction(
    ([start, want]) => window.__stereo.frames >= start + want,
    [from, n],
    { timeout }
  );
}

async function stats() {
  return page.evaluate(() => {
    const t = (id) => document.getElementById(id).textContent;
    return { fps: t("sFps"), ms: t("sMs"), tex: t("sTex"), pix: t("sPix"), ent: t("sEnt") };
  });
}

/** Churn straight from the engine, unrounded and untouched by the stats throttle. */
async function churn() {
  return page.evaluate(() => {
    const s = window.__stereo.stats;
    return { tex: s.texChurn, pix: s.pixelChurn };
  });
}

/**
 * Is the canvas showing a real, fusable dot pattern?
 *
 * Measured as the fraction of horizontally adjacent pixels differing by more
 * than a quarter of the image's own luminance span.  Deliberately not a fixed
 * black/white threshold: a legitimately dark wallpaper (the `asfalt-dark` tile,
 * say) is entirely below mid-grey yet fuses perfectly well, and a fixed
 * threshold reports it as blank.  Differences are also invariant under
 * inversion, which a thresholded count is not.
 *
 * Pixels come back through __stereo.grab rather than from getImageData on
 * #view: the canvas has normally been transferred to the engine worker, and
 * after that the page cannot get a 2D context for it at all.  This reads what
 * was actually painted, which is the stronger check anyway -- it goes through
 * the same OffscreenCanvas the user is looking at.
 */
async function canvasHealth(target = page) {
  return target.evaluate(async () => {
    const c = await window.__stereo.grab(200);
    const d = c.data;
    const n = c.w * c.h;
    const lum = new Uint8Array(n);
    const hist = new Int32Array(256);
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      const v = (d[o] * 77 + d[o + 1] * 151 + d[o + 2] * 28) >> 8;
      lum[i] = v;
      hist[v]++;
    }
    const pct = (p) => {
      let acc = 0;
      for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * p) return v; }
      return 255;
    };
    const span = pct(0.99) - pct(0.01);
    const need = span / 4;
    let flips = 0;
    let pairs = 0;
    for (let y = 0; y < c.h; y++) {
      for (let x = 1; x < c.w; x++) {
        if (Math.abs(lum[y * c.w + x] - lum[y * c.w + x - 1]) > need) flips++;
        pairs++;
      }
    }
    return { w: c.w, h: c.h, span, flipFrac: flips / pairs };
  });
}

/** Does the depth preview change between two samples? */
async function depthIsMoving() {
  const grab = () =>
    page.evaluate(() => {
      const c = document.getElementById("depthPreview");
      const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
      let s = 0;
      let mn = 255, mx = 0;
      for (let i = 0; i < d.length; i += 4) {
        s = (s * 31 + d[i]) >>> 0;
        if (d[i] < mn) mn = d[i];
        if (d[i] > mx) mx = d[i];
      }
      return { hash: s, range: mx - mn };
    });
  const a = await grab();
  await waitFrames(8);
  const b = await grab();
  return { changed: a.hash !== b.hash, range: Math.max(a.range, b.range) };
}

/**
 * Pause, then wait for the renderer to actually reach its fixed point.
 *
 * Not a fixed frame count: healing walks the last unconstrained pixels back to
 * canonical phase with a per-frame coin flip, so settling is geometric and the
 * tail is a handful of stragglers.  Waiting a guessed number of frames just
 * asserts something about luck.  Wait for the condition itself instead, with a
 * generous budget (the engine test pins the bound at under 150 frames).
 */
async function settleToZero(budget = 250) {
  await page.evaluate(() => window.__stereo.setPaused(true));
  await page.waitForFunction(
    (max) => {
      const S = window.__stereo;
      // Count distinct rendered frames: the polling rate and the frame rate are
      // unrelated, and under SwiftShader rAF fires many times per rendered
      // frame, so counting polls would wildly overstate progress.
      if (S.frames === S.__seen) return false;
      S.__seen = S.frames;
      S.__n = (S.__n || 0) + 1;
      S.__zeros = S.stats.texChurn === 0 ? (S.__zeros || 0) + 1 : 0;
      // Demand a long unbroken run of zero frames.  A short run is easy to hit
      // by luck partway down the geometric tail, and then the very next frame
      // heals another straggler -- which is exactly how this test flaked.
      return S.__zeros >= 30 || S.__n > max;
    },
    budget,
    { timeout: 120000, polling: "raf" }
  );
  await page.evaluate(() => {
    const S = window.__stereo;
    S.__n = 0; S.__zeros = 0; S.__seen = -1;
  });
}

/** Worst per-frame churn observed across `frames` actually-rendered frames. */
async function maxChurnOver(frames) {
  await page.evaluate(() => {
    const S = window.__stereo;
    S.__mt = 0; S.__mp = 0; S.__c = 0; S.__seen = -1;
  });
  await page.waitForFunction(
    (want) => {
      const S = window.__stereo;
      if (S.frames === S.__seen) return false;
      S.__seen = S.frames;
      S.__c++;
      if (S.stats.texChurn > S.__mt) S.__mt = S.stats.texChurn;
      if (S.stats.pixelChurn > S.__mp) S.__mp = S.stats.pixelChurn;
      return S.__c >= want;
    },
    frames,
    { timeout: 120000, polling: "raf" }
  );
  return page.evaluate(() => ({ tex: window.__stereo.__mt, pix: window.__stereo.__mp }));
}

// ---------------------------------------------------------------- tests

check("page boots with no console errors", errors.length === 0, errors.slice(0, 3).join(" | "));

// The inline renderer is a real, supported fallback, but on this browser the
// worker path is the one that should have been taken -- if it silently
// regressed, every timing claim in design.md §7 would quietly stop holding.
{
  const mode = await page.evaluate(() => window.__stereo.mode);
  check("engine runs in a worker, not on the main thread", mode === "worker", `mode=${mode}`);
}

// -- the shipped default ----------------------------------------------------
// boot() awaits the source selection before starting the render loop, so
// `frames > 0` already implies the glTF path either finished or fell back --
// there is nothing further to wait for here.
{
  const d = await page.$eval("#depthSource", (e) => e.value);
  check("opens on the animated glTF source", d === "gltf", `depthSource=${d}`);
  const st = await page.textContent("#depthStatus");
  check("and has the Fox loaded, with its animation clip", /^Fox\.glb · [1-9]/.test(st), st);
  const p = await page.$eval("#patternSource", (e) => e.value);
  const tile = await page.$eval("#tileSelect", (e) => e.value);
  check(
    "opens on the knitted-netting wallpaper tile",
    p === "net" && /knitted-netting\.png$/.test(tile),
    `${p} ${tile}`
  );
}

const health = await canvasHealth();
check(
  "canvas renders a real dot pattern",
  health.span > 100 && health.flipFrac > 0.2,
  `${health.w}x${health.h} span=${health.span} flips=${health.flipFrac.toFixed(2)}`
);

await waitFrames(20); // let the FPS/cost averages actually mean something
const s0 = await stats();
check("live stats are populated", s0.fps !== "—" && s0.ms !== "—", JSON.stringify(s0));

await page.screenshot({ path: SHOTS + "00-default.png" });

// -- procedural -------------------------------------------------------------
// Everything from here to the terrain block wants the local procedural source:
// it is the only one that can be frozen bit-exactly, which the zero-churn
// assertions depend on.
await page.selectOption("#depthSource", "procedural");
await page.selectOption("#patternSource", "dots:mono");
await waitFrames(6);
{
  // `range` is on the preview's 0-255 scale.  The terrain and glTF sources
  // below share a `> 40` bound and clear it at 251-253, because both fill the
  // range by construction; `solo` deliberately does not -- it is a ball scaled
  // to its true size, so it uses only as much depth as it is wide (see the
  // relief derivation in js/depth/procedural.js).  Bound it in disparity steps
  // instead, which is the thing that decides whether it reads at all.
  const d = await depthIsMoving();
  const steps = (d.range / 255) * 24;
  check("procedural height map is animating", d.changed && steps > 3,
    `range=${d.range} (${steps.toFixed(1)} of 24 disparity steps)`);
}

// -- pause => churn must fall to exactly zero -------------------------------
// The headline claim of the whole project, so assert it on the raw engine
// number rather than on the rounded, throttled display string.
await settleToZero();
{
  // Sampled over a window, not a single instant: one straggler healing on the
  // frame you happened to read is still a failure of the claim.
  const c = await maxChurnOver(20);
  check(
    "a frozen scene settles to exactly zero churn",
    c.tex === 0 && c.pix === 0,
    `worst over 20 frames: tex=${c.tex} pix=${c.pix}`
  );
  const s = await stats();
  check("the panel agrees", s.pix === "0.00 %" && s.tex === "0.00 %", `tex=${s.tex} pix=${s.pix}`);
}

// -- turn coherence off => churn must explode -------------------------------
await page.uncheck("#coherent");
await waitFrames(4);
{
  const c = await churn();
  check("classic mode boils even while paused", c.pix > 0.2, `pix=${(c.pix * 100).toFixed(1)}%`);
}
await page.check("#coherent");
await settleToZero();
{
  const c = await maxChurnOver(20);
  check("re-enabling coherence settles back to zero", c.tex === 0, `tex=${c.tex}`);
}

// -- the keyboard path, tested explicitly and with focus handled ------------
// The shortcut handler ignores keys aimed at form controls, so a test that has
// just clicked a checkbox must move focus off it first or the key is swallowed.
await page.locator("#view").click({ position: { x: 5, y: 5 } });
await page.keyboard.press("Space");
await waitFrames(4);
{
  const paused = await page.evaluate(() => window.__stereo.state.paused);
  check("space toggles pause from the canvas", paused === false, `paused=${paused}`);
  const coherent = await page.isChecked("#coherent");
  check("coherence survived the round trip", coherent === true);
}

await page.screenshot({ path: SHOTS + "01-procedural.png" });

// -- net-sourced wallpaper --------------------------------------------------
{
  const opts = await page.$$eval("#tileSelect option", (o) => o.length);
  check("wallpaper index loaded from transparenttextures.com", opts > 300, `${opts} tiles`);
  await page.selectOption("#patternSource", "net");
  // Deliberately a tile other than the boot default, so this exercises the
  // switch rather than re-confirming what the page already came up with.
  // Index 0 is the first of the curated "works well" tiles; it is asfalt-dark,
  // the near-black one that used to come out unfusable before postProcess was
  // reordered, so this doubles as a regression guard on that.
  await page.selectOption("#tileSelect", { index: 0 });
  await page.waitForFunction(
    () => !/fetching/.test(document.getElementById("patternStatus").textContent),
    null,
    { timeout: 30000 }
  ).catch(() => {});
  await waitFrames(6);
  const st = await page.textContent("#patternStatus");
  const isErr = await page.$eval("#patternStatus", (e) => e.classList.contains("err"));
  check("a net wallpaper tile loads and applies", !isErr, st);
  const h = await canvasHealth();
  check(
    "stereogram still legible with a net tile",
    h.span > 100 && h.flipFrac > 0.15,
    `span=${h.span} flips=${h.flipFrac.toFixed(2)}`
  );
  await page.screenshot({ path: SHOTS + "02-net-tile.png" });
}

// -- real terrain -----------------------------------------------------------
{
  await page.selectOption("#depthSource", "terrain");
  await page.waitForFunction(
    () => /m of relief|missing/.test(document.getElementById("depthStatus").textContent),
    null,
    { timeout: 90000 }
  ).catch(() => {});
  await waitFrames(6);
  const st = await page.textContent("#depthStatus");
  check("AWS elevation tiles fetched and decoded", /m of relief/.test(st), st);
  const d = await depthIsMoving();
  check("terrain flythrough is animating", d.changed && d.range > 40, `range=${d.range}`);
  await page.screenshot({ path: SHOTS + "03-terrain.png" });
}

// -- animated glTF ----------------------------------------------------------
{
  await page.selectOption("#depthSource", "gltf");
  await page.waitForFunction(
    () => /clip\(s\)|failed|unavailable/.test(document.getElementById("depthStatus").textContent),
    null,
    { timeout: 90000 }
  ).catch(() => {});
  await waitFrames(10);
  const st = await page.textContent("#depthStatus");
  check("animated glTF model loaded from GitHub", /clip\(s\)/.test(st), st);
  const d = await depthIsMoving();
  check("glTF depth buffer is animating", d.changed && d.range > 40, `range=${d.range}`);
  const c = await churn();
  check(
    "glTF scene churn stays well under classic",
    c.pix < 0.3,
    `pix=${(c.pix * 100).toFixed(1)}%`
  );
  await page.screenshot({ path: SHOTS + "04-gltf.png" });
}

check("no console errors accumulated across the whole run", errors.length === 0, errors.slice(0, 4).join(" | "));

// -- the default's fallback path --------------------------------------------
// Booting straight into the glTF source means the first thing the app does is
// depend on a CDN.  If that's unreachable it must degrade to the local
// procedural source, not sit on a blank all-zero height map.  Own page, so the
// route interception can't affect anything above.
{
  const p2 = await browser.newPage({ viewport: { width: 900, height: 600 } });
  await p2.route("**://cdn.jsdelivr.net/**", (r) => r.abort());
  await p2.goto(PAGE_URL, { waitUntil: "domcontentloaded" });
  await p2.waitForFunction(() => window.__stereo && window.__stereo.frames > 3, null, { timeout: 60000 });

  const src = await p2.evaluate(() => window.__stereo.state.source && window.__stereo.state.source.id);
  check("a blocked CDN falls back to the procedural source", src === "procedural", `source=${src}`);
  const st = await p2.textContent("#depthStatus");
  check("and says why", /fell back to procedural/.test(st), st);

  // The real assertion: it is still drawing a live stereogram.  Height-map
  // buffers are transferred to the engine, so there is no live copy on this
  // thread to inspect; the loop records the span of each one it previews,
  // which is sampled from exactly the buffer that was submitted.
  //
  // The bound is in *disparity steps*, not in fractions of the range.  This
  // page runs at 900x600, so the canvas is ~542x305 and `solo`'s ball is 171 px
  // across -- and since the scenes are now scaled physically (one unit of
  // height is ~762 px of relief; see the derivation in js/depth/procedural.js),
  // a ball that wide is entitled to 85 px of relief and no more.  That is 0.11
  // of the range, which the old `> 0.15` rejected: the threshold was written
  // when the scenes were vertically exaggerated ~5x, and asserting it again
  // would just be asking for the spires back.  What actually matters is that
  // the relief survives the medium's quantisation -- separation is an integer,
  // so the whole range is 24 steps.
  const moving = await p2.evaluate(() => window.__stereo.state.depthRange);
  const steps = moving * 24;
  check("and still produces a real height map", steps > 2,
    `depth range=${moving.toFixed(3)} (${steps.toFixed(1)} of 24 disparity steps)`);
  const h2 = await canvasHealth(p2);
  check("and paints a fusable image", h2.span > 100 && h2.flipFrac > 0.15,
    `span=${h2.span} flips=${h2.flipFrac.toFixed(2)}`);
  await p2.close();
}

// -- the inline renderer ----------------------------------------------------
// Every check above ran on the worker path, which would leave InlineRenderer as
// untested code that only ever executes on browsers we don't test on.  Force it
// by removing just the *transfer* capability: OffscreenCanvas itself is also
// used by the wallpaper pipeline and the terrain tile decoder, so deleting the
// whole constructor would break far more than the thing under test.
{
  const p3 = await browser.newPage({ viewport: { width: 900, height: 600 } });
  const errs3 = [];
  p3.on("pageerror", (e) => errs3.push("pageerror: " + e.message));
  p3.on("console", (m) => { if (m.type() === "error") errs3.push(m.text()); });
  await p3.addInitScript(() => {
    delete HTMLCanvasElement.prototype.transferControlToOffscreen;
  });
  await p3.goto(PAGE_URL, { waitUntil: "domcontentloaded" });
  await p3.waitForFunction(() => window.__stereo && window.__stereo.frames > 3, null, { timeout: 60000 });

  const mode = await p3.evaluate(() => window.__stereo.mode);
  check("falls back to the inline renderer when the canvas can't be transferred",
    mode === "inline", `mode=${mode}`);
  const h3 = await canvasHealth(p3);
  check("the inline renderer paints the same fusable image",
    h3.span > 100 && h3.flipFrac > 0.15, `span=${h3.span} flips=${h3.flipFrac.toFixed(2)}`);
  check("inline path raises no page errors", errs3.length === 0, errs3.slice(0, 3).join(" | "));
  await p3.close();
}

console.log(`\n${passed} passed, ${failed} failed   (screenshots in .shots/)`);
await browser.close();
process.exit(failed ? 1 : 0);
