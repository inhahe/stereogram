/*
 * procedural.js -- animated height maps generated locally.
 *
 * These need no network, so they are the fallback when the net sources are
 * unreachable, and they are also the cleanest way to *demonstrate* temporal
 * coherence: "solo" in particular is a single moving ball over a dead-flat
 * background, so the churn readout shows you exactly how localised the
 * stereogram's response is.
 */
import { DepthSource } from "./base.js";

/*
 * ---------------------------------------------------------------------------
 * THE VERTICAL SCALE, AND WHY IT IS NOT FREE
 * ---------------------------------------------------------------------------
 * A height map is normalised to [0,1], which makes it tempting to treat the
 * range as a free budget and spend all of it on whatever is in frame.  It is
 * not free: the engine maps that range onto a real depth, and getting the ratio
 * wrong is the difference between a ball and a spike.
 *
 * From the engine's geometry (sirds.js): a point of height z sits a distance
 * t = D*(1 - mu*z) behind the screen, where D is the viewer's distance.  So the
 * whole [0,1] range is mu*D deep.  D follows from the one length the engine
 * does fix -- E = 2*tileWidth = 240 px is the eye separation, so 240 px must be
 * a real 63 mm and a pixel is 0.26 mm (~97 dpi); a viewer 600 mm away is then
 * D = 2286 px.  With mu = 1/3:
 *
 *     one unit of height  =  mu*D  =  762 screen pixels of relief.
 *
 * That is the design point.  Plausible displays and viewing distances move it
 * between about 450 and 950 px, so treat it as good to roughly a factor of two
 * -- which is ample, because the scenes here were wrong by a factor of eleven
 * to seventeen.  `blobs` drew balls 32-50 px across standing 530 px tall.
 *
 * "Pixel" throughout means a *canvas* pixel, the unit the height map and
 * tileWidth are both in.  main.js caps the backing store at 1 MP and lets the
 * user scale it, so on a large display a canvas pixel is drawn bigger than a
 * CSS pixel and the true figure drops proportionally.  That is one of the
 * things the factor-of-two band is absorbing.
 *
 * Two consequences worth stating plainly:
 *
 *   - A sphere of screen radius R must rise R/762 of the range, and no more.
 *     Objects therefore do *not* fill the depth budget; a 130 px ball is
 *     entitled to 17 % of it.  Spending the rest on the same ball makes a
 *     spire, however smooth its profile.
 *   - The medium is coarse.  Separation is rounded to whole pixels and spans
 *     only s(0) - s(1) = 24 of them, so one disparity step is 762/24 = 32 px
 *     of relief: a true sphere is quantised into ~32 px terraces no matter how
 *     big it is.  Raising `tileWidth` is the cure (24 px of separation scales
 *     with E), not exaggerating the height field.
 */
export const RELIEF_PX = 762;

/*
 * The steepest slope the eye can fuse, as a change in height per pixel.
 *
 * Burt & Julesz (1980): binocular fusion fails once the disparity gradient --
 * change in disparity over change in position -- exceeds about 1.0, and is
 * comfortable below ~0.5.  Disparity here spans 24 px over the full height
 * range, so gradient 1.0 is a step of 1/24 = 0.042 per pixel.
 *
 * This is the constraint that actually bites, and it is invisible to every
 * other kind of test: a field that breaks it renders as a perfectly nice
 * greyscale image and as an un-fusable smear in the stereogram.
 *
 * A genuine occluding contour would be exempt -- there the eye is meant to see
 * a depth discontinuity and does the right thing with it -- but note that none
 * of the scenes below has one, including the ones that look like they should.
 * A hemisphere resting on a plane meets that plane at zero height with a
 * vertical *tangent*: a break in slope, not in depth.  So nothing here gets the
 * exemption, and an earlier version of this file was wrong to claim it.
 */
export const MAX_SLOPE = 0.025; // gradient 0.6, i.e. inside the comfortable range

// Where the ground sits for the scenes that have solid objects standing on it.
// Non-zero only so that the floor is not pinned against the far plane.
export const FLOOR = 0.06;

// How long one rain ripple lives before its drop is recycled to a new spot.
// Also the window the initial drops are staggered across, so that t = 0 is the
// steady state rather than an empty pond.
const DROP_LIFE = 5.5;

const SCENES = {
  solo: "one moving ball on a flat plane",
  ripples: "rain ripples",
  blobs: "drifting metaballs",
  dunes: "scrolling dunes (fbm)",
  tunnel: "rotating tunnel",
  lattice: "breathing lattice",
};

