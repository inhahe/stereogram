/*
 * Throughput benchmark for the stereogram engine.
 *
 * Reports total ms/frame for a few configurations, plus a breakdown that
 * isolates the cost of the paint pass and of hidden-surface removal, so it is
 * obvious which half of the renderer to attack next.
 *
 *   node tests/bench.mjs
 */
import { StereogramEngine } from "../js/sirds.js";
import { ProceduralDepth } from "../js/depth/procedural.js";

const W = 1042;
const H = 586;
const MP = (W * H) / 1e6;

const src = new ProceduralDepth();
src.resize(W, H);
const depth = new Float32Array(W * H);
const img = { width: W, height: H, data: new Uint8ClampedArray(W * H * 4) };

// A 50/50 black-and-white noise strip, the worst case for the churn metric.
const pw = 120;
const ph = 128;
const data = new Uint8ClampedArray(pw * ph * 4);
let s = 1;
for (let i = 0; i < pw * ph; i++) {
  s ^= s << 13; s >>>= 0;
  s ^= s >>> 17;
  s ^= s << 5; s >>>= 0;
  const v = s & 1 ? 250 : 12;
  const o = i * 4;
  data[o] = data[o + 1] = data[o + 2] = v;
  data[o + 3] = 255;
}

function measure(opts, extra) {
  const eng = new StereogramEngine({
    tileWidth: 120, mu: 0.333, depthScale: 0.85, heal: 0.1, ...opts,
  });
  eng.resize(W, H);
  eng.setPattern({ w: pw, h: ph, data });
  if (extra) extra(eng);
  // Warm the JIT well past the tier-up thresholds, then take the best of
  // several batches: the minimum is the least noisy estimator of throughput,
  // since interference can only ever slow a batch down.
  for (let f = 0; f < 60; f++) { src.update(f / 60, depth); eng.render(depth, img); }
  const n = 30;
  let best = Infinity;
  for (let rep = 0; rep < 5; rep++) {
    const t0 = performance.now();
    for (let f = 0; f < n; f++) { src.update(1 + f / 60, depth); eng.render(depth, img); }
    const ms = (performance.now() - t0) / n;
    if (ms < best) best = ms;
  }
  return best;
}

const rows = [
  ["hidden-surface removal, uncapped (shipping)", {}],
  ["hidden-surface removal, capped at 12 steps", { maxHiddenSteps: 12 }],
  ["hidden-surface removal off", { hiddenSurface: false }],
  ["classic (re-randomise every class)", { coherent: false }],
];

console.log(`stereogram engine throughput  --  ${W}x${H} (${MP.toFixed(2)} MP)\n`);
let full = 0;
for (const [label, opts] of rows) {
  const ms = measure(opts);
  if (!full) full = ms; // the shipping row *is* the headline number, below
  console.log(`  ${label.padEnd(44)} ${ms.toFixed(1).padStart(6)} ms   ${(1000 / ms).toFixed(0).padStart(3)} fps`);
}

// How much of that is just writing pixels?  Stub the paint pass out and diff.
//
// These are differences between separately-measured runs, so they carry the
// noise of both.  On a busy machine a small component can come out negative,
// which is not a measurement of anything -- say so rather than printing it.
const noPaint = measure({}, (eng) => { eng._paint = () => 0; });
const noHealth = measure({}, (eng) => { eng._health = () => ({ coverage: 1, entropy: 1 }); });
const diff = (v) => (v < 0.05 ? "  <0.1 ms  (under the noise floor)" : `${v.toFixed(1).padStart(6)} ms`);
console.log("\n  breakdown of the shipping configuration:");
console.log(`    solving classes                            ${noPaint.toFixed(1).padStart(6)} ms`);
console.log(`    paint + visible-churn metric               ${diff(full - noPaint)}`);
console.log(`    wallpaper health sampling                  ${diff(full - noHealth)}`);
console.log(`\n  ${((full * 1e6) / (W * H)).toFixed(1)} ns/pixel\n`);
