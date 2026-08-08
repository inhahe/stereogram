/*
 * sirds.js -- a temporally coherent single-image stereogram engine.
 *
 * The geometry is the classic algorithm from Thimbleby, Inglis & Witten,
 * "Displaying 3D Images: Algorithms for Single Image Random Dot Stereograms"
 * (IEEE Computer, 1994): for each scanline, the depth value at x forces the
 * two pixels (x - s/2) and (x - s/2 + s) to be the same colour, where
 *
 *     s(z) = round( (1 - mu*z) * E / (2 - mu*z) )
 *
 * Those "must be equal" links partition each scanline into equivalence
 * classes.  Everything else -- which colour a class actually gets -- is free.
 *
 * The classic algorithm throws that freedom away: it picks a fresh random
 * colour for every class on every frame, so an animated stereogram boils
 * violently even where the scene is perfectly still.
 *
 * -------------------------------------------------------------------------
 * WHAT THIS FILE DOES DIFFERENTLY
 * -------------------------------------------------------------------------
 * We keep a persistent buffer `tex`, one texel index per pixel, that survives
 * across frames.  Each frame we recompute the equivalence classes and then
 * *re-use* the previous frame's texels:
 *
 *   - a class of size 1 (nothing is constrained to it) keeps its texel;
 *   - a class of size k adopts the MODE of its members' previous texels.
 *
 * Picking the mode is exactly the choice that minimises the number of pixels
 * in that class that have to change.  Because the classes are disjoint and the
 * cost of a class depends only on its own members, doing this independently
 * per class is *globally optimal* for the frame: no other valid stereogram for
 * this depth map differs from the previous frame in fewer pixels.
 *
 * Consequences worth knowing:
 *   - A static scene converges to a fixed point: churn drops to exactly 0, and
 *     stays there.  Note "converges": with healing enabled the last few
 *     unconstrained pixels are pulled back to canonical phase by a per-frame
 *     coin flip, so the approach is geometric rather than instant -- a scene
 *     that has just stopped moving spends well under a second finishing its
 *     repair, then costs literally nothing.  With heal = 0 it is immediate.
 *   - A moving object only disturbs pixels inside its own "cone of influence".
 *   - Because texels are only ever *copied* between pixels, never invented,
 *     the process is a voter model and it coalesces: entropy leaks away and
 *     the wallpaper smears into stripes, which eventually destroys the depth
 *     cue.  Two things push back, and only one of them costs anything:
 *
 *       * TIE-BREAKING (free).  When several texels tie for the mode -- which
 *         is the common case, since most classes have all-distinct members --
 *         every candidate costs exactly the same number of rewrites.  We spend
 *         that freedom on whichever texel is currently *rarest in the row*,
 *         which directly opposes the coalescence.  Zero extra churn.
 *       * HEALING (nearly free).  Classes that are *already* being rewritten
 *         this frame sometimes get re-phased onto the pristine wallpaper
 *         instead of onto the mode, costing at most one extra pixel each.
 *         Gating it on "already changing" is what lets a still image keep
 *         costing exactly zero.
 */

const DEFAULTS = {
  mu: 1 / 3, // depth of field: eye separation vs. viewing distance
  tileWidth: 120, // px; also the far-plane separation, so E = 2*tileWidth
  coherent: true, // false => classic re-randomise-every-frame
  heal: 0.1, // per-frame chance a disturbed class is re-phased (see below)
  hiddenSurface: true, // Thimbleby's hidden-surface removal
  // Cap on the removal search.  0 = uncapped, which is both the textbook
  // algorithm and (since the occlusion pre-pass landed) the faster option:
  // culling more pixels leaves fewer equality links to resolve downstream.
  maxHiddenSteps: 0,
  invert: false, // flip depth (turns a wall-eyed image cross-eyed)
  depthScale: 1.0, // compress the usable depth range
  depthBias: 0.0,
};