export class ProceduralDepth extends DepthSource {
  constructor() {
    super("procedural", "Procedural (local)");
    this.scene = "solo";
    this.speed = 1;
    this.credit = "generated locally";
    this.status = "ready";
    this._drops = [];
    // Seeded in the *past*, spread across one full lifetime, so t = 0 is already
    // the steady state.  Seeding them in the future instead (t0 in [0,6), which
    // is what this did) meant every drop was still gated off by `age < 0` and
    // the scene opened as a dead-flat 0.5 plane -- with all seven unlucky, for
    // seconds at a time.  Visually that is "rain ripples" showing nothing at
    // all when you select it.
    for (let i = 0; i < 7; i++) {
      this._drops.push({ x: Math.random(), y: Math.random(), t0: -Math.random() * DROP_LIFE });
    }
  }

  controls() {
    return [
      {
        key: "scene",
        label: "scene",
        type: "select",
        value: this.scene,
        options: Object.entries(SCENES).map(([k, v]) => ({ value: k, label: v })),
      },
      { key: "speed", label: "speed", type: "range", min: 0, max: 3, step: 0.05, value: this.speed },
    ];
  }

  setParam(key, value) {
    if (key === "scene") this.scene = value;
    if (key === "speed") this.speed = +value;
  }

  update(rawT, out) {
    const t = rawT * this.speed;
    const w = this.width;
    const h = this.height;
    const inv = 1 / Math.max(w, h);

    switch (this.scene) {
      case "ripples":
        return this._ripples(t, out, w, h);
      case "blobs":
        return this._blobs(t, out, w, h);
      case "dunes":
        return this._dunes(t, out, w, h);
      case "tunnel":
        return this._tunnel(t, out, w, h);
      case "lattice":
        return this._lattice(t, out, w, h);
      case "solo":
      default:
        return this._solo(t, out, w, h, inv);
    }
  }

