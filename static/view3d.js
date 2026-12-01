// ============================================================ PITWALL 3D (three.js, ES module)
// The main view. Reads app.js globals: T (track), interpCars, clock, selected, latest, opts, raceStart, fmt, esc, TYRE_COL.
// Sim (x, y) -> three (x, 0, -y), y up; sim heading h -> rotation.y = h. Car model forward = +x.
// Car: "F1 - 2022" by timo74 (Sketchfab, CC BY 4.0), decimated for the web by tools_web/export_car.py.
// Asphalt rubber + brake marks (assets/rubber.png) are baked from 30 h of recorded race telemetry.
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/addons/loaders/DRACOLoader.js";
import { Sky } from "three/addons/objects/Sky.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { SMAAPass } from "three/addons/postprocessing/SMAAPass.js";
import { ShaderPass } from "three/addons/postprocessing/ShaderPass.js";

const CAMS = [
  ["auto", "Director"], ["chase", "Chase"], ["tv", "TV"], ["heli", "Heli"],
  ["tcam", "T-cam"], ["cockpit", "Onboard"], ["wheel", "Wheel"], ["orbit", "Orbit"],
];
const TYRE_HEX = { soft: 0xff2a2a, medium: 0xffd21f, hard: 0xf4f4f4 };
const MOBILE = matchMedia("(max-width: 760px), (pointer: coarse)").matches;
const v3 = { on: false, cam: "auto", shot: "tv", built: false, cars: new Map(), orbit: { yaw: 0.8, pitch: 0.55, dist: 40 } };
window.v3 = v3;
v3.setCam = (k) => setCam(k); v3.set3d = (on) => set3d(on);
let renderer, composer, scene, camera, sky, sunLight, carProto = null, tvCams = [], gantryLights = [];
let smooth = null, lastT = performance.now();
const stage = document.getElementById("stage");

// ---------------------------------------------------------- DOM: canvas, HUD, camera bar, minimap
const canvas = Object.assign(document.createElement("canvas"), { id: "world3d", hidden: true });
const hud = Object.assign(document.createElement("div"), { id: "hud3d", hidden: true });
const bar = Object.assign(document.createElement("div"), { id: "cams3d", hidden: true });
const mini = Object.assign(document.createElement("canvas"), { id: "mini3d", hidden: true });
const credit = Object.assign(document.createElement("div"), { id: "credit3d", hidden: true });
credit.innerHTML = 'Car model: “F1 2022” by <a href="https://sketchfab.com/3d-models/f1-2022-freedownload-e3b0f2bfb00d42c98945385a5506141b" target="_blank" rel="noopener">timo74</a> · CC BY 4.0';
const tower = Object.assign(document.createElement("div"), { id: "tower3d", hidden: true });
const feed = Object.assign(document.createElement("div"), { id: "feed3d", hidden: true });
stage.append(canvas, hud, bar, mini, credit, tower, feed);
tower.addEventListener("click", (e) => {
  const row = e.target.closest("[data-id]"); if (!row) return;
  selected = +row.dataset.id; director.until = performance.now() + 20000;
  if (latest) { updateBoard(latest); updateSel(latest); }
});
bar.innerHTML = CAMS.map(([k, n]) => `<button data-cam="${k}">${n}</button>`).join("");
bar.addEventListener("click", (e) => { const b = e.target.closest("[data-cam]"); if (b) setCam(b.dataset.cam); });

const viewSeg = document.createElement("div");
viewSeg.className = "seg viewseg";
viewSeg.innerHTML = '<button data-view="3d" title="3D broadcast view (3)">3D</button><button data-view="2d" title="2D strategy map (2)">Map</button>';
const panelBtn = Object.assign(document.createElement("button"), { className: "panelbtn", title: "Show/hide the side panel (P)", textContent: "Panel" });
document.querySelector(".controls").prepend(panelBtn);
panelBtn.addEventListener("click", () => setPanel(!document.body.classList.contains("withpanel")));
function setPanel(on) {
  document.body.classList.toggle("withpanel", on); panelBtn.classList.toggle("on", on);
  try { localStorage.setItem("pw_panel", on ? "1" : "0"); } catch {}
  window.dispatchEvent(new Event("resize"));
}
document.querySelector(".controls").prepend(viewSeg);
viewSeg.addEventListener("click", (e) => { const b = e.target.closest("[data-view]"); if (b) set3d(b.dataset.view === "3d"); });
window.addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || !document.getElementById("modal").hidden) return;
  if (e.key === "3") set3d(true);
  if (e.key === "2") set3d(false);
  if (e.key === "p" || e.key === "P") setPanel(!document.body.classList.contains("withpanel"));
  if (v3.on && (e.key === "c" || e.key === "C")) { const i = CAMS.findIndex(([k]) => k === v3.cam); setCam(CAMS[(i + 1) % CAMS.length][0]); }
});

function set3d(on) {
  v3.on = on;
  document.body.classList.toggle("mode3d", on);
  viewSeg.querySelectorAll("[data-view]").forEach((b) => b.classList.toggle("on", (b.dataset.view === "3d") === on));
  canvas.hidden = bar.hidden = hud.hidden = mini.hidden = credit.hidden = tower.hidden = feed.hidden = !on;
  document.getElementById("world").style.visibility = on ? "hidden" : "";
  if (on && !v3.built && T) build();
  try { localStorage.setItem("pw_view", on ? "3d" : "2d"); } catch {}
  window.dispatchEvent(new Event("resize"));
}
function setCam(k) {
  v3.cam = k; smooth = null; director.until = 0;
  bar.querySelectorAll("[data-cam]").forEach((b) => b.classList.toggle("on", b.dataset.cam === k));
  try { localStorage.setItem("pw_cam", k); } catch {}
}

// orbit: drag rotates, wheel zooms
let drag = null;
canvas.addEventListener("pointerdown", (e) => { drag = { x: e.clientX, y: e.clientY, moved: 0 }; canvas.setPointerCapture(e.pointerId); });
canvas.addEventListener("pointermove", (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y; drag.x = e.clientX; drag.y = e.clientY; drag.moved += Math.abs(dx) + Math.abs(dy);
  if (drag.moved < 6) return;
  if (v3.cam !== "orbit") setCam("orbit");
  v3.orbit.yaw -= dx * 0.006; v3.orbit.pitch = Math.max(0.04, Math.min(1.5, v3.orbit.pitch + dy * 0.005));
});
canvas.addEventListener("pointerup", (e) => { if (drag && drag.moved < 6) pick(e); drag = null; });
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  if (v3.cam !== "orbit") setCam("orbit");
  v3.orbit.dist = Math.max(7, Math.min(3000, v3.orbit.dist * Math.exp(e.deltaY * 0.0012)));
}, { passive: false });

const ray = new THREE.Raycaster();
function pick(e) {   // click a car to follow it
  if (!camera) return;
  const r = canvas.getBoundingClientRect();
  ray.setFromCamera(new THREE.Vector2((e.clientX - r.left) / r.width * 2 - 1, -(e.clientY - r.top) / r.height * 2 + 1), camera);
  let best = null, bd = 1e9;
  for (const [id, m] of v3.cars) {
    const d = ray.ray.distanceToPoint(m.g.position.clone().setY(0.6));
    const range = m.g.position.distanceTo(camera.position);
    if (d < Math.max(2.5, range * 0.02) && range < bd) { bd = range; best = id; }
  }
  if (best != null) { selected = best; if (v3.cam === "auto") director.until = performance.now() + 15000; if (typeof updateSel === "function" && latest) { updateBoard(latest); updateSel(latest); } }
}

