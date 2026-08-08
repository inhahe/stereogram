/*
 * main.js -- wiring: pick a height map, pick a wallpaper, run the engine.
 */
import { createRenderer } from "./renderer.js";
import { makeDots, loadTile, fetchPatternIndex, DOT_STYLES } from "./pattern.js";
import { ProceduralDepth } from "./depth/procedural.js";
import { TerrainDepth } from "./depth/terrain.js";

const $ = (id) => document.getElementById(id);

const view = $("view");
const depthPrev = $("depthPreview");
const depthPrevCtx = depthPrev.getContext("2d");
const churnPlot = $("churnPlot");
const churnCtx = churnPlot.getContext("2d");
const tilePrev = $("tilePreview");

// The engine lives behind this: a worker with an OffscreenCanvas where that is
// available, the main thread otherwise.  Created in boot(), because probing the
// worker is asynchronous.  Nothing below cares which one it got.
let renderer = null;

const state = {
  resolution: 1,
  paused: false,
  t0: performance.now(),
  pauseT: 0,
  // Backing-store size.  Not read off `view`: once the canvas is handed to the
  // worker, `view.width` is frozen at its markup default and means nothing.
  w: 0,
  h: 0,
  pattern: null, // kept here for the tile preview; the engine has its own copy
  depthRange: 0, // span of the last previewed height map, for the test hook
  source: null,
  patternSpec: { kind: "dots", style: "mono" },
  patternOpts: { noise: 0.35, contrast: 1, bg: "#101010", invert: false },
  seed: 1,
  frames: 0, // frames actually rendered; lets tests wait on work, not wall time
  lastStats: null,
};

// --------------------------------------------------------------------------
// depth sources
// --------------------------------------------------------------------------

const sources = new Map();

function registerSources() {
  const proc = new ProceduralDepth();
  sources.set(proc.id, proc);
  const terr = new TerrainDepth();
  sources.set(terr.id, terr);
  // three.js is only pulled in when the glTF source is actually chosen, so a
  // blocked CDN can't stop the rest of the app from working.
  sources.set("gltf", { id: "gltf", label: "Animated glTF (Khronos, from GitHub)", lazy: true });
}

// Returns true if the source is now live and producing depth.  Everything
// remote can fail (blocked CDN, dead index), and the caller needs to know:
// boot() falls back to the procedural source rather than leaving the app
// staring at an all-zero height map.
async function selectSource(id) {
  let src = sources.get(id);
  if (src && src.lazy) {
    setDepthStatus("loading three.js …");
    try {
      const mod = await import("./depth/gltf.js");
      src = new mod.GltfDepth();
      sources.set(id, src);
    } catch (err) {
      setDepthStatus("three.js unavailable: " + err.message, true);
      return false;
    }
  }
  if (state.source && state.source !== src && state.source.dispose) state.source.dispose();
  state.source = src;
  if (!src.ready) await src.init(state.w, state.h);
  else src.resize(state.w, state.h);
  buildSourceControls();
  updateCredits();
  $("depthSource").value = id;
  return !!src.ready;
}

function setDepthStatus(text, isErr) {
  const el = $("depthStatus");
  el.textContent = text;
  el.classList.toggle("err", !!isErr);
}