  // A single sphere gliding over a flat floor.  Nothing else in the frame
  // changes, which makes the coherence metric easy to read.
  //
  // The ball is a true hemisphere: screen radius R rises R/RELIEF_PX, so it
  // occupies about a quarter of the depth range rather than all of it.  It used
  // to take 0.12 -> 1.0, i.e. 670 px of relief on a 129 px radius, which is a
  // five-to-one spike.  Its silhouette is a real occluding contour and is
  // allowed to be a cliff; the surface itself is not.
  _solo(t, out, w, h) {
    const R = Math.min(w, h) * 0.28;
    const cx = w * (0.5 + 0.34 * Math.sin(t * 0.55));
    const cy = h * (0.5 + 0.24 * Math.sin(t * 0.83 + 1.1));
    const R2 = R * R;
    const rise = R / RELIEF_PX;
    out.fill(FLOOR);
    const y0 = Math.max(0, (cy - R) | 0);
    const y1 = Math.min(h - 1, (cy + R) | 0);
    const x0 = Math.max(0, (cx - R) | 0);
    const x1 = Math.min(w - 1, (cx + R) | 0);
    for (let y = y0; y <= y1; y++) {
      const dy = y - cy;
      const row = y * w;
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const d2 = dx * dx + dy * dy;
        if (d2 < R2) out[row + x] = FLOOR + rise * Math.sqrt(1 - d2 / R2);
      }
    }
  }

  /*
   * Unlike a ball, a ripple has no canonical size -- nothing says how tall one
   * "should" be relative to its wavelength -- so there is no aspect ratio to
   * get right and the only constraint is fusability.  Spend right up to it.
   *
   * A wave sin(K*r) has slope A*K*s per pixel, so the amplitude that lands on
   * MAX_SLOPE is MAX_SLOPE/(K*s); halved, because drops overlap and their
   * slopes add.  It was 0.5 against K = 90, which is a gradient of 2.3 -- the
   * wave fronts were literally too steep to fuse.  Widening the wavelength
   * rather than only shrinking the amplitude keeps them visible.
   *
   * Note this depends on the output resolution, and correctly so: the limit is
   * a disparity gradient *per pixel*, and these fronts scale with the image, so
   * the same scene is steeper on a smaller canvas.
   */
  _ripples(t, out, w, h) {
    const s = 1 / Math.min(w, h);
    const K = 45; // rad per unit radius; ~80 px between fronts at 1040x585
    const amp = Math.min(0.45, MAX_SLOPE / (K * s)) / 2;
    for (let i = 0; i < this._drops.length; i++) {
      const d = this._drops[i];
      const age = t - d.t0;
      if (age < 0 || age > 2 * DROP_LIFE) {
        /*
         * Time jumped, so re-stagger from scratch rather than restarting the
         * drop at age zero.
         *
         * This is the normal case, not an edge case: `ripples` is one scene of
         * six, so the first frame it ever renders is usually many lifetimes in.
         * Snapping every stale drop to `d.t0 = t` -- which is what this did --
         * expired all seven on that one frame and restarted them together, and
         * once synchronised they stayed that way: a single pulse every 5.5 s
         * with a dead-flat pond in between, decaying to a measured range of
         * 0.000.  Selecting the scene more than ~11 s after load was enough.
         * The speed slider and pause/resume move `t` too, including backwards.
         */
        d.x = Math.random();
        d.y = Math.random();
        d.t0 = t - Math.random() * DROP_LIFE;
      } else if (age > DROP_LIFE) {
        // Ordinary expiry: one drop at a time, and it should start at age 0.
        d.x = Math.random();
        d.y = Math.random();
        d.t0 = t;
      }
    }
    for (let y = 0; y < h; y++) {
      const py = y * s;
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const px = x * s;
        let v = 0;
        for (let i = 0; i < this._drops.length; i++) {
          const d = this._drops[i];
          const age = t - d.t0;
          if (age < 0) continue;
          const dx = px - d.x * (w * s);
          const dy = py - d.y;
          const r = Math.sqrt(dx * dx + dy * dy);
          const front = age * 0.42;
          const env = Math.exp(-Math.abs(r - front) * 9) * Math.exp(-age * 0.45);
          v += Math.sin((r - front) * K) * env;
        }
        out[row + x] = Math.max(0, Math.min(1, 0.5 + v * amp));
      }
    }
  }

  /*
   * Balls that merge, which is what a metaball field is for.
   *
   * They are drawn as what the field actually implies.  f = sum(r_i^2/d_i^2) is
   * the classic inverse-square field, so f = 1 is the outline and the distance
   * to a lone blob's centre is r/sqrt(f); a hemisphere of radius r is therefore
   * exactly r*sqrt(1 - 1/f) *screen pixels* tall.  Dividing by RELIEF_PX turns
   * that into height, and the ball is a ball.
   *
   * Two things had to change for that to be true, and each was its own defect:
   *
   *   - The height has to scale with the radius.  It did not: every blob rose
   *     to the same 1.0 at its centre whatever its size, so the size cue and
   *     the depth cue contradicted each other.  `rEff` is the field-weighted
   *     mean radius, which is r_i for a lone blob and interpolates smoothly
   *     through a merge.
   *   - The blobs have to be big.  At the old 32-50 px radius a true sphere is
   *     1.6 disparity steps tall -- below the medium's resolution -- which is
   *     precisely the pressure that produced the 15x stretch in the first
   *     place.  At 70-125 px they get 4-6 steps, which is enough to read as
   *     round.  Fewer of them, correspondingly.
   *
   * The 1/d^2 outer glow is gone too.  It was not part of the surface -- it was
   * the field itself, leaking out as a wide shallow cone around each ball, and
   * a cone with a spire on top is why these read as bowling pins seen from
   * above.  A hemisphere meets the plane at height zero with a vertical
   * tangent, so a flat floor is both simpler and correct: the isosurface
   * becomes a genuine occluding contour, exactly like `solo`'s silhouette.
   */
  _blobs(t, out, w, h) {
    const n = 4;
    const s = 1 / Math.min(w, h);
    const bx = [];
    const by = [];
    const br = [];
    for (let i = 0; i < n; i++) {
      const a = t * (0.23 + i * 0.045) + i * 2.1;
      bx.push(0.5 * (w * s) + 0.3 * (w * s) * Math.cos(a * 1.3 + i));
      by.push(0.5 + 0.3 * Math.sin(a * 1.7 + i * 0.9));
      br.push(0.14 + 0.1 * (1 + Math.sin(t * 0.7 + i * 1.7)) * 0.5);
    }
    // Screen px per unit of the normalised coordinates the field works in.
    const toPx = 1 / s;
    for (let y = 0; y < h; y++) {
      const py = y * s;
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const px = x * s;
        let f = 0;
        let wr = 0;
        for (let i = 0; i < n; i++) {
          const dx = px - bx[i];
          const dy = py - by[i];
          const q = (br[i] * br[i]) / (dx * dx + dy * dy + 1e-9);
          f += q;
          wr += q * br[i];
        }
        if (f <= 1) {
          out[row + x] = FLOOR;
          continue;
        }
        const rEff = (wr / f) * toPx; // field-weighted radius, in screen px
        out[row + x] = FLOOR + (rEff * Math.sqrt(1 - 1 / f)) / RELIEF_PX;
      }
    }
  }

  _dunes(t, out, w, h) {
    const s = 3.2 / Math.max(w, h);
    for (let y = 0; y < h; y++) {
      const py = y * s + t * 0.12;
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const px = x * s + t * 0.3;
        let a = 0.5;
        let f = 1;
        let v = 0;
        for (let o = 0; o < 5; o++) {
          v += a * snoise(px * f, py * f, t * 0.08 * f);
          a *= 0.5;
          f *= 2.03;
        }
        out[row + x] = Math.max(0, Math.min(1, 0.5 + v * 0.6));
      }
    }
  }

  /*
   * The ring phase is 3/r, so its screen-space frequency diverges as 1/r^2 at
   * the vanishing point: past the Nyquist limit adjacent pixels land on
   * opposite phases and the centre becomes a checkerboard of noise.  Harmless
   * in a shaded render, fatal here -- neighbouring pixels get wildly different
   * disparities, so the middle of the frame is un-fusable garbage exactly
   * where the eye converges.
   *
   * So band-limit it: estimate radians of phase per pixel and fade the
   * amplitude out as that rises, which is what a mip-mapped texture would do
   * for free.  The centre settles to a smooth disc instead of boiling, and the
   * rings dissolve into it rather than aliasing.
   *
   * The roll-off point was first set against Nyquist, which turned out to be
   * much too generous: it stopped the *aliasing* but left the surviving rings
   * at a disparity gradient of 5.8, so a sixth of the frame still could not be
   * fused as a surface. Fusability is the binding constraint here and it is
   * roughly fourteen times stricter than Nyquist. Setting the constant from it
   * costs the innermost third of the rings, which is the honest price.
   */
  _tunnel(t, out, w, h) {
    const cx = w * 0.5;
    const cy = h * 0.5;
    const s = 2 / Math.min(w, h);
    // A wave of amplitude `amp` and phase rate q rad/px has slope amp*q, and
    // with the roll-off below the worst case over all q is amp*q0/2.  So this
    // is the q0 that lands exactly on MAX_SLOPE.
    const amp = 0.5;
    const q0 = (2 * MAX_SLOPE) / amp;
    for (let y = 0; y < h; y++) {
      const dy = (y - cy) * s;
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const dx = (x - cx) * s;
        const r = Math.sqrt(dx * dx + dy * dy) + 0.02;
        const a = Math.atan2(dy, dx);
        const d = 1 / r;
        // d(3/r)/dpixel = 3s/r^2 radially; the angular warp adds 5*0.8*s/r.
        const q = (3 * s) / (r * r) + (4 * s) / r;
        const fade = 1 / (1 + (q / q0) * (q / q0));
        const v = 0.5 + amp * fade * Math.sin(d * 3 - t * 1.6 + Math.sin(a * 5 + t * 0.4) * 0.8);
        out[row + x] = Math.max(0, Math.min(1, 1 - r * 0.55)) * v;
      }
    }
  }

  _lattice(t, out, w, h) {
    const s = 9 / Math.max(w, h);
    for (let y = 0; y < h; y++) {
      const py = y * s;
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const px = x * s;
        const k = 1 + 0.45 * Math.sin(t * 0.5);
        const v =
          Math.sin(px * k + t * 0.6) * Math.sin(py * k - t * 0.4) * 0.5 +
          Math.sin((px + py) * k * 0.6 + t) * 0.3;
        out[row + x] = Math.max(0, Math.min(1, 0.5 + v * 0.75));
      }
    }
  }
}

