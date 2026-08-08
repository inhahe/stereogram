/*
 * A depth source produces a constantly changing height map.
 *
 * Contract: fill `out`, a Float32Array of width*height, with values in [0,1]
 * where 0 is the far plane and 1 is nearest the viewer.
 */
export class DepthSource {
  constructor(id, label) {
    this.id = id;
    this.label = label;
    this.status = "";
    this.credit = "";
    this.width = 0;
    this.height = 0;
    this.ready = false;
  }

  async init(w, h) {
    this.resize(w, h);
    this.ready = true;
  }

  resize(w, h) {
    this.width = w;
    this.height = h;
  }

  /** t is seconds since the source started. */
  update(t, out) {
    out.fill(0);
  }

  /** Optional UI: [{key, label, type:'range'|'select'|'check', ...}] */
  controls() {
    return [];
  }

  setParam() {}

  /*
   * Release anything expensive (GPU contexts, big buffers).
   *
   * A source is disposed when the user switches away from it, but the instance
   * stays in the registry and is reused if they switch back.  main.js only
   * calls init() again when `ready` is false, so the contract is: *if dispose()
   * tears down state that init() built, it must clear `ready`.*  Forgetting
   * that gives a source which is skipped on reselection and then quietly emits
   * an all-zero height map for the rest of the session.
   *
   * The default is a no-op because a source that holds nothing (procedural,
   * terrain) is still perfectly usable after a "dispose" and shouldn't pay to
   * rebuild -- terrain in particular would re-fetch its tiles.
   */
  dispose() {}
}

/** Bilinear resample of a src Float32Array (sw x sh) into dst (dw x dh). */
export function resampleBilinear(src, sw, sh, dst, dw, dh) {
  const xr = sw / dw;
  const yr = sh / dh;
  for (let y = 0; y < dh; y++) {
    const fy = Math.min(sh - 1, (y + 0.5) * yr - 0.5);
    const y0 = Math.max(0, Math.floor(fy));
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = fy - y0;
    const r0 = y0 * sw;
    const r1 = y1 * sw;
    const drow = y * dw;
    for (let x = 0; x < dw; x++) {
      const fx = Math.min(sw - 1, (x + 0.5) * xr - 0.5);
      const x0 = Math.max(0, Math.floor(fx));
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = fx - x0;
      const a = src[r0 + x0] + (src[r0 + x1] - src[r0 + x0]) * wx;
      const b = src[r1 + x0] + (src[r1 + x1] - src[r1 + x0]) * wx;
      dst[drow + x] = a + (b - a) * wy;
    }
  }
}
