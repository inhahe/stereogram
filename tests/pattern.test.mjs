/*
 * Tests for the wallpaper pipeline (js/pattern.js).
 *
 * The thing that matters about a stereogram wallpaper is not how it looks but
 * whether it can *carry depth*: it needs high-frequency structure spanning a
 * wide luminance range, so that shifting it horizontally produces a visibly
 * different image.  A murky low-contrast strip fuses into nothing.
 *
 * These are the properties the net-sourced tiles kept failing, so they are
 * asserted directly here rather than inferred from a rendered screenshot.
 *
 *   node tests/pattern.test.mjs
 */
import assert from "node:assert";
import { postProcess, makeDots } from "../js/pattern.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}\n       ${e.message}`);
  }
}

const lum = (d, i) => (d[i * 4] * 77 + d[i * 4 + 1] * 151 + d[i * 4 + 2] * 28) >> 8;

/**
 * How legible is this strip as a wallpaper?
 *
 *   span   -- 1st..99th percentile luminance spread (0..255)
 *   flips  -- fraction of horizontally adjacent pairs whose luminance differs
 *             by more than a quarter of the span
 *   median -- where the bulk of the strip sits in the range
 *
 * `flips` deliberately avoids thresholding against a fixed level or even
 * against the median.  Real tiles pile a big spike of pixels on exactly one
 * luminance value, and any strict comparison then lands that whole spike on one
 * side -- which makes the measure asymmetric under inversion, even though
 * inverting a strip obviously cannot change how well it fuses.  Comparing
 * *differences* between neighbours is exactly invariant under inversion, and is
 * a more direct statement of what is actually wanted: high-frequency structure.
 */
function legibility(data, w, h) {
  const n = w * h;
  const vals = new Uint8Array(n);
  for (let i = 0; i < n; i++) vals[i] = lum(data, i);
  const hist = new Int32Array(256);
  for (let i = 0; i < n; i++) hist[vals[i]]++;
  const pct = (p) => {
    const want = n * p;
    for (let acc = 0, v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= want) return v;
    }
    return 255;
  };
  const span = pct(0.99) - pct(0.01);
  const need = span / 4;
  let flips = 0;
  let pairs = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 1; x < w; x++) {
      if (Math.abs(vals[y * w + x] - vals[y * w + x - 1]) > need) flips++;
      pairs++;
    }
  }
  return { span, flips: flips / pairs, median: pct(0.5) };
}

/** A synthetic stand-in for the awkward real tiles: dark, smooth, low contrast. */
function darkSmoothTile(w, h, base = 20, amp = 8) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = base + amp * (0.5 + 0.5 * Math.sin(x * 0.11) * Math.cos(y * 0.09));
      const o = (y * w + x) * 4;
      data[o] = data[o + 1] = data[o + 2] = v;
      data[o + 3] = 255;
    }
  }
  return data;
}

console.log("wallpaper pipeline");

test("a dark low-contrast tile is rendered fusable", () => {
  // This is the `asfalt-dark` failure: every pixel sat below mid-grey, so the
  // finished strip had no usable structure whatsoever.
  const w = 120, h = 120;
  const raw = darkSmoothTile(w, h);
  const before = legibility(raw, w, h);
  assert.ok(before.span < 40, `fixture is not actually low-contrast (${before.span})`);

  const data = darkSmoothTile(w, h);
  postProcess(data, w, h, { contrast: 1, noise: 0.35, seed: 7 });
  const after = legibility(data, w, h);

  assert.ok(after.span > 200, `span only ${after.span} after processing`);
  assert.ok(after.flips > 0.2, `only ${after.flips.toFixed(3)} horizontal flips`);
});

test("the strip is centred, not pushed to one end of the range", () => {
  // A strip whose median sits at 15 or at 240 is technically high-span but
  // practically a solid block with speckles; balance is what makes it fuse.
  const w = 120, h = 120;
  for (const base of [12, 128, 235]) {
    const data = darkSmoothTile(w, h, base, 8);
    postProcess(data, w, h, { contrast: 1, noise: 0.35, seed: 3 });
    const g = legibility(data, w, h);
    assert.ok(g.median > 40 && g.median < 215, `base=${base} gave median ${g.median}`);
  }
});

test("a single outlier pixel cannot defeat the contrast stretch", () => {
  // Plain min/max auto-levels is pinned wide open by one stray white speck, and
  // then does nothing.  Percentile clipping is what fixes that.
  const w = 120, h = 120;
  const data = darkSmoothTile(w, h);
  data[0] = data[1] = data[2] = 255; // one blown-out pixel
  postProcess(data, w, h, { contrast: 1, noise: 0 });
  const g = legibility(data, w, h);
  assert.ok(g.span > 200, `outlier suppressed the stretch (span ${g.span})`);
});

test("processing does not degrade an already-good dot pattern", () => {
  const w = 120, h = 120;
  const dots = makeDots(w, h, "mono", 11);
  const before = legibility(dots.data, w, h);
  postProcess(dots.data, w, h, { contrast: 1, noise: 0.35, seed: 11 });
  const after = legibility(dots.data, w, h);
  assert.ok(after.span >= before.span - 2, `span fell ${before.span} -> ${after.span}`);
  assert.ok(after.flips > 0.35, `flips fell to ${after.flips.toFixed(3)}`);
});

test("invert flips the strip without costing legibility", () => {
  const w = 120, h = 120;
  const a = darkSmoothTile(w, h);
  postProcess(a, w, h, { contrast: 1, noise: 0.35, seed: 5 });
  const b = darkSmoothTile(w, h);
  postProcess(b, w, h, { contrast: 1, noise: 0.35, seed: 5, invert: true });
  const ga = legibility(a, w, h);
  const gb = legibility(b, w, h);
  // Inversion is an exact bijection on luminance, so a correct legibility
  // measure must be bit-identical -- not merely close.
  assert.equal(gb.flips, ga.flips, "invert changed the structure");
  assert.equal(gb.span, ga.span, "invert changed the span");
  assert.equal(lum(b, 0), 255 - lum(a, 0));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