// ---------------------------------------------------------- textures (procedural, cached)
function canvasTex(w, h, draw, repeat = true) {
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  draw(c.getContext("2d"), w, h);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 8;
  return t;
}
let seed = 11;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
function noise(x, w, h, base, spread, n, a = 0.5, size = 1) {
  x.fillStyle = base; x.fillRect(0, 0, w, h);
  for (let i = 0; i < n; i++) {
    const v = (Math.random() - 0.5) * spread;
    x.fillStyle = `rgba(${v > 0 ? 255 : 0},${v > 0 ? 255 : 0},${v > 0 ? 255 : 0},${Math.abs(v) * a})`;
    x.fillRect(Math.random() * w, Math.random() * h, size, size);
  }
}

// ---------------------------------------------------------- geometry helpers
const P = (x, y, h = 0) => new THREE.Vector3(x, h, -y);
function offset(pts, i, d) {   // point i of a closed polyline pushed sideways by d (left = +)
  const n = pts.length, a = pts[(i - 1 + n) % n], b = pts[(i + 1) % n];
  const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
  return [pts[i][0] - dy / L * d, pts[i][1] + dx / L * d];
}
// strip along the centreline between lateral offsets d0..d1, with uv = (s * su, lat * sv) and optional rubber uv
function strip(cl, sArr, L, d0, d1, h0, h1, { su = 1, sv = 1, rub = false, mask = null } = {}) {
  const pos = [], uv = [], uvR = [], idx = [], n = cl.length;
  let k = 0;
  for (let i = 0; i <= n; i++) {
    const j = i % n, s = i === n ? L : sArr[j];
    const a = offset(cl, j, d0), b = offset(cl, j, d1);
    pos.push(a[0], h0, -a[1], b[0], h1, -b[1]);
    uv.push(s * su, d0 * sv, s * su, d1 * sv);
    if (rub) uvR.push(s / L, (d0 + 10) / 20, s / L, (d1 + 10) / 20);
    if (i < n && (!mask || mask[j])) { if (d0 > d1) idx.push(k, k + 1, k + 2, k + 1, k + 3, k + 2); else idx.push(k, k + 2, k + 1, k + 1, k + 2, k + 3); }
    k += 2;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  if (rub) g.setAttribute("uvR", new THREE.Float32BufferAttribute(uvR, 2));
  g.setIndex(idx); g.computeVertexNormals();
  return g;
}
function wallGeo(pts, h0, h1, uScale) {   // vertical band along a closed polyline, uv u = arc length
  const pos = [], uv = [], idx = [], n = pts.length;
  let s = 0;
  for (let i = 0; i <= n; i++) {
    const p = pts[i % n];
    if (i) s += Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[(i - 1) % n][1]);
    pos.push(p[0], h0, -p[1], p[0], h1, -p[1]);
    uv.push(s * uScale, 0, s * uScale, 1);
    if (i < n) { const a = 2 * i; idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx); g.computeVertexNormals();
  return g;
}
const std = (o) => new THREE.MeshStandardMaterial(o);
// layered ground surfaces: pull each layer towards the camera so they never z-fight when zoomed out
const layer = (m, k) => Object.assign(m, { polygonOffset: true, polygonOffsetFactor: -k, polygonOffsetUnits: -4 * k });

// ---------------------------------------------------------- build the world
function build() {
  v3.built = true;
  renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: "high-performance" });
  renderer.setPixelRatio(MOBILE ? Math.min(1.5, window.devicePixelRatio || 1) : Math.min(2, Math.max(1.5, window.devicePixelRatio || 1)));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.5;
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(60, 1, 0.1, 9000);

  // sky + sun (late afternoon), image-based lighting from the same sky
  sky = new Sky(); sky.scale.setScalar(8000);
  const sun = new THREE.Vector3().setFromSphericalCoords(1, THREE.MathUtils.degToRad(62), THREE.MathUtils.degToRad(215));
  Object.assign(sky.material.uniforms, {});
  sky.material.uniforms.turbidity.value = 4.5; sky.material.uniforms.rayleigh.value = 1.6;
  sky.material.uniforms.mieCoefficient.value = 0.004; sky.material.uniforms.mieDirectionalG.value = 0.82;
  sky.material.uniforms.sunPosition.value.copy(sun);
  scene.add(sky);
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene(); const sky2 = new Sky(); sky2.scale.setScalar(100); sky2.material.uniforms.sunPosition.value.copy(sun);
  for (const k of ["turbidity", "rayleigh", "mieCoefficient", "mieDirectionalG"]) sky2.material.uniforms[k].value = sky.material.uniforms[k].value;
  envScene.add(sky2);
  scene.environment = pmrem.fromScene(envScene, 0, 0.1, 1000).texture;
  scene.fog = new THREE.Fog(0xa9bfd6, 900, 5000);
  scene.add(new THREE.HemisphereLight(0xcfe3ff, 0x4a5a32, 0.6));
  sunLight = new THREE.DirectionalLight(0xfff0dc, 5.5);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(MOBILE ? 1024 : 4096, MOBILE ? 1024 : 4096);
  Object.assign(sunLight.shadow.camera, { left: -45, right: 45, top: 45, bottom: -45, near: 1, far: 900 });
  sunLight.shadow.bias = -0.0004; sunLight.shadow.normalBias = 0.03;
  sunLight.userData.dir = sun.clone();
  scene.add(sunLight, sunLight.target);

  const cl = T.centerline, n = cl.length, L = T.length, hw = T.half_width, kerb = T.kerb, W = T.wall;
  let minx = 1e9, maxx = -1e9, miny = 1e9, maxy = -1e9;
  for (const [x, y] of cl) { minx = Math.min(minx, x); maxx = Math.max(maxx, x); miny = Math.min(miny, y); maxy = Math.max(maxy, y); }
  const cx = (minx + maxx) / 2, cy = (miny + maxy) / 2, span = Math.max(maxx - minx, maxy - miny);
  v3.center = { cx, cy, span, minx, maxx, miny, maxy };
  // coarse lookup to keep scenery off the circuit
  const grid = new Map(), GS = 40;
  const addPt = (x, y) => { const k = Math.floor(x / GS) + "," + Math.floor(y / GS); (grid.get(k) || grid.set(k, []).get(k)).push([x, y]); };
  for (let i = 0; i < n; i += 2) addPt(cl[i][0], cl[i][1]);
  if (T.pit && T.pit.path) for (const p of T.pit.path) addPt(p[0], p[1]);
  const clearOf = (x, y, d) => {
    const gx = Math.floor(x / GS), gy = Math.floor(y / GS), r = Math.ceil(d / GS);
    for (let a = -r; a <= r; a++) for (let b = -r; b <= r; b++) for (const p of grid.get((gx + a) + "," + (gy + b)) || []) if (Math.hypot(p[0] - x, p[1] - y) < d) return false;
    return true;
  };

  // ground: mowed grass stripes
  const grassTex = canvasTex(512, 512, (x, w, h) => {
    for (let i = 0; i < 8; i++) { x.fillStyle = i % 2 ? "#4f7d37" : "#53823a"; x.fillRect(0, i * h / 8, w, h / 8); }
    for (let i = 0; i < 26000; i++) { const g = 70 + Math.random() * 70; x.fillStyle = `rgba(${g * 0.45},${g},${g * 0.3},0.22)`; x.fillRect(Math.random() * w, Math.random() * h, 1, 2); }
  });
  grassTex.repeat.set(span * 3 / 64, span * 3 / 64);
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(span * 3, span * 3), std({ map: grassTex, roughness: 1 }));
  ground.rotation.x = -Math.PI / 2; ground.position.set(cx, -0.03, -cy); ground.receiveShadow = true;
  scene.add(ground);
  const far = new THREE.Mesh(new THREE.CircleGeometry(span * 6, 48), std({ color: 0x55703c, roughness: 1 }));
  far.rotation.x = -Math.PI / 2; far.position.set(cx, -0.2, -cy); scene.add(far);

  // asphalt with the telemetry-baked rubber line and brake marks
  const aspTex = canvasTex(512, 512, (x, w, h) => noise(x, w, h, "#5b5e63", 1, 60000, 0.22, 1));
  const rubTex = new THREE.TextureLoader().load("assets/rubber.png");
  rubTex.colorSpace = THREE.NoColorSpace; rubTex.anisotropy = 8; rubTex.wrapS = THREE.RepeatWrapping;
  const aspMat = layer(std({ map: aspTex, roughness: 0.92, metalness: 0 }), 2);
  aspMat.onBeforeCompile = (sh) => {
    sh.uniforms.rubber = { value: rubTex };
    sh.vertexShader = sh.vertexShader.replace("#include <common>", "#include <common>\nattribute vec2 uvR; varying vec2 vUvR;")
      .replace("#include <uv_vertex>", "#include <uv_vertex>\nvUvR = uvR;");
    sh.fragmentShader = sh.fragmentShader.replace("#include <common>", "#include <common>\nuniform sampler2D rubber; varying vec2 vUvR;")
      .replace("#include <map_fragment>", "#include <map_fragment>\nvec3 rb = texture2D(rubber, vUvR).rgb;\ndiffuseColor.rgb *= 1.0 - 0.32 * rb.r - 0.3 * rb.g;")
      .replace("#include <roughnessmap_fragment>", "#include <roughnessmap_fragment>\nroughnessFactor *= 1.0 - 0.28 * rb.r;");
  };
  const asphalt = new THREE.Mesh(strip(cl, T.s, L, hw, -hw, 0.02, 0.02, { su: 1 / 9, sv: 1 / 9, rub: true }), aspMat);
  asphalt.receiveShadow = true; scene.add(asphalt);
  const white = layer(std({ color: 0xeeeeee, roughness: 0.6 }), 4);
  for (const sd of [1, -1]) scene.add(new THREE.Mesh(strip(cl, T.s, L, sd * (hw - 0.35), sd * (hw - 0.1), 0.026, 0.026), white));
  // start/finish + grid boxes
  {
    const p0 = cl[0], h0 = T.heading[0];
    const chk = canvasTex(64, 512, (x, w, h) => { for (let i = 0; i < 16; i++) for (let j = 0; j < 2; j++) { x.fillStyle = (i + j) % 2 ? "#111" : "#f2f2f2"; x.fillRect(j * 32, i * 32, 32, 32); } }, false);
    const line = new THREE.Mesh(new THREE.PlaneGeometry(1.0, hw * 2), layer(std({ map: chk, roughness: 0.7 }), 5));
    line.rotation.x = -Math.PI / 2; line.rotation.z = h0; line.position.set(p0[0], 0.03, -p0[1]); line.receiveShadow = true; scene.add(line);
  }

  // kerbs: red/white blocks on corners, slightly raised on the outside edge
  {
    const pos = [], col = [], red = new THREE.Color(0xd1202b), wht = new THREE.Color(0xf3f3f3);
    const on = new Uint8Array(n);
    for (let i = 0; i < n; i++) if (Math.abs(T.curvature[i]) > 0.0055) for (let k = -6; k <= 6; k++) on[(i + k + n) % n] = 1;
    for (const sd of [1, -1]) for (let i = 0; i < n; i++) {
      if (!on[i]) continue;
      const j = (i + 1) % n, c = Math.floor(T.s[i] / 1.6) % 2 ? red : wht;
      const a0 = offset(cl, i, sd * hw), a1 = offset(cl, i, sd * (hw + kerb)), b0 = offset(cl, j, sd * hw), b1 = offset(cl, j, sd * (hw + kerb));
      const v = [[a0, 0.03], [a1, 0.09], [b0, 0.03], [a1, 0.09], [b1, 0.09], [b0, 0.03]];
      if (sd < 0) v.reverse();
      for (const [p, h] of v) { pos.push(p[0], h, -p[1]); col.push(c.r, c.g, c.b); }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
    g.computeVertexNormals();
    const m = new THREE.Mesh(g, layer(std({ vertexColors: true, roughness: 0.55 }), 3)); m.receiveShadow = true; scene.add(m);
  }
  // run-off: gravel on the outside of corners, a strip of tarmac everywhere so the track reads cleanly
  {
    const tarm = layer(std({ color: 0x6d7076, roughness: 0.95 }), 1);
    const grav = layer(std({ map: canvasTex(256, 256, (x, w, h) => noise(x, w, h, "#b9a98c", 1, 30000, 0.35, 2)), roughness: 1 }), 1);
    grav.map.repeat.set(1, 1);
    for (const sd of [1, -1]) {
      scene.add(Object.assign(new THREE.Mesh(strip(cl, T.s, L, sd * (hw + kerb), sd * (hw + kerb + 2.2), 0.012, 0.012), tarm), { receiveShadow: true }));
      const mask = new Uint8Array(n);
      for (let i = 0; i < n; i++) if (T.curvature[i] * sd < -0.004) for (let k = -10; k <= 30; k++) mask[(i + k + n) % n] = 1;
      const gg = strip(cl, T.s, L, sd * (hw + kerb + 2.2), sd * (W - 0.6), 0.008, 0.008, { su: 1 / 6, sv: 1 / 6, mask });
      scene.add(Object.assign(new THREE.Mesh(gg, grav), { receiveShadow: true }));
    }
  }
  // barriers with PITWALL boards + catch fence
  {
    const banner = new THREE.TextureLoader().load("assets/banner.png");
    banner.colorSpace = THREE.SRGBColorSpace; banner.wrapS = THREE.RepeatWrapping; banner.anisotropy = 8;
    const board = std({ map: banner, roughness: 0.6, side: THREE.DoubleSide });
    const cap = std({ color: 0xc9ccd2, roughness: 0.5, metalness: 0.4 });
    const fence = std({
      map: canvasTex(128, 128, (x, w, h) => {
        x.clearRect(0, 0, w, h); x.strokeStyle = "rgba(190,196,204,0.75)"; x.lineWidth = 3;
        x.beginPath(); x.moveTo(0, 0); x.lineTo(w, h); x.moveTo(w, 0); x.lineTo(0, h); x.stroke();
      }), transparent: false, alphaTest: 0.15, alphaToCoverage: true, side: THREE.DoubleSide, metalness: 0.6, roughness: 0.5,
    });
    fence.map.repeat.set(1, 1);
    const posts = [];
    for (const w of [T.wall_left, T.wall_right]) {
      const b = new THREE.Mesh(wallGeo(w, 0, 1.05, 1 / 8.4), board); b.castShadow = true; b.receiveShadow = true; scene.add(b);
      scene.add(new THREE.Mesh(wallGeo(w, 1.05, 1.15, 1), cap));
      const f = new THREE.Mesh(wallGeo(w, 1.15, 4.2, 1 / 1.2), fence);
      f.geometry.attributes.uv.array.forEach((v, i, arr) => { if (i % 4 === 3) arr[i] = 3.05 / 1.2; });
      scene.add(f);
      let acc = 0;
      for (let i = 1; i < w.length; i++) { acc += Math.hypot(w[i][0] - w[i - 1][0], w[i][1] - w[i - 1][1]); if (acc > 9) { acc = 0; posts.push(w[i]); } }
    }
    const pg = new THREE.CylinderGeometry(0.06, 0.06, 3.1, 5);
    const pm = new THREE.InstancedMesh(pg, cap, posts.length), mt = new THREE.Matrix4();
    posts.forEach((p, i) => pm.setMatrixAt(i, mt.makeTranslation(p[0], 2.65, -p[1])));
    scene.add(pm);
  }
  // pit lane + garages
  if (T.pit && T.pit.path) {
    const pp = T.pit.path, m = pp.length;
    const pl = pp.map((_, i) => offset(pp, i, 6)), pr = pp.map((_, i) => offset(pp, i, -10));
    const pos = [], idx = [];
    for (let i = 0; i < m; i++) pos.push(pl[i][0], 0.015, -pl[i][1], pr[i][0], 0.015, -pr[i][1]);
    for (let i = 0; i < m - 1; i++) { const a = 2 * i; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
    const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(idx); g.computeVertexNormals();
    scene.add(Object.assign(new THREE.Mesh(g, layer(std({ color: 0x55585e, roughness: 0.9 }), 1)), { receiveShadow: true }));
    const bx = T.pit.boxes;
    if (bx && bx.length) {
      const doorMat = std({ color: 0x1a1d24, roughness: 0.5, metalness: 0.3 });
      const wallMat = std({ color: 0xe3e6eb, roughness: 0.7 });
      for (const b of bx) {
        // box marking + a garage behind it, facing the lane
        const k = nearestIdx(pp, b.x, b.y), q = pp[Math.min(m - 1, k + 1)], r = pp[Math.max(0, k - 1)];
        const hd = Math.atan2(q[1] - r[1], q[0] - r[0]);
        const mark = new THREE.Mesh(new THREE.PlaneGeometry(6.5, 3.2), layer(std({ color: 0x8a8f99, roughness: 0.8 }), 3));
        mark.rotation.x = -Math.PI / 2; mark.rotation.z = hd; mark.position.set(b.x, 0.025, -b.y); scene.add(mark);
        const gp = offset(pp, k, -15.5);
        const gar = new THREE.Group(); gar.position.set(gp[0], 0, -gp[1]); gar.rotation.y = hd;
        const shell = new THREE.Mesh(new THREE.BoxGeometry(9.6, 6, 12), wallMat); shell.position.y = 3; shell.castShadow = shell.receiveShadow = true; gar.add(shell);
        const door = new THREE.Mesh(new THREE.PlaneGeometry(8, 4.6), doorMat); door.position.set(0, 2.3, 6.01); gar.add(door);
        scene.add(gar);
      }
    }
  }
  // start gantry with five race-start lights
  {
    const p0 = cl[0], h0 = T.heading[0];
    const g = new THREE.Group();
    const post = std({ color: 0x1d2027, roughness: 0.4, metalness: 0.6 });
    for (const s of [1, -1]) { const p = new THREE.Mesh(new THREE.BoxGeometry(0.7, 9, 0.7), post); p.position.set(0, 4.5, s * (hw + 3.5)); p.castShadow = true; g.add(p); }
    const beam = new THREE.Mesh(new THREE.BoxGeometry(1.2, 1.6, hw * 2 + 8), post); beam.position.y = 9; beam.castShadow = true; g.add(beam);
    const board = std({ map: new THREE.TextureLoader().load("assets/banner.png", (t) => { t.colorSpace = THREE.SRGBColorSpace; }), roughness: 0.5 });
    const sign = new THREE.Mesh(new THREE.PlaneGeometry(hw * 2 + 7, (hw * 2 + 7) / 8), board);
    sign.position.set(-0.61, 9, 0); sign.rotation.y = -Math.PI / 2; g.add(sign);
    for (let i = 0; i < 5; i++) {
      const m = std({ color: 0x220405, emissive: 0xff1010, emissiveIntensity: 0, roughness: 0.3 });
      const l = new THREE.Mesh(new THREE.CircleGeometry(0.32, 20), m);
      l.position.set(0.61, 9.25, (i - 2) * 1.05); l.rotation.y = Math.PI / 2; g.add(l);
      gantryLights.push(m);
    }
    g.position.set(p0[0], 0, -p0[1]); g.rotation.y = h0; scene.add(g);
  }
  // grandstands along straights, facing the track
  {
    const seat = std({ color: 0x3b4352, roughness: 0.8 });
    const crowdTex = canvasTex(512, 64, (x, w, h) => {
      x.fillStyle = "#2a2f39"; x.fillRect(0, 0, w, h);
      const cols = ["#e8e8e8", "#d23c3c", "#3c7bd2", "#f2c14e", "#2b2b2b", "#9a6b4f", "#5cc06d", "#ff8a3d"];
      for (let i = 0; i < 2600; i++) { x.fillStyle = cols[Math.floor(Math.random() * cols.length)]; x.fillRect(Math.random() * w, Math.random() * h, 2, 3); }
    });
    const crowd = std({ map: crowdTex, roughness: 0.9 });
    const roofM = std({ color: 0xdfe3e8, roughness: 0.5, metalness: 0.2 });
    let placed = 0;
    for (let i = 0; i < n && placed < 6; i += 7) {
      let straight = true;
      for (let k = -25; k <= 25; k++) if (Math.abs(T.curvature[(i + k + n) % n]) > 0.003) { straight = false; break; }
      if (!straight) continue;
      for (const sd of [1, -1]) {
        const p = offset(cl, i, sd * (W + 9));
        if (!clearOf(p[0], p[1], W + 6) || placed >= 6) continue;
        const g = new THREE.Group(), len = 70;
        for (let r = 0; r < 8; r++) {
          const step = new THREE.Mesh(new THREE.BoxGeometry(len, 1.0, 1.9), r % 2 ? seat : crowd);
          step.position.set(0, 0.5 + r * 1.0, r * 1.9); step.castShadow = step.receiveShadow = true; g.add(step);
        }
        const roof = new THREE.Mesh(new THREE.BoxGeometry(len + 2, 0.35, 18), roofM); roof.position.set(0, 12.5, 7); roof.castShadow = true; g.add(roof);
        for (const x of [-len / 2, 0, len / 2]) { const c = new THREE.Mesh(new THREE.BoxGeometry(0.5, 12.5, 0.5), roofM); c.position.set(x, 6.25, 15.5); g.add(c); }
        g.position.set(p[0], 0, -p[1]); g.rotation.y = T.heading[i] + (sd > 0 ? Math.PI : 0);
        scene.add(g); placed++;
        for (let k = -40; k <= 40; k += 4) { const q = offset(cl, (i + k + n) % n, sd * (W + 15)); addPt(q[0], q[1]); }
        i += 60;
      }
    }
  }
  // trees: instanced leaf cards (crossed planes) + trunks, kept off the circuit
  {
    const leaves = new THREE.TextureLoader().load("assets/leaves.png"); leaves.colorSpace = THREE.SRGBColorSpace;
    const leafMat = std({ map: leaves, alphaTest: 0.4, alphaToCoverage: true, side: THREE.DoubleSide, roughness: 0.9 });
    const cards = [];
    for (let k = 0; k < 3; k++) { const p = new THREE.PlaneGeometry(1, 1); p.rotateY(k * Math.PI / 3); cards.push(p); }
    const top = new THREE.PlaneGeometry(1, 1); top.rotateX(-Math.PI / 2); cards.push(top);
    const canopy = mergeGeos(cards);
    const trunkG = new THREE.CylinderGeometry(0.18, 0.3, 1, 6); trunkG.translate(0, 0.5, 0);
    const N = MOBILE ? 1200 : 3200, pts = [];
    let tries = 0;
    while (pts.length < N && tries++ < N * 12) {
      const a = rnd() * Math.PI * 2, r = Math.sqrt(rnd()) * span * 1.15;
      const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
      if (!clearOf(x, y, W + 10 + rnd() * 6)) continue;
      pts.push([x, y]);
      // clumps
      if (rnd() < 0.6) for (let c = 0; c < 4 && pts.length < N; c++) { const qx = x + (rnd() - 0.5) * 14, qy = y + (rnd() - 0.5) * 14; if (clearOf(qx, qy, W + 10)) pts.push([qx, qy]); }
    }
    const can = new THREE.InstancedMesh(canopy, leafMat, pts.length), tr = new THREE.InstancedMesh(trunkG, std({ color: 0x4a3a2c, roughness: 1 }), pts.length);
    const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), ps = new THREE.Vector3(), col = new THREE.Color();
    pts.forEach(([x, y], i) => {
      const s = 5 + rnd() * 6, hgt = s * (0.55 + rnd() * 0.25);
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), rnd() * Math.PI);
      m4.compose(ps.set(x, hgt + s * 0.35, -y), q, sc.set(s, s * 0.95, s)); can.setMatrixAt(i, m4);
      m4.compose(ps.set(x, 0, -y), q, sc.set(1, hgt + s * 0.2, 1)); tr.setMatrixAt(i, m4);
      col.setHSL(0.24 + rnd() * 0.08, 0.35 + rnd() * 0.2, 0.55 + rnd() * 0.25); can.setColorAt(i, col);
    });
    can.castShadow = true; tr.castShadow = true;
    scene.add(can, tr);
  }
  // TV camera positions: every ~250 m outside the wall
  for (let i = 0; i < n; i += 55) {
    const sd = T.curvature[i] > 0 ? -1 : 1, p = offset(cl, i, sd * (W + 7));
    tvCams.push(new THREE.Vector3(p[0], 6 + (i % 3) * 3, -p[1]));
  }

  // post: MSAA render target + gentle bloom for lights
  const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: Math.min(MOBILE ? 4 : 8, renderer.capabilities.maxSamples || 4) });
  composer = new EffectComposer(renderer, rt);
  composer.addPass(new RenderPass(scene, camera));
  composer.addPass(new UnrealBloomPass(new THREE.Vector2(1, 1), 0.4, 0.35, 3.0));
  composer.addPass(new OutputPass());
  composer.addPass(new ShaderPass({   // gentle vignette + grade, broadcast look
    uniforms: { tDiffuse: { value: null } },
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader: "uniform sampler2D tDiffuse; varying vec2 vUv; void main(){ vec4 c = texture2D(tDiffuse, vUv); vec2 d = vUv - 0.5; float v = smoothstep(0.85, 0.25, length(d * vec2(1.0, 0.8))); c.rgb *= mix(0.78, 1.0, v); c.rgb = mix(vec3(dot(c.rgb, vec3(0.299, 0.587, 0.114))), c.rgb, 1.06); gl_FragColor = c; }",
  }));
  composer.addPass(new SMAAPass(1, 1));
  v3.gfx = { renderer, scene, camera, composer };   // for debugging from the console
  drawMiniBase();
  onResize();
  loadCar();
}
function nearestIdx(pts, x, y) { let b = 0, bd = 1e18; for (let i = 0; i < pts.length; i++) { const d = (pts[i][0] - x) ** 2 + (pts[i][1] - y) ** 2; if (d < bd) { bd = d; b = i; } } return b; }
function mergeGeos(geos) {
  const pos = [], nor = [], uv = [], idx = []; let base = 0;
  for (const g of geos) {
    const p = g.attributes.position.array, nn = g.attributes.normal.array, u = g.attributes.uv.array, ix = g.index.array;
    pos.push(...p); nor.push(...nn); uv.push(...u); for (const i of ix) idx.push(i + base); base += p.length / 3;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute("normal", new THREE.Float32BufferAttribute(nor, 3)); g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2)); g.setIndex(idx);
  return g;
}

