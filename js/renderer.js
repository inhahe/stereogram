/*
 * renderer.js -- runs the stereogram engine, preferably not on the main thread.
 *
 * WHY
 * ---
 * Measured per-frame cost at 0.61 MP under Chromium/SwiftShader, averaged over
 * ~200 frames:
 *
 *     source        depth     engine    serial fps   worker fps
 *     glTF (Fox)    13.9 ms   23.4 ms      26.3         32.5
 *     terrain       13.0 ms   25.6 ms      25.4         32.8
 *     procedural     0.6 ms   25.1 ms      37.8         35.8
 *
 * The engine is the bulk of it and is constant across sources; the two
 * net-backed depth sources cost another ~13 ms each -- glTF because
 * readRenderTargetPixels is a synchronous GPU->CPU stall, terrain because it
 * resamples a rotated window per output pixel.  Both of those need the main
 * thread (WebGL, and canvas decode).  The engine does not: sirds.js was written
 * with no DOM access and no imports precisely so this would be possible.
 *
 * So it moves to a worker with an OffscreenCanvas, and the frame becomes
 * max(depth, engine) rather than their sum -- the main thread computes frame
 * N+1's height map while the worker is still painting frame N.  Every row above
 * matches 1000/max(depth, engine) to within a frame.
 *
 * The procedural row going slightly the *wrong* way is the honest shape of the
 * tradeoff: with depth already free there is nothing to overlap, so all that is
 * left is the transfer and real CPU contention.  Not worth switching backends
 * per source -- and transferControlToOffscreen would not allow it anyway.
 *
 * BUFFER OWNERSHIP
 * ----------------
 * Height maps are handed over by *transfer*, not copy -- a 0.61 MP Float32Array
 * is 2.4 MB and copying it twice per frame would eat most of the win.  Transfer
 * detaches the sender's view, so ownership has to be explicit:
 *
 *     const buf = renderer.acquire();   // null => the pool is empty, skip
 *     source.update(t, buf);            // caller may write until submit()
 *     renderer.submit(buf);             // ownership passes to the renderer
 *
 * and the buffer comes back into the pool when the frame completes.  Two
 * buffers is exactly the right number: one being filled, one being rendered.
 * A third would only add latency, and one would serialise the two halves again
 * and give back the whole benefit.
 *
 * Capping in-flight work at one frame is what stops a slow worker from growing
 * an unbounded queue: acquire() returns null instead, the caller skips, and the
 * loop degrades to the worker's own rate rather than to a growing lag.
 *
 * FALLBACK
 * --------
 * transferControlToOffscreen is one-way -- once called, the main thread can
 * never get a 2D context or set .width on that canvas again.  So the worker is
 * probed *first* (spawned, and required to answer), and the canvas is only
 * handed over once it has proved it is alive.  If anything fails we construct
 * the inline renderer against an untouched canvas.  Both expose the same API,
 * so nothing above this file knows which one it got.
 */
import { StereogramEngine, SIRDS_DEFAULTS as DEFAULTS } from "./sirds.js";

const POOL = 2;
const SPAWN_TIMEOUT = 5000;

class BaseRenderer {
  constructor() {
    /** Called with (stats) once per completed frame. */
    this.onframe = null;
    this.tileWidth = DEFAULTS.tileWidth | 0;
    this._w = 0;
    this._h = 0;
    this._free = [];
    this._live = 0; // buffers that exist, whether pooled or in flight
  }

  /** A height-map buffer the caller may write into, or null if none is free. */
  acquire() {
    if (!this._w) return null;
    if (this._free.length) return this._free.pop();
    if (this._live < POOL) {
      this._live++;
      return new Float32Array(this._w * this._h);
    }
    return null;
  }

  _recycle(buf) {
    // A buffer sized for the previous resolution is useless; drop it and let
    // acquire() mint a correctly sized replacement.
    if (buf.length === this._w * this._h) this._free.push(buf);
    else this._live--;
  }

  _resized(w, h) {
    if (w === this._w && h === this._h) return false;
    this._w = w;
    this._h = h;
    // Pooled buffers of the old size are discarded here and stop counting
    // immediately; in-flight ones are still counted until they come back, at
    // which point _recycle sees the size mismatch and drops them.  Zeroing
    // _live outright would double-count that drop and let the pool grow.
    this._live -= this._free.length;
    this._free.length = 0;
    return true;
  }

  _mirror(opts) {
    if (opts && opts.tileWidth !== undefined) this.tileWidth = opts.tileWidth | 0;
  }
}

// --------------------------------------------------------------------------