function buildSourceControls() {
  const host = $("depthControls");
  host.innerHTML = "";
  const src = state.source;
  if (!src || !src.controls) return;
  for (const c of src.controls()) {
    const row = document.createElement("label");
    row.className = c.type === "check" ? "row check" : "row";

    if (c.type === "check") {
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = !!c.value;
      box.onchange = () => src.setParam(c.key, box.checked);
      const span = document.createElement("span");
      span.textContent = c.label;
      row.append(box, span);
    } else {
      const span = document.createElement("span");
      span.textContent = c.label;
      row.append(span);
      if (c.type === "select") {
        const sel = document.createElement("select");
        for (const o of c.options) {
          const opt = document.createElement("option");
          opt.value = o.value;
          opt.textContent = o.label;
          sel.append(opt);
        }
        sel.value = c.value;
        sel.onchange = () => {
          src.setParam(c.key, sel.value);
          setTimeout(buildSourceControls, 0);
        };
        row.append(sel);
      } else {
        const rng = document.createElement("input");
        rng.type = "range";
        rng.min = c.min;
        rng.max = c.max;
        rng.step = c.step;
        rng.value = c.value;
        const out = document.createElement("output");
        out.textContent = (+c.value).toFixed(2);
        rng.oninput = () => {
          src.setParam(c.key, rng.value);
          out.textContent = (+rng.value).toFixed(2);
        };
        row.append(rng, out);
      }
    }
    host.append(row);
  }
}

// --------------------------------------------------------------------------
// patterns
// --------------------------------------------------------------------------

let patternIndex = null;

// The tile the app opens with.  Knitted netting is a dense, high-frequency,
// well-balanced weave, which is exactly what a stereogram wants: plenty of
// short-range detail for the eye to lock onto and no large flat runs that let
// a scanline fuse at the wrong offset.  If the index can't be fetched we stay
// on locally generated dots, which need no network.
const DEFAULT_TILE = "knitted-netting.png";

async function buildPatternUI() {
  const sel = $("patternSource");
  sel.innerHTML = "";
  for (const [k, label] of Object.entries(DOT_STYLES)) {
    sel.append(new Option("random dots — " + label, "dots:" + k));
  }
  sel.append(new Option("seamless tile from the net", "net"));
  sel.value = "dots:mono";

  sel.onchange = () => {
    const v = sel.value;
    if (v.startsWith("dots:")) {
      state.patternSpec = { kind: "dots", style: v.slice(5) };
      $("tileRow").style.display = "none";
    } else {
      $("tileRow").style.display = "";
      const t = $("tileSelect");
      state.patternSpec = { kind: "tile", url: t.value };
    }
    rebuildPattern();
  };
  $("tileRow").style.display = "none";

  const tsel = $("tileSelect");
  tsel.onchange = () => {
    state.patternSpec = { kind: "tile", url: tsel.value };
    rebuildPattern();
  };

  try {
    patternIndex = await fetchPatternIndex();
    const featured = new Set(patternIndex.featured);
    const mkGroup = (label, names) => {
      const g = document.createElement("optgroup");
      g.label = label;
      for (const n of names) {
        g.append(new Option(n.replace(/\.png$/, "").replace(/[-_]/g, " "), patternIndex.base + n));
      }
      return g;
    };
    tsel.append(mkGroup("works well", patternIndex.featured));
    tsel.append(mkGroup(`all ${patternIndex.all.length} tiles`, patternIndex.all.filter((n) => !featured.has(n))));

    const want = patternIndex.base + DEFAULT_TILE;
    tsel.value = want;
    if (!tsel.value) tsel.selectedIndex = 0; // upstream dropped the tile
    sel.value = "net";
    $("tileRow").style.display = "";
    state.patternSpec = { kind: "tile", url: tsel.value };
  } catch (err) {
    $("patternStatus").textContent = "tile index unavailable: " + err.message;
    $("patternStatus").classList.add("err");
  }
}

async function rebuildPattern() {
  const w = renderer.tileWidth;
  const spec = state.patternSpec;
  const o = state.patternOpts;
  const st = $("patternStatus");
  st.classList.remove("err");

  // The engine's copy may be in another thread, so the pattern the preview
  // draws has to be the one we keep here rather than one read back off it.
  const use = (p) => {
    state.pattern = p;
    renderer.setPattern(p);
  };

  if (spec.kind === "dots") {
    const p = makeDots(w, Math.max(w, 128), spec.style, state.seed);
    use(p);
    st.textContent = `${w}px strip · ${p.label} · generated locally`;
  } else {
    st.textContent = "fetching tile …";
    try {
      const p = await loadTile(spec.url, w, { ...o, seed: state.seed });
      use(p);
      st.textContent = `${p.w}×${p.h} · ${p.label} · transparenttextures.com`;
    } catch (err) {
      st.textContent = "tile failed: " + err.message;
      st.classList.add("err");
      use(makeDots(w, Math.max(w, 128), "mono", state.seed));
    }
  }
  drawTilePreview();
}

