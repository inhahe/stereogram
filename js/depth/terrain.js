/*
 * terrain.js -- animated height maps from real elevation data on the net.
 *
 * AWS's Open Data "Terrain Tiles" bucket serves global elevation as Terrarium
 * PNGs with no key and no auth:
 *
 *   https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png
 *   elevation(metres) = (R * 256 + G + B / 256) - 32768
 *
 * The tiles themselves are static, of course.  What makes this an *animated*
 * height map is the flight: we stitch a mosaic once and then sweep a rotating,
 * zooming sampling window across it, so the height field under the stereogram
 * changes continuously while the underlying data stays put.  It is also the
 * best possible stress test for temporal coherence — the whole frame is moving
 * at once, so churn should be high and honest, unlike the "solo ball" scene.
 *
 * Data: Terrain Tiles on AWS (Mapzen/Tilezen, USGS/SRTM/GMTED et al.).
 */
import { DepthSource } from "./base.js";

const TILE_URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium";
const TILE_PX = 256;

export const PLACES = [
  { id: "everest", label: "Everest / Khumbu", lon: 86.925, lat: 27.988, z: 11 },
  { id: "grand-canyon", label: "Grand Canyon", lon: -112.14, lat: 36.1, z: 11 },
  { id: "fuji", label: "Mount Fuji", lon: 138.7274, lat: 35.3606, z: 11 },
  { id: "matterhorn", label: "Matterhorn / Zermatt", lon: 7.6586, lat: 45.9763, z: 11 },
  { id: "hawaii", label: "Hawai'i (Big Island)", lon: -155.47, lat: 19.55, z: 10 },
  { id: "vatnajokull", label: "Vatnajökull, Iceland", lon: -16.8, lat: 64.4, z: 10 },
  { id: "aconcagua", label: "Aconcagua, Andes", lon: -70.0117, lat: -32.6532, z: 11 },
  { id: "grand-teton", label: "Grand Teton", lon: -110.8027, lat: 43.7411, z: 11 },
];

function lonToTile(lon, z) {
  return ((lon + 180) / 360) * Math.pow(2, z);
}

function latToTile(lat, z) {
  const r = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * Math.pow(2, z);
}

export class TerrainDepth extends DepthSource {
  constructor() {
    super("terrain", "Real terrain (AWS elevation tiles)");
    this.credit = "Terrain Tiles on AWS Open Data (Tilezen / Mapzen)";
    this.status = "idle";

    this.place = PLACES[0].id;
    this.span = 4; // mosaic is span x span tiles
    this.speed = 1;
    this.zoomWindow = 0.35; // fraction of the mosaic visible
    this.exaggeration = 1;

    this._mosaic = null;
    this._mw = 0;
    this._mh = 0;
    this._min = 0;
    this._max = 1;
    this._loading = false;
    this._emaLo = null;
    this._emaHi = null;
  }

  async init(w, h) {
    this.resize(w, h);
    await this.loadPlace(this.place);
  }

  controls() {
    return [
      {
        key: "place",
        label: "location",
        type: "select",
        value: this.place,
        options: PLACES.map((p) => ({ value: p.id, label: p.label })),
      },
      { key: "speed", label: "flight speed", type: "range", min: 0, max: 3, step: 0.05, value: this.speed },
      { key: "zoomWindow", label: "field of view", type: "range", min: 0.12, max: 0.7, step: 0.01, value: this.zoomWindow },
      { key: "exaggeration", label: "relief", type: "range", min: 0.3, max: 2.5, step: 0.05, value: this.exaggeration },
    ];
  }

  setParam(key, value) {
    if (key === "place") this.loadPlace(value);
    else if (key === "speed") this.speed = +value;
    else if (key === "zoomWindow") this.zoomWindow = +value;
    else if (key === "exaggeration") this.exaggeration = +value;
  }

