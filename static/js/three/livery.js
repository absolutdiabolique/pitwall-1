// Liveries: one 1024 x 1024 PNG painted onto the car body by projection (the car model's own UVs aren't usable).
// Three views on the image, all at 180 px per metre (the server only checks the size, 1024² or 512²):
//   right side, nose pointing right    rows  40-274
//   left side, nose pointing left      rows 314-548
//   top, nose right, car's left at top rows 590-1004
// Every point on the body takes the view it faces (sides vs top, blended where the surface turns).
// Transparent pixels show the team colour. The template is drawn from the same numbers, so it lines up exactly.
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/addons/loaders/DRACOLoader.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

// car frame: x forward, y up, z to the car's right (metres)
export const LIV = { size: 1024, sc: 180, ox: 21, x0: -2.8, x1: 2.65, y0: -0.05, y1: 1.25, z0: -1.15, z1: 1.15, right: 40, left: 314, top: 590 };

const n = (v) => v.toFixed(4);
const GLSL = `
varying vec3 vLivP;
varying vec3 vLivN;
uniform sampler2D livMap;
vec4 livSample(vec3 p, vec3 nn) {
  vec3 q = normalize(nn);
  float ws = pow(abs(q.z), 3.0) + 1e-6, wt = pow(abs(q.y), 3.0) + 1e-6;
  vec2 side = q.z >= 0.0
    ? vec2(${n(LIV.ox)} + (p.x - ${n(LIV.x0)}) * ${n(LIV.sc)}, ${n(LIV.right)} + (${n(LIV.y1)} - p.y) * ${n(LIV.sc)})
    : vec2(${n(LIV.ox)} + (${n(LIV.x1)} - p.x) * ${n(LIV.sc)}, ${n(LIV.left)} + (${n(LIV.y1)} - p.y) * ${n(LIV.sc)});
  vec2 top = vec2(${n(LIV.ox)} + (p.x - ${n(LIV.x0)}) * ${n(LIV.sc)}, ${n(LIV.top)} + (p.z - ${n(LIV.z0)}) * ${n(LIV.sc)});
  vec4 a = texture2D(livMap, side / ${n(LIV.size)}) * ws + texture2D(livMap, top / ${n(LIV.size)}) * wt;
  return a / (ws + wt);   // premultiplied
}
`;

/** A body paint material (MeshPhysicalMaterial params) with the livery texture projected over the base colour. */
export function liveryMaterial(params, tex) {
  const m = new THREE.MeshPhysicalMaterial(params);
  m.onBeforeCompile = (sh) => {
    sh.uniforms.livMap = { value: tex };
    sh.vertexShader = "varying vec3 vLivP;\nvarying vec3 vLivN;\n" +
      sh.vertexShader.replace("#include <begin_vertex>", "#include <begin_vertex>\n  vLivP = position;\n  vLivN = normal;");
    sh.fragmentShader = GLSL + sh.fragmentShader.replace("#include <map_fragment>",
      "#include <map_fragment>\n  { vec4 lv = livSample(vLivP, vLivN); diffuseColor.rgb = diffuseColor.rgb * (1.0 - lv.a) + lv.rgb; }");
  };
  m.customProgramCacheKey = () => "pw-livery-1";
  return m;
}

export function prepTexture(t) {
  t.flipY = false; t.premultiplyAlpha = true; t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4; t.needsUpdate = true;
  return t;
}

const texCache = new Map();
/** Texture for a livery URL (cached; resolves null if it won't load, and the car keeps its plain colour). */
export function liveryTexture(url) {
  if (!texCache.has(url)) {
    texCache.set(url, new Promise((res) => new THREE.TextureLoader().load(url, (t) => res(prepTexture(t)), undefined, () => res(null))));
  }
  return texCache.get(url);
}

// ------------------------------------------------------------------ the car model (template + preview)
let modelP = null;
/** The car as baked geometry in the car frame: [{ g, name, mat }]. */
export function carModel() {
  if (!modelP) {
    modelP = new Promise((res, rej) => {
      const draco = new DRACOLoader().setDecoderPath("https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/libs/draco/gltf/");
      new GLTFLoader().setDRACOLoader(draco).load("/assets/car.glb", (gltf) => {
        const out = [];
        gltf.scene.updateWorldMatrix(true, true);
        gltf.scene.traverse((m) => {
          if (!m.isMesh) return;
          const g = m.geometry.clone(); g.applyMatrix4(m.matrixWorld);
          out.push({ g, name: (m.material.name || "").toUpperCase(), mat: m.material });
        });
        res(out);
      }, undefined, rej);
    });
    modelP.catch(() => { modelP = null; });
  }
  return modelP;
}
const isBody = (p) => p.name.includes("CARROSSERIE");