function drawTilePreview() {
  const p = state.pattern;
  if (!p) return;
  tilePrev.width = p.w;
  tilePrev.height = p.h;
  const c = tilePrev.getContext("2d");
  const img = new ImageData(new Uint8ClampedArray(p.data), p.w, p.h);
  c.putImageData(img, 0, 0);
}

// --------------------------------------------------------------------------
// layout
// --------------------------------------------------------------------------

function layout() {
  const stage = $("stage");
  const availW = Math.max(240, stage.clientWidth - 28);
  const availH = Math.max(160, stage.clientHeight - 28 - 34);

  // Fill the stage but keep a sane aspect and a hard cap on total pixels so
  // the per-frame cost stays interactive.
  let cssW = availW;
  let cssH = availH;
  const aspect = 16 / 9;
  if (cssW / cssH > aspect) cssW = Math.round(cssH * aspect);
  else cssH = Math.round(cssW / aspect);

  const scale = state.resolution;
  let pw = Math.round(cssW * scale);
  let ph = Math.round(cssH * scale);
  // The engine is a pure CPU pass costing ~35 ns/pixel under Node and rather
  // more in a browser (tests/bench.mjs), so this cap is really a frame-time
  // budget: 1.0 MP is ~35-55 ms.  The engine runs in a worker in parallel with
  // the depth source, so that is now the *whole* frame rather than half of it,
  // but it is still what decides whether a big display stays interactive or
  // silently drops to a slideshow.  The resolution slider can go past the cap
  // deliberately; this only stops the *default* from being unusable.
  const MAXPX = 1_000_000;
  if (pw * ph > MAXPX) {
    const k = Math.sqrt(MAXPX / (pw * ph));
    pw = Math.round(pw * k);
    ph = Math.round(ph * k);
  }

  // Only the CSS size is ours to set: the backing store belongs to whoever
  // owns the drawing context, which under the worker path is the worker.
  view.style.width = cssW + "px";
  view.style.height = cssH + "px";
  if (state.w !== pw || state.h !== ph) {
    state.w = pw;
    state.h = ph;
    renderer.resize(pw, ph);
    if (state.source && state.source.resize) state.source.resize(pw, ph);
  }
  placeGuides(cssW, pw);
}

function placeGuides(cssW, pixW) {
  const guides = $("guides").children;
  const sepCss = (renderer.tileWidth * cssW) / pixW;
  guides[0].style.left = `calc(50% - ${sepCss / 2 + 4.5}px)`;
  guides[1].style.left = `calc(50% + ${sepCss / 2 - 4.5}px)`;
}

// --------------------------------------------------------------------------
// stats
// --------------------------------------------------------------------------

const churnHistory = new Float32Array(churnPlot.width);
let churnPos = 0;
let fpsEma = 60;
let lastFrame = performance.now();

