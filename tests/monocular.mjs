/*
 * Does temporal coherence leak the hidden object to ONE eye?
 *
 * Vision science deliberately regenerates the dots of a dynamic random-dot
 * stereogram every frame, precisely so the 3D shape is visible ONLY to binocular
 * fusion -- any monocular cue contaminates the stimulus.  Minimising churn does
 * the exact opposite: the pixels that change are, by construction, the ones the
 * moving geometry forced to change, so the change map may trace the object's
 * silhouette.  A viewer who never fuses might still see it shimmer.
 *
 * Measured here on "solo" (one ball gliding over a flat plane): per frame pair,
 * how much likelier is a pixel to change inside the object than outside?
 */
import { StereogramEngine } from "../js/sirds.js";
import { ProceduralDepth, FLOOR } from "../js/depth/procedural.js";

const W = 640, H = 360;
const pw = 120, ph = 128;
const data = new Uint8ClampedArray(pw * ph * 4);
let s = 1;
for (let i = 0; i < pw * ph; i++) {
  s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
  const v = s & 1 ? 250 : 12, o = i * 4;
  data[o] = data[o + 1] = data[o + 2] = v; data[o + 3] = 255;
}
const lum = (d, i) => (d[i*4]*77 + d[i*4+1]*151 + d[i*4+2]*28) >> 8;

function run(label, opts) {
  const src = new ProceduralDepth(); src.scene = "solo"; src.resize(W, H);
  const eng = new StereogramEngine({ tileWidth: 120, mu: 0.333, depthScale: 0.85, ...opts });
  eng.resize(W, H); eng.setPattern({ w: pw, h: ph, data });
  const depth = new Float32Array(W * H);
  const img = { width: W, height: H, data: new Uint8ClampedArray(W * H * 4) };
  for (let f = 0; f < 40; f++) { src.update(f / 30, depth); eng.render(depth, img); }

  let inCh = 0, inN = 0, outCh = 0, outN = 0;
  let prev = null;
  for (let f = 40; f < 140; f++) {
    src.update(f / 30, depth);
    eng.render(depth, img);
    const cur = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) cur[i] = lum(img.data, i);
    if (prev) {
      for (let i = 0; i < W * H; i++) {
        // The hemisphere meets the plane at exactly FLOOR, so "above the floor"
        // is the silhouette -- no threshold to tune, and it tracks the scene if
        // the depth model is ever rescaled.
        const inside = depth[i] > FLOOR + 1e-6;
        const ch = cur[i] !== prev[i] ? 1 : 0;
        if (inside) { inN++; inCh += ch; } else { outN++; outCh += ch; }
      }
    }
    prev = cur;
  }
  const pin = inCh / inN, pout = outCh / outN;
  console.log(
    `  ${label.padEnd(28)} P(change|on ball)=${(pin*100).toFixed(1).padStart(5)}%   ` +
    `P(change|background)=${(pout*100).toFixed(1).padStart(5)}%   ratio=${(pin/(pout||1e-9)).toFixed(1)}x`
  );
}

console.log("monocular leakage: does the change map trace the hidden object?\n");
run("coherent (shipping)", { heal: 0.1 });
run("coherent, no healing", { heal: 0 });
run("classic (re-randomised)", { coherent: false, heal: 0.1 });
