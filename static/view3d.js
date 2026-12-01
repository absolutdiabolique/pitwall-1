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
// value noise / fbm for breaking up tiling on big surfaces (all on the GPU)
const GLSL_NOISE = `
float h21(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vn(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x), mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y); }
float fbm(vec2 p){ float a = 0.5, s = 0.0; for (int i = 0; i < 4; i++) { s += a * vn(p); p = p * 2.03 + 17.1; a *= 0.5; } return s; }`;
// give a material a world-space position varying (vWP) and noise functions; frag(src) is spliced after map sampling
function worldShader(mat, frag, { instanced = false } = {}) {
  mat.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader.replace("#include <common>", "#include <common>\nvarying vec3 vWP;")
      .replace("#include <fog_vertex>", "#include <fog_vertex>\n" + (instanced
        ? "vWP = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;"
        : "vWP = (modelMatrix * vec4(transformed, 1.0)).xyz;"));
    sh.fragmentShader = sh.fragmentShader.replace("#include <common>", "#include <common>\nvarying vec3 vWP;" + GLSL_NOISE)
      .replace("#include <map_fragment>", "#include <map_fragment>\n" + frag);
  };
  return mat;
}
// layered ground surfaces: pull each layer towards the camera so they never z-fight when zoomed out
const layer = (m, k) => Object.assign(m, { polygonOffset: true, polygonOffsetFactor: -k, polygonOffsetUnits: -4 * k });