// -- cheap value-noise (smooth, deterministic, no tables) -------------------
function hash3(x, y, z) {
  let n = x * 374761393 + y * 668265263 + z * 2147483647;
  n = (n ^ (n >> 13)) * 1274126177;
  return ((n ^ (n >> 16)) & 0x7fffffff) / 0x3fffffff - 1;
}

function snoise(x, y, z) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const zi = Math.floor(z);
  const xf = x - xi;
  const yf = y - yi;
  const zf = z - zi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const wq = zf * zf * (3 - 2 * zf);
  const c000 = hash3(xi, yi, zi);
  const c100 = hash3(xi + 1, yi, zi);
  const c010 = hash3(xi, yi + 1, zi);
  const c110 = hash3(xi + 1, yi + 1, zi);
  const c001 = hash3(xi, yi, zi + 1);
  const c101 = hash3(xi + 1, yi, zi + 1);
  const c011 = hash3(xi, yi + 1, zi + 1);
  const c111 = hash3(xi + 1, yi + 1, zi + 1);
  const x00 = c000 + (c100 - c000) * u;
  const x10 = c010 + (c110 - c010) * u;
  const x01 = c001 + (c101 - c001) * u;
  const x11 = c011 + (c111 - c011) * u;
  const y0 = x00 + (x10 - x00) * v;
  const y1 = x01 + (x11 - x01) * v;
  return y0 + (y1 - y0) * wq;
}