  async loadPlace(id) {
    if (this._loading) return;
    const place = PLACES.find((p) => p.id === id) || PLACES[0];
    this.place = place.id;
    this._loading = true;
    this.ready = false;

    const n = this.span;
    const z = place.z;
    const cx = Math.floor(lonToTile(place.lon, z));
    const cy = Math.floor(latToTile(place.lat, z));
    const x0 = cx - (n >> 1);
    const y0 = cy - (n >> 1);

    const mw = n * TILE_PX;
    const mh = n * TILE_PX;
    const mosaic = new Float32Array(mw * mh);

    const cv = new OffscreenCanvas(TILE_PX, TILE_PX);
    const ctx = cv.getContext("2d", { willReadFrequently: true });

    let done = 0;
    let failed = 0;
    const total = n * n;
    const jobs = [];
    for (let ty = 0; ty < n; ty++) {
      for (let tx = 0; tx < n; tx++) {
        jobs.push({ tx, ty });
      }
    }

    // sequential-ish with a small concurrency window; the proxy caches to disk
    // so a revisit is instant
    const CONC = 4;
    let cursor = 0;
    const worker = async () => {
      while (cursor < jobs.length) {
        const job = jobs[cursor++];
        const url = `${TILE_URL}/${z}/${x0 + job.tx}/${y0 + job.ty}.png`;
        try {
          const resp = await fetch("/api/proxy?url=" + encodeURIComponent(url));
          if (!resp.ok) throw new Error(String(resp.status));
          const bmp = await createImageBitmap(await resp.blob());
          ctx.clearRect(0, 0, TILE_PX, TILE_PX);
          ctx.drawImage(bmp, 0, 0, TILE_PX, TILE_PX);
          bmp.close();
          const px = ctx.getImageData(0, 0, TILE_PX, TILE_PX).data;
          const ox = job.tx * TILE_PX;
          const oy = job.ty * TILE_PX;
          for (let y = 0; y < TILE_PX; y++) {
            const row = (oy + y) * mw + ox;
            for (let x = 0; x < TILE_PX; x++) {
              const o = (y * TILE_PX + x) << 2;
              mosaic[row + x] = px[o] * 256 + px[o + 1] + px[o + 2] / 256 - 32768;
            }
          }
        } catch (err) {
          failed++;
        }
        done++;
        this.status = `${place.label}: ${done}/${total} tiles` + (failed ? ` (${failed} missing)` : "");
      }
    };
    await Promise.all(Array.from({ length: CONC }, worker));

    let mn = Infinity;
    let mx = -Infinity;
    for (let i = 0; i < mosaic.length; i++) {
      const v = mosaic[i];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }

    this._mosaic = mosaic;
    this._mw = mw;
    this._mh = mh;
    this._min = mn;
    this._max = mx;
    this._emaLo = null;
    this._emaHi = null;
    this._loading = false;
    this.ready = true;
    this.status = `${place.label} · z${z} · ${(mx - mn).toFixed(0)} m of relief` +
      (failed ? ` · ${failed} tiles missing` : "");
  }

  update(rawT, out) {
    const w = this.width;
    const h = this.height;
    if (!this._mosaic) {
      out.fill(0);
      return;
    }
    const t = rawT * this.speed;
    const m = this._mosaic;
    const mw = this._mw;
    const mh = this._mh;

    // the flight path: a slow Lissajous drift plus a lazy roll and zoom
    const halfW = (mw * this.zoomWindow) / 2;
    const halfH = (halfW * h) / w;
    const roam = Math.min(mw / 2 - halfW, mh / 2 - halfH) * 0.9;
    const cx = mw / 2 + roam * Math.sin(t * 0.11);
    const cy = mh / 2 + roam * Math.sin(t * 0.083 + 1.7);
    const ang = t * 0.037;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    const zoom = 1 + 0.22 * Math.sin(t * 0.061);

    const sx = ((2 * halfW) / w) * zoom;
    const sy = ((2 * halfH) / h) * zoom;

    let lo = Infinity;
    let hi = -Infinity;
    const raw = this._raw && this._raw.length === w * h ? this._raw : (this._raw = new Float32Array(w * h));

    for (let y = 0; y < h; y++) {
      const v = (y - h / 2) * sy;
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const u = (x - w / 2) * sx;
        const fx = cx + u * ca - v * sa;
        const fy = cy + u * sa + v * ca;
        const e = sampleBilinear(m, mw, mh, fx, fy);
        raw[row + x] = e;
        if (e < lo) lo = e;
        if (e > hi) hi = e;
      }
    }

    // Auto-expose the window's own relief, smoothed so the depth budget
    // doesn't jitter as peaks enter and leave the frame.
    if (this._emaLo === null) {
      this._emaLo = lo;
      this._emaHi = hi;
    } else {
      this._emaLo += (lo - this._emaLo) * 0.05;
      this._emaHi += (hi - this._emaHi) * 0.05;
    }
    const span = Math.max(1, this._emaHi - this._emaLo);
    const g = this.exaggeration;
    for (let i = 0; i < raw.length; i++) {
      let v = (raw[i] - this._emaLo) / span;
      v = v < 0 ? 0 : v > 1 ? 1 : v;
      out[i] = g === 1 ? v : Math.pow(v, 1 / g);
    }
  }
}

function sampleBilinear(m, mw, mh, fx, fy) {
  if (fx < 0) fx = 0;
  else if (fx > mw - 1.001) fx = mw - 1.001;
  if (fy < 0) fy = 0;
  else if (fy > mh - 1.001) fy = mh - 1.001;
  const x0 = fx | 0;
  const y0 = fy | 0;
  const wx = fx - x0;
  const wy = fy - y0;
  const r0 = y0 * mw + x0;
  const r1 = r0 + mw;
  const a = m[r0] + (m[r0 + 1] - m[r0]) * wx;
  const b = m[r1] + (m[r1 + 1] - m[r1]) * wx;
  return a + (b - a) * wy;
}
