/*
 * gltf.js -- animated height maps sourced from the net.
 *
 * The Khronos Group publishes a large set of glTF sample assets on GitHub,
 * several of which carry baked skeletal or keyframe animation.  We load one
 * over the wire, render it off-screen with three.js, and read back the *depth*
 * buffer rather than the colour buffer.  A linearised depth buffer of a
 * running fox is, definitionally, a constantly changing height map.
 *
 *   source: github.com/KhronosGroup/glTF-Sample-Assets
 *
 * Depth is captured with a real DepthTexture plus a linearising full-screen
 * pass (rather than scene.overrideMaterial = MeshDepthMaterial) because the
 * DepthTexture route is agnostic to how each mesh is skinned or morphed, and
 * most of the interesting models here are skinned.
 */
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { DepthSource, resampleBilinear } from "./base.js";
import { proxied } from "../pattern.js";

const LINEARISE_FRAG = `
precision highp float;
varying vec2 vUv;
uniform sampler2D tDepth;
uniform float uNear;
uniform float uFar;

float viewZ(float d) {
  return (uNear * uFar) / ((uFar - uNear) * d - uFar);
}

void main() {
  float d = texture2D(tDepth, vUv).x;
  float lin = clamp((-viewZ(d) - uNear) / (uFar - uNear), 0.0, 1.0);
  float near01 = 1.0 - lin;            // 1 = closest to the eye, 0 = far plane
  float v = near01 * 65535.0;
  float hi = floor(v / 256.0);
  float lo = floor(v - hi * 256.0);
  gl_FragColor = vec4(hi / 255.0, lo / 255.0, 0.0, 1.0);
}`;

