/*
 * Node test for the stereogram engine.  Run: node tests/engine.test.mjs
 *
 * Three things are worth proving:
 *   1. the output is a *valid* stereogram (every equality constraint holds),
 *   2. it actually encodes the height map (we decode it back and correlate),
 *   3. the coherence machinery does what it claims (static scene -> 0 churn,
 *      local motion -> local churn, and coherence never breaks 1 or 2).
 */
import assert from "node:assert/strict";
import { StereogramEngine } from "../js/sirds.js";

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

// ---------------------------------------------------------------- helpers

function fakeImage(w, h) {
  return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
}

function dotPattern(w, h, seed = 7) {
  const data = new Uint8ClampedArray(w * h * 4);
  let s = seed >>> 0;
  for (let i = 0; i < w * h; i++) {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    const v = s & 1 ? 250 : 10;
    const o = i * 4;
    data[o] = data[o + 1] = data[o + 2] = v;
    data[o + 3] = 255;
  }
  return { w, h, data };
}

function bumpDepth(w, h, cx, cy, r, amp = 0.9) {
  const d = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const q = (dx * dx + dy * dy) / (r * r);
      d[y * w + x] = q < 1 ? amp * Math.sqrt(1 - q) : 0;
    }
  }
  return d;
}

function makeEngine(w, h, opts = {}) {
  const eng = new StereogramEngine({ tileWidth: 60, hiddenSurface: false, heal: 0, depthScale: 1, ...opts });
  eng.resize(w, h);
  eng.setPattern(dotPattern(60, Math.max(60, h)));
  return eng;
}

/** Re-derive the constraints independently and check the engine honoured them. */
function checkConstraints(eng, depth) {
  const w = eng.width;
  const h = eng.height;
  const mu = eng.opts.mu;
  const E = 2 * eng.opts.tileWidth;
  const scale = eng.opts.depthScale;
  const bias = eng.opts.depthBias;
  let checked = 0;
  for (let y = 0; y < h; y++) {
    const base = y * w;
    for (let x = 0; x < w; x++) {
      let z = depth[base + x] * scale + bias;
      z = Math.max(0, Math.min(1, z));
      // mirror the engine's 1024-level quantisation of z, otherwise rounding
      // disagreements produce separations that differ by one
      z = ((z * 1023) | 0) / 1023;
      const s = Math.round(((1 - mu * z) * E) / (2 - mu * z));
      const left = x - (s >> 1);
      const right = left + s;
      if (left < 0 || right >= w) continue;
      checked++;
      if (eng.tex[base + left] !== eng.tex[base + right]) {
        throw new Error(
          `constraint broken at row ${y}, x=${x}: tex[${left}]=${eng.tex[base + left]} != tex[${right}]=${eng.tex[base + right]}`
        );
      }
    }
  }
  assert.ok(checked > 0, "no constraints were checked");
  return checked;
}

/**
 * Decode a stereogram using nothing but the rendered pixels: for each pixel,
 * find the horizontal shift that self-matches over a window, then invert the
 * separation formula to recover z.  This is, in essence, what the visual
 * system does when you fuse the image.
 *
 * A pair (left, right = left + s) encodes the depth at their midpoint, so the
 * recovered value is written back at left + s/2.
 */
function decodeDepth(img, w, h, tileWidth, mu = 1 / 3) {
  const E = 2 * tileWidth;
  const lum = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) lum[i] = img.data[i * 4];

  const sMin = Math.round(((1 - mu) * E) / (2 - mu));
  const sMax = tileWidth;
  const WIN = 8; // 17px window => false-match odds well under 1%
  const out = new Float32Array(w * h).fill(NaN);

  for (let y = 0; y < h; y++) {
    const base = y * w;
    for (let x = WIN; x < w - sMax - WIN; x++) {
      let bestS = -1;
      // prefer the largest separation that matches, i.e. the farthest surface
      for (let s = sMax; s >= sMin; s--) {
        let ok = true;
        for (let k = -WIN; k <= WIN; k++) {
          if (lum[base + x + k] !== lum[base + x + s + k]) { ok = false; break; }
        }
        if (ok) { bestS = s; break; }
      }
      if (bestS < 0) continue;
      // s = (1-mu z)E/(2-mu z)  =>  z = (2s - E) / (mu (s - E))
      out[base + x + (bestS >> 1)] = (2 * bestS - E) / (mu * (bestS - E));
    }
  }
  return out;
}