export class StereogramEngine {
  constructor(opts = {}) {
    this.opts = { ...DEFAULTS, ...opts };
    this.width = 0;
    this.height = 0;

    // Persistent state: the texel index chosen for every pixel.
    this.tex = null;
    // Previous frame's rendered luminance, for the "visible churn" metric.
    this.prevLum = null;

    // Per-row scratch (allocated on resize).
    this.same = null;
    this.root = null;
    this.head = null;
    this.next = null;
    this.members = null;
    this.vals = null;
    this.usage = null; // per-row texel histogram, drives the free tie-break

    this.pattern = null; // {w, h, data:Uint8ClampedArray}
    this._sepTable = null;
    this._hkTable = null;
    this._tableKey = "";

    this.stats = {
      texChurn: 0,
      pixelChurn: 0,
      classes: 0,
      linked: 0,
      coverage: 1,
      entropy: 1,
      ms: 0,
    };
  }

  get tileWidth() {
    return this.opts.tileWidth | 0;
  }

  set(opts) {
    const before = this.opts.tileWidth;
    Object.assign(this.opts, opts);
    if (this.opts.tileWidth !== before) this.reseed();
  }

  resize(w, h) {
    w |= 0;
    h |= 0;
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.tex = new Int32Array(w * h);
    this.prevLum = new Uint8Array(w * h);
    this.same = new Int32Array(w);
    this.root = new Int32Array(w);
    this.head = new Int32Array(w);
    this.next = new Int32Array(w);
    this.members = new Int32Array(w);
    this.vals = new Int32Array(w);
    this.usage = new Int32Array(4096);
    this._cnt = new Int32Array(4096);
    this._zrow = new Float32Array(w);
    this._occL = new Float32Array(w);
    this._occR = new Float32Array(w);
    this._ident = new Int32Array(w);
    for (let x = 0; x < w; x++) this._ident[x] = x;
    this.reseed();
  }

  /**
   * Reset the persistent texel buffer to the plain wallpaper tiling.
   *
   * This is also what establishes the INVARIANT that the rest of the engine
   * leans on: every entry of `tex` is in [0, tileWidth).  Nothing in render()
   * can break it -- every value written is either copied from another entry or
   * is already reduced -- so the only way it could fail is a change of
   * tileWidth, and set()/resize() both reseed when that happens.  Holding the
   * invariant lets the inner loops index `usage` and `cnt` directly instead of
   * paying a modulo (and a negative-modulo fixup) per pixel.
   */
  reseed() {
    if (!this.tex) return;
    const { width: w, height: h } = this;
    const tw = Math.max(1, this.tileWidth);
    const row = new Int32Array(w);
    for (let x = 0; x < w; x++) row[x] = x % tw;
    for (let y = 0; y < h; y++) this.tex.set(row, y * w);
    if (this.prevLum) this.prevLum.fill(0);
  }

  /** pattern: {w, h, data} -- w MUST equal tileWidth. */
  setPattern(pattern) {
    this.pattern = pattern;
    this._packRef = null; // force the 32-bit repack, even if reusing the object
  }

