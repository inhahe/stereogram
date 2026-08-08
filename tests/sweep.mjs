/*
 * Parameter sweep: what does the heal rate actually buy?
 *
 * For each heal rate, animate a fully-moving scene for N frames, then freeze on
 * a known staircase and try to decode the depth back out of the pixels.  Prints
 * steady-state churn (the cost) against entropy and decode quality (the
 * benefit), which is how the shipped default was chosen.
 *
 *   node tests/sweep.mjs
 */
import { StereogramEngine } from "../js/sirds.js";

const W = 640, H = 100, TW = 64, FRAMES = 400;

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

const steps = [0, 0.2, 0.45, 0.7, 0.95, 0.35];
const stair = new Float32Array(W * H);
for (let y = 0; y < H; y++)
  for (let x = 0; x < W; x++)
    stair[y * W + x] = steps[Math.min(steps.length - 1, ((x / W) * steps.length) | 0)];

function moving(f) {
  const d = new Float32Array(W * H);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++)
      d[y * W + x] = 0.5 + 0.5 * Math.sin(x * 0.04 + y * 0.03 + f * 0.35);
  return d;
}

function decode(img) {
  const mu = 1 / 3, E = 2 * TW;
  const lum = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) lum[i] = img.data[i * 4];
  const sMin = Math.round(((1 - mu) * E) / (2 - mu));
  const WIN = 8;
  const out = new Float32Array(W * H).fill(NaN);
  for (let y = 0; y < H; y++) {
    const base = y * W;
    for (let x = WIN; x < W - TW - WIN; x++) {
      let bestS = -1;
      for (let s = TW; s >= sMin; s--) {
        let ok = true;
        for (let k = -WIN; k <= WIN; k++) {
          if (lum[base + x + k] !== lum[base + x + s + k]) { ok = false; break; }
        }
        if (ok) { bestS = s; break; }
      }
      if (bestS < 0) continue;
      out[base + x + (bestS >> 1)] = (2 * bestS - E) / (mu * (bestS - E));
    }
  }
  return out;
}

function corr(a, b) {
  const A = [], B = [];
  for (let y = 20; y < H - 20; y++)
    for (let x = 20; x < W - 20; x++) {
      const i = y * W + x;
      if (Number.isFinite(a[i])) { A.push(a[i]); B.push(b[i]); }
    }
  const n = A.length;
  if (n < 100) return { r: 0, n, cov: 0 };
  const ma = A.reduce((p, c) => p + c, 0) / n;
  const mb = B.reduce((p, c) => p + c, 0) / n;
  let num = 0, da = 0, db = 0, mae = 0;
  for (let i = 0; i < n; i++) {
    const u = A[i] - ma, v = B[i] - mb;
    num += u * v; da += u * u; db += v * v;
    mae += Math.abs(A[i] - B[i]);
  }
  return { r: num / Math.sqrt(da * db + 1e-12), n, mae: mae / n, cov: n / ((W - 40) * (H - 40)) };
}

const frames = [];
for (let f = 0; f < FRAMES; f++) frames.push(moving(f));

console.log("heal    churn%   entropy  coverage  decode-r  decoded%  MAE");
for (const heal of [0, 0.005, 0.01, 0.02, 0.04, 0.08, 0.15, 0.3]) {
  const eng = new StereogramEngine({ tileWidth: TW, hiddenSurface: false, heal, depthScale: 1 });
  eng.resize(W, H);
  eng.setPattern(dotPattern(TW, Math.max(TW, H)));
  const img = { width: W, height: H, data: new Uint8ClampedArray(W * H * 4) };

  let churn = 0, n = 0;
  for (let f = 0; f < FRAMES; f++) {
    const s = eng.render(frames[f], img);
    if (f > FRAMES / 2) { churn += s.pixelChurn; n++; }
  }
  const ent = eng.stats.entropy, cov = eng.stats.coverage;
  for (let i = 0; i < 3; i++) eng.render(stair, img);
  const d = corr(decode(img), stair);

  console.log(
    `${heal.toFixed(3)}   ${(churn / n * 100).toFixed(2).padStart(6)}   ` +
    `${ent.toFixed(3)}    ${cov.toFixed(3)}     ${d.r.toFixed(3)}     ` +
    `${(d.cov * 100).toFixed(1).padStart(5)}   ${d.mae.toFixed(4)}`
  );
}

// what the classic algorithm costs for the same picture
{
  const eng = new StereogramEngine({ tileWidth: TW, hiddenSurface: false, coherent: false, depthScale: 1 });
  eng.resize(W, H);
  eng.setPattern(dotPattern(TW, Math.max(TW, H)));
  const img = { width: W, height: H, data: new Uint8ClampedArray(W * H * 4) };
  let churn = 0, n = 0;
  for (let f = 0; f < FRAMES; f++) {
    const s = eng.render(frames[f], img);
    if (f > FRAMES / 2) { churn += s.pixelChurn; n++; }
  }
  for (let i = 0; i < 3; i++) eng.render(stair, img);
  const d = corr(decode(img), stair);
  console.log(`\nclassic  ${(churn / n * 100).toFixed(2).padStart(6)}   ` +
    `${eng.stats.entropy.toFixed(3)}    ${eng.stats.coverage.toFixed(3)}     ` +
    `${d.r.toFixed(3)}     ${(d.cov * 100).toFixed(1).padStart(5)}   ${d.mae.toFixed(4)}`);
}