function drawChurn() {
  const w = churnPlot.width;
  const h = churnPlot.height;
  churnCtx.clearRect(0, 0, w, h);
  churnCtx.fillStyle = "rgba(5,7,10,.85)";
  churnCtx.fillRect(0, 0, w, h);

  churnCtx.strokeStyle = "rgba(226,104,109,.45)";
  churnCtx.setLineDash([2, 3]);
  churnCtx.beginPath();
  churnCtx.moveTo(0, 2.5);
  churnCtx.lineTo(w, 2.5);
  churnCtx.stroke();
  churnCtx.setLineDash([]);

  churnCtx.strokeStyle = "#63d3a6";
  churnCtx.lineWidth = 1;
  churnCtx.beginPath();
  for (let i = 0; i < w; i++) {
    const v = churnHistory[(churnPos + i) % w];
    const y = h - 3 - v * (h - 6);
    if (i === 0) churnCtx.moveTo(i + 0.5, y);
    else churnCtx.lineTo(i + 0.5, y);
  }
  churnCtx.stroke();

  churnCtx.fillStyle = "#7b8794";
  churnCtx.font = "9px ui-sans-serif, sans-serif";
  churnCtx.fillText("pixels changed / frame — 100%", 4, 11);
}

/**
 * Draw the height map thumbnail.  Takes the buffer explicitly because the only
 * moment it is legible is between `source.update()` filling it and `submit()`
 * transferring it away -- after that the main thread's view is detached.
 */
function drawDepthPreview(d) {
  const dw = depthPrev.width;
  const dh = depthPrev.height;
  const img = depthPrevCtx.createImageData(dw, dh);
  const w = state.w;
  const h = state.h;
  let mn = Infinity;
  let mx = -Infinity;
  for (let y = 0; y < dh; y++) {
    const sy = ((y * h) / dh) | 0;
    for (let x = 0; x < dw; x++) {
      const sx = ((x * w) / dw) | 0;
      const z = d[sy * w + sx];
      if (z < mn) mn = z;
      if (z > mx) mx = z;
      const v = Math.max(0, Math.min(1, z)) * 255;
      const o = (y * dw + x) << 2;
      img.data[o] = img.data[o + 1] = img.data[o + 2] = v;
      img.data[o + 3] = 255;
    }
  }
  depthPrevCtx.putImageData(img, 0, 0);
  state.depthRange = mx - mn;
}

function pct(v) {
  if (v >= 0.1) return (v * 100).toFixed(1) + " %";
  if (v >= 0.001) return (v * 100).toFixed(2) + " %";
  if (v <= 0) return "0.00 %";
  return (v * 100).toFixed(3) + " %";
}

let statTick = 0;
function updateStats(s) {
  if (statTick++ % 6) return;
  $("sFps").textContent = fpsEma.toFixed(0) + " fps";
  $("sMs").textContent = s.ms.toFixed(1) + " ms";
  $("sTex").textContent = pct(s.texChurn);
  $("sPix").textContent = pct(s.pixelChurn);
  $("sLinked").textContent = pct(s.linked);
  $("sEnt").textContent = pct(s.entropy);
  $("sCov").textContent = pct(s.coverage);
  $("depthStatus").textContent = state.source ? state.source.status || "" : "";
}

function updateCredits() {
  const ul = $("credits");
  ul.innerHTML = "";
  const items = [
    [
      "Height maps (animated glTF)",
      "KhronosGroup/glTF-Sample-Assets",
      "https://github.com/KhronosGroup/glTF-Sample-Assets",
    ],
    [
      "Height maps (real terrain)",
      "Terrain Tiles on AWS Open Data",
      "https://registry.opendata.aws/terrain-tiles/",
    ],
    [
      "Wallpaper tiles",
      "transparenttextures.com",
      "https://www.transparenttextures.com/",
    ],
    [
      "Stereogram algorithm",
      "Thimbleby, Inglis & Witten 1994",
      "https://doi.org/10.1109/2.318070",
    ],
  ];
  for (const [what, who, href] of items) {
    const li = document.createElement("li");
    li.innerHTML = `${what}: <a href="${href}" target="_blank" rel="noopener">${who}</a>`;
    ul.append(li);
  }
}

// --------------------------------------------------------------------------
// loop
// --------------------------------------------------------------------------