// ---------------------------------------------------------- the car
// pivots (Blender x fwd, y left, z up) -> three (x, z, -y)
const PIV = { F: [1.55, 0.3695, 0.8459], R: [-2.05, 0.3695, 0.8227] };
function loadCar() {
  const draco = new DRACOLoader().setDecoderPath("https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/libs/draco/gltf/");
  new GLTFLoader().setDRACOLoader(draco).load("assets/car.glb", (gltf) => {
    const parts = {};
    gltf.scene.traverse((o) => { if (o.isMesh || o.isGroup) { const k = o.name.replace(/\.\d+$/, ""); if (/^(body|[FR][LR]_(hub|spin))$/.test(k)) parts[k] = o; } });
    const geos = {};
    for (const [k, o] of Object.entries(parts)) {
      const meshes = []; o.updateWorldMatrix(true, true);
      o.traverse((m) => { if (m.isMesh) { const g = m.geometry.clone(); g.applyMatrix4(m.matrixWorld); meshes.push({ g, mat: m.material }); } });
      if (k !== "body") {
        const f = k[0] === "F" ? PIV.F : PIV.R, side = k[1] === "L" ? -1 : 1;
        for (const mm of meshes) mm.g.translate(-f[0], -f[1], -side * f[2]);
      }
      geos[k] = meshes;
    }
    carProto = geos;
    for (const [, m] of v3.cars) m.dirty = true;
  }, undefined, (e) => console.warn("car model failed to load", e));
}
const matCache = new Map();
function partMat(mat, color) {
  const name = (mat.name || "").toUpperCase();
  if (name.includes("CARROSSERIE")) {
    return new THREE.MeshPhysicalMaterial({ color: new THREE.Color(color), metalness: 0.35, roughness: 0.32, clearcoat: 1, clearcoatRoughness: 0.08 });
  }
  if (!matCache.has(mat.uuid)) {
    let m = mat.clone();
    if (name.includes("PNEU")) m = std({ color: 0x141414, roughness: 0.85 });
    else if (name.includes("JANTES")) m = std({ color: 0x24262b, metalness: 0.85, roughness: 0.3 });
    else if (name.includes("CARBONE")) { m.roughness = 0.35; m.metalness = 0.3; }
    matCache.set(mat.uuid, m);
  }
  return matCache.get(mat.uuid);
}
function buildCarMeshes(m, color) {
  m.g.remove(...m.g.children.filter((c) => c !== m.label));
  m.wheels = []; m.parts = {};
  const body = new THREE.Group(); m.g.add(body); m.body = body;
  const add = (to, k, extra) => { for (const { g, mat } of carProto[k] || []) { const mesh = new THREE.Mesh(g, partMat(mat, color)); mesh.castShadow = true; to.add(mesh); } };
  add(body, "body");
  for (const k of ["FL", "FR", "RL", "RR"]) {
    const f = k[0] === "F" ? PIV.F : PIV.R, side = k[1] === "L" ? -1 : 1;
    const steer = new THREE.Group(); steer.position.set(f[0], f[1], side * f[2]); m.g.add(steer);
    add(steer, k + "_hub");
    const spin = new THREE.Group(); steer.add(spin); add(spin, k + "_spin");
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.27, 0.31, 28), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.5, emissive: 0xffffff, emissiveIntensity: 0.15 }));
    ring.position.z = side * 0.24; if (side < 0) ring.rotation.y = Math.PI; spin.add(ring);
    m.wheels.push({ steer, spin, ring, front: k[0] === "F" });
  }
  const bl = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.09, 0.16), new THREE.MeshStandardMaterial({ color: 0x300000, emissive: 0xff0a0a, emissiveIntensity: 0 }));
  bl.position.set(-2.62, 0.62, 0); body.add(bl); m.brake = bl;
  m.dirty = false;
}
function simpleCar(m, color) {   // placeholder until the model streams in
  const g = new THREE.Mesh(new THREE.BoxGeometry(5.2, 0.7, 1.9), std({ color, roughness: 0.5 }));
  g.position.y = 0.4; g.castShadow = true; m.g.add(g);
  m.wheels = []; m.body = g; m.brake = null;
}
function newCar(c) {
  const g = new THREE.Group();
  const lc = document.createElement("canvas"); lc.width = 320; lc.height = 72;
  const tex = new THREE.CanvasTexture(lc); tex.colorSpace = THREE.SRGBColorSpace;
  const label = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true, sizeAttenuation: false }));
  label.scale.set(0.11, 0.0248, 1); label.position.set(0, 2.4, 0); label.renderOrder = 10; label.center.set(0.5, 0);
  g.add(label);
  const m = { g, label, lc, spin: 0, tag: "", color: c.color || "#888", dirty: true };
  scene.add(g);
  return m;
}
function syncCars(cars, dt) {
  const seen = new Set();
  for (const c of cars) {
    seen.add(c.id);
    let m = v3.cars.get(c.id);
    if (!m) { m = newCar(c); v3.cars.set(c.id, m); }
    if (m.dirty) { if (carProto) buildCarMeshes(m, m.color); else if (!m.body) simpleCar(m, m.color); }
    m.g.position.set(c.x, 0, -c.y);
    m.g.rotation.y = c.h;
    const v = c.v || 0;
    m.spin += v / 0.37 * dt;
    for (const w of m.wheels) {
      w.spin.rotation.z = -m.spin;
      if (w.front) w.steer.rotation.y = (c.str || 0) * 0.45;
      w.ring.material.color.setHex(TYRE_HEX[c.tyre] || 0xffffff);
    }
    // body pitch under braking/throttle, roll with lateral load
    const pitchT = (c.brk || 0) * 0.012 - (c.thr || 0) * 0.004, rollT = -(c.str || 0) * Math.min(1, (v / 70) ** 2) * 0.018;
    m.pitch = (m.pitch || 0) + (pitchT - (m.pitch || 0)) * Math.min(1, dt * 6);
    m.roll = (m.roll || 0) + (rollT - (m.roll || 0)) * Math.min(1, dt * 6);
    if (m.body) { m.body.rotation.z = -m.pitch; m.body.rotation.x = m.roll; }
    if (m.brake) m.brake.material.emissiveIntensity = (c.brk || 0) > 0.1 ? 14 : 0;
    const isSel = c.id === selected;
    const tag = `${c.pos ?? ""}|${c.name}|${isSel}`;
    if (tag !== m.tag) { m.tag = tag; drawTag(m, c, isSel); }
    m.label.visible = opts.labels && !(isSel && ["cockpit", "tcam", "wheel"].includes(curShot()));
  }
  for (const [id, m] of v3.cars) if (!seen.has(id)) { scene.remove(m.g); v3.cars.delete(id); }
}
function drawTag(m, c, isSel) {
  const x = m.lc.getContext("2d"), w = m.lc.width, h = m.lc.height;
  x.clearRect(0, 0, w, h);
  x.font = "700 34px 'Titillium Web', -apple-system, sans-serif";
  const name = (c.human ? (c.owner || "") + " · LIVE" : multi() ? c.name : (c.owner || c.name) || "").toUpperCase(), pos = String(c.pos ?? "–");
  const tw = x.measureText(name).width, bw = Math.min(w - 4, tw + 92);
  const x0 = (w - bw) / 2;
  x.fillStyle = isSel ? "rgba(255,255,255,0.95)" : "rgba(12,14,19,0.82)";
  x.beginPath(); x.roundRect(x0, 6, bw, 56, 8); x.fill();
  x.fillStyle = c.color || "#888"; x.fillRect(x0 + 50, 14, 5, 40);
  x.textBaseline = "middle"; x.textAlign = "center";
  x.fillStyle = isSel ? "#111" : "#fff"; x.fillText(pos, x0 + 26, 36);
  x.textAlign = "left"; x.fillText(name, x0 + 66, 36);
  m.label.material.map.needsUpdate = true;
}

