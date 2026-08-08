/*
 * pattern.js -- the stereogram's wallpaper strip.
 *
 * A strip is {w, h, data:Uint8ClampedArray}, RGBA, and its width MUST equal the
 * engine's tileWidth (the far-plane separation) or the background won't tile
 * flat.  So every source here is resampled to exactly that width.
 *
 * Two families of source:
 *   1. locally generated random dots (the classic SIRDS look), and
 *   2. seamless tiles pulled live off transparenttextures.com through our
 *      proxy (they ship no CORS header, so the canvas would otherwise taint).
 */

const PROXY = "/api/proxy?url=";

export function proxied(url) {
  if (/^(data:|blob:|\/)/.test(url)) return url;
  return PROXY + encodeURIComponent(url);
}

// --------------------------------------------------------------------------
// Locally generated dot patterns
// --------------------------------------------------------------------------

export const DOT_STYLES = {
  mono: "black & white dots",
  gray: "grey levels",
  color: "colour dots",
  sparse: "sparse dots",
  vertical: "vertical noise bars",
};

export function makeDots(w, h, style = "mono", seed = 1) {
  const data = new Uint8ClampedArray(w * h * 4);
  let s = seed >>> 0 || 1;
  const rnd = () => {
    // xorshift32 -- deterministic so a re-seed reproduces the same wallpaper
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      let r, g, b;
      switch (style) {
        case "gray": {
          const v = (rnd() * 256) | 0;
          r = g = b = v;
          break;
        }
        case "color":
          r = (rnd() * 256) | 0;
          g = (rnd() * 256) | 0;
          b = (rnd() * 256) | 0;
          break;
        case "sparse": {
          const on = rnd() < 0.22;
          r = g = b = on ? 245 : 18;
          break;
        }
        case "vertical": {
          // one value per column, repeated down the strip -> long vertical
          // streaks, which makes the fusing "lock" feel very solid
          const v = ((Math.sin(x * 12.9898 + seed) * 43758.5453) % 1) * 0.5 + 0.5;
          const q = ((v * 256) | 0) & 255;
          r = g = b = q > 128 ? 240 : 20;
          break;
        }
        case "mono":
        default:
          r = g = b = rnd() < 0.5 ? 250 : 12;
          break;
      }
      data[o] = r;
      data[o + 1] = g;
      data[o + 2] = b;
      data[o + 3] = 255;
    }
  }
  return { w, h, data, label: DOT_STYLES[style] || style };
}

// --------------------------------------------------------------------------
// Net-sourced seamless tiles
// --------------------------------------------------------------------------

let _patternIndex = null;

export async function fetchPatternIndex() {
  if (_patternIndex) return _patternIndex;
  const resp = await fetch("/api/patterns");
  if (!resp.ok) throw new Error("pattern index " + resp.status);
  _patternIndex = await resp.json();
  return _patternIndex;
}

/**
 * Load an image (any URL, routed through the proxy when remote), composite it
 * over `bg`, resample to `w` px wide, and post-process it into something that
 * actually fuses:
 *
 *   contrast   auto-levels stretch, 0..1
 *   noise      blend in random dots; most "subtle" web textures are far too
 *              low-frequency on their own to carry depth information
 */
export async function loadTile(url, w, opts = {}) {
  const { bg = "#101010", contrast = 1, noise = 0.35, invert = false, seed = 1 } = opts;

  const resp = await fetch(proxied(url));
  if (!resp.ok) throw new Error(`tile ${resp.status} for ${url}`);
  const blob = await resp.blob();
  const bmp = await createImageBitmap(blob);

  /*
   * Repeat the tile to fill the strip -- do NOT scale one copy up to `w`.
   *
   * These are *seamless* tiles and many are tiny: knitted-netting is 8x8 px.
   * Blowing an 8px tile up to a 120px strip magnifies it 15x, which turns fine
   * weave into huge soft blobs, destroys all the high-frequency detail the eye
   * needs to lock onto, and leaves the stereogram looking like a checkerboard.
   *
   * So pick the number of repeats that lands closest to native scale, and then
   * size each repeat to `w / nx` exactly.  That last part is what keeps the
   * strip seamless: the horizontal period divides `w` exactly, so the wallpaper
   * still tiles flat at the engine's far-plane separation.  The same trick runs
   * vertically, because _paint() indexes the strip with `y % h`.
   */
  const nx = Math.max(1, Math.round(w / bmp.width));
  const cellW = w / nx;
  const cellH = (cellW * bmp.height) / bmp.width;
  const ny = Math.max(1, Math.min(64, Math.round(Math.max(96, w) / Math.max(1, cellH))));
  const h = Math.max(2, Math.round(cellH * ny));

  const cv = new OffscreenCanvas(w, h);
  const ctx = cv.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  for (let iy = 0; iy < ny; iy++) {
    for (let ix = 0; ix < nx; ix++) {
      // Positions derived from the strip size, not accumulated from cellW/cellH,
      // so rounding can't drift a gap into the far edge.
      const x0 = (ix * w) / nx;
      const y0 = (iy * h) / ny;
      ctx.drawImage(bmp, x0, y0, w / nx, h / ny);
    }
  }
  bmp.close();

  const img = ctx.getImageData(0, 0, w, h);
  const data = img.data;

  postProcess(data, w, h, { contrast, noise, invert, seed });
  return { w, h, data, label: shortName(url) };
}

