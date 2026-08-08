/*
 * engine-worker.js -- the stereogram engine, off the main thread.
 *
 * Thin by design.  Everything interesting is in sirds.js, which has no DOM
 * access and no imports precisely so it can run here unchanged; this file is
 * only the message plumbing and the OffscreenCanvas it paints into.
 *
 * PROTOCOL  (see renderer.js for the other end)
 *
 *   in   init    {canvas}      transferred once, first message
 *        resize  {w,h}
 *        set     {opts}
 *        pattern {pattern}
 *        reseed  {}
 *        frame   {buf}         Float32Array buffer, transferred in
 *        grab    {id,rows}
 *   out  ready   {}            sent before anything else, see below
 *        frame   {buf,stats}   the same buffer, transferred back
 *        grab    {id,w,h,data}
 *
 * postMessage preserves order, so a resize/set/pattern posted before a frame is
 * guaranteed to have been applied by the time that frame is rendered -- no
 * acknowledgement handshake is needed for any of them.
 *
 * The "ready" message is load-bearing rather than decorative.  A module worker
 * whose import graph fails reports it asynchronously, well after construction
 * returned, and handing over an OffscreenCanvas is irreversible -- so the main
 * thread waits for this before committing its canvas.  It is posted at the
 * bottom of the file, after the import has resolved and the handler is
 * installed, so receiving it proves both.
 */
import { StereogramEngine } from "./sirds.js";

const engine = new StereogramEngine();

let canvas = null;
let ctx = null;
let image = null;

onmessage = (e) => {
  const m = e.data;
  switch (m.type) {
    case "init":
      canvas = m.canvas;
      ctx = canvas.getContext("2d", { alpha: false });
      break;

    case "resize":
      // The worker owns the backing-store size now; the main thread can only
      // set the CSS size of the element it gave away.
      canvas.width = m.w;
      canvas.height = m.h;
      engine.resize(m.w, m.h);
      image = ctx.createImageData(m.w, m.h);
      break;

    case "set":
      engine.set(m.opts);
      break;

    case "pattern":
      engine.setPattern(m.pattern);
      break;

    case "reseed":
      engine.reseed();
      break;

    case "frame": {
      // Return the buffer whatever happens: the main thread's pool is waiting
      // on it, and swallowing one would silently halve the pool (or, twice,
      // stall the loop outright).
      if (image) {
        const stats = engine.render(new Float32Array(m.buf), image);
        ctx.putImageData(image, 0, 0);
        postMessage({ type: "frame", buf: m.buf, stats: { ...stats } }, [m.buf]);
      } else {
        postMessage({ type: "frame", buf: m.buf, stats: null }, [m.buf]);
      }
      break;
    }

    case "grab": {
      const rows = Math.max(1, Math.min(m.rows, canvas.height));
      const d = ctx.getImageData(0, 0, canvas.width, rows);
      postMessage(
        { type: "grab", id: m.id, w: d.width, h: d.height, data: d.data.buffer },
        [d.data.buffer]
      );
      break;
    }
  }
};

postMessage({ type: "ready" });