// ---------------------------------------------------------- director: picks battles and cuts between shots
const multi = () => ((latest && latest.cars_per_player) || 1) > 1;
const director = { until: 0, shot: "tv", car: null };
function curShot() { return v3.cam === "auto" ? director.shot : v3.cam; }
function runDirector(cars, now) {
  if (v3.cam !== "auto" || now < director.until || !cars.length || (window.pwDrive && window.pwDrive.on)) return;
  const ranked = cars.filter((c) => c.pos != null && c.st === "track").sort((a, b) => a.pos - b.pos);
  let pick = ranked[0] || cars[0];
  // closest fight on track (by straight-line distance between consecutive cars)
  let bestGap = 1e9;
  for (let i = 1; i < ranked.length; i++) {
    const d = Math.hypot(ranked[i].x - ranked[i - 1].x, ranked[i].y - ranked[i - 1].y);
    if (d < bestGap && d < 40) { bestGap = d; pick = ranked[i]; }
  }
  if (Math.random() < 0.25 && ranked.length) pick = ranked[Math.floor(Math.random() * ranked.length)];
  const shots = bestGap < 40 ? ["tv", "chase", "heli", "tv", "wheel"] : ["tv", "chase", "tcam", "heli", "cockpit", "tv"];
  let s = shots[Math.floor(Math.random() * shots.length)];
  if (s === director.shot && Math.random() < 0.7) s = shots[(shots.indexOf(s) + 1) % shots.length];
  director.shot = s; director.until = now + (s === "tv" ? 9000 : 6500) + Math.random() * 3000;
  if (pick) selected = pick.id;
  smooth = null;
}