/*
 * The loop is split in two.
 *
 * frame() is the *producer*: it fills a height-map buffer and hands it over.
 * onframe() is the *consumer*: it runs when the engine has finished with one.
 * Under the worker path those happen on different threads and overlap, which is
 * the entire point -- frame N+1's depth is computed while frame N is still
 * being painted.
 *
 * acquire() returning null is the flow control.  It means both pool buffers are
 * spoken for, i.e. the engine has not finished the previous frame, so we simply
 * skip this rAF tick.  That caps in-flight work at one frame: a slow engine
 * makes the loop run at the engine's rate rather than accumulating a queue and
 * an ever-growing lag.
 */
let previewTick = 0;

function frame() {
  const t = state.paused ? state.pauseT : (performance.now() - state.t0) / 1000;

  if (state.source) {
    const buf = renderer.acquire();
    if (buf) {
      state.source.update(t, buf);
      // Must happen before submit(): the buffer is detached after that.
      if (previewTick++ % 3 === 0) drawDepthPreview(buf);
      renderer.submit(buf);
    }
  }
  requestAnimationFrame(frame);
}

/** One completed stereogram. Called by the renderer, whichever thread it used. */
function onframe(s) {
  const now = performance.now();
  const dt = now - lastFrame;
  lastFrame = now;
  // Rendered frames, not rAF ticks -- so this is the rate of actual output.
  if (dt > 0) fpsEma += (1000 / dt - fpsEma) * 0.08;

  state.frames++;
  state.lastStats = s;

  churnHistory[churnPos] = Math.min(1, s.pixelChurn);
  churnPos = (churnPos + 1) % churnHistory.length;
  if (statTick % 3 === 0) drawChurn();
  updateStats(s);
}

// --------------------------------------------------------------------------
// controls
// --------------------------------------------------------------------------

/**
 * Pausing freezes the clock rather than stopping the loop: the renderer keeps
 * running, which is the whole demonstration -- a coherent renderer handed the
 * same depth map over and over settles to literally zero churn, while the
 * classic one keeps boiling.
 */
function setPaused(v) {
  if (v === state.paused) return;
  if (!state.paused) state.pauseT = (performance.now() - state.t0) / 1000;
  else state.t0 = performance.now() - state.pauseT * 1000;
  state.paused = v;
}

function bindRange(id, apply, fmt = (v) => (+v).toFixed(2)) {
  const el = $(id);
  const out = el.parentElement.querySelector("output");
  const sync = () => {
    if (out) out.textContent = fmt(el.value);
    apply(+el.value);
  };
  el.oninput = sync;
  sync();
}

function bindCheck(id, apply) {
  const el = $(id);
  el.onchange = () => apply(el.checked);
  apply(el.checked);
}

