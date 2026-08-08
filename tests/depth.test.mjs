/*
 * Properties every procedural height map must have.  Run: node tests/depth.test.mjs
 *
 * A height map is normalised to [0,1] and that makes it look dimensionless.  It
 * is not: the engine maps the range onto a real depth, so a height field has
 * both a *slope* the eye has to cope with and an *aspect ratio* against the
 * screen.  Getting either wrong produces a perfectly reasonable-looking
 * greyscale image and an un-fusable or badly misshapen stereogram, which is why
 * none of the other suites ever noticed.  Every bug this file exists to catch
 * was of that kind:
 *
 *   - `blobs` mapped its metaball field discontinuously, jumping from 0.300 to
 *     0.675 across the isosurface and saturating at 1.0 inside.  Every blob was
 *     a flat-topped mesa ringed by a cliff 40% of the depth range tall.
 *   - `tunnel` phase-aliased at the vanishing point: its ring frequency goes as
 *     1/r^2, so past Nyquist adjacent pixels landed on opposite phases and the
 *     middle of the frame -- where the eye converges -- was noise.
 *   - `ripples` seeded every drop in the future, so it could open dead flat.
 *   - Then the big one.  Fixing the *continuity* of `blobs` left its *scale*
 *     untouched, and the scale was wrong by a factor of fifteen: balls 32-50 px
 *     across stood 530 px tall.  They read, accurately, as bowling pins seen
 *     from above.  `solo` was out by five, `ripples` and `tunnel` were steeper
 *     than the eye can fuse over several percent of the frame.
 *
 * So the two bounds below are derived rather than tuned, and between them they
 * pin the geometry the scenes have to obey:
 *
 *   FUSE_STEP -- Burt & Julesz (1980) put the disparity-gradient limit for
 *     binocular fusion at about 1.0.  The engine's own mu and tileWidth say how
 *     many pixels of disparity the whole height range is worth, so the limit
 *     converts straight into a maximum height step per pixel.
 *   RELIEF_PX -- one unit of height is this many screen pixels of depth, so an
 *     object of known screen size has a known correct height.  A sphere of
 *     radius R rises exactly R.
 */
import assert from "node:assert/strict";
import { ProceduralDepth, RELIEF_PX, FLOOR } from "../js/depth/procedural.js";
import { SIRDS_DEFAULTS } from "../js/sirds.js";

// Derived from the engine, not copied: separation at the far and near planes.
const sep = (z) => {
  const { mu, tileWidth } = SIRDS_DEFAULTS;
  return Math.round(((1 - mu * z) * (2 * tileWidth)) / (2 - mu * z));
};
const DISPARITY = sep(0) - sep(1); // 24 px for the whole [0,1] height range
const FUSE_STEP = 1 / DISPARITY; // height step that *is* a gradient of 1.0

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}

/*
 * Measured at a realistic canvas size, which matters more than it looks.
 *
 * Both bounds here are per-pixel, so both depend on the output resolution: a
 * wave whose period is a fixed fraction of the image is steeper on a smaller
 * canvas, and an object whose radius is a fixed fraction of the image is worth
 * fewer disparity steps.  This used to run at 320x200 and so reported gradients
 * roughly three times the shipping ones -- which is why the original bound had
 * to be set so loose that it caught nothing.
 */
const W = 960;
const H = 540;
const SCENES = ["solo", "ripples", "blobs", "dunes", "tunnel", "lattice"];

/*
 * Every scene must stay under the fusion limit everywhere, with no exemptions.
 *
 * An earlier version of this file allowed a much larger step on the grounds
 * that `solo`'s silhouette is a genuine occluding contour and those are fine.
 * True in general, but it let a bound of 0.35 stand -- a disparity gradient of
 * 8.4, eight times what the eye can fuse -- and `blobs` and `tunnel` hid
 * comfortably underneath it.  There is in fact no occluding contour in any of
 * these scenes: a hemisphere resting on a plane meets it at *zero* height, so
 * the silhouette is a discontinuity in slope, not in depth.  A future scene
 * with a real overhang would need an explicit exemption, and should have to
 * argue for it.
 */
const MAX_STEP = FUSE_STEP;

// Generating a frame at this size is not cheap (ripples is ~300 ms), and every
// test below wants the same sequence, so build it once per scene.
const _cache = new Map();
function frames(scene, n = 8, dt = 0.75) {
  const key = `${scene}|${n}|${dt}`;
  if (_cache.has(key)) return _cache.get(key);
  const src = new ProceduralDepth();
  src.resize(W, H);
  src.setParam("scene", scene);
  const out = [];
  for (let f = 0; f < n; f++) {
    const buf = new Float32Array(W * H);
    src.update(f * dt, buf);
    out.push(buf);
  }
  _cache.set(key, out);
  return out;
}