// ---------------------------------------------------------- cameras
const tmp = new THREE.Vector3();
function place(c, dt) {
  const fwd = c ? new THREE.Vector3(Math.cos(c.h), 0, -Math.sin(c.h)) : null, side = c ? new THREE.Vector3(Math.sin(c.h), 0, Math.cos(c.h)) : null;
  const pos = c ? P(c.x, c.y) : null;
  let fov = 60, want, target, lerpK = 1;
  const shot = c ? curShot() : "orbit";
  switch (shot) {
    case "chase": want = pos.clone().addScaledVector(fwd, -10.5).add(tmp.set(0, 3.0, 0)); target = pos.clone().addScaledVector(fwd, 7).add(tmp.set(0, 1.1, 0)); fov = 58; lerpK = 1 - Math.exp(-dt * (window.pwDrive && pwDrive.on ? 18 : 7)); break;
    case "cockpit": want = pos.clone().addScaledVector(fwd, -0.55).add(tmp.set(0, 0.98, 0)); target = want.clone().addScaledVector(fwd, 20).add(tmp.set(0, -0.6, 0)); fov = 78; break;
    case "tcam": want = pos.clone().addScaledVector(fwd, -1.05).add(tmp.set(0, 1.32, 0)); target = want.clone().addScaledVector(fwd, 20).add(tmp.set(0, -1.1, 0)); fov = 64; break;
    case "wheel": want = pos.clone().addScaledVector(fwd, -0.9).addScaledVector(side, 1.05).add(tmp.set(0, 0.42, 0)); target = want.clone().addScaledVector(fwd, 20).add(tmp.set(0, 0.1, 0)); fov = 70; break;
    case "heli": want = pos.clone().addScaledVector(fwd, -45).addScaledVector(side, 18).add(tmp.set(0, 42, 0)); target = pos.clone().addScaledVector(fwd, 12); fov = 42; lerpK = 1 - Math.exp(-dt * 2.2); break;
    case "tv": {
      let best = tvCams[0], bd = 1e9;
      for (const p of tvCams) { const d = p.distanceTo(pos); if (d < bd) { bd = d; best = p; } }
      want = best.clone(); target = pos.clone().add(tmp.set(0, 0.7, 0));
      fov = Math.max(4, Math.min(50, 2 * Math.atan(7.5 / Math.max(1, bd)) * 180 / Math.PI));
      break;
    }
    default: {
      const o = v3.orbit, ctr = pos || new THREE.Vector3(v3.center.cx, 0, -v3.center.cy), d = pos ? o.dist : Math.max(o.dist, v3.center.span * 0.8);
      want = new THREE.Vector3(ctr.x + d * Math.cos(o.pitch) * Math.cos(o.yaw), d * Math.sin(o.pitch), ctr.z + d * Math.cos(o.pitch) * Math.sin(o.yaw));
      target = ctr.clone().add(tmp.set(0, 0.6, 0)); fov = 50;
    }
  }
  if (!smooth || lerpK >= 1) smooth = { p: want.clone(), t: target.clone() };
  else { smooth.p.lerp(want, lerpK); smooth.t.lerp(target, Math.min(1, lerpK * 1.6)); }
  camera.position.copy(smooth.p); camera.lookAt(smooth.t);
  // subtle camera shake on onboard shots at speed
  if (c && (shot === "cockpit" || shot === "tcam" || shot === "wheel")) {
    const k = Math.min(1, (c.v || 0) / 90) * 0.0018, t = performance.now() / 1000;
    camera.rotation.x += Math.sin(t * 37) * k; camera.rotation.z += Math.sin(t * 23 + 1) * k;
  }
  // depth precision: near plane scales with how far away we're looking (onboard shots keep it tight)
  const near = ["cockpit", "tcam", "wheel"].includes(shot) ? 0.1 : Math.min(25, Math.max(0.1, camera.position.distanceTo(smooth.t) * 0.03));
  if (Math.abs(camera.near - near) / near > 0.15) { camera.near = near; camera.updateProjectionMatrix(); }
  if (Math.abs(camera.fov - fov) > 0.01) { camera.fov = shot === "tv" ? camera.fov + (fov - camera.fov) * Math.min(1, dt * 4) : fov; camera.updateProjectionMatrix(); }
  sky.position.copy(camera.position);
  // shadow box follows what we're looking at
  const f = smooth.t, sd = sunLight.userData.dir, dist = camera.position.distanceTo(f);
  const ext = Math.min(160, Math.max(35, dist * 0.6));
  const sc = sunLight.shadow.camera;
  if (Math.abs(sc.right - ext) > 1) { sc.left = -ext; sc.right = ext; sc.top = ext; sc.bottom = -ext; sc.updateProjectionMatrix(); }
  sunLight.target.position.copy(f); sunLight.position.copy(f).addScaledVector(sd, 400);
}