const LINEARISE_VERT = `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

export class GltfDepth extends DepthSource {
  constructor() {
    super("gltf", "Animated glTF (Khronos, from GitHub)");
    this.credit = "glTF Sample Assets — Khronos Group";
    this.status = "idle";

    this.models = [];
    this.modelUrl = null;
    this.spin = 0.35;
    this.animSpeed = 1;
    this.quality = 0.6;
    this.ground = false;

    this._renderer = null;
    this._scene = null;
    this._camera = null;
    this._mixer = null;
    this._root = null;
    this._clock = 0;
    this._loading = false;

    this._dw = 0;
    this._dh = 0;
    this._buf = null;
    this._small = null;
    this._loMin = 0;
    this._loMax = 1;
  }

  async init(w, h) {
    this.resize(w, h);
    this._setupThree();
    try {
      const resp = await fetch("/api/models");
      const idx = await resp.json();
      this.models = idx.models;
      this.credit = idx.credit;
    } catch (err) {
      this.status = "model index unavailable: " + err.message;
      return;
    }
    await this.loadModel(this.models[0].url);
    this.ready = true;
  }

  controls() {
    return [
      {
        key: "model",
        label: "model",
        type: "select",
        value: this.modelUrl,
        options: this.models.map((m) => ({ value: m.url, label: m.label })),
      },
      { key: "animSpeed", label: "animation", type: "range", min: 0, max: 2.5, step: 0.05, value: this.animSpeed },
      { key: "spin", label: "turntable", type: "range", min: -1.5, max: 1.5, step: 0.05, value: this.spin },
      { key: "quality", label: "depth res", type: "range", min: 0.25, max: 1, step: 0.05, value: this.quality },
      { key: "ground", label: "ground plane", type: "check", value: this.ground },
    ];
  }

  setParam(key, value) {
    if (key === "model") this.loadModel(value);
    else if (key === "animSpeed") this.animSpeed = +value;
    else if (key === "spin") this.spin = +value;
    else if (key === "quality") {
      this.quality = +value;
      this._allocTargets();
    } else if (key === "ground") {
      this.ground = !!value;
      if (this._ground) this._ground.visible = this.ground;
    }
  }

  _setupThree() {
    const canvas = document.createElement("canvas");
    this._renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false });
    this._renderer.setPixelRatio(1);

    this._scene = new THREE.Scene();
    this._camera = new THREE.PerspectiveCamera(36, 1, 0.1, 10);

    this._ground = new THREE.Mesh(
      new THREE.PlaneGeometry(12, 12),
      new THREE.MeshBasicMaterial({ color: 0x808080 })
    );
    this._ground.rotation.x = -Math.PI / 2;
    this._ground.position.y = -1.05;
    this._ground.visible = this.ground;
    this._scene.add(this._ground);

    this._pivot = new THREE.Group();
    this._scene.add(this._pivot);

    // linearising full-screen pass
    this._quadScene = new THREE.Scene();
    this._quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this._quadMat = new THREE.ShaderMaterial({
      uniforms: { tDepth: { value: null }, uNear: { value: 0.1 }, uFar: { value: 10 } },
      vertexShader: LINEARISE_VERT,
      fragmentShader: LINEARISE_FRAG,
      depthTest: false,
      depthWrite: false,
    });
    this._quadScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this._quadMat));

    this._allocTargets();
  }

  _allocTargets() {
    if (!this._renderer || !this.width) return;
    const dw = Math.max(32, Math.round(this.width * this.quality));
    const dh = Math.max(32, Math.round(this.height * this.quality));
    if (dw === this._dw && dh === this._dh) return;
    this._dw = dw;
    this._dh = dh;

    if (this._rtDepth) this._rtDepth.dispose();
    if (this._rtOut) this._rtOut.dispose();

    const depthTexture = new THREE.DepthTexture(dw, dh, THREE.UnsignedIntType);
    this._rtDepth = new THREE.WebGLRenderTarget(dw, dh, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: true,
      stencilBuffer: false,
      depthTexture,
    });
    this._rtOut = new THREE.WebGLRenderTarget(dw, dh, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: false,
      stencilBuffer: false,
    });
    this._quadMat.uniforms.tDepth.value = depthTexture;

    this._renderer.setSize(dw, dh, false);
    this._camera.aspect = dw / dh;
    this._camera.updateProjectionMatrix();

    this._buf = new Uint8Array(dw * dh * 4);
    this._small = new Float32Array(dw * dh);
  }

  resize(w, h) {
    super.resize(w, h);
    this._allocTargets();
  }

  async loadModel(url) {
    if (this._loading) return;
    this._loading = true;
    this.modelUrl = url;
    this.status = "loading " + url.split("/").pop() + " …";
    try {
      const loader = new GLTFLoader();
      const gltf = await loader.loadAsync(proxied(url));

      if (this._root) {
        this._pivot.remove(this._root);
        disposeTree(this._root);
      }
      this._root = gltf.scene;

      // normalise: centre at the origin, longest axis -> 2 units
      const box = new THREE.Box3().setFromObject(this._root);
      const size = box.getSize(new THREE.Vector3());
      const centre = box.getCenter(new THREE.Vector3());
      const k = 2 / Math.max(size.x, size.y, size.z, 1e-6);
      this._root.scale.setScalar(k);
      this._root.position.set(-centre.x * k, -centre.y * k, -centre.z * k);
      this._pivot.add(this._root);

      this._mixer = null;
      if (gltf.animations && gltf.animations.length) {
        this._mixer = new THREE.AnimationMixer(this._root);
        for (const clip of gltf.animations) this._mixer.clipAction(clip).play();
      }

      // Frame it, then clamp the depth range hard around the subject so the
      // 16-bit readback spends all of its precision on the model itself.
      const dist = 3.4;
      this._camera.position.set(0, 0.25, dist);
      this._camera.lookAt(0, 0, 0);
      this._camera.near = Math.max(0.05, dist - 1.9);
      this._camera.far = dist + 1.9;
      this._camera.updateProjectionMatrix();
      this._quadMat.uniforms.uNear.value = this._camera.near;
      this._quadMat.uniforms.uFar.value = this._camera.far;

      this.status = `${url.split("/").slice(-1)[0]} · ${gltf.animations.length} clip(s)`;
      this.ready = true;
    } catch (err) {
      this.status = "load failed: " + err.message;
    } finally {
      this._loading = false;
    }
  }

  update(t, out) {
    const w = this.width;
    const h = this.height;
    if (!this._root || !this._renderer) {
      out.fill(0);
      return;
    }

    const dt = Math.min(0.1, t - this._clock);
    this._clock = t;
    if (this._mixer) this._mixer.update(dt * this.animSpeed);
    this._pivot.rotation.y += dt * this.spin;

    const r = this._renderer;
    r.setRenderTarget(this._rtDepth);
    r.setClearColor(0x000000, 1);
    r.clear(true, true, false);
    r.render(this._scene, this._camera);

    r.setRenderTarget(this._rtOut);
    r.render(this._quadScene, this._quadCam);
    r.readRenderTargetPixels(this._rtOut, 0, 0, this._dw, this._dh, this._buf);
    r.setRenderTarget(null);

    // Decode 16-bit depth, flipping the GL bottom-up row order as we go.
    const dw = this._dw;
    const dh = this._dh;
    const buf = this._buf;
    const small = this._small;
    let mn = 1;
    let mx = 0;
    for (let y = 0; y < dh; y++) {
      const src = (dh - 1 - y) * dw;
      const dst = y * dw;
      for (let x = 0; x < dw; x++) {
        const o = (src + x) << 2;
        const v = (buf[o] * 256 + buf[o + 1]) / 65535;
        small[dst + x] = v;
        if (v > 0.0005) {
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
      }
    }

    // Stretch the occupied depth range to fill the stereogram's budget, with
    // a slow EMA so the model doesn't visibly "breathe" frame to frame.
    if (mx <= mn) {
      mn = 0;
      mx = 1;
    }
    this._loMin += (mn - this._loMin) * 0.08;
    this._loMax += (mx - this._loMax) * 0.08;
    const lo = this._loMin;
    const span = Math.max(1e-4, this._loMax - lo);
    const FLOOR = 0.22; // keep the silhouette clearly in front of the backdrop
    for (let i = 0; i < small.length; i++) {
      const v = small[i];
      small[i] = v <= 0.0005 ? 0 : Math.min(1, FLOOR + ((v - lo) / span) * (1 - FLOOR));
    }

    if (dw === w && dh === h) out.set(small);
    else resampleBilinear(small, dw, dh, out, w, h);
  }

  /*
   * Tear the WebGL context down completely and reset to the pre-init state, so
   * that switching away and back rebuilds rather than reusing dead handles.
   *
   * The `_dw`/`_dh` reset is the subtle part: _allocTargets() early-outs when
   * the requested size matches what it last allocated, so leaving those set
   * means a fresh renderer never gets render targets and every subsequent frame
   * reads back zeros.
   */
  dispose() {
    if (this._rtDepth) this._rtDepth.dispose();
    if (this._rtOut) this._rtOut.dispose();
    if (this._root) disposeTree(this._root);
    if (this._renderer) this._renderer.dispose();
    this._rtDepth = null;
    this._rtOut = null;
    this._renderer = null;
    this._root = null;
    this._mixer = null;
    this._dw = 0;
    this._dh = 0;
    this._loading = false; // a load interrupted by the switch must not wedge the guard
    this.ready = false;
  }
}

function disposeTree(obj) {
  obj.traverse((o) => {
    if (o.geometry) o.geometry.dispose();
    if (o.material) {
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        for (const k of Object.keys(m)) {
          const v = m[k];
          if (v && v.isTexture) v.dispose();
        }
        m.dispose();
      }
    }
  });
}