function correlate(a, b, w, h, margin) {
  let n = 0, sa = 0, sb = 0;
  const A = [], B = [];
  for (let y = margin; y < h - margin; y++) {
    for (let x = margin; x < w - margin; x++) {
      const i = y * w + x;
      if (!Number.isFinite(a[i])) continue;
      A.push(a[i]); B.push(b[i]); sa += a[i]; sb += b[i]; n++;
    }
  }
  if (n < 100) return { r: 0, n };
  const ma = sa / n, mb = sb / n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    const u = A[i] - ma, v = B[i] - mb;
    num += u * v; da += u * u; db += v * v;
  }
  return { r: num / Math.sqrt(da * db + 1e-12), n };
}

// ---------------------------------------------------------------- tests

console.log("stereogram engine");

test("produces a valid stereogram (all equality constraints hold)", () => {
  const w = 480, h = 160;
  const eng = makeEngine(w, h);
  const depth = bumpDepth(w, h, w / 2, h / 2, 55);
  eng.render(depth, fakeImage(w, h));
  const n = checkConstraints(eng, depth);
  assert.ok(n > 10000, `only ${n} constraints checked`);
});

test("constraints still hold after many animated frames", () => {
  const w = 480, h = 120;
  const eng = makeEngine(w, h, { heal: 0.05 });
  const img = fakeImage(w, h);
  let depth;
  for (let f = 0; f < 40; f++) {
    depth = bumpDepth(w, h, w / 2 + 90 * Math.sin(f * 0.3), h / 2, 45);
    eng.render(depth, img);
  }
  checkConstraints(eng, depth);
});

test("the rendered image really encodes the height map (blind decode)", () => {
  // Terraces rather than a smooth bump: exact window matching needs the
  // separation to be locally constant, and a staircase exercises the full
  // depth range with unambiguous ground truth.
  const w = 640, h = 100;
  const eng = makeEngine(w, h, { tileWidth: 64 });
  eng.setPattern(dotPattern(64, Math.max(64, h)));
  const depth = new Float32Array(w * h);
  const steps = [0, 0.2, 0.45, 0.7, 0.95, 0.35];
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      depth[y * w + x] = steps[Math.min(steps.length - 1, ((x / w) * steps.length) | 0)];

  const img = fakeImage(w, h);
  eng.render(depth, img);

  const decoded = decodeDepth(img, w, h, 64);
  const { r, n } = correlate(decoded, depth, w, h, 20);
  assert.ok(n > 5000, `only ${n} pixels decoded`);
  assert.ok(r > 0.95, `decode correlation only ${r.toFixed(3)} over ${n} px`);

  // and the recovered heights should be numerically close, not just correlated
  let err = 0, cnt = 0;
  for (let i = 0; i < w * h; i++) {
    if (!Number.isFinite(decoded[i])) continue;
    err += Math.abs(decoded[i] - depth[i]);
    cnt++;
  }
  const mae = err / cnt;
  assert.ok(mae < 0.06, `mean absolute depth error ${mae.toFixed(4)}`);
});

test("a static scene converges to exactly zero churn", () => {
  const w = 400, h = 120;
  const eng = makeEngine(w, h, { heal: 0 });
  const depth = bumpDepth(w, h, w / 2, h / 2, 45);
  const img = fakeImage(w, h);
  eng.render(depth, img);
  const s1 = { ...eng.render(depth, img) };
  const s2 = { ...eng.render(depth, img) };
  assert.equal(s1.texChurn, 0, `frame 2 churn ${s1.texChurn}`);
  assert.equal(s2.texChurn, 0, `frame 3 churn ${s2.texChurn}`);
  assert.equal(s2.pixelChurn, 0);
});

test("a scene that stops moving reaches exactly zero, and stays there", () => {
  // The important variant of the static test.  Starting from a fresh reseed is
  // a special case that hides a whole behaviour: every pixel is already at its
  // canonical wallpaper phase, so healing has nothing to pull back and churn is
  // zero on frame one.  After real motion the unconstrained pixels hold copied
  // texels instead, and healing walks them home one coin flip at a time.
  //
  // So the honest property is convergence in bounded time, not instant zero --
  // and once it hits zero it must STAY at zero, which is what distinguishes
  // "settling" from "a limit cycle that happens to pass through zero".
  const w = 480, h = 200;
  const img = fakeImage(w, h);
  const wave = (f) => {
    const d = new Float32Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        d[y * w + x] = 0.5 + 0.5 * Math.sin(x * 0.04 + y * 0.02 + f * 0.5);
    return d;
  };
  const eng = makeEngine(w, h, { heal: 0.1 });
  for (let f = 0; f < 60; f++) eng.render(wave(f), img);

  const held = wave(60);
  let settledAt = -1;
  for (let f = 0; f < 300; f++) {
    eng.render(held, img);
    if (eng.stats.texChurn === 0) {
      if (settledAt < 0) settledAt = f;
    } else {
      settledAt = -1; // a later non-zero frame means it had not really settled
    }
  }
  assert.ok(settledAt >= 0, "never reached a frame with zero churn");
  assert.ok(settledAt < 150, `took ${settledAt} frames to settle for good`);

  // And it is a genuine fixed point, not a slow drift.
  const before = Int32Array.from(eng.tex);
  for (let f = 0; f < 30; f++) eng.render(held, img);
  assert.equal(eng.stats.texChurn, 0, "churn came back after settling");
  assert.deepEqual(Array.from(eng.tex), Array.from(before), "texel buffer drifted");
});