function setupControls() {
  bindRange("tileWidth", (v) => {
    renderer.set({ tileWidth: v });
    rebuildPattern();
    layout();
  }, (v) => v + "px");
  bindRange("mu", (v) => renderer.set({ mu: v }));
  bindRange("depthScale", (v) => renderer.set({ depthScale: v }));
  bindRange("heal", (v) => renderer.set({ heal: v }), (v) => (+v * 100).toFixed(1) + "%");
  bindRange("resolution", (v) => {
    state.resolution = v;
    layout();
  });
  bindRange("pNoise", (v) => {
    state.patternOpts.noise = v;
    if (state.patternSpec.kind === "tile") rebuildPattern();
  });
  bindRange("pContrast", (v) => {
    state.patternOpts.contrast = v;
    if (state.patternSpec.kind === "tile") rebuildPattern();
  });

  bindCheck("hiddenSurface", (v) => renderer.set({ hiddenSurface: v }));
  bindCheck("invert", (v) => renderer.set({ invert: v }));
  bindCheck("coherent", (v) => {
    renderer.set({ coherent: v });
    $("coherentNote").innerHTML = v
      ? "Each equivalence class adopts the <em>mode</em> of its members' previous texels — provably the fewest pixel rewrites any valid stereogram for this frame could need."
      : "Classic SIRDS: every class is re-randomised from scratch each frame. The depth still reads, but the image boils.";
  });

  $("pBg").oninput = (e) => {
    state.patternOpts.bg = e.target.value;
    if (state.patternSpec.kind === "tile") rebuildPattern();
  };
  $("pInvert").onclick = () => {
    state.patternOpts.invert = !state.patternOpts.invert;
    rebuildPattern();
  };
  $("reseed").onclick = () => {
    state.seed = (Math.random() * 1e9) | 0 || 1;
    renderer.reseed();
    rebuildPattern();
  };
  $("toggle").onclick = () => {
    document.body.classList.toggle("panel-hidden");
    setTimeout(layout, 200);
  };

  const dsel = $("depthSource");
  for (const [id, src] of sources) dsel.append(new Option(src.label, id));
  dsel.onchange = () => selectSource(dsel.value);

  addEventListener("keydown", (e) => {
    if (e.target.matches("input, select, textarea")) return;
    switch (e.key) {
      case " ":
        e.preventDefault();
        setPaused(!state.paused);
        break;
      case "c":
        $("coherent").checked = !$("coherent").checked;
        $("coherent").dispatchEvent(new Event("change"));
        break;
      case "d":
        document.body.classList.toggle("no-overlay");
        break;
      case "h":
        $("toggle").click();
        break;
      case "r":
        $("reseed").click();
        break;
    }
  });

  addEventListener("resize", layout);
}

// --------------------------------------------------------------------------

/*
 * Test hook.
 *
 * The end-to-end suite runs under SwiftShader, where a frame can take 200ms, so
 * any assertion phrased as "sleep 900ms then check" is really asserting
 * something about the VM's speed rather than about the renderer.  Exposing the
 * frame counter lets tests wait for *work* instead of for time.
 *
 * Pausing is exposed too because driving it through the keyboard is
 * unexpectedly fragile: the handler ignores keys aimed at form controls, so a
 * test that has just clicked a checkbox and then presses Space silently toggles
 * nothing.  Tests should be able to state intent directly; the keyboard path is
 * then tested on its own terms, once, with focus handled explicitly.
 *
 * grab() exists because the output canvas may have been transferred to a
 * worker, after which nothing on this thread can get a 2D context for it --
 * a test that wants to look at the painted pixels has to ask whoever owns it.
 */
window.__stereo = {
  state,
  get renderer() {
    return renderer;
  },
  get mode() {
    return renderer ? renderer.mode : null;
  },
  get frames() {
    return state.frames;
  },
  get stats() {
    return state.lastStats;
  },
  grab: (rows) => renderer.grab(rows),
  setPaused,
};

async function boot() {
  // Before anything else: everything downstream posts messages at it, and
  // deciding between the worker and the main thread involves a round trip.
  renderer = await createRenderer(view);
  renderer.onframe = onframe;
  registerSources();
  setupControls();
  layout();
  await buildPatternUI();
  await rebuildPattern();
  // Open on the animated glTF source, which lands on the Fox (first entry in
  // the model index): a skinned run cycle is the most convincing demonstration
  // of the thing this project is about.  It needs three.js off a CDN and a
  // model off GitHub, so if either is unavailable we drop to the procedural
  // source, which is local and always works.
  if (!(await selectSource("gltf"))) {
    // Two distinct failures: the dynamic import died (no state.source, reason
    // is in the status line) or the source loaded but couldn't reach its model
    // index (state.source is the glTF source, reason is on it).
    const why =
      (state.source && state.source.status) || $("depthStatus").textContent || "glTF source unavailable";
    await selectSource("procedural");
    // The stats loop rewrites #depthStatus from source.status every frame, so
    // the reason has to live on the source we fell back *to* or it vanishes.
    if (state.source) state.source.status = why + " — fell back to procedural";
    $("depthStatus").classList.add("err");
  }
  updateCredits();
  requestAnimationFrame(frame);
}

boot();