// ---------------------------------------------------------- HUD + minimap
function updateHud(c) {
  if (!c) { hud.innerHTML = ""; return; }
  const kmh = Math.round((c.v || 0) * 3.6), gear = kmh < 5 ? "N" : Math.min(8, 1 + Math.floor(kmh / 44));
  const wear = Math.round((1 - (c.wear || 0)) * 100), ty = (c.tyre || "medium")[0].toUpperCase();
  const st = c.st && c.st !== "track" ? `<span class="h-flag">${c.st === "pit" || c.st === "boxed" ? "PIT" : esc(c.st.toUpperCase())}</span>` : c.drs ? '<span class="h-flag drs">DRS</span>' : "";
  hud.innerHTML = `<div class="h-id"><span class="h-pos">${c.pos ?? "–"}</span><i style="background:${c.color}"></i><b>${esc((c.human ? c.owner + " · LIVE" : multi() ? c.name : c.owner || c.name).toUpperCase())}</b>${st}</div>
    <div class="h-main">
      <div class="h-speed"><b>${kmh}</b><small>KM/H</small></div>
      <div class="h-gear">${gear}</div>
      <div class="h-ped"><span><i style="height:${Math.round((c.thr || 0) * 100)}%"></i></span><span class="b"><i style="height:${Math.round((c.brk || 0) * 100)}%"></i></span></div>
      <div class="h-lap"><small>LAP ${c.laps ?? 0}</small><b>${c.lt != null ? fmt(c.lt) : "—"}</b></div>
      <div class="h-tyre" style="--tc:${TYRE_COL[c.tyre] || "#fff"}"><b>${ty}</b><small>${wear}%</small></div>
    </div>`;
}
let miniBase = null, miniT = null;
function drawMiniBase() {
  const S = 360, c = document.createElement("canvas"); c.width = c.height = S;
  const x = c.getContext("2d"), b = v3.center, pad = 24, k = (S - 2 * pad) / Math.max(b.maxx - b.minx, b.maxy - b.miny);
  const ox = pad + ((S - 2 * pad) - (b.maxx - b.minx) * k) / 2, oy = pad + ((S - 2 * pad) - (b.maxy - b.miny) * k) / 2;
  miniT = (px, py) => [ox + (px - b.minx) * k, S - (oy + (py - b.miny) * k)];
  x.lineJoin = "round"; x.lineCap = "round";
  const path = () => { x.beginPath(); T.centerline.forEach(([px, py], i) => { const [u, v] = miniT(px, py); i ? x.lineTo(u, v) : x.moveTo(u, v); }); x.closePath(); };
  path(); x.strokeStyle = "rgba(0,0,0,0.55)"; x.lineWidth = 14; x.stroke();
  path(); x.strokeStyle = "rgba(255,255,255,0.88)"; x.lineWidth = 6; x.stroke();
  const [sx, sy] = miniT(...T.centerline[0]); x.fillStyle = "#ff2d3f"; x.fillRect(sx - 2, sy - 7, 4, 14);
  miniBase = c;
}
function drawMini(cars) {
  if (!miniBase) return;
  const S = 360;
  if (mini.width !== S) { mini.width = S; mini.height = S; }
  const x = mini.getContext("2d");
  x.clearRect(0, 0, S, S); x.drawImage(miniBase, 0, 0);
  for (const c of cars) {
    const [u, v] = miniT(c.x, c.y), sel = c.id === selected;
    x.beginPath(); x.arc(u, v, sel ? 10 : 7, 0, Math.PI * 2);
    x.fillStyle = c.color || "#888"; x.fill();
    x.lineWidth = sel ? 4 : 2; x.strokeStyle = sel ? "#fff" : "rgba(0,0,0,0.7)"; x.stroke();
  }
}