test("healing never disturbs a settled scene, at any rate", () => {
  // This is the property that makes healing acceptable at all: it is gated on
  // a class already being rewritten, so a still image stays bit-identical no
  // matter how aggressively healing is configured.
  const w = 400, h = 120;
  const depth = bumpDepth(w, h, w / 2, h / 2, 45);
  const img = fakeImage(w, h);
  for (const heal of [0.02, 0.15, 1.0]) {
    const eng = makeEngine(w, h, { heal });
    eng.render(depth, img);
    eng.render(depth, img);
    const s = eng.render(depth, img);
    assert.equal(s.texChurn, 0, `heal=${heal} still churned ${s.texChurn}`);
  }
});

test("healing recovers a scene that moved and then stopped", () => {
  const w = 480, h = 120;
  const img = fakeImage(w, h);
  const stir = (f) => {
    const d = new Float32Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        d[y * w + x] = 0.5 + 0.5 * Math.sin(x * 0.05 + y * 0.03 + f * 0.4);
    return d;
  };
  const eng = makeEngine(w, h, { heal: 0.1 });
  for (let f = 0; f < 150; f++) eng.render(stir(f), img);
  const duringMotion = eng.stats.entropy;

  // now hold one frame still and let it settle
  const held = stir(150);
  for (let f = 0; f < 400; f++) eng.render(held, img);
  const afterSettling = eng.stats.entropy;

  // and once settled, it must be costing nothing again
  const s = eng.render(held, img);
  assert.equal(s.texChurn, 0, `settled scene still churning ${s.texChurn}`);

  // Zero churn means the texel buffer is now a fixed point, so entropy is
  // frozen exactly -- not merely stable.  That is the real guarantee here.
  const frozen = eng.stats.entropy;
  eng.render(held, img);
  assert.equal(eng.stats.entropy, frozen, "settled entropy drifted");

  // Coming to rest must not have *cost* entropy.  It cannot gain much either:
  // healing only fires on classes that are already being rewritten, and after
  // the first couple of held frames there are none, so the window in which
  // recovery can happen is a handful of frames wide.  The tolerance covers the
  // sampling noise of that short transient; the steady-state recovery claim is
  // tested separately by the "restores tile coverage" case.
  assert.ok(
    afterSettling >= duringMotion - 0.01,
    `entropy decayed on settling: ${afterSettling.toFixed(3)} < ${duringMotion.toFixed(3)}`
  );
});

test("the classic algorithm churns ~everything on a static scene", () => {
  const w = 400, h = 120;
  const eng = makeEngine(w, h, { coherent: false });
  const depth = bumpDepth(w, h, w / 2, h / 2, 45);
  const img = fakeImage(w, h);
  eng.render(depth, img);
  const s = eng.render(depth, img);
  assert.ok(s.texChurn > 0.9, `classic churn only ${s.texChurn}`);
  assert.ok(s.pixelChurn > 0.35, `classic visible churn only ${s.pixelChurn}`);
});

test("a small moving object only disturbs a small part of the image", () => {
  const w = 640, h = 200;
  const eng = makeEngine(w, h, { heal: 0 });
  const img = fakeImage(w, h);
  for (let f = 0; f < 12; f++) eng.render(bumpDepth(w, h, 200, h / 2, 30), img);
  const s = eng.render(bumpDepth(w, h, 203, h / 2, 30), img);
  // the ball covers ~1.1% of the frame; allow generous slack for the
  // constraint cone it drags along, but this must be nowhere near global
  assert.ok(s.pixelChurn < 0.06, `moving-ball churn ${(s.pixelChurn * 100).toFixed(2)}% too high`);
  assert.ok(s.pixelChurn > 0, "nothing changed at all — is the ball moving?");
});