for (const scene of SCENES) {
  test(`${scene}: every height is finite and inside [0,1]`, () => {
    for (const buf of frames(scene)) {
      for (let i = 0; i < buf.length; i++) {
        const v = buf[i];
        assert.ok(Number.isFinite(v), `non-finite ${v} at ${i}`);
        assert.ok(v >= 0 && v <= 1, `${v} out of range at ${i}`);
      }
    }
  });

  test(`${scene}: no depth cliff the eye could not fuse`, () => {
    let worst = 0;
    let where = -1;
    for (const buf of frames(scene)) {
      for (let y = 0; y < H; y++) {
        for (let x = 1; x < W; x++) {
          const d = Math.abs(buf[y * W + x] - buf[y * W + x - 1]);
          if (d > worst) { worst = d; where = y * W + x; }
        }
      }
    }
    assert.ok(
      worst <= MAX_STEP,
      `largest 1px step ${worst.toFixed(4)} is a disparity gradient of ` +
        `${(worst * DISPARITY).toFixed(1)}, over the fusion limit of 1.0 ` +
        `(at ${where % W},${(where / W) | 0})`
    );
  });

  test(`${scene}: uses enough of the depth range to read`, () => {
    let sat = 0;
    let n = 0;
    let lo = 1;
    let hi = 0;
    for (const buf of frames(scene)) {
      for (const v of buf) {
        if (v >= 0.999) sat++;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
        n++;
      }
    }
    // A large flat cap at the near plane means detail clipped away, which is
    // what `blobs` did inside its isosurface.
    assert.ok((sat / n) < 0.05, `${((sat / n) * 100).toFixed(1)}% of pixels pinned at 1.0`);
    // Not "fills the range": that was the assumption that produced the spires.
    // An object is entitled to exactly the depth its size implies and no more,
    // so `solo` and `blobs` legitimately use a fifth of it.  What is still
    // required is that the scene survive the medium's quantisation -- the
    // engine rounds separation to whole pixels, so a span worth fewer than
    // about three of them has nothing left to show.
    const levels = (hi - lo) * DISPARITY;
    assert.ok(
      levels > 3,
      `spans ${lo.toFixed(2)}..${hi.toFixed(2)}, only ${levels.toFixed(1)} of ` +
        `${DISPARITY} disparity steps`
    );
  });

  test(`${scene}: actually animates`, () => {
    const f = frames(scene);
    const a = f[0];
    const b = f[3]; // 1.5 s apart, enough for even the slowest drift
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff += Math.abs(a[i] - b[i]);
    assert.ok(
      diff / a.length > 0.002,
      `mean change per pixel only ${(diff / a.length).toExponential(2)}`
    );
  });
}

/*
 * The specific shape of the blobs regression, pinned directly: a mapping with a
 * jump leaves a band of heights that no pixel can ever take, which shows up as
 * a hole in the histogram.  `solo` legitimately has one (floor 0.12, ball rim
 * 0.30) so this is asserted only for the scenes that are meant to be smooth
 * fields with no free-standing objects in them.
 */
test("smooth-field scenes leave no unreachable band of heights", () => {
  const BINS = 200;
  for (const scene of ["ripples", "blobs", "dunes", "tunnel", "lattice"]) {
    const hist = new Int32Array(BINS + 1);
    let lo = BINS;
    let hi = 0;
    for (const buf of frames(scene)) {
      for (const v of buf) {
        const b = Math.round(v * BINS);
        hist[b]++;
        if (b < lo) lo = b;
        if (b > hi) hi = b;
      }
    }
    let run = 0;
    let worst = 0;
    for (let b = lo; b <= hi; b++) {
      run = hist[b] ? 0 : run + 1;
      if (run > worst) worst = run;
    }
    assert.ok(
      worst / BINS < 0.15,
      `${scene}: ${((worst / BINS) * 100).toFixed(0)}% of the range is unreachable`
    );
  }
});

/*
 * A scene must be alive on the first frame it renders, whenever that is.
 *
 * `ripples` failed this twice, for opposite reasons, and both were about the
 * one thing that carries state across frames -- the seven drops:
 *
 *   - It seeded them with `t0 = Math.random() * 6`, every start time in the
 *     *future* and each gated off by `if (age < 0) continue`.  So it could open
 *     on a dead-flat plane for up to six seconds; with all seven unlucky, ~9%
 *     of the time nothing happened for the first two.
 *   - Recycling an expired drop snapped it to `d.t0 = t`.  A scene selected
 *     from the menu does not render its first frame at t = 0 -- it renders it
 *     however long after startup you got round to picking it -- so every drop
 *     was stale on that frame and all seven restarted *together*.  Once
 *     synchronised they stayed so: one pulse every 5.5 s, dead flat between,
 *     range decaying to a measured 0.000.  Eleven seconds of uptime was enough
 *     to trigger it, so in practice the scene was almost always broken.
 *
 * Hence both axes below: fresh sources (the seeding), and late first frames
 * plus a run of frames after (the recycling).  The per-scene tests above miss
 * the second bug entirely, because they always start at t = 0, and catch the
 * first only about one run in eleven -- they sample t = 0..5, by which point
 * some drop has usually woken up.  Sampling t = 0 itself makes it certain: a
 * start time drawn from [0,6) is in the future with probability 1, so *every*
 * drop was gated off on the very first frame.  A handful of instances is
 * therefore plenty; the loop is not doing statistics.
 *
 * Deliberately at a small size and with a slack threshold: this is about state,
 * not resolution, and both bugs produced a literally constant frame.
 */