// ---------------------------------------------------------- timing tower + race-control ticker
function shortName(c) {
  const o = (c.owner || c.name || "").toUpperCase();
  if (c.human) return `${o.slice(0, 3)}<em class="live">LIVE</em>`;
  return multi() ? `${o.slice(0, 3)}<em>${c.num ?? ""}</em>` : o.slice(0, 3);
}
function updateTower(cars) {
  if (!T) return;
  const L = T.length, inQ = typeof raceStart !== "undefined" && raceStart.phase === "quali";
  const rows = cars.filter((c) => c.pos != null).sort((a, b) => a.pos - b.pos);
  const prog = (c) => (c.laps || 0) * L + (c.s || 0);
  let html = `<div class="tw-h"><b>PIT<i>WALL</i></b><span>${inQ ? "QUALIFYING" : rows.length ? "LAP " + (rows[0].laps ?? 0) : ""}</span></div>`;
  rows.forEach((c, i) => {
    let gap = "";
    if (inQ) gap = c.best != null ? fmt(c.best) : "";
    else if (c.st && c.st !== "track") gap = '<span class="pit">PIT</span>';
    else if (i === 0) gap = "Leader";
    else {
      const d = prog(rows[i - 1]) - prog(c);
      gap = d > L ? `+${Math.floor(d / L)} LAP` : "+" + (d / Math.max(25, c.v || 25)).toFixed(1);
    }
    html += `<div class="tw-r${c.id === selected ? " sel" : ""}" data-id="${c.id}"><span class="p">${c.pos}</span><i style="background:${c.color}"></i><b>${shortName(c)}</b><span class="g">${gap}</span>${c.tyre ? `<span class="t" style="--tc:${TYRE_COL[c.tyre] || "#fff"}"></span>` : ""}</div>`;
  });
  if (multi()) {
    const pts = new Map();
    for (const c of rows) { if (c.human) continue; const t = pts.get(c.owner) || { o: c.owner, col: c.color, p: 0 }; t.p += rows.length - c.pos + 1; pts.set(c.owner, t); }
    const tl = [...pts.values()].sort((a, b) => b.p - a.p);
    html += `<div class="tw-h sub"><span>TEAMS</span></div>` + tl.map((t, i) => `<div class="tw-r team"><span class="p">${i + 1}</span><i style="background:${t.col}"></i><b>${esc(t.o.toUpperCase().slice(0, 8))}</b><span class="g">${t.p} pts</span></div>`).join("");
  }
  tower.innerHTML = html;
}
const FEED_KINDS = new Set(["crash", "quali", "start", "grid", "reload", "info", "join", "tow", "reset"]);
function pushFeed(evs) {
  const now = Date.now();
  for (const e of evs || []) {
    const show = FEED_KINDS.has(e.kind) || (e.kind === "pit" && /pit stop/.test(e.text)) || (e.kind === "lap" && /fastest|best|record/i.test(e.text));
    if (!show) continue;
    const d = document.createElement("div"); d.className = "fe " + (e.kind || ""); d.textContent = e.text; d.dataset.t = now;
    feed.prepend(d);
  }
}
if (typeof addEvents === "function") {   // ride along with app.js's race-control list
  const orig = addEvents, seen = new Set();
  window.addEvents = (evs) => { orig(evs); if (!feedReady) { (evs || []).forEach((e) => seen.add(e.id)); return; } pushFeed((evs || []).filter((e) => !seen.has(e.id) && seen.add(e.id))); };
}
let feedReady = false; setTimeout(() => { feedReady = true; }, 3000);   // skip the backlog on page load
function updateFeed() {
  const now = Date.now();
  for (const d of [...feed.children]) if (now - +d.dataset.t > 9000) d.remove();
  while (feed.children.length > 4) feed.lastChild.remove();
}