test("churn stays bounded, and far below classic, on a fully moving scene", () => {
  const w = 512, h = 160;
  const mk = (f) => {
    const d = new Float32Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        d[y * w + x] = 0.5 + 0.5 * Math.sin(x * 0.03 + y * 0.02 + f * 0.25);
    return d;
  };
  const img = fakeImage(w, h);
  const coh = makeEngine(w, h, { heal: 0 });
  const cls = makeEngine(w, h, { coherent: true });
  cls.set({ coherent: false });
  let cohSum = 0, clsSum = 0;
  for (let f = 0; f < 25; f++) {
    const d = mk(f);
    const a = coh.render(d, img);
    if (f > 4) cohSum += a.pixelChurn;
    const b = cls.render(d, img);
    if (f > 4) clsSum += b.pixelChurn;
  }
  const cohAvg = cohSum / 20, clsAvg = clsSum / 20;
  assert.ok(cohAvg < clsAvg * 0.75, `coherent ${cohAvg.toFixed(3)} vs classic ${clsAvg.toFixed(3)}`);
});

test("healing restores tile coverage after the pattern has been smeared", () => {
  const w = 400, h = 140;
  const churny = (f) => {
    const d = new Float32Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        d[y * w + x] = 0.5 + 0.5 * Math.sin(x * 0.05 + y * 0.03 + f * 0.4);
    return d;
  };
  const img = fakeImage(w, h);

  const noHeal = makeEngine(w, h, { heal: 0, tileWidth: 110 });
  noHeal.setPattern(dotPattern(110, 140));
  const healed = makeEngine(w, h, { heal: 0.06, tileWidth: 110 });
  healed.setPattern(dotPattern(110, 140));
  for (let f = 0; f < 200; f++) {
    const d = churny(f);
    noHeal.render(d, img);
    healed.render(d, img);
  }
  const smeared = noHeal.stats.coverage;
  const restored = healed.stats.coverage;
  console.log(`       (coverage: no-heal ${smeared.toFixed(3)}, healed ${restored.toFixed(3)})`);
  assert.ok(smeared < 0.98, `expected entropy loss, coverage still ${smeared.toFixed(3)}`);
  assert.ok(restored > smeared, `healing did not help: ${restored.toFixed(3)} vs ${smeared.toFixed(3)}`);
});

test("the image is still decodable after a long, violently animated run", () => {
  // The functional question behind the entropy leak: after minutes of motion,
  // does the stereogram still *carry depth*?  Animate hard, then freeze on a
  // known staircase and try to read the height map back out.
  const w = 640, h = 100, tw = 64;
  const steps = [0, 0.2, 0.45, 0.7, 0.95, 0.35];
  const stair = new Float32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      stair[y * w + x] = steps[Math.min(steps.length - 1, ((x / w) * steps.length) | 0)];

  const img = fakeImage(w, h);
  const eng = makeEngine(w, h, { tileWidth: tw, heal: 0.1 }); // the shipped default
  eng.setPattern(dotPattern(tw, Math.max(tw, h)));

  for (let f = 0; f < 400; f++) {
    const d = new Float32Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        d[y * w + x] = 0.5 + 0.5 * Math.sin(x * 0.04 + y * 0.03 + f * 0.35);
    eng.render(d, img);
  }
  // settle onto the staircase, then decode
  for (let f = 0; f < 3; f++) eng.render(stair, img);

  const decoded = decodeDepth(img, w, h, tw);
  const { r, n } = correlate(decoded, stair, w, h, 20);
  console.log(`       (after 400 frames: entropy ${eng.stats.entropy.toFixed(3)}, decode r=${r.toFixed(3)} over ${n} px)`);
  assert.ok(n > 3000, `only ${n} pixels still decodable`);
  assert.ok(r > 0.95, `depth no longer readable after long run: r=${r.toFixed(3)}`);
});

test("hidden-surface removal does not break the remaining constraints", () => {
  const w = 480, h = 120;
  const eng = makeEngine(w, h, { hiddenSurface: true });
  const img = fakeImage(w, h);
  // a hard step edge: the classic case where hidden-surface removal kicks in
  const depth = new Float32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) depth[y * w + x] = x > w / 2 ? 0.95 : 0.05;
  eng.render(depth, img);
  // `same` is per-row scratch, so it describes the last row rendered
  const base = (h - 1) * w;
  let links = 0;
  for (let x = 0; x < w; x++) {
    const s = eng.same[x];
    if (s !== x) {
      links++;
      assert.equal(eng.tex[base + x], eng.tex[base + s]);
    }
  }
  assert.ok(links > 100, `only ${links} links formed`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