class WorkerRenderer extends BaseRenderer {
  constructor(canvas, worker) {
    super();
    this.mode = "worker";
    this.worker = worker;
    this._grabs = new Map();
    this._grabId = 0;

    const off = canvas.transferControlToOffscreen();
    worker.postMessage({ type: "init", canvas: off }, [off]);
    worker.onmessage = (e) => this._recv(e.data);
  }

  _recv(m) {
    if (m.type === "frame") {
      this._recycle(new Float32Array(m.buf));
      // stats === null means the worker had nothing to paint into yet (a frame
      // that raced a resize); the buffer still had to come home.
      if (m.stats && this.onframe) this.onframe(m.stats);
    } else if (m.type === "grab") {
      const done = this._grabs.get(m.id);
      this._grabs.delete(m.id);
      if (done) done({ w: m.w, h: m.h, data: new Uint8ClampedArray(m.data) });
    }
  }

  resize(w, h) {
    if (!this._resized(w, h)) return;
    this.worker.postMessage({ type: "resize", w, h });
  }

  set(opts) {
    this._mirror(opts);
    this.worker.postMessage({ type: "set", opts });
  }

  setPattern(p) {
    // Structured-cloned rather than transferred: the caller keeps this object
    // for the tile preview, and it is a few tens of KB once per tile change.
    this.worker.postMessage({ type: "pattern", pattern: { w: p.w, h: p.h, data: p.data } });
  }

  reseed() {
    this.worker.postMessage({ type: "reseed" });
  }

  submit(buf) {
    this.worker.postMessage({ type: "frame", buf: buf.buffer }, [buf.buffer]);
  }

  /** Read back the top `rows` of what was actually painted. For tests. */
  grab(rows) {
    const id = ++this._grabId;
    return new Promise((resolve) => {
      this._grabs.set(id, resolve);
      this.worker.postMessage({ type: "grab", id, rows });
    });
  }
}

// --------------------------------------------------------------------------

class InlineRenderer extends BaseRenderer {
  constructor(canvas) {
    super();
    this.mode = "inline";
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false });
    this.engine = new StereogramEngine();
    this.image = null;
  }

  resize(w, h) {
    if (!this._resized(w, h)) return;
    this.canvas.width = w;
    this.canvas.height = h;
    this.engine.resize(w, h);
    this.image = this.ctx.createImageData(w, h);
  }

  set(opts) {
    this._mirror(opts);
    this.engine.set(opts);
  }

  setPattern(p) {
    this.engine.setPattern(p);
  }

  reseed() {
    this.engine.reseed();
  }

  submit(buf) {
    const stats = this.engine.render(buf, this.image);
    this.ctx.putImageData(this.image, 0, 0);
    this._recycle(buf);
    // Deferred deliberately, even though the work is already done: under the
    // worker path onframe can never run inside submit(), and a caller that
    // accidentally relied on it doing so here would then break on the other
    // backend.  Both are now "some time after submit() returns".
    const s = { ...stats };
    if (this.onframe) queueMicrotask(() => this.onframe(s));
  }

  grab(rows) {
    const h = Math.min(rows, this.canvas.height);
    const d = this.ctx.getImageData(0, 0, this.canvas.width, h);
    return Promise.resolve({ w: d.width, h: d.height, data: d.data });
  }
}

// --------------------------------------------------------------------------

function workerSupported() {
  return (
    typeof Worker === "function" &&
    typeof OffscreenCanvas === "function" &&
    typeof HTMLCanvasElement !== "undefined" &&
    typeof HTMLCanvasElement.prototype.transferControlToOffscreen === "function"
  );
}

/**
 * Spawn the worker and require it to say hello.
 *
 * A module worker whose import graph fails to load reports that asynchronously,
 * long after the constructor has returned -- so "it constructed" is not
 * evidence that it works.  Since handing over the canvas is irreversible, we
 * insist on a round trip before committing to it.
 */
function spawnWorker() {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker(new URL("./engine-worker.js", import.meta.url), { type: "module" });
    } catch (err) {
      return reject(err);
    }
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error("worker did not report ready within " + SPAWN_TIMEOUT + "ms"));
    }, SPAWN_TIMEOUT);
    const settle = (fn, arg) => {
      clearTimeout(timer);
      worker.onmessage = null;
      worker.onerror = null;
      fn(arg);
    };
    worker.onmessage = (e) => {
      if (e.data && e.data.type === "ready") settle(resolve, worker);
    };
    worker.onerror = (e) => {
      worker.terminate();
      settle(reject, new Error(e.message || "worker failed to load"));
    };
  });
}

export async function createRenderer(canvas) {
  if (workerSupported()) {
    try {
      return new WorkerRenderer(canvas, await spawnWorker());
    } catch (err) {
      console.warn("stereogram: falling back to the main thread —", err.message);
    }
  }
  return new InlineRenderer(canvas);
}