// ---------------------------------------------------------- build the world
function build() {
  v3.built = true;
  renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: "high-performance" });
  renderer.setPixelRatio(MOBILE ? Math.min(1.25, window.devicePixelRatio || 1) : Math.min(2, Math.max(1, window.devicePixelRatio || 1)));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.66;
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(60, 1, 0.1, 9000);

  // sky + sun (late afternoon), image-based lighting from the same sky
  sky = new Sky(); sky.scale.setScalar(8000);
  const sun = new THREE.Vector3().setFromSphericalCoords(1, THREE.MathUtils.degToRad(73), THREE.MathUtils.degToRad(228));
  Object.assign(sky.material.uniforms, {});
  sky.material.uniforms.turbidity.value = 6.5; sky.material.uniforms.rayleigh.value = 2.4;
  sky.material.uniforms.mieCoefficient.value = 0.0045; sky.material.uniforms.mieDirectionalG.value = 0.86;
  sky.material.uniforms.sunPosition.value.copy(sun);
  scene.add(sky);
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene(); const sky2 = new Sky(); sky2.scale.setScalar(100); sky2.material.uniforms.sunPosition.value.copy(sun);
  for (const k of ["turbidity", "rayleigh", "mieCoefficient", "mieDirectionalG"]) sky2.material.uniforms[k].value = sky.material.uniforms[k].value;
  envScene.add(sky2);
  scene.environment = pmrem.fromScene(envScene, 0, 0.1, 1000).texture;
  scene.add(new THREE.HemisphereLight(0xa9c6ff, 0x3a4628, 0.6));
  sunLight = new THREE.DirectionalLight(0xffcf9a, 6.4);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(MOBILE ? 1024 : 2048, MOBILE ? 1024 : 2048);
  Object.assign(sunLight.shadow.camera, { left: -45, right: 45, top: 45, bottom: -45, near: 1, far: 900 });
  sunLight.shadow.bias = -0.0004; sunLight.shadow.normalBias = 0.03;
  sunLight.userData.dir = sun.clone();
  scene.add(sunLight, sunLight.target);

  const cl = T.centerline, n = cl.length, L = T.length, hw = T.half_width, kerb = T.kerb, W = T.wall;
  let minx = 1e9, maxx = -1e9, miny = 1e9, maxy = -1e9;
  for (const [x, y] of cl) { minx = Math.min(minx, x); maxx = Math.max(maxx, x); miny = Math.min(miny, y); maxy = Math.max(maxy, y); }
  const cx = (minx + maxx) / 2, cy = (miny + maxy) / 2, span = Math.max(maxx - minx, maxy - miny);
  v3.center = { cx, cy, span, minx, maxx, miny, maxy };
  // aerial perspective: the far scenery melts into the horizon haze
  scene.fog = new THREE.FogExp2(0xc3d2e0, Math.sqrt(1.1) / (span * 1.9));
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

  // ground: one huge grass plane; the shader breaks up tiling (macro colour, dry patches, mowing stripes up close)
  const grassTex = canvasTex(512, 512, (x, w, h) => {
    x.fillStyle = "#56813a"; x.fillRect(0, 0, w, h);
    for (let i = 0; i < 60000; i++) {
      const g = 60 + Math.random() * 90;
      x.fillStyle = `rgba(${g * 0.5 | 0},${g | 0},${g * 0.28 | 0},${0.18 + Math.random() * 0.2})`;
      x.fillRect(Math.random() * w, Math.random() * h, 1, 1 + Math.random() * 3);
    }
  });
  const grassMat = worldShader(std({ map: grassTex, roughness: 0.97 }), `
    vec2 wp = vWP.xz;
    vec3 g = mix(texture2D(map, wp * 0.11).rgb, texture2D(map, wp * 0.017).rgb, 0.45) / max(sampledDiffuseColor.rgb, vec3(0.001));
    float dcam = length(vWP - cameraPosition);
    float stripe = step(0.5, fract((wp.x * 0.8 + wp.y * 0.6) / 16.0));
    g *= mix(0.74, 1.16, fbm(wp * 0.0045)) * mix(0.9, 1.08, fbm(wp * 0.035 + 7.0));
    g = mix(g, g * vec3(1.18, 1.05, 0.7), 0.6 * smoothstep(0.52, 0.78, fbm(wp * 0.0021 + 3.0)));
    g *= mix(1.0, mix(0.975, 1.025, stripe), 1.0 - smoothstep(60.0, 260.0, dcam));
    diffuseColor.rgb *= g;`);
  const ground = new THREE.Mesh(new THREE.CircleGeometry(span * 5, 96), grassMat);
  ground.rotation.x = -Math.PI / 2; ground.position.set(cx, -0.03, -cy); ground.receiveShadow = true;
  scene.add(ground);

  // asphalt with the telemetry-baked rubber line and brake marks
  const AS = 1024, hgt = new Float32Array(AS * AS);
  const aspTex = canvasTex(AS, AS, (x, w, h) => {
    x.fillStyle = "#45484d"; x.fillRect(0, 0, w, h);
    for (let i = 0; i < 260000; i++) {   // stone aggregate
      const px = Math.random() * w | 0, py = Math.random() * h | 0, r = Math.random() < 0.9 ? 1 : 2, v = Math.random();
      const c = v < 0.5 ? 30 + v * 40 : 80 + v * 70;
      x.fillStyle = `rgb(${c | 0},${c | 0},${(c + 4) | 0})`; x.fillRect(px, py, r, r);
      for (let a = 0; a < r; a++) for (let b = 0; b < r; b++) hgt[((py + b) % h) * w + ((px + a) % w)] = v;
    }
  });
  const aspNrm = (() => {   // normal map from the same aggregate heights
    const c = document.createElement("canvas"); c.width = c.height = AS;
    const x = c.getContext("2d"), img = x.createImageData(AS, AS), d = img.data;
    for (let y = 0; y < AS; y++) for (let i = 0; i < AS; i++) {
      const dx = hgt[y * AS + (i + 1) % AS] - hgt[y * AS + (i + AS - 1) % AS], dy = hgt[((y + 1) % AS) * AS + i] - hgt[((y + AS - 1) % AS) * AS + i];
      const nx = -dx * 1.6, ny = -dy * 1.6, nz = 1, l = Math.hypot(nx, ny, nz), o = (y * AS + i) * 4;
      d[o] = (nx / l * 0.5 + 0.5) * 255; d[o + 1] = (ny / l * 0.5 + 0.5) * 255; d[o + 2] = (nz / l * 0.5 + 0.5) * 255; d[o + 3] = 255;
    }
    x.putImageData(img, 0, 0);
    const t = new THREE.CanvasTexture(c); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 8; return t;
  })();
  const rubTex = new THREE.TextureLoader().load("assets/rubber.png");
  rubTex.colorSpace = THREE.NoColorSpace; rubTex.anisotropy = 8; rubTex.wrapS = THREE.RepeatWrapping;
  const aspMat = layer(std({ map: aspTex, normalMap: aspNrm, normalScale: new THREE.Vector2(0.45, 0.45), roughness: 0.88, metalness: 0 }), 2);
  aspMat.onBeforeCompile = (sh) => {
    sh.uniforms.rubber = { value: rubTex };
    sh.vertexShader = sh.vertexShader.replace("#include <common>", "#include <common>\nattribute vec2 uvR; varying vec2 vUvR;")
      .replace("#include <uv_vertex>", "#include <uv_vertex>\nvUvR = uvR;");
    sh.vertexShader = sh.vertexShader.replace("#include <fog_vertex>", "#include <fog_vertex>\nvWPa = (modelMatrix * vec4(transformed, 1.0)).xyz;")
      .replace("#include <common>", "#include <common>\nvarying vec3 vWPa;");
    sh.fragmentShader = sh.fragmentShader.replace("#include <common>", "#include <common>\nuniform sampler2D rubber; varying vec2 vUvR; varying vec3 vWPa;" + GLSL_NOISE)
      .replace("#include <map_fragment>", "#include <map_fragment>\nvec3 rb = texture2D(rubber, vUvR).rgb;\ndiffuseColor.rgb *= 1.0 - 0.38 * rb.r - 0.32 * rb.g;\n" +
        "float pa = fbm(vWPa.xz * 0.02); diffuseColor.rgb *= mix(0.86, 1.1, pa) * mix(0.95, 1.03, fbm(vWPa.xz * 0.25));")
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
    const tarm = layer(std({ map: aspTex, color: 0xc8c8c8, roughness: 0.95 }), 1);
    const grav = layer(worldShader(std({ map: canvasTex(256, 256, (x, w, h) => noise(x, w, h, "#9c8c70", 1, 40000, 0.45, 2)), roughness: 1 }),
      "diffuseColor.rgb *= mix(0.8, 1.08, fbm(vWP.xz * 0.15));"), 1);
    grav.map.repeat.set(1, 1);
    for (const sd of [1, -1]) {
      scene.add(Object.assign(new THREE.Mesh(strip(cl, T.s, L, sd * (hw + kerb), sd * (hw + kerb + 2.2), 0.012, 0.012, { su: 1 / 9, sv: 1 / 9 }), tarm), { receiveShadow: true }));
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
      map: canvasTex(64, 64, (x, w, h) => {   // fine chain-link diamonds
        x.clearRect(0, 0, w, h); x.strokeStyle = "rgba(160,166,174,0.9)"; x.lineWidth = 2.2;
        x.beginPath(); x.moveTo(0, h / 2); x.lineTo(w / 2, 0); x.lineTo(w, h / 2); x.lineTo(w / 2, h); x.closePath(); x.stroke();
      }), transparent: false, alphaTest: 0.3, alphaToCoverage: true, side: THREE.DoubleSide, metalness: 0.7, roughness: 0.45,
    });
    fence.map.repeat.set(1, 1);
    const posts = [];
    for (const w of [T.wall_left, T.wall_right]) {
      const b = new THREE.Mesh(wallGeo(w, 0, 1.05, 1 / 8.4), board); b.castShadow = true; b.receiveShadow = true; scene.add(b);
      scene.add(new THREE.Mesh(wallGeo(w, 1.05, 1.15, 1), cap));
      const f = new THREE.Mesh(wallGeo(w, 1.15, 4.2, 1 / 0.35), fence);
      f.geometry.attributes.uv.array.forEach((v, i, arr) => { if (i % 4 === 3) arr[i] = 3.05 / 0.35; });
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
      // garages: one pit building, every part instanced (a handful of draw calls for all boxes)
      const parts = {
        mark: [new THREE.PlaneGeometry(6.5, 3.2).rotateX(-Math.PI / 2), layer(std({ color: 0x6f747d, roughness: 0.8 }), 3)],
        shell: [new THREE.BoxGeometry(9.8, 6.4, 13).translate(0, 3.2, -0.5), std({ color: 0x2b3038, roughness: 0.6, metalness: 0.2 })],
        roof: [new THREE.BoxGeometry(9.8, 0.4, 3.2).translate(0, 6.2, 7.2), std({ color: 0xd9dde3, roughness: 0.45, metalness: 0.5 })],
        inside: [new THREE.PlaneGeometry(8.2, 4.8).translate(0, 2.4, 6.02), std({ color: 0x0b0c0f, roughness: 0.9 })],
        floor: [new THREE.PlaneGeometry(8.2, 5).rotateX(-Math.PI / 2).translate(0, 0.03, 3.6), std({ color: 0xc9ccd1, roughness: 0.35 })],
        light: [new THREE.BoxGeometry(7.6, 0.12, 0.25).translate(0, 4.55, 5.8), std({ color: 0x222222, emissive: 0xfff3dc, emissiveIntensity: 3.2 })],
        band: [new THREE.BoxGeometry(9.82, 0.9, 0.1).translate(0, 5.35, 6.0), std({ color: 0xffffff, roughness: 0.4 })],
      };
      const im = {};
      for (const [k, [g, mat]] of Object.entries(parts)) {
        im[k] = new THREE.InstancedMesh(g, mat, bx.length);
        im[k].castShadow = k === "shell" || k === "roof"; im[k].receiveShadow = true;
      }
      const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), one = new THREE.Vector3(1, 1, 1), up = new THREE.Vector3(0, 1, 0), ps = new THREE.Vector3(), col = new THREE.Color();
      const teamCols = ["#ff2d3f", "#00c2ff", "#ffd60a", "#2bd96b", "#a259ff", "#ff8a3d", "#f2f2f2"];
      bx.forEach((b, i) => {
        const k = nearestIdx(pp, b.x, b.y), q1 = pp[Math.min(m - 1, k + 1)], r1 = pp[Math.max(0, k - 1)];
        const hd = Math.atan2(q1[1] - r1[1], q1[0] - r1[0]);
        q.setFromAxisAngle(up, hd);
        im.mark.setMatrixAt(i, m4.compose(ps.set(b.x, 0.025, -b.y), q, one));
        const gp = offset(pp, k, -15.5);
        m4.compose(ps.set(gp[0], 0, -gp[1]), q.setFromAxisAngle(up, hd + Math.PI), one);   // open side faces the lane
        for (const key of ["shell", "roof", "inside", "floor", "light", "band"]) im[key].setMatrixAt(i, m4);
        im.band.setColorAt(i, col.set(teamCols[i % teamCols.length]));
      });
      for (const v of Object.values(im)) { v.computeBoundingSphere(); scene.add(v); }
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
  // trees: lumpy instanced canopies (broadleaf + conifer), split into spatial chunks so the camera AND the
  // shadow map only draw the chunks they can see
  {
    const lump = (r, ox, oy, oz) => {
      const g = new THREE.IcosahedronGeometry(r, 1), p = g.attributes.position;
      for (let i = 0; i < p.count; i++) {
        const k = 1 + (Math.sin(p.getX(i) * 7.1 + p.getZ(i) * 3.3) * 0.5 + Math.sin(p.getY(i) * 5.7) * 0.5) * 0.12;
        p.setXYZ(i, p.getX(i) * k + ox, p.getY(i) * k * 0.9 + oy, p.getZ(i) * k + oz);
      }
      g.deleteAttribute("uv"); g.computeVertexNormals(); return g;
    };
    const broad = mergeGeos([lump(0.55, 0, 0.55, 0), lump(0.42, 0.32, 0.4, 0.14), lump(0.4, -0.27, 0.5, -0.2)]);
    const cones = [];
    for (let k = 0; k < 3; k++) { const c = new THREE.ConeGeometry(0.42 - k * 0.1, 0.62, 9); c.translate(0, 0.32 + k * 0.32, 0); c.deleteAttribute("uv"); cones.push(c); }
    const conifer = mergeGeos(cones);
    const leafMat = worldShader(std({ color: 0xffffff, roughness: 0.92 }), `
      float lv = fbm(vWP.xz * 0.9 + vWP.y * 1.3);
      diffuseColor.rgb *= mix(0.55, 1.2, lv) * mix(0.7, 1.12, smoothstep(0.0, 16.0, vWP.y));`, { instanced: true });
    const trunkG = new THREE.CylinderGeometry(0.12, 0.2, 1, 6); trunkG.translate(0, 0.5, 0);
    const trunkMat = std({ color: 0x3e3024, roughness: 1 });
    const N = MOBILE ? 2500 : 8000, pts = [];
    let tries = 0;
    while (pts.length < N && tries++ < N * 10) {   // woods: big clumps, thicker away from the circuit
      const a = rnd() * Math.PI * 2, r = Math.sqrt(rnd()) * span * 1.45;
      const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
      if (!clearOf(x, y, W + 14 + rnd() * 10)) continue;
      pts.push([x, y]);
      const k = rnd() < 0.35 ? 18 + rnd() * 30 : rnd() * 5, rad = 14 + k * 1.6;
      for (let c = 0; c < k && pts.length < N; c++) {
        const qa = rnd() * Math.PI * 2, qr = Math.sqrt(rnd()) * rad, qx = x + Math.cos(qa) * qr, qy = y + Math.sin(qa) * qr;
        if (clearOf(qx, qy, W + 14)) pts.push([qx, qy]);
      }
    }
    const CH = span / 4, chunks = new Map();
    for (const p of pts) { const k = Math.floor(p[0] / CH) + "," + Math.floor(p[1] / CH); (chunks.get(k) || chunks.set(k, []).get(k)).push(p); }
    const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), ps = new THREE.Vector3(), col = new THREE.Color(), up = new THREE.Vector3(0, 1, 0);
    for (const list of chunks.values()) {
      const kinds = [[], []];
      for (const p of list) kinds[rnd() < 0.3 ? 1 : 0].push(p);
      kinds.forEach((arr, kind) => {
        if (!arr.length) return;
        const can = new THREE.InstancedMesh(kind ? conifer : broad, leafMat, arr.length), tr = new THREE.InstancedMesh(trunkG, trunkMat, arr.length);
        arr.forEach(([x, y], i) => {
          const s = kind ? 7 + rnd() * 8 : 6 + rnd() * 7, trunkH = kind ? s * 0.25 : s * (0.35 + rnd() * 0.2);
          q.setFromAxisAngle(up, rnd() * Math.PI * 2);
          m4.compose(ps.set(x, trunkH * 0.85, -y), q, sc.set(s * (kind ? 0.75 : 1), s * (kind ? 1.6 : 0.9), s * (kind ? 0.75 : 1))); can.setMatrixAt(i, m4);
          m4.compose(ps.set(x, 0, -y), q, sc.set(s * 0.1, trunkH + s * 0.2, s * 0.1)); tr.setMatrixAt(i, m4);
          if (kind) col.setHSL(0.37 + rnd() * 0.05, 0.35 + rnd() * 0.15, 0.08 + rnd() * 0.04);
          else col.setHSL(0.21 + rnd() * 0.08, 0.4 + rnd() * 0.18, 0.11 + rnd() * 0.07);
          can.setColorAt(i, col);
        });
        can.computeBoundingSphere(); tr.computeBoundingSphere();
        can.castShadow = tr.castShadow = true; can.receiveShadow = true;
        scene.add(can, tr);
      });
    }
  }
  // horizon: two rings of distant tree-line silhouettes and hills, softened by the haze
  {
    const sil = (seedOff, hills) => canvasTex(2048, 256, (x, w, h) => {
      x.clearRect(0, 0, w, h);
      const base = (u) => h * (hills ? 0.55 - 0.28 * (Math.sin(u * 0.004 + seedOff) * 0.5 + Math.sin(u * 0.011 + seedOff * 2) * 0.3 + 0.4) : 0.62);
      x.fillStyle = "#fff";
      x.beginPath(); x.moveTo(0, h);
      for (let u = 0; u <= w; u += 4) x.lineTo(u, base(u)); x.lineTo(w, h); x.fill();
      for (let i = 0; i < 900; i++) {   // tree crowns along the ridge
        const u = Math.random() * w, r = 6 + Math.random() * 16;
        x.beginPath(); x.arc(u, base(u) - r * 0.3 + Math.random() * 6, r, 0, Math.PI * 2); x.fill();
      }
    }, true);
    [[span * 1.55, 46, 0x233a22, 1.3, false], [span * 2.4, 150, 0x37503a, 4.2, true]].forEach(([R, H, color, sd, hills]) => {
      const t = sil(sd, hills); t.repeat.set(10, 1); t.wrapT = THREE.ClampToEdgeWrapping;
      const m = new THREE.MeshBasicMaterial({ color, alphaMap: t, alphaTest: 0.5, side: THREE.DoubleSide, fog: true });
      const ring = new THREE.Mesh(new THREE.CylinderGeometry(R, R, H, 128, 1, true), m);
      ring.position.set(cx, H / 2 - 2, -cy); scene.add(ring);
    });
  }
  // TV camera positions: every ~250 m outside the wall
  for (let i = 0; i < n; i += 55) {
    const sd = T.curvature[i] > 0 ? -1 : 1, p = offset(cl, i, sd * (W + 7));
    tvCams.push(new THREE.Vector3(p[0], 6 + (i % 3) * 3, -p[1]));
  }

  // post: MSAA render target + gentle bloom for lights
  const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: Math.min(4, renderer.capabilities.maxSamples || 4) });
  composer = new EffectComposer(renderer, rt);
  composer.addPass(new RenderPass(scene, camera));
  v3.bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.35, 0.4, 2.6); composer.addPass(v3.bloom);
  composer.addPass(new OutputPass());
  composer.addPass(new ShaderPass({   // gentle vignette + grade, broadcast look
    uniforms: { tDiffuse: { value: null } },
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader: `uniform sampler2D tDiffuse; varying vec2 vUv;
      void main(){
        vec4 c = texture2D(tDiffuse, vUv);
        float l = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));
        c.rgb = mix(vec3(l), c.rgb, 1.12);                                   // a touch more colour
        c.rgb = mix(c.rgb * vec3(0.96, 1.0, 1.05), c.rgb * vec3(1.04, 1.0, 0.95), smoothstep(0.2, 0.8, l));   // cool shadows, warm highlights
        c.rgb = c.rgb * c.rgb * (3.0 - 2.0 * c.rgb) * 0.35 + c.rgb * 0.65;   // gentle S-curve
        vec2 d = vUv - 0.5; c.rgb *= mix(0.8, 1.0, smoothstep(0.85, 0.3, length(d * vec2(1.0, 0.8))));
        gl_FragColor = c; }`,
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
    const p = g.attributes.position.array, nn = g.attributes.normal.array, u = g.attributes.uv ? g.attributes.uv.array : new Float32Array(p.length / 3 * 2);
    const ix = g.index ? g.index.array : [...Array(p.length / 3).keys()];
    for (let i = 0; i < p.length; i++) pos.push(p[i]);
    for (let i = 0; i < nn.length; i++) nor.push(nn[i]);
    for (let i = 0; i < u.length; i++) uv.push(u[i]);
    for (const i of ix) idx.push(i + base); base += p.length / 3;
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
    return new THREE.MeshPhysicalMaterial({ color: new THREE.Color(color), metalness: 0.08, roughness: 0.42, clearcoat: 1, clearcoatRoughness: 0.06, envMapIntensity: 0.8 });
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
// far-away car: ~500 triangles in two draw calls (livery + carbon), shared geometry
let loGeo = null;
function lowPolyCar() {
  if (loGeo) return loGeo;
  const box = (w, h, d, x, y, z) => { const g = new THREE.BoxGeometry(w, h, d); g.translate(x, y, z); g.deleteAttribute("uv"); return g; };
  const wheel = (x, z, r, w) => { const g = new THREE.CylinderGeometry(r, r, w, 14); g.rotateX(Math.PI / 2); g.translate(x, r, z); g.deleteAttribute("uv"); return g; };
  const taper = (g, k) => { const p = g.attributes.position; for (let i = 0; i < p.count; i++) if (p.getX(i) > 0) { p.setY(i, p.getY(i) * k); p.setZ(i, p.getZ(i) * k); } g.computeVertexNormals(); return g; };
  const nose = taper(new THREE.BoxGeometry(1.9, 0.26, 0.46), 0.55); nose.translate(2.05, 0.32, 0); nose.deleteAttribute("uv");
  const cover = taper(new THREE.BoxGeometry(1.7, 0.5, 0.62), 0.6); cover.rotateZ(Math.PI); cover.translate(-1.35, 0.62, 0); cover.deleteAttribute("uv");
  const livery = [nose, box(1.5, 0.48, 0.82, 0.45, 0.45, 0), box(1.7, 0.4, 1.42, -0.55, 0.4, 0), cover, box(0.3, 0.32, 0.34, -0.1, 0.92, 0),
    box(0.42, 0.05, 1.0, -2.55, 0.98, 0)];
  const carbon = [box(4.9, 0.07, 1.4, -0.2, 0.1, 0), box(0.55, 0.05, 1.95, 2.75, 0.12, 0), box(0.6, 0.5, 0.03, -2.55, 0.8, 0.5), box(0.6, 0.5, 0.03, -2.55, 0.8, -0.5),
    box(0.7, 0.05, 0.05, 0.15, 0.95, 0), wheel(1.55, 0.85, 0.37, 0.36), wheel(1.55, -0.85, 0.37, 0.36), wheel(-2.05, 0.82, 0.37, 0.42), wheel(-2.05, -0.82, 0.37, 0.42)];
  loGeo = { livery: mergeGeos(livery), carbon: mergeGeos(carbon), mat: std({ color: 0x15171b, roughness: 0.55, metalness: 0.2 }) };
  return loGeo;
}
function buildCarMeshes(m, color) {
  m.g.remove(...m.g.children.filter((c) => c !== m.label && c !== m.shadow));
  m.wheels = []; m.parts = {};
  m.hi = new THREE.Group(); m.g.add(m.hi);
  const lo = lowPolyCar();
  m.lo = new THREE.Group(); m.g.add(m.lo); m.lo.visible = false;
  for (const [g, mat] of [[lo.livery, new THREE.MeshPhysicalMaterial({ color: new THREE.Color(color), metalness: 0.35, roughness: 0.35, clearcoat: 1, clearcoatRoughness: 0.1 })], [lo.carbon, lo.mat]]) {
    const mesh = new THREE.Mesh(g, mat); mesh.castShadow = true; m.lo.add(mesh);
  }
  const body = new THREE.Group(); m.hi.add(body); m.body = body;
  const add = (to, k, extra) => { for (const { g, mat } of carProto[k] || []) { const mesh = new THREE.Mesh(g, partMat(mat, color)); mesh.castShadow = true; to.add(mesh); } };
  add(body, "body");
  for (const k of ["FL", "FR", "RL", "RR"]) {
    const f = k[0] === "F" ? PIV.F : PIV.R, side = k[1] === "L" ? -1 : 1;
    const steer = new THREE.Group(); steer.position.set(f[0], f[1], side * f[2]); m.hi.add(steer);
    add(steer, k + "_hub");
    const spin = new THREE.Group(); steer.add(spin); add(spin, k + "_spin");
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.27, 0.31, 28), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.5, emissive: 0xffffff, emissiveIntensity: 0.15 }));
    ring.position.z = side * 0.24; if (side < 0) ring.rotation.y = Math.PI; spin.add(ring);
    m.wheels.push({ steer, spin, ring, front: k[0] === "F" });
  }
  const bl = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.09, 0.16), new THREE.MeshStandardMaterial({ color: 0x300000, emissive: 0xff0a0a, emissiveIntensity: 0 }));
  bl.position.set(-2.62, 0.62, 0); body.add(bl); m.brake = bl;
  if (!m.shadow) contactShadow(m);
  m.dirty = false;
}
let blobTex = null;
function contactShadow(m) {   // soft dark footprint: grounds the car at every distance, costs one quad
  if (!blobTex) blobTex = canvasTex(128, 64, (x, w, h) => {
    const g = x.createRadialGradient(w / 2, h / 2, 2, w / 2, h / 2, w / 2);
    g.addColorStop(0, "rgba(0,0,0,0.9)"); g.addColorStop(0.55, "rgba(0,0,0,0.55)"); g.addColorStop(1, "rgba(0,0,0,0)");
    x.setTransform(1, 0, 0, 0.5, 0, h / 4); x.fillStyle = g; x.fillRect(0, 0, w, w);
  }, false);
  const s = new THREE.Mesh(new THREE.PlaneGeometry(6.4, 2.9), layer(new THREE.MeshBasicMaterial({ map: blobTex, transparent: true, depthWrite: false, opacity: 0.75 }), 6));
  s.rotation.x = -Math.PI / 2; s.position.set(-0.25, 0.035, 0); s.renderOrder = 1; m.g.add(s); m.shadow = s;
}
function simpleCar(m, color) {   // placeholder until the model streams in
  const g = new THREE.Mesh(new THREE.BoxGeometry(5.2, 0.7, 1.9), std({ color, roughness: 0.5 }));
  g.position.y = 0.4; g.castShadow = true; m.g.add(g);
  m.wheels = []; m.body = g; m.brake = null; if (!m.shadow) contactShadow(m);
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
    if (m.hi) {   // level of detail: full model only when the car is big on screen
      const k = camera.position.distanceTo(m.g.position) * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
      const far = m.lo.visible ? k > 32 : k > 38;
      m.hi.visible = !far; m.lo.visible = far;
    }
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
    case "chase": want = pos.clone().addScaledVector(fwd, -10.5).add(tmp.set(0, 3.0, 0)); target = pos.clone().addScaledVector(fwd, 7).add(tmp.set(0, 1.1, 0)); fov = 56 + Math.min(10, (c.v || 0) / 9); lerpK = 1 - Math.exp(-dt * (window.pwDrive && pwDrive.on ? 18 : 7)); break;
    case "cockpit": want = pos.clone().addScaledVector(fwd, -0.55).add(tmp.set(0, 0.98, 0)); target = want.clone().addScaledVector(fwd, 20).add(tmp.set(0, -0.6, 0)); fov = 74 + Math.min(8, (c.v || 0) / 12); break;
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
  if (Math.abs(camera.fov - fov) > 0.01) { camera.fov = shot === "tv" || shot === "chase" || shot === "cockpit" ? camera.fov + (fov - camera.fov) * Math.min(1, dt * 4) : fov; camera.updateProjectionMatrix(); }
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
// quality governor: scale render resolution with measured frame time (ignores throttled/background frames)
const gov = { ema: 16, at: 0, max: MOBILE ? 1.5 : Math.min(2, window.devicePixelRatio || 1), min: 0.6 };
function govern(dt, now) {
  if (dt <= 0 || dt > 0.1 || document.hidden) return;
  gov.ema += (dt * 1000 - gov.ema) * 0.05;
  if (now - gov.at < 1500) return;
  const pr = renderer.getPixelRatio();
  let next = pr;
  if (gov.ema > 21 && pr > gov.min) next = Math.max(gov.min, pr - 0.25);
  else if (gov.ema < 13 && pr < gov.max) next = Math.min(gov.max, pr + 0.25);
  if (next !== pr) { gov.at = now; renderer.setPixelRatio(next); onResize(); v3.bloom && (v3.bloom.enabled = next >= 1); }
  else if (now - gov.at > 1500) gov.at = now - 1000;
}
v3.gov = gov;
const dr = new WeakMap();
function loop(now) {
  requestAnimationFrame(loop);
  const rawDt = (now - lastT) / 1000, dt = Math.min(0.1, rawDt); lastT = now;
  if (!v3.on) return;
  if (v3.built) govern(rawDt, now);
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