test("no scene is flat on its first frame, whenever it starts", () => {
  const N = 2;
  const w = 320;
  const h = 200;
  for (const scene of SCENES) {
    for (const t0 of [0, 300]) {
      for (let i = 0; i < N; i++) {
        const src = new ProceduralDepth();
        src.resize(w, h);
        src.setParam("scene", scene);
        // A few frames on, too: synchronised drops recover for one pulse and
        // then collapse, so the first frame alone would not have caught it.
        for (let f = 0; f < 8; f++) {
          const buf = new Float32Array(w * h);
          src.update(t0 + f * 1.0, buf);
          let lo = Infinity;
          let hi = -Infinity;
          for (const v of buf) {
            if (v < lo) lo = v;
            if (v > hi) hi = v;
          }
          assert.ok(
            hi - lo > 0.01,
            `${scene}: frame ${f} of a source first rendered at t=${t0} spans only ` +
              `${lo.toFixed(3)}..${hi.toFixed(3)} (instance ${i})`
          );
        }
      }
    }
  }
});

/*
 * The one that matters, and the one nothing else could see: are the round
 * things round?
 *
 * Continuity, range and motion were all satisfied by a blob shaped like a
 * needle -- the surface was smooth, it was within [0,1], it moved.  What was
 * wrong was the ratio between how wide it is on screen and how deep it is in
 * the scene, and that ratio only exists once you know what one unit of height
 * is worth (RELIEF_PX).  So measure it: take the tallest point, walk out along
 * its row to where the surface returns to the floor, and compare the rise
 * against that half-width.  A hemisphere gives exactly 1.
 *
 * The outward side is the shorter of the two, because a merged pair does not
 * come back down to the floor between its lobes -- so take the minimum, which
 * is the lone-blob radius in both cases.
 *
 * Measured: `solo` 0.99, `blobs` 0.96.  Before the fix, `solo` was 5.6.
 *
 * `blobs` measured 2.3, which is worth a note because it *understates* the bug
 * by a lot: the old scene had a 1/d^2 skirt of field spilling out around each
 * ball, so the walk-out ran three times past the ball's own outline before it
 * got low enough to stop.  Against its own isosurface the ball was 12:1 to
 * 18:1 depending on which of the six it was -- they were all the same height
 * whatever their radius, which is the other half of the same bug.  The skirt
 * is gone now, so the measurement and the object finally refer to the same
 * thing.  A bound of 1.6 fails all three of those regardless.
 */
function roundness(scene) {
  const src = new ProceduralDepth();
  src.resize(W, H);
  src.setParam("scene", scene);
  for (let f = 0; f < 40; f++) {
    const buf = new Float32Array(W * H);
    src.update(f * 0.37, buf);
    let peak = -1;
    let px = 0;
    let py = 0;
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++)
        if (buf[y * W + x] > peak) { peak = buf[y * W + x]; px = x; py = y; }
    const lvl = FLOOR + (peak - FLOOR) * 0.02;
    let l = px;
    let r = px;
    while (l > 0 && buf[py * W + l] > lvl) l--;
    while (r < W - 1 && buf[py * W + r] > lvl) r++;
    // Skip frames where the object runs off an edge -- the half-width would be
    // truncated and the ratio meaningless.
    if (l === 0 || r === W - 1 || py === 0 || py === H - 1) continue;
    const halfWidth = Math.min(px - l, r - px);
    if (halfWidth < 8) continue;
    return { ratio: ((peak - FLOOR) * RELIEF_PX) / halfWidth, halfWidth, peak };
  }
  throw new Error("no usable frame: object never sat clear of the frame edges");
}

for (const scene of ["solo", "blobs"]) {
  test(`${scene}: a ball is as deep as it is wide`, () => {
    const { ratio, halfWidth, peak } = roundness(scene);
    assert.ok(
      ratio > 0.6 && ratio < 1.6,
      `rises ${((peak - FLOOR) * RELIEF_PX).toFixed(0)} px of relief on a ` +
        `${halfWidth} px radius -- aspect ${ratio.toFixed(1)}:1, should be 1:1`
    );
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