  _buildTables() {
    const { mu, tileWidth } = this.opts;
    const key = `${mu}|${tileWidth}`;
    if (key === this._tableKey) return;
    this._tableKey = key;

    const E = 2 * tileWidth;
    const N = 1024;
    const sep = new Int32Array(N);
    const hk = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const z = i / (N - 1);
      sep[i] = Math.round(((1 - mu * z) * E) / (2 - mu * z));
      // zt = z + hk*t  is the depth at which a point t pixels away would occlude
      hk[i] = (2 * (2 - mu * z)) / (mu * E);
    }
    this._sepTable = sep;
    this._hkTable = hk;
    // hk is decreasing in z, so this is the shallowest occlusion ramp anywhere
    // on the row.  Used by the conservative occlusion pre-pass (see render()).
    this._hkMin = hk[N - 1];
    this._E = E;
  }

  /**
   * depth: Float32Array(width*height), 0 = far, 1 = near.
   * out:   ImageData sized width x height.
   */
  render(depth, out) {
    const t0 = performance.now();
    this._buildTables();

    const w = this.width;
    const h = this.height;
    const tex = this.tex;
    const same = this.same;
    const root = this.root;
    const head = this.head;
    const next = this.next;
    const members = this.members;
    const vals = this.vals;
    const sepTable = this._sepTable;
    const hkTable = this._hkTable;

    const {
      coherent,
      heal,
      hiddenSurface,
      maxHiddenSteps,
      invert,
      depthScale,
      depthBias,
    } = this.opts;
    const tw = Math.max(1, this.tileWidth);
    const maxSteps = maxHiddenSteps > 0 ? maxHiddenSteps : 1e9;

    if (this.usage.length < tw) this.usage = new Int32Array(tw);
    if (this._cnt.length < tw) this._cnt = new Int32Array(tw);
    const usage = this.usage;
    const cnt = this._cnt;

    let texChurn = 0;
    let classes = 0;
    let linked = 0;

    const zrow = this._zrow;
    const ident = this._ident;
    const occL = this._occL;
    const occR = this._occR;
    const hkMin = this._hkMin;
    const NEG = -1e9;

    for (let y = 0; y < h; y++) {
      const base = y * w;

      // ---- normalise this row's depth once ------------------------------
      for (let x = 0; x < w; x++) {
        let z = depth[base + x];
        if (invert) z = 1 - z;
        z = z * depthScale + depthBias;
        zrow[x] = z < 0 ? 0 : z > 1 ? 1 : z;
      }

      // ---- 0. conservative occlusion pre-pass ---------------------------
      // The exact test at x walks outward asking, for every t, whether
      // zrow[x-t] and zrow[x+t] stay below the ramp z + hk*t.  That inner walk
      // is the single most expensive thing in the renderer, and on a smooth
      // height field it almost never finds anything.
      //
      // Rewrite the left half of the condition as
      //     max_{t>=1} ( zrow[x-t] - hk*t )  <  z
      // and note that hk only ever *decreases* with z, so substituting the
      // row-wide minimum hkMin can only inflate that maximum.  With a constant
      // ramp the running maximum satisfies a one-step recurrence:
      //     occL[x] = max(zrow[x-1], occL[x-1]) - hkMin
      // which is O(1) per pixel and covers all t at once (terms past the point
      // where the exact loop would have stopped are automatically satisfied,
      // since the ramp has already climbed above 1 by then).
      //
      // So: occL[x] < z and occR[x] < z  =>  provably visible, skip the walk.
      // Anything else falls through to the exact test, so the result is
      // bit-identical to the naive version -- this is pure early-out.
      if (hiddenSurface) {
        occL[0] = NEG;
        for (let x = 1; x < w; x++) {
          const p = occL[x - 1];
          const q = zrow[x - 1];
          occL[x] = (q > p ? q : p) - hkMin;
        }
        occR[w - 1] = NEG;
        for (let x = w - 2; x >= 0; x--) {
          const p = occR[x + 1];
          const q = zrow[x + 1];
          occR[x] = (q > p ? q : p) - hkMin;
        }
      }

      // ---- 1. build the equality links (Thimbleby et al.) ---------------
      same.set(ident); // every pixel starts as its own class

      for (let x = 0; x < w; x++) {
        const z = zrow[x];
        const zi = (z * 1023) | 0;
        const s = sepTable[zi];
        let left = x - (s >> 1);
        let right = left + s;
        if (left < 0 || right >= w) continue;

        if (hiddenSurface && (occL[x] >= z || occR[x] >= z)) {
          const hk = hkTable[zi];
          let visible = true;
          let t = 1;
          let zt = z + hk;
          while (visible && zt < 1 && t <= maxSteps) {
            const a = x - t;
            const b = x + t;
            if (a < 0 || b >= w) break;
            visible = zrow[a] < zt && zrow[b] < zt;
            t++;
            zt = z + hk * t;
          }
          if (!visible) continue;
        }

        // union(left, right) over the rightward-pointing `same` chain
        let k = same[left];
        while (k !== left && k !== right) {
          if (k < right) {
            left = k;
            k = same[left];
          } else {
            same[left] = right;
            left = right;
            right = k;
            k = same[left];
          }
        }
        same[left] = right;
      }

      // ---- 2. resolve chains into classes ------------------------------
      // same[x] >= x always, so a single right-to-left sweep finds the roots.
      for (let x = w - 1; x >= 0; x--) {
        const s = same[x];
        root[x] = s === x ? x : root[s];
        if (s === x) head[x] = -1;
      }
      // bucket members onto their root, leftmost first
      for (let x = w - 1; x >= 0; x--) {
        const r = root[x];
        next[x] = head[r];
        head[r] = x;
      }

      // ---- 3. choose a texel per class ---------------------------------
      // How often each texel is currently used on this row.  Kept up to date
      // as we assign, so the rarity tie-break sees the truth.
      usage.fill(0, 0, tw);
      for (let x = base; x < base + w; x++) usage[tex[x]]++;

      for (let r = 0; r < w; r++) {
        if (same[r] !== r) continue; // not a root
        classes++;

        // gather members
        let k = 0;
        for (let m = head[r]; m >= 0; m = next[m]) members[k++] = m;

        if (k === 1) {
          const x = members[0];
          const idx = base + x;
          if (!coherent) {
            const v = (Math.random() * tw) | 0;
            if (tex[idx] !== v) {
              usage[tex[idx]]--;
              tex[idx] = v;
              usage[v]++;
              texChurn++;
            }
          } else if (heal > 0 && Math.random() < heal) {
            // Unconstrained and idle: pull back toward the pristine wallpaper
            // so the pattern regains the entropy that copying bleeds away.
            //
            // Unlike the class heal below, this one is not gated on the pixel
            // already changing -- it doesn't need to be, because a singleton
            // that has reached canonical phase is a fixed point and never
            // rolls again.  The cost is that a scene which has just stopped
            // moving takes a few dozen frames to catch its last stragglers,
            // one coin flip at a time, before churn is exactly zero.
            const want = x % tw;
            if (tex[idx] !== want) {
              usage[tex[idx]]--;
              tex[idx] = want;
              usage[want]++;
              texChurn++;
            }
          }
          continue;
        }

        linked += k;

        let chosen;
        if (!coherent) {
          chosen = (Math.random() * tw) | 0;
        } else {
          // MODE of the class members' previous texels == fewest rewrites.
          // Histogrammed into `cnt` rather than compared pairwise: classes
          // routinely hold w/tileWidth members, so the naive O(k^2) scan was
          // costing more than the rest of the row put together.
          for (let i = 0; i < k; i++) {
            const v = tex[base + members[i]];
            vals[i] = v;
            cnt[v]++;
          }
          let best = vals[0];
          let bestCount = -1;
          let bestUse = Infinity;
          for (let i = 0; i < k; i++) {
            const vi = vals[i];
            const c = cnt[vi];
            // Primary: fewest rewrites.  Secondary (and free, because every
            // tied candidate costs identically): keep the scarcest texel
            // alive, so the wallpaper resists collapsing into stripes.
            const use = usage[vi];
            if (c > bestCount || (c === bestCount && use < bestUse)) {
              bestCount = c;
              bestUse = use;
              best = vi;
            }
          }
          for (let i = 0; i < k; i++) cnt[vals[i]] = 0;
          chosen = best;

          // HEALING.  In a scene where everything is moving, essentially every
          // pixel is under constraint, so healing only *unconstrained* pixels
          // would never fire and the wallpaper would coalesce into stripes no
          // matter how high `heal` was set.  So classes get healed too -- but
          // only classes that are ALREADY being rewritten this frame
          // (bestCount < k).  That condition is what keeps the headline
          // property intact: a settled scene has none, so a still image still
          // costs exactly zero churn no matter what `heal` is set to.
          //
          // Re-phasing costs at most one extra rewrite beyond the mode, and we
          // spend it on whichever member's canonical wallpaper phase is
          // currently scarcest -- maximum entropy back per pixel changed.
          if (heal > 0 && bestCount < k && Math.random() < heal) {
            let healVal = members[0] % tw;
            let healUse = Infinity;
            for (let i = 0; i < k; i++) {
              const cand = members[i] % tw;
              if (usage[cand] < healUse) {
                healUse = usage[cand];
                healVal = cand;
              }
            }
            chosen = healVal;
          }
        }

        for (let i = 0; i < k; i++) {
          const idx = base + members[i];
          const old = tex[idx];
          if (old !== chosen) {
            usage[old]--;
            tex[idx] = chosen;
            usage[chosen]++;
            texChurn++;
          }
        }
      }
    }

    const pixelChurn = this._paint(out);
    const health = this._health();

    this.stats.texChurn = texChurn / (w * h);
    this.stats.pixelChurn = pixelChurn / (w * h);
    this.stats.classes = classes;
    this.stats.linked = linked / (w * h);
    this.stats.coverage = health.coverage;
    this.stats.entropy = health.entropy;
    this.stats.ms = performance.now() - t0;
    return this.stats;
  }

  /**
   * Repack the pattern strip into whole 32-bit words (plus a parallel 5-bit
   * luminance table) so painting is one store per pixel instead of four.  Built
   * by writing bytes through a Uint8 view of the same buffer, which keeps it
   * endian-agnostic.
   */
  _packPattern() {
    const pat = this.pattern;
    if (this._packRef === pat) return;
    this._packRef = pat;
    const n = pat.w * pat.h;
    const words = new Uint32Array(n);
    const bytes = new Uint8Array(words.buffer);
    const lum = new Uint8Array(n);
    const src = pat.data;
    for (let i = 0; i < n; i++) {
      const p = i << 2;
      const r = src[p];
      const g = src[p + 1];
      const b = src[p + 2];
      bytes[p] = r;
      bytes[p + 1] = g;
      bytes[p + 2] = b;
      bytes[p + 3] = 255;
      // 5-bit luminance is enough to notice a visible change
      lum[i] = ((r * 77 + g * 151 + b * 28) >> 8) >> 3;
    }
    this._pat32 = words;
    this._patLum = lum;
  }

  /** Map texel indices through the pattern strip into the output ImageData. */
  _paint(out) {
    const w = this.width;
    const h = this.height;
    const tex = this.tex;
    const prevLum = this.prevLum;
    const pat = this.pattern;
    if (!pat) return 0;

    this._packPattern();
    const pat32 = this._pat32;
    const patLum = this._patLum;
    const pw = pat.w;
    const ph = pat.h;

    // A Uint32 view of the ImageData, cached against the backing buffer.
    if (this._dstRef !== out.data.buffer) {
      this._dstRef = out.data.buffer;
      this._dst32 = new Uint32Array(out.data.buffer);
    }
    const dst = this._dst32;
    let churn = 0;

    for (let y = 0; y < h; y++) {
      const base = y * w;
      const prow = (y % ph) * pw;
      const end = base + w;
      for (let i = base; i < end; i++) {
        let t = tex[i];
        if (t >= pw) t %= pw;
        const p = prow + t;
        dst[i] = pat32[p];
        const l = patLum[p];
        if (prevLum[i] !== l) {
          prevLum[i] = l;
          churn++;
        }
      }
    }
    return churn;
  }

  /**
   * Wallpaper health, sampled over every 16th row:
   *   coverage -- fraction of the tile's columns still in use
   *   entropy  -- Shannon entropy of the texel histogram / log2(tileWidth)
   * Both fall toward 0 as copying coalesces the pattern into stripes.  Entropy
   * is the more honest of the two: coverage only notices a texel dying out
   * completely, entropy notices it becoming rare.
   */
  _health() {
    const w = this.width;
    const h = this.height;
    const tw = Math.max(1, this.tileWidth);
    if (this._hist == null || this._hist.length < tw) this._hist = new Int32Array(tw);
    const hist = this._hist;
    const norm = Math.log2(Math.min(tw, w)) || 1;
    let cov = 0;
    let ent = 0;
    let rows = 0;
    for (let y = 0; y < h; y += 16) {
      hist.fill(0, 0, tw);
      const base = y * w;
      for (let x = base; x < base + w; x++) hist[this.tex[x]]++;
      let used = 0;
      let hsum = 0;
      for (let i = 0; i < tw; i++) {
        const c = hist[i];
        if (!c) continue;
        used++;
        const p = c / w;
        hsum -= p * Math.log2(p);
      }
      cov += used / tw;
      ent += hsum / norm;
      rows++;
    }
    return rows ? { coverage: cov / rows, entropy: ent / rows } : { coverage: 1, entropy: 1 };
  }
}

export { DEFAULTS as SIRDS_DEFAULTS };