/** The template PNG (as a canvas): outlines of the paintable body in each view, labels in the margins. */
export async function buildTemplate() {
  const parts = (await carModel()).filter(isBody);
  const S = LIV.size, W = (LIV.x1 - LIV.x0) * LIV.sc;
  const R = new THREE.WebGLRenderer({ antialias: false, alpha: true, preserveDrawingBuffer: true });
  R.setPixelRatio(1); R.setSize(S, S, false); R.setClearColor(0x000000, 0);
  const scene = new THREE.Scene(), mat = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide });
  for (const p of parts) scene.add(new THREE.Mesh(p.g, mat));
  const views = [
    { box: [LIV.x0, LIV.x1, LIV.y1, LIV.y0], pos: [0, 0, 10], up: [0, 1, 0], y: LIV.right, h: LIV.y1 - LIV.y0 },
    { box: [-LIV.x1, -LIV.x0, LIV.y1, LIV.y0], pos: [0, 0, -10], up: [0, 1, 0], y: LIV.left, h: LIV.y1 - LIV.y0 },
    { box: [LIV.x0, LIV.x1, -LIV.z0, -LIV.z1], pos: [0, 10, 0], up: [0, 0, -1], y: LIV.top, h: LIV.z1 - LIV.z0 },
  ];
  R.clear(); R.setScissorTest(true); R.autoClear = false;
  for (const v of views) {
    const cam = new THREE.OrthographicCamera(...v.box, 0.1, 30);
    cam.position.set(...v.pos); cam.up.set(...v.up); cam.lookAt(0, 0, 0);
    const h = Math.round(v.h * LIV.sc);
    R.setViewport(LIV.ox, S - v.y - h, W, h); R.setScissor(LIV.ox, S - v.y - h, W, h);
    R.render(scene, cam);
  }
  const mask = document.createElement("canvas"); mask.width = mask.height = S;
  const mx = mask.getContext("2d", { willReadFrequently: true }); mx.drawImage(R.domElement, 0, 0);
  R.dispose(); R.forceContextLoss(); mat.dispose();
  const src = mx.getImageData(0, 0, S, S).data;
  const out = document.createElement("canvas"); out.width = out.height = S;
  const ox = out.getContext("2d"), img = ox.createImageData(S, S), d = img.data;
  const inside = (x, y) => x >= 0 && y >= 0 && x < S && y < S && src[(y * S + x) * 4 + 3] > 127;
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {   // a 2 px line just inside every edge of the body
    if (!inside(x, y)) continue;
    let edge = false;
    for (let k = 1; k <= 2 && !edge; k++) edge = !inside(x - k, y) || !inside(x + k, y) || !inside(x, y - k) || !inside(x, y + k);
    if (edge) { const i = (y * S + x) * 4; d[i] = 24; d[i + 1] = 28; d[i + 2] = 34; d[i + 3] = 255; }
  }
  ox.putImageData(img, 0, 0);
  ox.fillStyle = "rgba(24,28,34,0.75)"; ox.font = "600 17px system-ui, -apple-system, Segoe UI, sans-serif"; ox.textBaseline = "alphabetic";
  ox.fillText("RIGHT SIDE   nose →", LIV.ox, LIV.right - 12);
  ox.fillText("LEFT SIDE   ← nose", LIV.ox, LIV.left - 12);
  ox.fillText("TOP   nose →   (the car's left side is at the top)", LIV.ox, LIV.top - 14);
  ox.font = "500 12px system-ui, -apple-system, Segoe UI, sans-serif";
  ox.fillText("PITWALL livery · paint inside the outlines · transparent = your team colour · 1024 × 1024 PNG, up to 256 KB", LIV.ox, S - 6);
  return out;
}