/**
 * Auto-levels, in place, on the luminance histogram.
 *
 * Percentile clipping rather than plain min/max: web textures routinely carry a
 * handful of pure-black or pure-white outlier pixels (antialiasing fringes, a
 * stray speck), and a single one of those pins the range open so the stretch
 * does nothing at all.  Clipping the tails means the stretch keys off where the
 * bulk of the pixels actually sit.
 *
 * The same lo/hi is applied to all three channels so hue is preserved.
 * Returns the span it found, so callers can tell a flat tile from a rich one.
 */
function stretch(data, n, amount = 1, clip = 0.01) {
  if (amount <= 0) return 255;
  const hist = new Int32Array(256);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    hist[(data[o] * 77 + data[o + 1] * 151 + data[o + 2] * 28) >> 8]++;
  }
  const drop = Math.floor(n * clip);
  let lo = 0;
  let hi = 255;
  for (let acc = 0, v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc > drop) { lo = v; break; }
  }
  for (let acc = 0, v = 255; v >= 0; v--) {
    acc += hist[v];
    if (acc > drop) { hi = v; break; }
  }
  const span = hi - lo;
  if (span < 2) return span; // flat: stretching would just amplify noise
  const gain = 255 / span;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    for (let c = 0; c < 3; c++) {
      const target = (data[o + c] - lo) * gain;
      data[o + c] = data[o + c] + (target - data[o + c]) * amount;
    }
  }
  return span;
}

/**
 * Turn an arbitrary image into something that can carry depth.
 *
 * Order matters, and getting it wrong was a real bug: stretching and *then*
 * blending noise pulls the contrast straight back down, because the blend
 * drags every pixel toward the noise's mean.  On an already-dark tile such as
 * `asfalt-dark` the result ended up entirely below mid-grey -- a uniformly
 * murky strip with no fusable structure at all.
 *
 * So: stretch to open the tile up, blend the dots in, then stretch *again* to
 * undo the contraction the blend just caused.  The second pass is what
 * guarantees the strip spans the full range whatever it started as.
 */
export function postProcess(data, w, h, { contrast = 1, noise = 0, invert = false, seed = 1 }) {
  const n = w * h;

  stretch(data, n, contrast);

  // --- dot dither ----------------------------------------------------------
  // Most "subtle" web textures are far too low-frequency on their own to carry
  // depth: the eye needs high-frequency detail to lock onto.
  if (noise > 0) {
    let s = seed >>> 0 || 1;
    for (let i = 0; i < n; i++) {
      s ^= s << 13;
      s >>>= 0;
      s ^= s >>> 17;
      s ^= s << 5;
      s >>>= 0;
      const d = s & 1 ? 255 : 0;
      const o = i * 4;
      for (let c = 0; c < 3; c++) data[o + c] = data[o + c] * (1 - noise) + d * noise;
    }
    // Re-open the range the blend just squeezed shut.
    stretch(data, n, 1);
  }

  if (invert) {
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      data[o] = 255 - data[o];
      data[o + 1] = 255 - data[o + 1];
      data[o + 2] = 255 - data[o + 2];
    }
  }
  return data;
}

function shortName(url) {
  const m = /([^/]+)\.(png|jpg|jpeg|gif|webp|svg)(\?|$)/i.exec(url);
  return m ? m[1].replace(/[-_]/g, " ") : url.slice(0, 40);
}