// ---------------------------------------------------------- race-start lights on the gantry
function updateGantry() {
  if (!gantryLights.length || typeof raceStart === "undefined") return;
  const left = raceStart.at - (Date.now() / 1000 + raceStart.skew);
  const lit = raceStart.phase !== "quali" && left > 0 && left <= 5 ? Math.min(5, 6 - Math.ceil(left)) : 0;
  gantryLights.forEach((m, i) => { m.emissiveIntensity = i < lit ? 16 : 0; });
}

// ---------------------------------------------------------- loop
function onResize() {
  if (!renderer) return;
  const r = stage.getBoundingClientRect();
  renderer.setSize(r.width, r.height, false);
  composer.setSize(r.width, r.height);
  composer.setPixelRatio(renderer.getPixelRatio());
  camera.aspect = r.width / Math.max(1, r.height); camera.updateProjectionMatrix();
}
window.addEventListener("resize", onResize);

let hudAt = 0, miniAt = 0, towerAt = 0;
const dr = new WeakMap();
function loop(now) {
  requestAnimationFrame(loop);
  const dt = Math.min(0.1, (now - lastT) / 1000); lastT = now;
  if (!v3.on) return;
  if (!v3.built) { if (T) build(); else return; }
  const r = stage.getBoundingClientRect();
  if (Math.abs(canvas.width - Math.round(r.width * renderer.getPixelRatio())) > 1) onResize();
  const simNow = now / 1000 * clock.rate + clock.offset;
  const cars = interpCars(simNow - NET_DELAY * Math.max(clock.rate, 0.0001));
  // your own hand-driven car: no smoothing delay; dead-reckon from the newest snapshot to now
  if (window.pwDrive && pwDrive.on && snaps.length) {
    const nb = snaps[snaps.length - 1], mine = nb.cars.find((c) => c.id === pwDrive.id), i = cars.findIndex((c) => c.id === pwDrive.id);
    if (mine && i >= 0) {
      const ahead = Math.max(0, Math.min(0.35, simNow - nb.t + 0.03)), m = dr.get(mine) || { h: mine.h };
      const turn = (mine.str || 0) * Math.min(1, (mine.v || 0) / 30) * 0.9;   // rough yaw rate from steering
      const h = mine.h + turn * ahead;
      cars[i] = Object.assign({}, mine, { x: mine.x + Math.cos((mine.h + h) / 2) * mine.v * ahead, y: mine.y + Math.sin((mine.h + h) / 2) * mine.v * ahead, h });
      dr.set(mine, m);
    }
  }
  runDirector(cars, now);
  syncCars(cars, dt);
  const sel = cars.find((c) => c.id === selected);
  place(sel, dt);
  updateGantry();
  if (now - hudAt > 80) { hudAt = now; updateHud(sel); }
  if (now - miniAt > 60) { miniAt = now; drawMini(cars); }
  if (now - towerAt > 250) { towerAt = now; updateTower(cars); updateFeed(); }
  composer.render();
}
requestAnimationFrame(loop);

// default: 3D broadcast view with the director, unless the viewer chose the map
let savedView = null, savedCam = null;
try { savedView = localStorage.getItem("pw_view"); savedCam = localStorage.getItem("pw_cam"); } catch {}
let savedPanel = null; try { savedPanel = localStorage.getItem("pw_panel"); } catch {}
setPanel(savedPanel === "1");
setCam(CAMS.some(([k]) => k === savedCam) ? savedCam : "auto");
set3d(savedView !== "2d");