// ------------------------------------------------------------------ the preview in the livery window
/** A small turntable of your car. Returns { setTexture(tex|null), setColor(hex), dispose() }. */
export async function mountPreview(host, color) {
  const parts = await carModel();
  const R = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  R.setPixelRatio(Math.min(2, devicePixelRatio || 1));
  R.toneMapping = THREE.ACESFilmicToneMapping; R.toneMappingExposure = 1.05;
  host.append(R.domElement);
  const scene = new THREE.Scene();
  const pm = new THREE.PMREMGenerator(R), env = pm.fromScene(new RoomEnvironment(), 0.04).texture; pm.dispose();
  scene.environment = env;
  const sun = new THREE.DirectionalLight(0xffffff, 1.6); sun.position.set(4, 8, 5); scene.add(sun);
  const cam = new THREE.PerspectiveCamera(28, 2, 0.1, 100);
  const car = new THREE.Group(); scene.add(car);
  const paint = { color: new THREE.Color(color || "#c8ccd2"), metalness: 0.08, roughness: 0.42, clearcoat: 1, clearcoatRoughness: 0.06, envMapIntensity: 0.9 };
  let tex = null;
  const bodyMat = () => (tex ? liveryMaterial(paint, tex) : new THREE.MeshPhysicalMaterial(paint));
  const bodies = [];
  for (const p of parts) {
    let m;
    if (isBody(p)) m = bodyMat();
    else if (p.name.includes("PNEU")) m = new THREE.MeshStandardMaterial({ color: 0x141414, roughness: 0.85 });
    else if (p.name.includes("JANTES")) m = new THREE.MeshStandardMaterial({ color: 0x24262b, metalness: 0.85, roughness: 0.3 });
    else { m = p.mat.clone(); if (p.name.includes("CARBONE")) { m.roughness = 0.35; m.metalness = 0.3; } }
    const mesh = new THREE.Mesh(p.g, m); car.add(mesh);
    if (isBody(p)) bodies.push(mesh);
  }
  const shadow = new THREE.Mesh(new THREE.CircleGeometry(1, 48), new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.22, depthWrite: false }));
  shadow.rotation.x = -Math.PI / 2; shadow.scale.set(3.1, 1.35, 1); shadow.position.set(-0.1, 0.002, 0); car.add(shadow);
  const repaint = () => { for (const b of bodies) { b.material.dispose(); b.material = bodyMat(); } };

  let yaw = 0.7, pitch = 0.32, auto = true, drag = null, raf = 0, alive = true;
  const el = R.domElement;
  el.style.cssText = "width:100%;height:100%;display:block;touch-action:none;cursor:grab";
  el.addEventListener("pointerdown", (e) => { drag = { x: e.clientX, y: e.clientY, yaw, pitch }; auto = false; el.setPointerCapture(e.pointerId); el.style.cursor = "grabbing"; });
  el.addEventListener("pointermove", (e) => { if (!drag) return; yaw = drag.yaw - (e.clientX - drag.x) * 0.01; pitch = Math.max(0.02, Math.min(1.45, drag.pitch + (e.clientY - drag.y) * 0.008)); });
  el.addEventListener("pointerup", () => { drag = null; el.style.cursor = "grab"; });
  const size = () => {
    const w = host.clientWidth || 560, h = host.clientHeight || 260;
    R.setSize(w, h, false); cam.aspect = w / h; cam.updateProjectionMatrix();
  };
  const ro = new ResizeObserver(size); ro.observe(host); size();
  let last = performance.now();
  const frame = (now) => {
    if (!alive) return;
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    if (auto) yaw += dt * 0.35;
    const dist = Math.max(7.6, 3.7 / (Math.tan(THREE.MathUtils.degToRad(cam.fov / 2)) * cam.aspect));   // narrow screens: back off so the whole car fits
    cam.position.set(Math.cos(yaw) * Math.cos(pitch) * dist, 0.35 + Math.sin(pitch) * dist, Math.sin(yaw) * Math.cos(pitch) * dist);
    cam.lookAt(-0.1, 0.45, 0);
    R.render(scene, cam);
    raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
  return {
    setTexture(t) { tex = t; repaint(); },
    setColor(c) { paint.color = new THREE.Color(c); repaint(); },
    dispose() { alive = false; cancelAnimationFrame(raf); ro.disconnect(); for (const b of bodies) b.material.dispose(); env.dispose(); R.dispose(); el.remove(); },
  };
}
