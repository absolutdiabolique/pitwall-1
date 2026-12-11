// ============================================================ PITWALL 3D (three.js, ES module)
// The main view. Reads app state from ../store.js (S.track, S.latest, S.selected, S.clock, S.race, S.opts) and reports
// what the director sees through emit("director"/"flash"); the overlays themselves live in js/ui/broadcast.js.
// Sim (x, y) -> three (x, 0, -y), y up; sim heading h -> rotation.y = h. Car model forward = +x.
// Car: "F1 NOVA", an original fully rigged car by a friend of the project (wheels, Ackermann steering, DRS, the internals);
// baked into LODs by tools_web/export_nova.py, rigged in js/three/nova.js.
// Asphalt rubber + brake marks (assets/rubber.png) are baked from 30 h of recorded race telemetry.
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/addons/loaders/DRACOLoader.js";
import { clone as skClone } from "three/addons/utils/SkeletonUtils.js";
import { Sky } from "three/addons/objects/Sky.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { SMAAPass } from "three/addons/postprocessing/SMAAPass.js";
import { ShaderPass } from "three/addons/postprocessing/ShaderPass.js";
import { GTAOPass } from "three/addons/postprocessing/GTAOPass.js";
import { S, interpCars, select, emit, on } from "../store.js";
import { liveryTexture } from "./livery.js";
import { loadNova, novaReady, novaLodArrived, buildNova, novaLod, poseNova, setXray, NOVA, PAINT } from "./nova.js";
import { prefs as gfx, onGraphics, preset as gfxPreset } from "../graphics.js";

const CAMS = [
  ["auto", "Director"], ["chase", "Chase"], ["tv", "TV"], ["heli", "Heli"],
  ["tcam", "T-cam"], ["cockpit", "Onboard"], ["wheel", "Wheel"], ["orbit", "Orbit"],
];
const TYRE_HEX = { soft: 0xff2a2a, medium: 0xffd21f, hard: 0xf4f4f4 };
const MOBILE = matchMedia("(max-width: 760px), (pointer: coarse)").matches;
// Photo: the photoreal look (js/three/photoreal.js) - PBR ground built from procedural blade / aggregate textures
// (grass blades around the camera, packed-aggregate asphalt, gravel), leaf-card trees with light transmission, a sky
// environment with ground bounce, AgX tone mapping with a restrained grade, and metallic-lacquer paint. Picked with the
// graphics panel's top quality preset, or forced with ?photo=1 / ?photo=0. Heavier than the other presets;
// photoreal.js isn't even fetched without it. Extra dials: ?grass=0 (no blade grass), ?grassd= (blade density, 1),
// ?trees= (tree density, 1), ?mb=1 (camera motion blur, off by default), ?mblur= (its shutter in ms, 3).
const PQ = new URLSearchParams(location.search);
const PHOTO = PQ.has("photo") ? PQ.get("photo") === "1" : gfx.preset === "photo";
const PH = PHOTO ? await import("./photoreal.js") : null;
const pnum = (k, d) => { const v = parseFloat(PQ.get(k)); return Number.isFinite(v) ? v : d; };
const v3 = { on: false, cam: "auto", shot: "tv", built: false, cars: new Map(), orbit: { yaw: 0.8, pitch: 0.55, dist: 40 } };
window.v3 = v3;
v3.setCam = (k) => setCam(k); v3.set3d = (on) => set3d(on);
let renderer, composer, scene, camera, sky, sunLight, carProto = null, tvCams = [], gantryLights = [];
let smooth = null, lastT = performance.now();
const TIME = { value: 0 };          // shared shader clock (flags, clouds)
let clouds = null, fx = null, sunDirV = null;
const stage = document.getElementById("stage");

// ---------------------------------------------------------- DOM: the canvas only (overlays are js/ui/broadcast.js)
let T = S.track;
on("track", (g) => { if (v3.built && g && T && g !== T) location.reload(); T = g; });   // TODO(3D stream): rebuild the scene in place for a new track
const canvas = Object.assign(document.createElement("canvas"), { id: "world3d", hidden: true });
stage.append(canvas);

function set3d(on) {
  v3.on = on;
  canvas.hidden = !on;
  if (on && !v3.built && T) build();
  window.dispatchEvent(new Event("resize"));
}
// the director always runs the cameras; dragging/scrolling takes a manual orbit for a few seconds
const FIXED = ["chase", "tv", "heli", "cockpit", "tcam", "wheel"];
function setCam(k) {
  k = k === "orbit" || FIXED.includes(k) ? k : "auto";
  if (k === "orbit" && v3.cam !== "orbit") smooth = null;
  if (k === "orbit") director.manual = performance.now() + 12000;
  if (k !== v3.cam) { director.until = 0; smooth = null; }
  if (FIXED.includes(k)) director.shot = k;
  v3.cam = k;
  emit("cam", k);
}

// orbit: drag rotates, wheel zooms
let drag = null;
canvas.addEventListener("pointerdown", (e) => { drag = { x: e.clientX, y: e.clientY, moved: 0 }; canvas.setPointerCapture(e.pointerId); });
canvas.addEventListener("pointermove", (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y; drag.x = e.clientX; drag.y = e.clientY; drag.moved += Math.abs(dx) + Math.abs(dy);
  if (drag.moved < 6) return;
  setCam("orbit");
  v3.orbit.yaw -= dx * 0.006; v3.orbit.pitch = Math.max(0.04, Math.min(1.5, v3.orbit.pitch + dy * 0.005));
});
canvas.addEventListener("pointerup", (e) => { if (drag && drag.moved < 6) pick(e); drag = null; });
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  setCam("orbit");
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
  if (best != null) { select(best, "user"); director.until = 0; }   // locks the camera on it (see runDirector)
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
  renderer.toneMapping = PHOTO ? THREE.AgXToneMapping : THREE.ACESFilmicToneMapping;   // AgX keeps saturated highlights from clipping to cartoon colours
  renderer.toneMappingExposure = PHOTO ? 0.72 : 0.66;
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(60, 1, 0.1, 9000);
  v3.camera = camera;   // the sound's listener (js/sound/index.js)

  // sky + sun (late afternoon), image-based lighting from the same sky
  sky = new Sky(); sky.scale.setScalar(8000);
  const sun = new THREE.Vector3().setFromSphericalCoords(1, THREE.MathUtils.degToRad(PHOTO ? 62 : 73), THREE.MathUtils.degToRad(228));   // photo: a higher, less orange afternoon sun
  Object.assign(sky.material.uniforms, {});
  sky.material.uniforms.turbidity.value = 6.5; sky.material.uniforms.rayleigh.value = 2.4;
  sky.material.uniforms.mieCoefficient.value = 0.003; sky.material.uniforms.mieDirectionalG.value = 0.86;
  sky.material.uniforms.sunPosition.value.copy(sun);
  scene.add(sky);
  sunDirV = sun.clone();
  // clouds: a dome shaded with layered noise, lit from the sun side, carried by the wind and slowly changing shape
  clouds = new THREE.Mesh(new THREE.SphereGeometry(5000, 48, 24), new THREE.ShaderMaterial({
    uniforms: { time: TIME, sunDir: { value: sun.clone() }, cover: WX.cover },
    vertexShader: "varying vec3 vDir; void main(){ vec4 w = modelMatrix * vec4(position, 1.0); vDir = w.xyz - cameraPosition; gl_Position = projectionMatrix * viewMatrix * w; }",
    fragmentShader: GLSL_NOISE + `
      uniform float time; uniform vec3 sunDir; uniform float cover; varying vec3 vDir;
      float fb5(vec2 p){ float a = 0.5, s = 0.0; for (int i = 0; i < 5; i++) { s += a * vn(p); p = p * 2.02 + 11.3; a *= 0.5; } return s; }
      // p is a point on a flat cloud deck (1 unit ~ 0.6 x its height): a ~1.5 km deck in a 12 m/s wind moves 0.013
      // units a second; the domain warp drifts too, so the clouds billow and break up as they go instead of sliding as one sheet
      float cl(vec2 p){
        p += vec2(0.024, 0.009) * time;
        p += 0.42 * (vec2(vn(p * 0.45 + time * 0.0045), vn(p * 0.45 + 9.1 - time * 0.0045)) - 0.5);
        return fb5(p);
      }
      void main(){
        vec3 d = normalize(vDir);
        if (d.y < 0.004) discard;
        vec2 p = d.xz / (d.y + 0.06) * 1.6;
        float n = cl(p);
        float cov = smoothstep(0.5 - cover * 0.42, 0.8 - cover * 0.32, n);
        if (cov < 0.01) discard;
        float n2 = cl(p + sunDir.xz * 0.18);
        float lit = clamp(1.0 - (n2 - n) * 5.0, 0.3, 1.15);
        float toward = pow(max(dot(d, sunDir), 0.0), 5.0);
        vec3 col = mix(vec3(0.42, 0.46, 0.56), vec3(1.0, 0.9, 0.78), lit) + vec3(1.0, 0.62, 0.3) * toward * 0.9 * (1.0 - cover);
        col = mix(col, vec3(0.36, 0.39, 0.44) * (0.75 + 0.35 * lit), cover * 0.85);   // rain clouds: flat and grey
        gl_FragColor = vec4(col * 0.9, cov * smoothstep(0.0, 0.14, d.y) * (0.95 + 0.05 * cover));
      }`,
    transparent: true, depthWrite: false, side: THREE.BackSide, fog: false,
  }));
  clouds.renderOrder = -1; scene.add(clouds);
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene(); const sky2 = new Sky(); sky2.scale.setScalar(100); sky2.material.uniforms.sunPosition.value.copy(sun);
  for (const k of ["turbidity", "rayleigh", "mieCoefficient", "mieDirectionalG"]) sky2.material.uniforms[k].value = sky.material.uniforms[k].value;
  envScene.add(sky2);
  if (PHOTO) envScene.add(PH.groundBounceMesh());   // sunlit grass bouncing light back up into every downward-facing surface
  scene.environment = pmrem.fromScene(envScene, 0, 0.1, 1000).texture;
  const hemi = new THREE.HemisphereLight(0xa9c6ff, 0x3a4628, PHOTO ? 0.3 : 0.6);
  scene.add(hemi);
  WX.hemi = hemi; hemi.userData.base = hemi.intensity;
  sunLight = new THREE.DirectionalLight(PHOTO ? 0xffe2bc : 0xffcf9a, PHOTO ? 5.2 : 6.4);
  sunLight.castShadow = true; sunLight.userData.base = sunLight.intensity;
  const shadowRes = shadowSize();
  sunLight.shadow.mapSize.set(shadowRes, shadowRes);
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
  WX.fog0 = scene.fog.density;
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
  const grassTex = PHOTO ? null : canvasTex(512, 512, (x, w, h) => {
    x.fillStyle = "#56813a"; x.fillRect(0, 0, w, h);
    for (let i = 0; i < 60000; i++) {
      const g = 60 + Math.random() * 90;
      x.fillStyle = `rgba(${g * 0.5 | 0},${g | 0},${g * 0.28 | 0},${0.18 + Math.random() * 0.2})`;
      x.fillRect(Math.random() * w, Math.random() * h, 1, 1 + Math.random() * 3);
    }
  });
  const grassMat = PHOTO ? PH.grassMaterial() : worldShader(std({ map: grassTex, roughness: 0.97 }), `
    vec2 wp = vWP.xz;
    vec3 g = mix(texture2D(map, wp * 0.11).rgb, texture2D(map, wp * 0.017).rgb, 0.45) / max(sampledDiffuseColor.rgb, vec3(0.001));
    float dcam = length(vWP - cameraPosition);
    float stripe = step(0.5, fract((wp.x * 0.8 + wp.y * 0.6) / 16.0));
    g *= mix(0.74, 1.16, fbm(wp * 0.0045)) * mix(0.9, 1.08, fbm(wp * 0.035 + 7.0));
    g = mix(g, g * vec3(1.18, 1.05, 0.7), 0.6 * smoothstep(0.52, 0.78, fbm(wp * 0.0021 + 3.0)));
    g *= mix(1.0, mix(0.975, 1.025, stripe), 1.0 - smoothstep(60.0, 260.0, dcam));
    diffuseColor.rgb *= g;`);
  if (PHOTO) PH.setTrackField(grassMat, cl, T.heading, hw + kerb + 2.2);   // worn verges and track-following mowing stripes (grass starts past the run-off strip)
  const ground = new THREE.Mesh(new THREE.CircleGeometry(span * 5, 96), grassMat);
  ground.rotation.x = -Math.PI / 2; ground.position.set(cx, -0.03, -cy); ground.receiveShadow = true;
  scene.add(ground);

  // asphalt with the telemetry-baked rubber line and brake marks
  // asphalt: soft mottling + fine, low-contrast aggregate (high contrast reads as grain/shimmer at speed)
  const AS = 1024;
  const aspTex = PHOTO ? null : canvasTex(AS, AS, (x, w, h) => {
    x.fillStyle = "#3e4044"; x.fillRect(0, 0, w, h);
    for (let i = 0; i < 1400; i++) {   // large soft patches
      const px = Math.random() * w, py = Math.random() * h, r = 20 + Math.random() * 70, lt = Math.random() < 0.5;
      const g = x.createRadialGradient(px, py, 0, px, py, r);
      g.addColorStop(0, lt ? "rgba(255,255,255,0.035)" : "rgba(0,0,0,0.05)"); g.addColorStop(1, "rgba(0,0,0,0)");
      x.fillStyle = g; x.fillRect(px - r, py - r, r * 2, r * 2);
    }
    for (let i = 0; i < 140000; i++) {   // aggregate
      const v = (Math.random() - 0.5) * 30 + 62 | 0;
      x.fillStyle = `rgba(${v},${v},${v + 2},0.45)`; x.fillRect(Math.random() * w | 0, Math.random() * h | 0, 1 + (Math.random() < 0.15), 1 + (Math.random() < 0.15));
    }
  });
  const aspNrm = PHOTO ? null : (() => {   // gentle bump from blurred noise (no per-texel sparkle)
    const N = 256, hgt = new Float32Array(N * N);
    for (let i = 0; i < N * N; i++) hgt[i] = Math.random();
    for (let pass = 0; pass < 2; pass++) {
      const t = hgt.slice();
      for (let y = 0; y < N; y++) for (let i = 0; i < N; i++) {
        let sum = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) sum += t[((y + dy + N) % N) * N + (i + dx + N) % N];
        hgt[y * N + i] = sum / 9;
      }
    }
    const c = document.createElement("canvas"); c.width = c.height = N;
    const x = c.getContext("2d"), img = x.createImageData(N, N), d = img.data;
    for (let y = 0; y < N; y++) for (let i = 0; i < N; i++) {
      const dx = hgt[y * N + (i + 1) % N] - hgt[y * N + (i + N - 1) % N], dy = hgt[((y + 1) % N) * N + i] - hgt[((y + N - 1) % N) * N + i];
      const nx = -dx * 3, ny = -dy * 3, l = Math.hypot(nx, ny, 1), o = (y * N + i) * 4;
      d[o] = (nx / l * 0.5 + 0.5) * 255; d[o + 1] = (ny / l * 0.5 + 0.5) * 255; d[o + 2] = (1 / l * 0.5 + 0.5) * 255; d[o + 3] = 255;
    }
    x.putImageData(img, 0, 0);
    const t = new THREE.CanvasTexture(c); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 8; return t;
  })();
  const rubTex = new THREE.TextureLoader().load("/assets/rubber.png");
  rubTex.colorSpace = THREE.NoColorSpace; rubTex.anisotropy = 8; rubTex.wrapS = THREE.RepeatWrapping;
  const aspMat = layer(PHOTO ? PH.asphaltMaterial(rubTex, { trackLen: L }) : std({ map: aspTex, normalMap: aspNrm, normalScale: new THREE.Vector2(0.12, 0.12), roughness: 0.9, metalness: 0 }), 2);
  if (!PHOTO) aspMat.onBeforeCompile = (sh) => {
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
  WX.mats = [[aspMat, 0.9, 0.5, 0.55, 0.45], [grassMat, 0.97, 0.88, 0.25, 0.0]];   // [material, dry rough, wet rough, darken, extra env]
  asphalt.receiveShadow = true; scene.add(asphalt);
  const white = layer(PHOTO ? worldShader(std({ color: 0xdcdcd6, roughness: 0.74 }), "diffuseColor.rgb *= mix(0.74, 1.04, fbm(vWP.xz * 1.3)) * mix(0.88, 1.0, fbm(vWP.xz * 11.0));") : std({ color: 0xeeeeee, roughness: 0.6 }), 4);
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
    const pos = [], col = [], red = new THREE.Color(PHOTO ? 0xa92a2e : 0xd1202b), wht = new THREE.Color(PHOTO ? 0xe4e2dc : 0xf3f3f3);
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
    const m = new THREE.Mesh(g, layer(PHOTO ? worldShader(std({ vertexColors: true, roughness: 0.5 }), "diffuseColor.rgb *= mix(0.74, 1.06, fbm(vWP.xz * 2.5)) * mix(0.9, 1.04, fbm(vWP.xz * 26.0));") : std({ vertexColors: true, roughness: 0.55 }), 3)); m.receiveShadow = true; scene.add(m);
  }
  // run-off: gravel on the outside of corners, a strip of tarmac everywhere so the track reads cleanly
  {
    const tarm = layer(PHOTO ? PH.asphaltMaterial(null, { tint: 0.9 }) : std({ map: aspTex, color: 0xc8c8c8, roughness: 0.95 }), 1);
    const grav = layer(PHOTO ? PH.gravelMaterial() : worldShader(std({ map: canvasTex(256, 256, (x, w, h) => noise(x, w, h, "#9c8c70", 1, 40000, 0.45, 2)), roughness: 1 }),
      "diffuseColor.rgb *= mix(0.8, 1.08, fbm(vWP.xz * 0.15));"), 1);
    grav.map.repeat.set(1, 1);
    if (PHOTO) WX.mats.push([tarm, 0.9, 0.5, 0.55, 0.45]);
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
    const banner = new THREE.TextureLoader().load("/assets/banner.png");
    banner.colorSpace = THREE.SRGBColorSpace; banner.wrapS = THREE.RepeatWrapping; banner.anisotropy = 8;
    const board = std({ map: banner, roughness: 0.6, side: THREE.DoubleSide });
    if (PHOTO) board.onBeforeCompile = (sh) => {   // seen from behind the wall the sponsor text would read mirrored
      sh.fragmentShader = sh.fragmentShader.replace("#include <map_fragment>", "vec4 sampledDiffuseColor = texture2D(map, gl_FrontFacing ? vMapUv : vec2(-vMapUv.x, vMapUv.y)); diffuseColor *= sampledDiffuseColor;");
    };
    const cap = std({ color: 0xc9ccd2, roughness: 0.5, metalness: 0.4 });
    const fence = std({
      map: canvasTex(64, 64, (x, w, h) => {   // fine chain-link diamonds
        x.clearRect(0, 0, w, h); x.strokeStyle = "rgba(120,126,134,0.95)"; x.lineWidth = 1.4;
        x.beginPath(); x.moveTo(0, h / 2); x.lineTo(w / 2, 0); x.lineTo(w, h / 2); x.lineTo(w / 2, h); x.closePath(); x.stroke();
      }), transparent: false, alphaTest: 0.45, alphaToCoverage: true, side: THREE.DoubleSide, metalness: 0.5, roughness: 0.6,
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
    const pitMat = PHOTO ? PH.asphaltMaterial(null, { tint: 0.95 }) : std({ color: 0x55585e, roughness: 0.9 });
    if (PHOTO) WX.mats.push([pitMat, 0.9, 0.5, 0.55, 0.45]);
    scene.add(Object.assign(new THREE.Mesh(g, layer(pitMat, 1)), { receiveShadow: true }));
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
        if (PHOTO && (k === "shell" || k === "floor")) im[k].userData.cover = true;   // blade grass stays out of the garages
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
    const board = std({ map: new THREE.TextureLoader().load("/assets/banner.png", (t) => { t.colorSpace = THREE.SRGBColorSpace; }), roughness: 0.5 });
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
  const flagSpots = [];
  {
    const seat = std({ color: 0x3b4352, roughness: 0.8 });
    const photoCrowd = (x, w, h) => {   // photo: muted clothing and small heads instead of saturated confetti
      x.fillStyle = "#383b42"; x.fillRect(0, 0, w, h);
      const cols = ["#8a8d93", "#5d6678", "#7c4a44", "#b3a58a", "#2e3138", "#6f5b4c", "#4c6a55", "#a0654a", "#c9c6bd", "#3f4a63"];
      for (let i = 0; i < 5200; i++) { const px = Math.random() * w, py = Math.random() * (h - 6); x.fillStyle = cols[(Math.random() * cols.length) | 0]; x.fillRect(px, py + 2, 3, 4); x.fillStyle = "#b98f74"; x.fillRect(px + 0.5, py, 2, 2); }
    };
    const crowdTex = canvasTex(512, 64, PHOTO ? photoCrowd : (x, w, h) => {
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
        if (i >= n) break;   // a stand placed near the end of the lap pushed i past the last point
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
        g.updateMatrixWorld(true);
        for (let f = -3; f <= 3; f++) flagSpots.push(new THREE.Vector3(f * 11, 12.7, 1.5).applyMatrix4(g.matrixWorld));
        for (let k = -40; k <= 40; k += 4) { const q = offset(cl, (i + k + n) % n, sd * (W + 15)); addPt(q[0], q[1]); }
        i += 60;
      }
    }
  }
  // photo: blade grass around the camera. Everything laid on top of the ground plane (asphalt, kerbs, runoff, gravel,
  // pit lane, garages) is what keeps it off the road, so those meshes are handed over as the cover mask. Not on phones.
  if (PHOTO && !MOBILE && PQ.get("grass") !== "0") {
    const cover = [];
    scene.updateMatrixWorld(true);
    scene.traverse((o) => { if (o.isMesh && o !== ground && !o.userData.noAO && ([].concat(o.material).some((m) => m.polygonOffset) || o.userData.cover)) cover.push(o); });
    v3.grass = PH.buildGrass({ scene, renderer, cover, time: TIME, density: pnum("grassd", 1), ground: grassMat });
  }
  // trees: lumpy instanced canopies (broadleaf + conifer), split into spatial chunks so the camera AND the
  // shadow map only draw the chunks they can see (photo: leaf-card broadleaf and spruce, see photoreal.js)
  if (PHOTO) {
    v3.trees = PH.buildTrees({ scene, span, cx, cy, W, clearOf, rnd, count: MOBILE ? 2500 : 8000, time: TIME, mobile: MOBILE, density: pnum("trees", 1) });
  } else {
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
  // tyre walls on the outside of corners, in front of the barrier
  {
    const tyreTex = canvasTex(32, 128, (x, w, h) => {
      for (let i = 0; i < 4; i++) {
        const g = x.createLinearGradient(0, i * h / 4, 0, (i + 1) * h / 4);
        g.addColorStop(0, "#050505"); g.addColorStop(0.5, "#2a2a2a"); g.addColorStop(1, "#050505");
        x.fillStyle = g; x.fillRect(0, i * h / 4, w, h / 4);
      }
    }, false);
    const stack = new THREE.CylinderGeometry(0.34, 0.34, 1.0, 10, 1, false); stack.translate(0, 0.5, 0);
    const pts = [];
    for (const [w, sd] of [[T.wall_left, 1], [T.wall_right, -1]]) {
      for (let i = 0; i < n; i++) {
        let outside = false;
        for (let k = -4; k <= 8 && !outside; k++) if (T.curvature[(i + k + n) % n] * sd < -0.0085) outside = true;
        if (!outside) continue;
        const a = w[i], b = w[(i + 1) % n], c0 = cl[i], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const toC = Math.hypot(c0[0] - a[0], c0[1] - a[1]) || 1, ix = (c0[0] - a[0]) / toC * 0.45, iy = (c0[1] - a[1]) / toC * 0.45;
        for (let t = 0; t < len; t += 0.68) pts.push([a[0] + (b[0] - a[0]) * t / len + ix, a[1] + (b[1] - a[1]) * t / len + iy]);
      }
    }
    if (pts.length) {
      const tw = new THREE.InstancedMesh(stack, std({ map: tyreTex, roughness: 0.9 }), pts.length), m4 = new THREE.Matrix4();
      pts.forEach(([x, y], i) => tw.setMatrixAt(i, m4.makeTranslation(x, 0, -y)));
      tw.castShadow = tw.receiveShadow = true; tw.computeBoundingSphere(); scene.add(tw);
    }
  }
  // brake marker boards (300 / 200 / 100 m) before the big stops
  {
    const zones = [];
    for (let i = 0; i < n; i++) {
      if (Math.abs(T.curvature[i]) < 0.011 || Math.abs(T.curvature[(i - 1 + n) % n]) >= 0.011) continue;
      let straight = 0;
      for (let k = 20; k <= 90; k++) if (Math.abs(T.curvature[(i - k + n) % n]) < 0.004) straight++;
      if (straight > 55 && !zones.some((z) => Math.abs(z - i) < 60)) zones.push(i);
    }
    const metres = [300, 200, 100], boards = metres.map((mtr) => ({ mtr, at: [] }));
    for (const zi of zones) {
      const sd = T.curvature[zi] > 0 ? -1 : 1;   // outside of the corner
      for (const b of boards) {
        let j = zi, d = 0;
        while (d < b.mtr) { const pj = (j - 1 + n) % n; d += Math.hypot(cl[j][0] - cl[pj][0], cl[j][1] - cl[pj][1]); j = pj; }
        b.at.push([offset(cl, j, sd * (hw + kerb + 4)), T.heading[j] + (sd > 0 ? 0 : 0)]);
      }
    }
    const post = new THREE.BoxGeometry(0.12, 1.6, 0.12); post.translate(0, 0.8, 0);
    const panel = new THREE.PlaneGeometry(1.3, 0.9); panel.rotateY(-Math.PI / 2); panel.translate(-0.07, 1.35, 0);
    const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), one = new THREE.Vector3(1, 1, 1), up = new THREE.Vector3(0, 1, 0), ps = new THREE.Vector3();
    const all = boards.flatMap((b) => b.at);
    if (all.length) {
      const posts = new THREE.InstancedMesh(post, std({ color: 0x9aa0a8, metalness: 0.6, roughness: 0.4 }), all.length);
      all.forEach(([p, h], i) => posts.setMatrixAt(i, m4.compose(ps.set(p[0], 0, -p[1]), q.setFromAxisAngle(up, h), one)));
      posts.computeBoundingSphere(); scene.add(posts);
      for (const b of boards) {
        if (!b.at.length) continue;
        const tex = canvasTex(256, 176, (x, w, h) => {
          x.fillStyle = "#f4f4f4"; x.fillRect(0, 0, w, h); x.fillStyle = "#111"; x.fillRect(0, 0, w, 14); x.fillRect(0, h - 14, w, 14);
          x.font = "900 112px 'Titillium Web', Arial, sans-serif"; x.textAlign = "center"; x.textBaseline = "middle"; x.fillText(String(b.mtr), w / 2, h / 2 + 4);
        }, false);
        const im = new THREE.InstancedMesh(panel, std({ map: tex, roughness: 0.5, side: THREE.DoubleSide }), b.at.length);
        b.at.forEach(([p, h], i) => im.setMatrixAt(i, m4.compose(ps.set(p[0], 0, -p[1]), q.setFromAxisAngle(up, h), one)));
        im.castShadow = true; im.computeBoundingSphere(); scene.add(im);
      }
    }
  }
  // flags on the grandstand roofs, waving in the shader
  if (flagSpots.length) {
    const poleG = new THREE.CylinderGeometry(0.05, 0.06, 4, 5); poleG.translate(0, 2, 0);
    const flagG = new THREE.PlaneGeometry(2.4, 1.5, 12, 1); flagG.translate(1.2, 3.2, 0);
    const flagMat = std({ color: 0xffffff, roughness: 0.8, side: THREE.DoubleSide });
    flagMat.onBeforeCompile = (sh) => {
      sh.uniforms.time = TIME;
      sh.vertexShader = sh.vertexShader.replace("#include <common>", "#include <common>\nuniform float time;")
        .replace("#include <begin_vertex>", `#include <begin_vertex>
          float ph = instanceMatrix[3].x * 0.31 + instanceMatrix[3].z * 0.17;
          float k = position.x / 2.4;
          transformed.z += sin(position.x * 2.6 - time * 7.0 + ph) * 0.22 * k;
          transformed.y += sin(position.x * 1.7 - time * 5.0 + ph) * 0.06 * k;`);
    };
    const poles = new THREE.InstancedMesh(poleG, std({ color: 0xcfd3d9, metalness: 0.7, roughness: 0.35 }), flagSpots.length);
    const flags = new THREE.InstancedMesh(flagG, flagMat, flagSpots.length), m4 = new THREE.Matrix4(), col = new THREE.Color();
    const fc = ["#ff2d3f", "#00c2ff", "#ffd60a", "#2bd96b", "#a259ff", "#ff8a3d", "#f2f2f2", "#111111"];
    flagSpots.forEach((p, i) => {
      poles.setMatrixAt(i, m4.makeTranslation(p.x, p.y, p.z)); flags.setMatrixAt(i, m4.makeTranslation(p.x, p.y, p.z));
      flags.setColorAt(i, col.set(fc[i % fc.length]));
    });
    flags.castShadow = true; poles.computeBoundingSphere(); flags.computeBoundingSphere(); flags.frustumCulled = false;
    scene.add(poles, flags);
  }
  fx = v3.fx = buildFx(); buildRain();
  // TV camera positions: every ~250 m outside the wall
  for (let i = 0; i < n; i += 55) {
    const sd = T.curvature[i] > 0 ? -1 : 1, p = offset(cl, i, sd * (W + 7));
    tvCams.push(new THREE.Vector3(p[0], 6 + (i % 3) * 3, -p[1]));
  }

  // post: MSAA render target + gentle bloom for lights
  const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: Math.min(4, renderer.capabilities.maxSamples || 4) });
  composer = new EffectComposer(renderer, rt);
  composer.addPass(new RenderPass(scene, camera));
  if (!MOBILE) {   // ambient occlusion: soft contact darkening where things meet (cars on track, trees, garages)
    const ao = new GTAOPass(scene, camera, 1, 1);
    ao.updateGtaoMaterial({ radius: 1.4, distanceExponent: 1.5, thickness: 2, distanceFallOff: 0.8, scale: 1.0, samples: 16 });
    ao.updatePdMaterial({ lumaPhi: 8, depthPhi: 2.5, normalPhi: 4, radius: 9, rings: 3, samples: 20 });
    ao.blendIntensity = 0.75;
    const ov = ao.overrideVisibility.bind(ao);
    ao.overrideVisibility = () => { ov(); scene.traverse((o) => { if (o.isSprite || o.isPoints || o.userData.noAO) o.visible = false; }); };
    composer.addPass(ao); v3.ao = ao;
  }
  v3.bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), PHOTO ? 0.12 : 0.35, PHOTO ? 0.35 : 0.4, PHOTO ? 1.7 : 2.6); composer.addPass(v3.bloom);
  composer.addPass(new OutputPass());
  composer.addPass(v3.grade = new ShaderPass({   // speed blur + sun glare + grade + vignette, broadcast look
    uniforms: { tDiffuse: { value: null }, blur: { value: 0 }, sunUv: { value: new THREE.Vector2(-9, -9) }, sunVis: { value: 0 }, aspect: { value: 1.6 },
      // photo: a restrained grade - less saturation, a flatter curve, lighter vignette / split tone / glare
      sat: { value: PHOTO ? 0.97 : 1.12 }, curve: { value: PHOTO ? 0.2 : 0.35 }, vig: { value: PHOTO ? 0.14 : 0.2 }, split: { value: PHOTO ? 0.7 : 1 }, glare: { value: PHOTO ? 0.55 : 1 } },
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader: `uniform sampler2D tDiffuse; uniform float blur, sunVis, aspect, sat, curve, vig, split, glare; uniform vec2 sunUv; varying vec2 vUv;
      void main(){
        vec4 c = texture2D(tDiffuse, vUv);
        if (blur > 0.0) {   // radial motion blur toward the edges at speed (onboard/chase)
          vec2 dir = vUv - 0.5; float m = smoothstep(0.12, 0.62, length(dir));
          vec3 acc = c.rgb; for (int i = 1; i < 7; i++) acc += texture2D(tDiffuse, vUv - dir * blur * float(i)).rgb;
          c.rgb = mix(c.rgb, acc / 7.0, m);
        }
        if (sunVis > 0.0) {   // low sun: soft glare + a faint horizontal streak
          vec2 q = (vUv - sunUv) * vec2(aspect, 1.0); float r = length(q);
          c.rgb += vec3(1.0, 0.78, 0.5) * sunVis * glare * (0.12 * exp(-r * 10.0) + 0.025 * exp(-r * 2.5) + 0.03 * exp(-abs(q.y) * 110.0) * exp(-abs(q.x) * 3.0));
        }
        float l = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));
        c.rgb = mix(vec3(l), c.rgb, sat);                                    // a touch more colour (less, in photo)
        c.rgb = mix(c.rgb * mix(vec3(1.0), vec3(0.96, 1.0, 1.05), split), c.rgb * mix(vec3(1.0), vec3(1.04, 1.0, 0.95), split), smoothstep(0.2, 0.8, l));   // cool shadows, warm highlights
        c.rgb = c.rgb * c.rgb * (3.0 - 2.0 * c.rgb) * curve + c.rgb * (1.0 - curve);   // gentle S-curve
        vec2 d = vUv - 0.5; c.rgb *= mix(1.0 - vig, 1.0, smoothstep(0.85, 0.3, length(d * vec2(1.0, 0.8))));
        gl_FragColor = vec4(c.rgb, 1.0); }`,
  }));
  if (PHOTO && PQ.get("mb") === "1") {   // camera motion blur (?mb=1): reads a depth pre-pass, see renderMotionBlur()
    mbDepthMat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
    mbRT = new THREE.WebGLRenderTarget(1, 1);
    v3.mb = PH.makeMotionBlur(); v3.mb.shutter = pnum("mblur", 3) / 1000;   // shutter time; fast-shutter sports TV is ~1/250 s
    composer.addPass(v3.mb);
  }
  composer.addPass(v3.smaa = new SMAAPass(1, 1));
  if (PHOTO) Object.assign(PAINT, { clearcoatRoughness: 0.03, envMapIntensity: 1.35 });   // photo: a deep, glassy lacquer that picks up the sky
  v3.gfx = { renderer, scene, camera, composer };   // for debugging from the console
  applyQuality();
  onResize();
  loadCar();
}
// photo ?mb=1: an unlit depth-only render into mbRT, then the previous frame's view-projection for the blur pass to
// reproject against. A camera cut (a jump in position or angle) is not motion, so it resets instead of smearing.
let mbRT = null, mbDepthMat = null;
const _vp = new THREE.Matrix4(), _mbP = new THREE.Vector3();
function renderMotionBlur(sel, dt) {
  const mb = v3.mb;
  if (!mb || !mb.enabled) return;
  const prevOverride = scene.overrideMaterial, prevBg = scene.background, prevFog = scene.fog;
  scene.overrideMaterial = mbDepthMat; scene.background = null; scene.fog = null;
  if (v3.grass) v3.grass.group.visible = false;
  renderer.setRenderTarget(mbRT);
  renderer.render(scene, camera);
  renderer.setRenderTarget(null);
  if (v3.grass) v3.grass.group.visible = !v3.low;
  scene.overrideMaterial = prevOverride; scene.background = prevBg; scene.fog = prevFog;
  const u = mb.uniforms;
  camera.updateMatrixWorld();
  _vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  const last = v3.mbLast, cut = !last || last.pos.distanceTo(camera.position) > 25 || last.quat.angleTo(camera.quaternion) > 0.4;
  u.prevVP.value.copy(cut ? _vp : last.vp);
  u.invVP.value.copy(_vp).invert();
  if (!last) v3.mbLast = { pos: camera.position.clone(), quat: camera.quaternion.clone(), vp: _vp.clone() };
  else { last.pos.copy(camera.position); last.quat.copy(camera.quaternion); last.vp.copy(_vp); }
  u.strength.value = Math.min(1.5, mb.shutter / Math.max(0.004, dt || 0.0167));   // displacement is per frame; scale it to the shutter time
  u.tDepth.value = mbRT.texture; u.cameraNear.value = camera.near; u.cameraFar.value = camera.far; u.jitter.value = TIME.value % 7;
  const focusMesh = sel && v3.cars.get(sel.id), focusPos = focusMesh ? focusMesh.g.position : null;
  u.hasCar.value = focusPos ? 1 : 0;
  if (focusPos) {   // keep the followed car sharp: an ellipse around it, in the depth band it occupies
    _mbP.copy(focusPos); _mbP.y += 0.6;
    const view = _mbP.clone().applyMatrix4(camera.matrixWorldInverse), dist = Math.max(1, -view.z), ndc = _mbP.project(camera);
    const r = 0.5 * 3.6 / (dist * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
    u.carUv.value.set(ndc.x * 0.5 + 0.5, ndc.y * 0.5 + 0.5); u.carR.value.set(r / camera.aspect, r); u.carDepth.value = dist;
  }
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

// ---------------------------------------------------------- race effects: sparks, tyre smoke, skid marks
const pendingSparks = [];
on("snap", (s) => {
  if (v3.on && s.sparks && s.sparks.length) {
    if (pendingSparks.length < 200) pendingSparks.push(...s.sparks);
    if (director.contacts.length < 20) director.contacts.push(...s.sparks);
  }
});
function pointsPool(cap, frag, blending) {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(cap * 3), 3).setUsage(THREE.DynamicDrawUsage));
  g.setAttribute("a", new THREE.BufferAttribute(new Float32Array(cap), 1).setUsage(THREE.DynamicDrawUsage));
  g.setAttribute("sz", new THREE.BufferAttribute(new Float32Array(cap), 1).setUsage(THREE.DynamicDrawUsage));
  const m = new THREE.ShaderMaterial({
    vertexShader: `attribute float a; attribute float sz; varying float vA;
      void main(){ vA = a; vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * mv; gl_PointSize = sz * 700.0 / max(1.0, -mv.z); }`,
    fragmentShader: "varying float vA; void main(){ vec2 d = gl_PointCoord - 0.5; float r = length(d); if (r > 0.5) discard; " + frag + " }",
    transparent: true, depthWrite: false, blending, fog: false,
  });
  const pts = new THREE.Points(g, m); pts.frustumCulled = false; pts.userData.noAO = true;
  return { pts, cap, list: [] };
}
// ---------------------------------------------------------- weather: rain, wet track, spray, a darker sky
// All driven by the server's weather {rain, wetness}: rain = falling streaks + clouds + light, wetness = the
// track (darker, glossier, reflective) and spray behind cars.
const WX = { rain: 0, wet: 0, cover: { value: 0 }, hemi: null, fog0: 0, mats: [], drops: null, spray: null, force: null };
try { const m = /[?&]wx=([\d.]+)/.exec(location.search); if (m) WX.force = Math.min(1, +m[1]); } catch {}
function buildRain() {
  const N = MOBILE ? 2600 : 9000, pos = new Float32Array(N * 6), p0 = new Float32Array(N * 6), end = new Float32Array(N * 2);
  for (let i = 0; i < N; i++) {
    const a = [Math.random(), Math.random(), Math.random()];
    for (let k = 0; k < 2; k++) { p0.set(a, (i * 2 + k) * 3); end[i * 2 + k] = k; }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  g.setAttribute("p0", new THREE.BufferAttribute(p0, 3));
  g.setAttribute("endv", new THREE.BufferAttribute(end, 1));
  const m = new THREE.ShaderMaterial({
    uniforms: { time: TIME, cam: { value: new THREE.Vector3() }, inten: { value: 0 }, box: { value: new THREE.Vector3(70, 34, 70) } },
    vertexShader: `uniform float time; uniform vec3 cam; uniform float inten; uniform vec3 box;
      attribute vec3 p0; attribute float endv; varying float vA;
      void main(){
        vec3 vel = vec3(1.6, -17.0, 0.9);
        vec3 lo = cam - box * 0.5;
        vec3 w = lo + mod(p0 * box * 7.0 + vel * time - lo, box);          // world-anchored, wraps around the camera
        w -= endv * normalize(vel) * 0.85;                                  // a short streak
        float on = step(fract(p0.y * 41.0 + p0.x * 13.0), inten);           // fewer drops in light rain
        vA = on * mix(0.32, 0.05, endv) * smoothstep(0.0, 6.0, distance(w, cam));
        gl_Position = projectionMatrix * viewMatrix * vec4(w, 1.0);
      }`,
    fragmentShader: "varying float vA; void main(){ if (vA < 0.005) discard; gl_FragColor = vec4(0.82, 0.86, 0.92, vA); }",
    transparent: true, depthWrite: false, fog: false,
  });
  const lines = new THREE.LineSegments(g, m);
  lines.frustumCulled = false; lines.userData.noAO = true; lines.renderOrder = 5;
  scene.add(lines);
  WX.drops = lines;
}
function updateWeather(dt) {
  const w = (S.latest && S.latest.weather) || { rain: 0, wetness: 0 };
  const tRain = WX.force != null ? WX.force : w.rain || 0, tWet = WX.force != null ? Math.min(1, WX.force * 1.1) : w.wetness || 0;
  WX.rain += (tRain - WX.rain) * Math.min(1, dt * 0.6);
  WX.wet += (tWet - WX.wet) * Math.min(1, dt * 0.4);
  const r = WX.rain, wt = WX.wet, gloom = Math.min(1, r * 1.2);
  if (WX.drops) {
    WX.drops.visible = r > 0.02;
    WX.drops.material.uniforms.inten.value = r;
    WX.drops.material.uniforms.cam.value.copy(camera.position);
  }
  WX.cover.value = gloom;
  if (v3.grass) v3.grass.U.uWet.value = wt;
  if (sunLight) sunLight.intensity = sunLight.userData.base * (1 - 0.72 * gloom);
  if (WX.hemi) { WX.hemi.intensity = WX.hemi.userData.base + 0.25 * gloom; WX.hemi.color.setRGB(0.66 + 0.1 * gloom, 0.78 - 0.04 * gloom, 1.0 - 0.18 * gloom); }
  if (scene.fog && WX.fog0) { scene.fog.density = WX.fog0 * (1 + 3.5 * gloom); scene.fog.color.setRGB(0.765 - 0.24 * gloom, 0.824 - 0.25 * gloom, 0.878 - 0.24 * gloom); }
  for (const [m, dry, wetR, dark, env] of WX.mats) {   // wet track: darker with a soft sheen (not a mirror)
    m.roughness = dry + (wetR - dry) * wt;
    m.color.setScalar((m.userData.tint ?? 1) * (1 - dark * wt));
    m.envMapIntensity = (m.userData.envBase ?? 1) + env * wt;
    if (m.userData.wetU) m.userData.wetU.value = wt;
  }
  if (sky) sky.material.uniforms.turbidity.value = 6.5 + 10 * gloom;
}

function buildFx() {
  const spark = pointsPool(700, "gl_FragColor = vec4(vec3(6.0, 3.4, 1.2) * vA, vA * (1.0 - r * 2.0));", THREE.AdditiveBlending);
  const smoke = pointsPool(900, "float f = (1.0 - smoothstep(0.1, 0.5, r)); gl_FragColor = vec4(vec3(0.78, 0.77, 0.75), f * vA);", THREE.NormalBlending);
  const spray = pointsPool(MOBILE ? 900 : 2600, "float f = (1.0 - smoothstep(0.05, 0.5, r)); gl_FragColor = vec4(vec3(0.84, 0.87, 0.9), f * vA);", THREE.NormalBlending);
  scene.add(spark.pts, smoke.pts, spray.pts);
  const SK = 4000, skidG = new THREE.PlaneGeometry(1, 0.26); skidG.rotateX(-Math.PI / 2);
  const skid = new THREE.InstancedMesh(skidG, layer(new THREE.MeshBasicMaterial({ color: 0x0a0a0a, transparent: true, opacity: 0.42, depthWrite: false }), 5), SK);
  skid.count = 0; skid.frustumCulled = false; skid.userData.noAO = true; scene.add(skid);
  return { spark, smoke, spray, skid, skidN: 0, SK, lastSnap: null, rear: new Map() };
}
const _m4 = new THREE.Matrix4(), _q = new THREE.Quaternion(), _v = new THREE.Vector3(), _s = new THREE.Vector3(), _up = new THREE.Vector3(0, 1, 0);
function updateFx(cars, dt) {
  if (!fx) return;
  // collision sparks queued from every snapshot (none are missed if frames drop)
  {
    const queued = pendingSparks.splice(0);
    for (const sp of queued) for (let i = 0; i < 10 + 22 * sp.p && fx.spark.list.length < fx.spark.cap; i++) {
      const a = Math.random() * Math.PI * 2, v = 6 + Math.random() * 22, life = 0.25 + Math.random() * 0.5;
      fx.spark.list.push({ x: sp.x, y: 0.35, z: -sp.y, vx: Math.cos(a) * v, vy: 1.5 + Math.random() * 6, vz: Math.sin(a) * v, life, max: life, s: 0.05 + Math.random() * 0.05 });
    }
  }
  for (const c of cars) {
    const v = c.v || 0, ch = Math.cos(c.h), sh = Math.sin(c.h);
    const sliding = c.slide && v > 6, locking = (c.brk || 0) > 0.92 && v > 35 && Math.random() < 0.25;
    if ((sliding || locking) && fx.smoke.list.length < fx.smoke.cap) {
      for (const sd of [1, -1]) {
        const wx = c.x - ch * 1.95 - sh * 0.8 * sd, wy = c.y - sh * 1.95 + ch * 0.8 * sd, life = 1.4 + Math.random() * 1.4;
        fx.smoke.list.push({ x: wx, y: 0.35, z: -wy, vx: -ch * v * 0.08 + (Math.random() - 0.5), vy: 0.6 + Math.random() * 0.8, vz: sh * v * 0.08 + (Math.random() - 0.5), life, max: life, s: 0.7 });
      }
    }
    // wet track: spray off the rear tyres, more with speed
    if (WX.wet > 0.12 && v > 12 && fx.spray.list.length < fx.spray.cap && Math.random() < WX.wet * Math.min(1, v / 60) * 1.6) {
      for (const sd of [1, -1]) {
        const wx = c.x - ch * 2.25 - sh * 0.78 * sd, wy = c.y - sh * 2.25 + ch * 0.78 * sd, life = 0.5 + Math.random() * 0.6;
        fx.spray.list.push({ x: wx, y: 0.3, z: -wy, vx: ch * v * 0.55 + (Math.random() - 0.5) * 3, vy: 1.2 + Math.random() * 1.8, vz: -sh * v * 0.55 + (Math.random() - 0.5) * 3, life, max: life, s: 0.5 + Math.random() * 0.4 });
      }
    }
    // skid marks from the rear tyres while sliding
    const rx = c.x - ch * 1.95, ry = c.y - sh * 1.95, prev = fx.rear.get(c.id);
    if (prev) {
      const d = Math.hypot(rx - prev.x, ry - prev.y);
      if ((sliding || (c.brk || 0) > 0.95) && d > 0.25 && d < 6) {
        for (const sd of [1, -1]) {
          const ox = -sh * 0.8 * sd, oy = ch * 0.8 * sd, mx = (rx + prev.x) / 2 + ox, my = (ry + prev.y) / 2 + oy;
          _q.setFromAxisAngle(_up, Math.atan2(ry - prev.y, rx - prev.x));
          fx.skid.setMatrixAt(fx.skidN % fx.SK, _m4.compose(_v.set(mx, 0.03, -my), _q, _s.set(d + 0.05, 1, 1)));
          fx.skidN++;
        }
        fx.skid.count = Math.min(fx.SK, fx.skidN); fx.skid.instanceMatrix.needsUpdate = true;
      }
      if (d > 0.25) fx.rear.set(c.id, { x: rx, y: ry });
    } else fx.rear.set(c.id, { x: rx, y: ry });
  }
  const step = (pool, grav, drag, grow, fade) => {
    const P = pool.pts.geometry.attributes.position.array, A = pool.pts.geometry.attributes.a.array, S = pool.pts.geometry.attributes.sz.array;
    let n = 0;
    for (const p of pool.list) {
      p.life -= dt; if (p.life <= 0) continue;
      p.vy -= grav * dt; p.vx *= drag; p.vy *= drag; p.vz *= drag;
      p.x += p.vx * dt; p.y = Math.max(0.05, p.y + p.vy * dt); p.z += p.vz * dt; p.s += grow * dt;
      const k = p.life / p.max;
      P[n * 3] = p.x; P[n * 3 + 1] = p.y; P[n * 3 + 2] = p.z; A[n] = fade(k); S[n] = p.s; pool.list[n++] = p;
    }
    pool.list.length = n;
    pool.pts.geometry.setDrawRange(0, n);
    for (const k of ["position", "a", "sz"]) pool.pts.geometry.attributes[k].needsUpdate = true;
  };
  step(fx.spark, 14, 0.985, 0, (k) => k);
  step(fx.smoke, -0.15, 0.97, 2.2, (k) => 0.42 * k * Math.min(1, (1 - k) * 6));
  step(fx.spray, 2.5, 0.93, 3.4, (k) => 0.3 * k * Math.min(1, (1 - k) * 8));
}

// ---------------------------------------------------------- the car
// wheel centres of the NOVA model (game car frame: x forward, y up, z right), used by the pit crews
const PIV = { F: [NOVA.wheel.FR.x, NOVA.radius, NOVA.wheel.FR.z], R: [NOVA.wheel.RR.x, NOVA.radius, NOVA.wheel.RR.z] };
function loadCar() {
  loadNova((lod) => {
    carProto = true;
    for (const [, m] of v3.cars) { if (!m.lodMeshes) m.dirty = true; }
    novaLodArrived([...v3.cars.values()], lod);
  });
}
function buildCarMeshes(m, color) { buildNova(m, color, m.livTex); }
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
    if (c.color && c.color !== m.color) { m.color = c.color; m.dirty = true; m.tag = ""; }   // recoloured live
    const liv = c.liv || null;
    if (liv !== m.liv) {   // a new livery (or none): paint it once its texture is in
      m.liv = liv;
      if (!liv) { m.livTex = null; m.dirty = true; }
      else liveryTexture(`${S.api || ""}/api/livery/${encodeURIComponent(c.owner)}.png?v=${liv}`).then((t) => { if (m.liv === liv) { m.livTex = t; m.dirty = true; } });
    }
    if (m.dirty) { if (carProto && novaReady()) buildCarMeshes(m, m.color); else if (!m.body) simpleCar(m, m.color); }
    m.g.position.set(c.x, 0, -c.y);
    m.g.rotation.y = c.h;
    const isSel = c.id === S.selected;
    if (m.lodMeshes) {   // level of detail by how big the car is on screen; the followed car is always full detail up close
      const k = camera.position.distanceTo(m.g.position) * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
      // Phones skip the 265 k model but keep the rigged mid model, so wheels, steering and DRS still move
      novaLod(m, k, isSel && k < 20, isSel && curShot() === "cockpit", v3.low || MOBILE ? 1 : 0);   // no helmet in the onboard camera's face
      poseNova(m, c, dt);
      m.xrayK = Math.max(0, Math.min(1, (m.xrayK || 0) + (isSel && v3.xray ? dt : -dt) * 2.5));
      if (m.xrayK > 0 || m.inside) setXray(m, m.xrayK);
      const hex = TYRE_HEX[c.tyre] || 0xffffff;
      if (m.mats.stripe.userData.hex !== hex) { m.mats.stripe.userData.hex = hex; m.mats.stripe.color.setHex(hex); }
    }
    const v = c.v || 0;
    // body pitch under braking/throttle, roll with lateral load
    const pitchT = (c.brk || 0) * 0.012 - (c.thr || 0) * 0.004, rollT = -(c.str || 0) * Math.min(1, (v / 70) ** 2) * 0.018;
    m.pitch = (m.pitch || 0) + (pitchT - (m.pitch || 0)) * Math.min(1, dt * 6);
    m.roll = (m.roll || 0) + (rollT - (m.roll || 0)) * Math.min(1, dt * 6);
    if (m.body) { m.body.rotation.z = -m.pitch; m.body.rotation.x = m.roll; }
    if (m.brake) m.brake.material.emissiveIntensity = (c.brk || 0) > 0.1 ? 14 : m.mats ? 0.5 : 0;
    if (m.discMat) {   // brake discs heat up under hard braking at speed and cool on the straights
      m.heat = Math.max(0, Math.min(1, (m.heat || 0) + ((c.brk || 0) * Math.min(1, v / 60) * 1.6 - (m.heat || 0) * 0.45) * dt));
      m.discMat.emissiveIntensity = m.heat * m.heat * 24;
    }
    const tag = `${c.pos ?? ""}|${c.name}|${isSel}`;
    if (tag !== m.tag) { m.tag = tag; drawTag(m, c, isSel); }
    m.label.visible = S.opts.labels && !(isSel && ["cockpit", "tcam", "wheel"].includes(curShot()));
  }
  for (const [id, m] of v3.cars) if (!seen.has(id)) { scene.remove(m.g); v3.cars.delete(id); }
}
function drawTag(m, c, isSel) {
  const x = m.lc.getContext("2d"), w = m.lc.width, h = m.lc.height;
  x.clearRect(0, 0, w, h);
  x.font = "700 34px 'Titillium Web', -apple-system, sans-serif";
  const name = (multi() ? c.name : (c.owner || c.name) || "").toUpperCase(), pos = String(c.pos ?? "–");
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

// ---------------------------------------------------------- pit crews: mechanics with wheel guns change all four tyres in the box
// Pure client-side theatre. The server only says "this car is in its box"; the crew, guns, jacks and tyres are drawn here,
// timed to the 2.4 s stop. People are a CC0 rigged human posed by a small IK rig; tools and tyres are instanced.
const CREW_MAX = MOBILE ? 2 : 4;                 // crews drawn at once (the ones nearest the camera): 17 skinned people each
const crews = new Map();                         // car id -> crew state
let crewGfx = null;
const HUB_Y = PIV.F[1], LIFT = 0.085;
// FL FR RL RR, same order as m.wheels: [x, side (+1 = garage side), +1 front / -1 rear, hub z]
const WHEELS = [[PIV.F[0], -1, 1, PIV.F[2]], [PIV.F[0], 1, 1, PIV.F[2]], [PIV.R[0], -1, -1, PIV.R[2]], [PIV.R[0], 1, -1, PIV.R[2]]];
const ROLES = [["gun", 0], ["gun", 1], ["gun", 2], ["gun", 3], ["off", 0], ["off", 1], ["off", 2], ["off", 3],
  ["on", 0], ["on", 1], ["on", 2], ["on", 3], ["fjack"], ["rjack"], ["lolli"], ["hold", -1], ["hold", 1]];
const WALK_T = 1.7;
// stop timeline (seconds stationary)
const TL = { gunA: 0.12, offA: 0.42, offB: 0.82, onA: 0.8, onB: 1.28, gunB: 1.3, gunC: 1.72 };

function buildCrewGfx() {
  const N = CREW_MAX * ROLES.length;
  const mk = (geo, mat, n, cast = true) => {
    const im = new THREE.InstancedMesh(geo, mat, n);
    im.castShadow = cast; im.frustumCulled = false; im.count = 0;
    im.setColorAt(0, new THREE.Color(1, 1, 1));   // create the colour buffer before the first compile
    scene.add(im); return im;
  };
  const cyl = (r1, r2, h, s) => new THREE.CylinderGeometry(r1, r2, h, s);
  const suit = std({ color: 0xffffff, roughness: 0.72 });
  const gunG = mergeGeos([cyl(0.055, 0.055, 0.3, 10).rotateZ(-Math.PI / 2).translate(0.15, 0, 0), cyl(0.042, 0.042, 0.12, 8).rotateZ(-Math.PI / 2).translate(0.36, 0, 0),
    new THREE.BoxGeometry(0.06, 0.16, 0.05).translate(0.06, -0.1, 0), new THREE.BoxGeometry(0.05, 0.05, 0.22).translate(0.2, 0.02, 0)]);
  const jackG = mergeGeos([cyl(0.035, 0.035, 1.6, 8).rotateZ(-Math.PI / 2).translate(0.8, 0, 0), cyl(0.03, 0.03, 0.5, 8).rotateX(Math.PI / 2).translate(1.6, 0, 0),
    new THREE.BoxGeometry(0.2, 0.08, 0.55).translate(0, 0.02, 0), cyl(0.07, 0.07, 0.05, 10).rotateX(Math.PI / 2).translate(0.25, -0.06, 0.2),
    cyl(0.07, 0.07, 0.05, 10).rotateX(Math.PI / 2).translate(0.25, -0.06, -0.2)]);
  const tyreG = mergeGeos([cyl(0.37, 0.37, 0.34, 22).rotateX(Math.PI / 2), cyl(0.33, 0.33, 0.36, 22).rotateX(Math.PI / 2)]);
  const ringG = mergeGeos([new THREE.RingGeometry(0.27, 0.31, 26).translate(0, 0, 0.182), new THREE.RingGeometry(0.27, 0.31, 26).rotateY(Math.PI).translate(0, 0, -0.182)]);
  crewGfx = {
    limb: mk(cyl(1, 1, 1, 7).translate(0, 0.5, 0), suit, N * 8 + CREW_MAX * 10),
    gun: mk(gunG, std({ color: 0xffffff, roughness: 0.35, metalness: 0.55 }), CREW_MAX * 4),
    jack: mk(jackG, std({ color: 0xffffff, roughness: 0.4, metalness: 0.45 }), CREW_MAX * 2),
    disc: mk(cyl(0.3, 0.3, 0.03, 22).rotateZ(Math.PI / 2), std({ color: 0xffffff, roughness: 0.4, emissive: 0xffffff, emissiveIntensity: 0.25 }), CREW_MAX),
    tyre: mk(tyreG, std({ color: 0x151515, roughness: 0.88 }), CREW_MAX * 8),
    ring: mk(ringG, std({ color: 0xffffff, roughness: 0.5, emissive: 0xffffff, emissiveIntensity: 0.15 }), CREW_MAX * 8, false),
  };
  crewGfx.list = Object.values(crewGfx);
}

// ---- tiny rig: everything is computed in the box's frame (x = car forward, z = garage side), then mapped to the world
const _F = new THREE.Matrix4(), _M = new THREE.Matrix4(), _Q = new THREE.Quaternion(), _S = new THREE.Vector3(), _UP = new THREE.Vector3(0, 1, 0);
const _c = new THREE.Color(), _dark = new THREE.Color(), gloves = new THREE.Color(0x15161a);
const V = (x, y, z) => new THREE.Vector3(x, y, z);
const ease = (k) => { k = Math.max(0, Math.min(1, k)); return k * k * (3 - 2 * k); };
const seg = (t, a, b) => ease((t - a) / (b - a));
function put(im, m, col) {   // add one instance (local matrix m) to an instanced mesh
  const i = im.count++;
  im.setMatrixAt(i, _M.multiplyMatrices(_F, m));
  if (col) im.setColorAt(i, col);
}
function limb(p0, p1, r, col) {
  _S.subVectors(p1, p0); const len = _S.length(); if (len < 1e-4) return;
  _Q.setFromUnitVectors(_UP, _S.divideScalar(len));
  put(crewGfx.limb, new THREE.Matrix4().compose(p0, _Q, new THREE.Vector3(r, len, r)), col);
}
function at(p, yaw, im, col, tilt = 0, roll = 0) {
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(roll, yaw, tilt, "YZX"));
  put(im, new THREE.Matrix4().compose(p, q, new THREE.Vector3(1, 1, 1)), col);
}
function twoBone(a, b, L1, L2, pole) {   // returns [joint, end] for a two-segment limb reaching from a toward b, bending toward pole
  const dir = b.clone().sub(a); let d = dir.length(); dir.divideScalar(d || 1);
  d = Math.min(d, L1 + L2 - 1e-3);
  const x = (L1 * L1 - L2 * L2 + d * d) / (2 * d), h = Math.sqrt(Math.max(0, L1 * L1 - x * x));
  const perp = pole.clone().addScaledVector(dir, -pole.dot(dir)).normalize();
  return [a.clone().addScaledVector(dir, x).addScaledVector(perp, h), a.clone().addScaledVector(dir, d)];
}
const yawTo = (fx, fz) => Math.atan2(-fz, fx);   // facing vector (box frame) -> rotation about y
// ---- the mechanics: Microsoft Rocketbox "Construction_Male_05" (MIT licence), hard hat and textures stripped.
// One skinned mesh per person, bones aimed by the same two-bone IK using the model's own bone lengths. Faceless and
// single-colour on purpose: the team colour, shaded only by the workwear's folds/pockets (normal + soft shade map);
// the head keeps its shape but no face texture.
let manProto = null;
const men = [], manMats = [];
const _qBox = new THREE.Quaternion(), _Finv = new THREE.Matrix4(), _pq = new THREE.Quaternion(), _yq = new THREE.Quaternion();
const BN = { hips: "Bip01 Pelvis", neck: "Bip01 Neck", head: "Bip01 Head" };
for (const x of ["L", "R"]) Object.assign(BN, { ["thigh" + x]: `Bip01 ${x} Thigh`, ["shin" + x]: `Bip01 ${x} Calf`, ["foot" + x]: `Bip01 ${x} Foot`,
  ["toe" + x]: `Bip01 ${x} Toe0`, ["upper" + x]: `Bip01 ${x} UpperArm`, ["fore" + x]: `Bip01 ${x} Forearm`, ["hand" + x]: `Bip01 ${x} Hand` });
const bk = (n) => n.replace(/[.\s_]/g, "");   // GLTFLoader rewrites node names ("Bip01 L Thigh" -> "Bip01_L_Thigh")
let manTex = null;
new GLTFLoader().load("/assets/mechanic.glb", (g) => { manProto = prepMan(g.scene); }, undefined, (e) => console.warn("crew model failed to load", e));
function findBones(o) {
  const b = { __meshes: [] };
  o.traverse((x) => { if (x.isBone) b[bk(x.name)] = x; if (x.isSkinnedMesh) b.__meshes.push(x); });
  for (const k in BN) b[k] = b[bk(BN[k])];
  return b;
}
function prepMan(root) {
  const b = findBones(root);
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  root.scale.multiplyScalar(1.78 / (box.max.y - box.min.y)); root.updateMatrixWorld(true);
  box.setFromObject(root);
  const W = (n) => b[n].getWorldPosition(new THREE.Vector3()), WQ = (n) => b[n].getWorldQuaternion(new THREE.Quaternion());
  const f0 = W("toeL").sub(W("footL")).setY(0);
  const corr = new THREE.Quaternion().setFromAxisAngle(_UP, -Math.atan2(-f0.z, f0.x));   // rotate so the model faces +x
  const rest = {};
  for (const [n, c] of [["hips", "neck"], ["thighL", "shinL"], ["shinL", "footL"], ["thighR", "shinR"], ["shinR", "footR"],
    ["upperL", "foreL"], ["foreL", "handL"], ["upperR", "foreR"], ["foreR", "handR"], ["footL"], ["footR"], ["head"]]) {
    rest[n] = { q: corr.clone().multiply(WQ(n)), d: c ? W(c).sub(W(n)).applyQuaternion(corr).normalize() : null };
  }
  const len = (a, c) => W(a).distanceTo(W(c)), floor = box.min.y;
  const tl = new THREE.TextureLoader();
  const tex = (u, srgb) => { const t = tl.load(u); t.flipY = false; if (srgb) t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4; return t; };
  manTex = { shade: tex("/assets/mech_shade.jpg", true), normal: tex("/assets/mech_normal.jpg", false) };
  return { root, rest, leftSign: Math.sign(W("thighL").sub(W("hips")).applyQuaternion(corr).z) || -1,
    hipH: W("hips").y - floor, ankle: W("footL").y - floor,
    thigh: len("thighL", "shinL"), shin: len("shinL", "footL"), upper: len("upperL", "foreL"), fore: len("foreL", "handL") + 0.07 };
}
function ensureMen() {
  if (men.length || !manProto) return;
  for (let j = 0; j < CREW_MAX; j++) manMats.push({
    body: new THREE.MeshStandardMaterial({ color: 0xffffff, map: manTex.shade, normalMap: manTex.normal, normalScale: new THREE.Vector2(1.2, 1.2), roughness: 0.78 }),
    head: new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.7 }),
    set(c) { this.body.color.set(c); this.head.color.set(c); },
  });
  for (let i = 0; i < CREW_MAX * ROLES.length; i++) {
    const o = skClone(manProto.root), b = findBones(o), mm = manMats[Math.floor(i / ROLES.length)];
    for (const m of b.__meshes) {
      m.material = /head/i.test(m.material.name) ? mm.head : mm.body;
      m.castShadow = true; m.frustumCulled = false;
    }
    o.visible = false; scene.add(o); o.updateMatrixWorld(true);
    men.push({ o, b });
  }
}
function setBone(bone, qB, posB) {   // orientation (and optionally position) given in the box frame
  const par = bone.parent;
  if (posB) bone.position.copy(par.worldToLocal(posB.clone().applyMatrix4(_F)));
  par.getWorldQuaternion(_pq);
  bone.quaternion.copy(_pq.invert().multiply(_qBox.clone().multiply(qB)));
  bone.updateMatrixWorld(true);
}
function aim(man, n, dirB, posB) {   // point bone n along dirB, twisting as little as possible from its rest pose
  const r = manProto.rest[n];
  const q = new THREE.Quaternion().setFromUnitVectors(r.d.clone().applyQuaternion(_yq), dirB.clone().normalize()).multiply(_yq.clone().multiply(r.q));
  setBone(man.b[n], q, posB);
}
const boneB = (man, n) => man.b[n].getWorldPosition(new THREE.Vector3()).applyMatrix4(_Finv);
// one mechanic. f: {x, z, yaw, crouch, lean, hands:[L,R] (Vector3 or null), walk (phase, or null)}. Returns the hand positions.
function poseMan(man, f, suit) {
  const M = manProto;
  _yq.setFromAxisAngle(_UP, f.yaw);
  const fwd = V(Math.cos(f.yaw), 0, -Math.sin(f.yaw)), lat = V(Math.sin(f.yaw), 0, Math.cos(f.yaw));
  const root = V(f.x, 0, f.z), walking = f.walk != null;
  const stride = walking ? Math.sin(f.walk) * 0.26 : 0, bob = walking ? Math.abs(Math.cos(f.walk)) * 0.03 : 0;
  const crouch = f.crouch || 0, hipH = M.hipH * (1 - crouch * 0.44) + bob;
  const lean = f.lean || 0, tdir = _UP.clone().multiplyScalar(Math.cos(lean)).addScaledVector(fwd, Math.sin(lean));
  man.o.visible = true;
  man.o.updateMatrixWorld(true);
  aim(man, "hips", tdir, root.clone().setY(hipH).addScaledVector(fwd, -crouch * 0.06));
  for (const sd of [-1, 1]) {
    const n = sd === M.leftSign ? "L" : "R";
    const hip = boneB(man, "thigh" + n);
    const foot = root.clone().addScaledVector(lat, sd * 0.12).addScaledVector(fwd, sd * stride + crouch * 0.22).setY(M.ankle);
    const [knee, end] = twoBone(hip, foot, M.thigh, M.shin, fwd.clone().addScaledVector(lat, sd * 0.15));
    aim(man, "thigh" + n, knee.clone().sub(hip));
    aim(man, "shin" + n, end.clone().sub(knee));
    setBone(man.b["foot" + n], _yq.clone().multiply(M.rest["foot" + n].q));
  }
  const hands = [];
  [-1, 1].forEach((sd, i) => {
    const n = sd === M.leftSign ? "L" : "R";
    const sh = boneB(man, "upper" + n);
    const tgt = (f.hands && f.hands[i]) || sh.clone().add(V(0, -0.58, 0)).addScaledVector(fwd, 0.08 - (walking ? sd * stride * 0.7 : 0)).addScaledVector(lat, sd * 0.1);
    const [elb, hand] = twoBone(sh, tgt, M.upper, M.fore, V(0, -0.6, 0).addScaledVector(lat, sd * 0.55).addScaledVector(fwd, -0.35));
    aim(man, "upper" + n, elb.clone().sub(sh));
    aim(man, "fore" + n, hand.clone().sub(elb));
    hands.push(hand);
  });
  return hands;
}

// where each mechanic stands, what they hold, at time s into the stop (s < 0: waiting for the car; rel >= 0: car released)
function crewPose(role, k, s, D, rel, lift) {
  const R = { tyres: [] };
  const relK = rel >= 0 ? ease(rel / 0.45) : 0;
  if (role === "gun") {
    const [wx, sd, , hz] = WHEELS[k];
    const engaged = (s >= TL.gunA && s < TL.offA + 0.05) || (s >= TL.gunB && s < TL.gunC);
    const out = engaged ? 0 : s >= TL.gunC ? 0.32 : 0.16;
    const nutZ = sd * (hz + 0.2 + out), hubY = HUB_Y + lift;
    const z = sd * (1.85 + relK * 0.45);
    const done = s >= TL.gunC + 0.08;
    R.fig = { x: wx, z, yaw: yawTo(0, -sd), crouch: 0.95 * (1 - relK), lean: 0.45 * (1 - relK) };
    const grip = V(wx, hubY + 0.06, nutZ + sd * 0.36);
    R.fig.hands = [grip.clone().add(V(0, 0.02, 0)), done && rel < 0 ? V(wx + 0.1, 1.55, z - sd * 0.15) : grip.clone().add(V(0, -0.08, 0))];
    if (rel >= 0) R.fig.hands = [V(wx, 0.62, z - sd * 0.32), null];
    R.gun = { p: rel >= 0 ? R.fig.hands[0].clone() : V(wx, hubY, nutZ + sd * 0.42), dir: -sd, spin: engaged };
  } else if (role === "off") {
    const [wx, sd, e, hz] = WHEELS[k];
    const u = seg(s, TL.offA, TL.offB);
    const hub = V(wx, HUB_Y + lift, sd * hz);
    const tp = hub.clone().add(V(e * 0.75 * u, 0.12 * u, sd * 1.15 * u));
    const x = wx + e * (0.72 + 0.55 * u + relK * 0.3), z = sd * (1.5 + 0.85 * u + relK * 0.3);
    R.fig = { x, z, yaw: yawTo(tp.x - x, tp.z - z), crouch: 0.45 - 0.2 * u, lean: 0.3 };
    if (s >= TL.offA) {
      R.tyres.push({ p: tp, old: true });
      R.fig.hands = [tp.clone().add(V(-0.2, 0.18, sd * 0.1)), tp.clone().add(V(0.2, 0.18, sd * 0.1))];
    } else R.fig.hands = [hub.clone().add(V(e * 0.32, 0.22, sd * 0.32)), hub.clone().add(V(e * 0.05, 0.36, sd * 0.32))];
  } else if (role === "on") {
    const [wx, sd, e, hz] = WHEELS[k];
    const u = seg(s, TL.onA, TL.onB), back = Math.max(seg(s, TL.onB + 0.1, TL.onB + 0.45), relK);
    const hub = V(wx, HUB_Y + lift, sd * hz), ready = V(wx - e * 0.65, HUB_Y + 0.14, sd * 1.8);
    const tp = ready.clone().lerp(hub, u);
    const x = wx - e * (1.0 - 0.4 * u + 0.35 * back), z = sd * (2.05 - 0.45 * u + 0.5 * back);
    R.fig = { x, z, yaw: yawTo(tp.x - x, tp.z - z), crouch: (0.35 + 0.15 * u) * (1 - back), lean: 0.3 * (1 - back) };
    if (s < TL.onB) {
      R.tyres.push({ p: tp, old: false });
      R.fig.hands = [tp.clone().add(V(-0.2, 0.2, sd * 0.12)), tp.clone().add(V(0.2, 0.2, sd * 0.12))];
    }
  } else if (role === "fjack") {
    const inK = seg(s, 0, 0.12), up = lift / LIFT;
    const cradle = V(3.25 - 0.6 * inK, 0.1 + lift * 1.1, 0);
    const a = 0.55 - 0.3 * up, dir = V(Math.cos(a), Math.sin(a), 0);
    const aside = relK;
    const handle = cradle.clone().addScaledVector(dir, 1.6);
    const off = V(0.3 * aside, 0, 2.6 * aside);
    R.jack = { p: cradle.clone().add(off), dir };
    R.fig = { x: handle.x + 0.55 + off.x, z: off.z, yaw: Math.PI, crouch: 0.15 + 0.45 * up, lean: 0.25 + 0.35 * up,
      hands: [handle.clone().add(V(0, 0, -0.2)).add(off), handle.clone().add(V(0, 0, 0.2)).add(off)] };
  } else if (role === "rjack") {
    const inK = seg(s, 0, 0.3), up = lift / LIFT, back = relK;
    const cradle = V(-2.95, 0.12 + lift * 1.1, 0), a = 0.55 - 0.3 * up, dir = V(-Math.cos(a), Math.sin(a), 0);
    const handle = cradle.clone().addScaledVector(dir, 1.6);
    const wait = V(-4.6, 0, 2.6);
    const home = V(handle.x - 0.55 - back * 0.6, 0, 0);
    const p = wait.clone().lerp(home, inK);
    R.fig = { x: p.x, z: p.z, yaw: 0, crouch: 0.15 + 0.45 * up, lean: 0.25 + 0.35 * up, walk: inK > 0 && inK < 1 ? s * 18 : null };
    if (inK >= 1) { R.jack = { p: cradle, dir }; R.fig.hands = [handle.clone().add(V(0, 0, -0.2)), handle.clone().add(V(0, 0, 0.2))]; }
  } else if (role === "lolli") {
    const go = rel >= 0 || s >= D - 0.12;
    const tilt = go ? 0 : 1.05, aside = relK;
    const x = 6.3 + aside * 0.4, z = -0.3 + aside * 2.6;
    const hand = V(x - 0.38, 1.12, z);
    const pdir = V(-Math.sin(tilt), Math.cos(tilt), 0);
    R.pole = { a: hand.clone().addScaledVector(pdir, -0.25), b: hand.clone().addScaledVector(pdir, 1.55), green: go };
    R.fig = { x, z, yaw: Math.PI, crouch: 0, lean: 0.08, hands: [hand.clone().add(V(0, -0.05, -0.06)), hand.clone().addScaledVector(pdir, 0.3).add(V(0, 0, 0.06))] };
  } else if (role === "hold") {
    const sd = k, back = relK;
    R.fig = { x: -0.35, z: sd * (1.45 + 0.45 * back), yaw: yawTo(0, -sd), crouch: 0.3 * (1 - back), lean: 0.42 * (1 - back) };
    if (rel < 0) R.fig.hands = [V(-0.55, 0.74 + lift, sd * 0.72), V(-0.1, 0.74 + lift, sd * 0.72)];
  }
  return R;
}

const _tc = new THREE.Color();
function drawCrew(cr, now, slot) {
  const b = cr.frame;
  _F.makeRotationY(b.h).setPosition(b.x, 0, -b.y); _Finv.copy(_F).invert(); _qBox.setFromAxisAngle(_UP, b.h);
  if (manMats[slot]) manMats[slot].set(cr.color);
  const suit = _c.set(cr.color), legs = _dark.copy(suit).multiplyScalar(0.035).add(_tc.setRGB(0.012, 0.013, 0.016));
  const s = cr.stopT, D = cr.dur, rel = cr.relT;
  const lift = LIFT * (s > 0 ? seg(s, 0.1, 0.28) * (1 - seg(s, D - 0.32, D - 0.08)) : 0) * (rel >= 0 ? 1 - seg(rel, 0, 0.1) : 1);
  cr.lift = lift;
  ROLES.forEach(([role, k], i) => {
    const P0 = crewPose(role, k, s, D, rel, lift);
    let f = P0.fig, dx = 0, dz = 0;
    // walking out of the garage before the car arrives, and back in afterwards
    const spawn = V(f.x * 0.55 + (i % 3 - 1) * 0.6, 0, 4.6 + (i % 2) * 0.8);
    const outK = Math.min(1, Math.max(0, (cr.outT - i * 0.045) / WALK_T)), backK = cr.backT >= 0 ? Math.min(1, Math.max(0, (cr.backT - (i % 5) * 0.08) / WALK_T)) : 0;
    let w = 1;
    if (outK < 1) w = ease(outK); else if (backK > 0) w = 1 - ease(backK);
    if (w < 1) {
      if (cr.backT >= 0 && backK >= 1) return;   // back inside
      const nx = spawn.x + (f.x - spawn.x) * w, nz = spawn.z + (f.z - spawn.z) * w;
      dx = nx - f.x; dz = nz - f.z;
      const mx = (f.x - spawn.x) * (cr.backT >= 0 ? -1 : 1), mz = (f.z - spawn.z) * (cr.backT >= 0 ? -1 : 1);
      f = Object.assign({}, f, { x: nx, z: nz, yaw: yawTo(mx, mz), crouch: 0, lean: 0.05, walk: (cr.outT + cr.backT + i) * 9 });
      if (role !== "on" && role !== "off") f.hands = null;
    }
    const sh = V(dx, 0, dz);
    if (f.hands) f.hands = f.hands.map((h) => h && h.clone().add(sh));
    const man = men[slot * ROLES.length + i];
    const hands = man ? poseMan(man, f, suit) : [V(f.x, 1, f.z), V(f.x, 1, f.z)];
    const mid = hands[0].clone().add(hands[1]).multiplyScalar(0.5);
    if (P0.gun) {
      const g = P0.gun, p = w < 1 ? hands[0].clone() : g.p.clone();
      const jit = g.spin ? Math.sin(now * 0.09 + i) * 0.006 : 0;
      at(p.add(V(jit, jit, 0)), w < 1 ? f.yaw : (g.dir > 0 ? -Math.PI / 2 : Math.PI / 2), crewGfx.gun, suit, 0, g.spin ? now * 0.05 : 0);
      // air line down to the floor and away to the garage
      const back = p.clone().add(V(0, -0.02, g.dir < 0 ? 0.05 : -0.05)), fl = V(p.x, 0.03, p.z + 0.35);
      limb(back, fl, 0.022, _tc.set(0x111111)); limb(fl, V(p.x + 0.4, 0.03, 4.2), 0.022, _tc.set(0x111111));
    }
    if (P0.jack && w >= 1) {
      const j = P0.jack, q = _Q.setFromUnitVectors(V(1, 0, 0), j.dir.clone().normalize());
      put(crewGfx.jack, new THREE.Matrix4().compose(j.p, q, new THREE.Vector3(1, 1, 1)), suit);
    }
    if (P0.pole) {
      const pl = P0.pole;
      if (w < 1) { pl.a = pl.a.clone().add(sh); pl.b = pl.b.clone().add(sh); }
      limb(pl.a, pl.b, 0.022, _tc.set(0x1a1a1a));
      at(pl.b, Math.PI, crewGfx.disc, _tc.set(pl.green ? 0x22dd55 : 0xff2a2a));
    }
    for (const t of P0.tyres) {
      const p = w < 1 ? mid.clone().add(V(0, -0.12, 0)) : t.p;
      const comp = t.old ? cr.oldTyre : cr.newTyre;
      at(p, 0, crewGfx.tyre);
      at(p, 0, crewGfx.ring, _tc.setHex(TYRE_HEX[comp] || 0xffd21f));
    }
  });
}

function updateCrews(cars, dt, now) {
  if (!T || !T.pit || !T.pit.boxes) return;
  if (!crewGfx) buildCrewGfx();
  const srvNow = Date.now() / 1000 + (S.race.skew || 0);
  // only the grid waits for lights out. In quali S.race.at is when the session ENDS, so it's always ahead: holding on it
  // froze every crew for the whole session (cars parked, nobody moved)
  const gridHold = S.race.phase !== "quali" && S.race.at && S.race.at > srvNow;
  const seen = new Set();
  for (const c of cars) {
    const b = c.slot != null && T.pit.boxes[c.slot];
    if (!b) continue;
    const d = Math.hypot(c.x - b.x, c.y - b.y), v = c.v || 0;
    let cr = crews.get(c.id);
    const inPit = c.st === "pit_in" || c.st === "boxed";
    if (!cr) {
      if (!(c.st === "boxed" || (c.st === "pit_in" && d < 160))) continue;
      cr = { id: c.id, frame: { x: b.x, y: b.y, h: b.heading }, outT: c.st === "boxed" && d < 2 ? 99 : 0, stopT: 0, relT: -1, backT: -1,
        dur: 2.4, color: c.color || "#888", oldTyre: c.tyre, newTyre: c.next, cued: false, lift: 0 };
      crews.set(c.id, cr);
    }
    seen.add(c.id);
    cr.color = c.color || cr.color;
    cr.outT += dt;
    const held = gridHold;
    const stopped = inPit && v < 0.4 && d < 2.5;
    if (cr.relT < 0 && cr.backT < 0) {
      if (!cr.cued && c.st === "pit_in" && d < 45 && v > 0.4 && !held) {   // the car's arriving: tell the director
        cr.cued = true;
        director.events.push({ kind: "stop", id: c.id, at: now, prio: 4, text: `${dname(c)} · PIT STOP${c.pen > 0.05 && S.race.phase === "race" ? ` · ${Math.round(c.pen)}s PENALTY TO SERVE` : ""}` });
      }
      if (stopped) {
        cr.frame.x = c.x; cr.frame.y = c.y; cr.frame.h = c.h;   // lock exactly onto where the car stopped
        if (cr.stopT === 0) { cr.oldTyre = c.tyre; cr.newTyre = TYRE_HEX[c.next] ? c.next : "medium"; cr.dur = 2.4 + 6 * (c.dmg || 0); }
        // serving a time penalty: the crew stands back until it's done (the stop clock on screen says why)
        if (c.psv > 0) { cr.penT = (cr.penT || 0) + dt; cr.stopT = Math.max(cr.stopT, 1e-6); cr.serving = true;
          if (S.selected === c.id && director.shot.startsWith("pit") && c.psv < 20) director.until = Math.max(director.until, now + 1500); }
        else if (!held) { cr.serving = false; cr.stopT += dt; }
      } else if (cr.stopT > 0 && (v > 0.4 || c.st === "pit_out" || c.st === "track")) {
        cr.relT = 0;
        if (S.selected === c.id && director.shot.startsWith("pit")) director.until = Math.min(director.until, now + 1600);
        if (S.selected === c.id && director.shot.startsWith("pit")) showCaption(`${dname(c)} · ${Math.max(cr.stopT + (cr.penT || 0), 2).toFixed(1)}s STOP${cr.penT > 0.5 ? ` (${Math.round(cr.penT)}s PENALTY)` : ""}`, "stop");
      } else if (cr.stopT === 0 && !inPit) cr.backT = 0;   // never stopped (left the lane): stand down
    } else if (cr.relT >= 0) {
      cr.relT += dt;
      if (cr.relT > 2.2 && cr.backT < 0) cr.backT = 0;
    }
    if (cr.backT >= 0) { cr.backT += dt; if (cr.backT > WALK_T + 1.6) { crews.delete(c.id); continue; } }
    // the car itself: up on the jacks, wheels off while the tyres are swapped
    const m = v3.cars.get(c.id);
    if (m && cr.stopT > 0 && cr.relT < 0) {
      m.g.position.y += cr.lift;
      m.wheels.forEach((w, i) => {
        w.spin.visible = !(cr.stopT >= TL.offA && cr.stopT < TL.onB);
        if (cr.stopT >= TL.onB) w.ring.material.color.setHex(TYRE_HEX[cr.newTyre] || 0xffffff);
      });
    } else if (m && cr.relT >= 0) {
      m.g.position.y += cr.lift;
      for (const w of m.wheels) { w.spin.visible = true; if (c.st !== "track") w.ring.material.color.setHex(TYRE_HEX[cr.newTyre] || 0xffffff); }
    }
  }
  for (const [id, cr] of crews) if (!seen.has(id)) { const m = v3.cars.get(id); if (m) for (const w of m.wheels) w.spin.visible = true; crews.delete(id); }
  // draw the nearest few
  for (const im of crewGfx.list) im.count = 0;
  const cam = camera.position, list = [...crews.values()].map((cr) => [cr, Math.hypot(cam.x - cr.frame.x, cam.z + cr.frame.y)])
    .filter(([, dd]) => dd < 420).sort((a, b) => a[1] - b[1]).slice(0, v3.low ? 1 : CREW_MAX);
  ensureMen();
  for (const m of men) m.o.visible = false;
  list.forEach(([cr], j) => drawCrew(cr, now, j));
  for (const im of crewGfx.list) { im.instanceMatrix.needsUpdate = true; if (im.instanceColor) im.instanceColor.needsUpdate = true; }
}
v3.crews = crews;

// ---------------------------------------------------------- director: watches the race and cuts to the action
// Events (overtakes, contact, slides, off-tracks, pit stops) outrank the idle rotation (battles, leader).
const multi = () => ((S.latest && S.latest.cars_per_player) || 1) > 1;
const director = { until: 0, minUntil: 0, prio: 0, shot: "tv", recent: [], manual: 0, pan: null,
  prev: new Map(), events: [], pairs: new Map(), contacts: [] };
v3.director = director;
on("lock", () => { director.until = 0; });   // locked: cut to the car now; unlocked: the director picks the action now
function curShot() { return v3.cam === "auto" ? director.shot : v3.cam; }
const dname = (c) => (multi() ? c.name : c.owner || c.name || "").toUpperCase();
function detectEvents(cars, now) {
  const byPos = new Map(cars.map((c) => [c.pos, c]));
  for (const c of cars) {
    const p = director.prev.get(c.id) || {};
    const onTrack = c.st === "track", v = c.v || 0;
    // overtake: this car moved up one place and the car now behind it was the one ahead
    if (p.pos != null && c.pos != null && c.pos < p.pos && onTrack) {
      const victim = byPos.get(c.pos + 1), vp = victim && director.prev.get(victim.id);
      if (victim && vp && vp.pos === c.pos && victim.st === "track" && Math.hypot(victim.x - c.x, victim.y - c.y) < 80) {
        const key = c.id + ">" + victim.id, back = victim.id + ">" + c.id;
        if (now - (director.pairs.get(key) || 0) > 8000 && now - (director.pairs.get(back) || 0) > 3000) {
          director.pairs.set(key, now);
          director.events.push({ kind: "pass", id: c.id, other: victim.id, at: now, prio: 5 + (c.pos <= 3 ? 2 : 0),
            text: `OVERTAKE · ${dname(c)} takes P${c.pos} from ${dname(victim)}` });
          emit("flash", { id: c.id, dir: "up" }); emit("flash", { id: victim.id, dir: "down" });
        }
      }
    }
    if (c.slide && !p.slide && v > 12 && onTrack) director.events.push({ kind: "slide", id: c.id, at: now, prio: 6, text: `${dname(c)} · LOSES THE REAR` });
    if (c.surf === "grass" && p.surf !== "grass" && v > 18 && onTrack) director.events.push({ kind: "off", id: c.id, at: now, prio: 5, text: `${dname(c)} · OFF THE TRACK` });
    if (c.st === "pit_in" && p.st === "track") director.events.push({ kind: "pit", id: c.id, at: now, prio: 2, text: `${dname(c)} · INTO THE PITS` });
    director.prev.set(c.id, { pos: c.pos, slide: c.slide, surf: c.surf, st: c.st });
  }
  for (const sp of director.contacts.splice(0)) {   // sparks = contact: find who
    let best = null, bd = 18;
    for (const c of cars) { const d = Math.hypot(c.x - sp.x, c.y - sp.y); if (d < bd) { bd = d; best = c; } }
    if (best && sp.p > 0.15) director.events.push({ kind: "contact", id: best.id, at: now, prio: 8 + sp.p * 2, text: `CONTACT · ${dname(best)}` });
  }
  director.events = director.events.filter((e) => now - e.at < 2500).slice(-20);
}
const SHOTS = {
  contact: { shots: ["tv", "heli", "tv"], hold: 6000 }, slide: { shots: ["tv", "heli", "chase"], hold: 5500 },
  off: { shots: ["tv", "heli"], hold: 5000 }, pass: { shots: ["chase", "tv", "heli", "wheel", "tv"], hold: 6500 },
  pit: { shots: ["tv", "heli"], hold: 5000 }, stop: { shots: ["pitcam", "pitwide", "pitfront", "pitcam"], hold: 6500 }, battle: { shots: ["chase", "tv", "wheel", "tcam", "heli", "tv"], hold: 8500 },
  leader: { shots: ["tv", "tcam", "cockpit", "heli", "chase", "tv"], hold: 9000 }, quali: { shots: ["tv", "chase", "tcam", "tv", "heli"], hold: 7000 },
  grid: { shots: ["heli", "tv"], hold: 7000 }, solo: { shots: ["tv", "chase", "heli", "tcam"], hold: 8000 },
};
function pickShot(kind) {
  const opts2 = SHOTS[kind].shots.filter((s) => s !== director.shot && !director.recent.slice(-1).includes(s));
  const list = opts2.length ? opts2 : SHOTS[kind].shots;
  return list[Math.floor(Math.random() * list.length)];
}
function cutTo(car, kind, now, prio, text, cars) {
  const shot = pickShot(kind), prevSel = cars.find((c) => c.id === S.selected);
  // nearby action: pan the camera there instead of a hard cut
  const pan = camera && prevSel && car.id !== prevSel.id && Math.hypot(car.x - prevSel.x, car.y - prevSel.y) < 220 && (kind === "slide" || kind === "contact" || kind === "off" || kind === "pass");
  if (pan) director.pan = { p: camera.position.clone(), t: smooth ? smooth.t.clone() : P(prevSel.x, prevSel.y), start: now, dur: 850 };
  else director.pan = null;
  select(car.id, "director"); director.shot = shot; director.recent = director.recent.concat(shot).slice(-3);
  director.prio = prio; director.minUntil = now + (prio >= 5 ? 2500 : 3800);
  director.until = now + SHOTS[kind].hold * (0.85 + Math.random() * 0.3);
  smooth = null;
  showCaption(text, kind);
}
function runDirector(cars, now) {
  if (!cars.length) return;
  detectEvents(cars, now);
  if (v3.cam === "orbit" && now > director.manual) setCam("auto");
  if (v3.cam !== "auto") { if (S.selBy !== "user" && FIXED.includes(v3.cam)) { /* keep the car */ } return; }
  const byId = new Map(cars.map((c) => [c.id, c]));
  const locked = S.locked != null ? byId.get(S.locked) : null;
  if (locked) {   // the viewer locked onto a car: stay on it whatever happens elsewhere, just vary the shot
    if (S.selected !== locked.id || now > director.until) cutTo(locked, "solo", now, 1, "", cars);
    return;
  }               // (a locked car that isn't out, e.g. a #2 car in the garage during qualifying: the director covers
                  // the session and cuts back to it when it's out again)
  const phase = S.race.phase;
  // the most important fresh event wins if it outranks what we're on (or the current shot has run its minimum)
  let ev = null;
  for (const e of director.events) if (!e.used && byId.get(e.id) && (!ev || e.prio > ev.prio || (e.prio === ev.prio && e.at > ev.at))) ev = e;
  if (ev && (ev.prio > director.prio + 0.5 || now > director.minUntil)) {
    ev.used = true;
    return cutTo(byId.get(ev.id), ev.kind, now, ev.prio, ev.text, cars);
  }
  if (now < director.until) return;
  // nothing happening: the closest fight on track, else the leader, sometimes someone else
  const ranked = cars.filter((c) => c.pos != null && c.st === "track").sort((a, b) => a.pos - b.pos);
  if (phase === "grid") { const pole = ranked[0] || cars[0]; return cutTo(pole, "grid", now, 0, "", cars); }
  let best = null, bestScore = 0;
  for (let i = 1; i < ranked.length; i++) {
    const a = ranked[i - 1], b = ranked[i], d = Math.hypot(a.x - b.x, a.y - b.y);
    if (d > 45) continue;
    const score = (45 - d) + (b.pos <= 3 ? 25 : b.pos <= 6 ? 10 : 0) + (b.id === S.selected ? -12 : 0);
    if (score > bestScore) { bestScore = score; best = [b, a]; }
  }
  if (best && Math.random() < 0.85) return cutTo(best[0], "battle", now, 1, `BATTLE FOR P${best[1].pos} · ${dname(best[0])} on ${dname(best[1])}`, cars);
  const pick = Math.random() < 0.6 || !ranked.length ? (ranked[0] || cars[0]) : ranked[Math.floor(Math.random() * ranked.length)];
  cutTo(pick, "leader", now, 0, pick.pos === 1 ? `LEADER · ${dname(pick)}` : "", cars);
}
function showCaption(text, kind) {
  if (text) emit("director", { kind, text, id: S.selected });
}

// ---------------------------------------------------------- cameras
const tmp = new THREE.Vector3();
function place(c, dt) {
  const fwd = c ? new THREE.Vector3(Math.cos(c.h), 0, -Math.sin(c.h)) : null, side = c ? new THREE.Vector3(Math.sin(c.h), 0, Math.cos(c.h)) : null;
  const pos = c ? P(c.x, c.y) : null;
  let fov = 60, want, target, lerpK = 1;
  const shot = c ? curShot() : "orbit";
  switch (shot) {
    case "chase": want = pos.clone().addScaledVector(fwd, -10.5).add(tmp.set(0, 3.0, 0)); target = pos.clone().addScaledVector(fwd, 7).add(tmp.set(0, 1.1, 0)); fov = 56 + Math.min(10, (c.v || 0) / 9); lerpK = 1 - Math.exp(-dt * 7); break;
    case "cockpit": want = pos.clone().addScaledVector(fwd, 0.02).add(tmp.set(0, 0.8, 0)); target = want.clone().addScaledVector(fwd, 20).add(tmp.set(0, -0.6, 0)); fov = 74 + Math.min(8, (c.v || 0) / 12); break;   // want = the NOVA driver's eyes
    case "tcam": want = pos.clone().addScaledVector(fwd, -1.05).add(tmp.set(0, 1.32, 0)); target = want.clone().addScaledVector(fwd, 20).add(tmp.set(0, -1.1, 0)); fov = 64; break;
    case "wheel": want = pos.clone().addScaledVector(fwd, -0.9).addScaledVector(side, 1.05).add(tmp.set(0, 0.42, 0)); target = want.clone().addScaledVector(fwd, 20).add(tmp.set(0, 0.1, 0)); fov = 70; break;
    case "pitcam": case "pitwide": case "pitfront": {   // fixed cameras on the pit box: the car drives into frame
      const cr = crews.get(c.id), bx = T.pit && T.pit.boxes && T.pit.boxes[c.slot];
      const b = cr ? cr.frame : bx ? { x: bx.x, y: bx.y, h: bx.heading } : { x: c.x, y: c.y, h: c.h };
      const o = P(b.x, b.y), bf = new THREE.Vector3(Math.cos(b.h), 0, -Math.sin(b.h)), bs = new THREE.Vector3(Math.sin(b.h), 0, Math.cos(b.h));
      if (shot === "pitcam") { want = o.clone().addScaledVector(bf, 7.2).addScaledVector(bs, -6.2).add(tmp.set(0, 1.8, 0)); target = o.clone().addScaledVector(bf, -0.4).addScaledVector(bs, 0.6).add(tmp.set(0, 0.5, 0)); fov = 44; }
      else if (shot === "pitwide") { want = o.clone().addScaledVector(bf, -7.5).addScaledVector(bs, -8.5).add(tmp.set(0, 5.2, 0)); target = o.clone().addScaledVector(bf, 0.6).addScaledVector(bs, 0.6).add(tmp.set(0, 0.3, 0)); fov = 46; }
      else { want = o.clone().addScaledVector(bf, 13).addScaledVector(bs, -4.4).add(tmp.set(0, 1.05, 0)); target = o.clone().addScaledVector(bs, 0.3).add(tmp.set(0, 0.55, 0)); fov = 27; }
      break;
    }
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
  const pn = director.pan;
  if (pn && v3.cam === "auto") {   // whip-pan from the old view to the new action
    const k = Math.min(1, (performance.now() - pn.start) / pn.dur), e = k * k * (3 - 2 * k);
    if (k >= 1) director.pan = null;
    else {
      const tp = pn.t.clone().lerp(smooth.t, e);
      camera.position.copy(pn.p).lerp(smooth.p, Math.min(1, e * 1.15)); camera.lookAt(tp);
    }
  }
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

// ---------------------------------------------------------- race-start lights on the gantry
function updateGantry() {
  if (!gantryLights.length) return;
  const left = S.race.at - (Date.now() / 1000 + S.race.skew);
  const lit = S.race.phase !== "quali" && left > 0 && left <= 5 ? Math.min(5, 6 - Math.ceil(left)) : 0;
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
  if (mbRT) { const pr = renderer.getPixelRatio(); mbRT.setSize(Math.max(1, Math.round(r.width * pr)), Math.max(1, Math.round(r.height * pr))); }
}
window.addEventListener("resize", onResize);

// quality governor: scale render resolution with measured frame time (ignores throttled/background frames)
const gov = { ema: 16, at: 0, max: MOBILE ? 1.5 : Math.min(2, window.devicePixelRatio || 1), min: MOBILE ? 0.75 : 1, aoOff: false };
gov.hi = { max: gov.max, min: gov.min };
gov.lo = { max: MOBILE ? 0.75 : 1, min: MOBILE ? 0.6 : 0.75 };
function govern(dt, now) {
  if (dt <= 0 || dt > 0.1 || document.hidden) return;
  gov.ema += (dt * 1000 - gov.ema) * 0.05;
  if (now - gov.at < 1500) return;
  const pr = renderer.getPixelRatio();
  let next = pr;
  if (gov.ema > 21 && pr > gov.min) next = Math.max(gov.min, pr - 0.25);
  else if (gov.ema < 13 && pr < gov.max) next = Math.min(gov.max, pr + 0.25);
  if (gov.ema > 19 && v3.ao && v3.ao.enabled) { v3.ao.enabled = false; gov.aoOff = true; gov.at = now; return; }   // AO goes before resolution does
  if (next !== pr) { gov.at = now; renderer.setPixelRatio(next); onResize(); v3.bloom && (v3.bloom.enabled = next >= 1 && !v3.low && gfx.bloom); }
  else if (now - gov.at > 1500) gov.at = now - 1000;
}
v3.gov = gov;
// v3.low is the old lighter-picture tier: lower resolution, no shadow map, ambient occlusion, bloom or speed blur, the
// low-poly car at every distance, one pit crew drawn. Stream quality (js/quality.js) is about the feed and no longer
// sets it: a slow connection says nothing about the GPU, and the frame-time governor above already backs the
// resolution and AO off on a slow machine. How the picture is drawn is the graphics settings panel's job
// (js/graphics.js): a preset and its resolution scale rescale the governor's own min/max, and shadows/AO/bloom can
// each be forced off. Nothing sets v3.low now.
function applyQuality() {
  v3.low = false;
  if (gov.preset !== gfx.preset) { gov.preset = gfx.preset; gov.aoOff = false; }   // a newly picked preset gets its AO back; the governor may drop it again
  const base = v3.low ? gov.lo : gov.hi, scale = Math.max(0.5, Math.min(1.5, gfx.resolution));
  gov.max = base.max * scale; gov.min = Math.min(gov.max, base.min * scale);
  if (!renderer) return;
  const pr = renderer.getPixelRatio(), next = Math.max(gov.min, Math.min(gov.max, v3.low ? pr : gov.max));
  if (next !== pr) { renderer.setPixelRatio(next); onResize(); }
  if (sunLight) sunLight.castShadow = !v3.low && gfx.shadows;
  if (v3.ao) v3.ao.enabled = !v3.low && !gov.aoOff && gfx.ao;
  if (v3.bloom) v3.bloom.enabled = !v3.low && renderer.getPixelRatio() >= 1 && gfx.bloom;
  if (v3.grass) v3.grass.group.visible = !v3.low;   // photo: blade grass and motion blur go with the shadows on Low
  if (v3.mb) v3.mb.enabled = !v3.low;
  if (sunLight) {   // the quality preset's shadow map size; a new size needs a new map, which three allocates on the next render
    const sz = shadowSize();
    if (sunLight.shadow.mapSize.x !== sz) { sunLight.shadow.mapSize.set(sz, sz); if (sunLight.shadow.map) { sunLight.shadow.map.dispose(); sunLight.shadow.map = null; } }
  }
  if (v3.smaa) v3.smaa.enabled = gfxPreset().smaa;
}
// sun shadow map size from the quality preset (Potato/Low 1024, Medium 2048, High and Photo 4096, Ultra 8192); phones get half, at most 2048
function shadowSize() { const r = gfxPreset().shadowRes; return MOBILE ? Math.min(2048, r / 2) : r; }
onGraphics(applyQuality);
// Photo builds different ground materials, trees and grass, so moving into or out of it reloads the page
// (a ?photo= in the URL overrides the preset, so it never reloads then)
onGraphics(() => { if (!PQ.has("photo") && (gfx.preset === "photo") !== PHOTO) location.reload(); });
applyQuality();
function loop(now) {
  requestAnimationFrame(loop);
  const rawDt = (now - lastT) / 1000, dt = Math.min(0.1, rawDt); lastT = now;
  if (!v3.on) return;
  if (v3.built) govern(rawDt, now);
  if (!v3.built) { if (T) build(); else return; }
  const r = stage.getBoundingClientRect();
  if (Math.abs(canvas.width - Math.round(r.width * renderer.getPixelRatio())) > 1) onResize();
  const simNow = now / 1000 * S.clock.rate + S.clock.offset;
  const cars = interpCars(simNow - S.netDelay * Math.max(S.clock.rate, 0.0001));
  runDirector(cars, now);
  syncCars(cars, dt);
  updateCrews(cars, dt, now);
  updateFx(cars, dt);
  updateWeather(dt);
  const sel = cars.find((c) => c.id === S.selected);
  place(sel, dt);
  TIME.value = now / 1000;
  if (clouds) clouds.position.copy(camera.position);
  if (v3.trees) v3.trees.update(camera.position);
  if (v3.grass) v3.grass.update(camera);
  if (v3.grade) {
    const u = v3.grade.uniforms, shot = sel ? curShot() : "orbit";
    u.blur.value = !v3.low && ["chase", "cockpit", "tcam", "wheel"].includes(shot) && sel ? Math.max(0, Math.min(1, ((sel.v || 0) - 45) / 45)) * (shot === "chase" ? 0.006 : 0.01) : 0;
    const sp = _v.copy(camera.position).addScaledVector(sunDirV, 3000).project(camera);
    const on = sp.z < 1 && Math.abs(sp.x) < 1.6 && Math.abs(sp.y) < 1.6;
    u.sunUv.value.set(sp.x * 0.5 + 0.5, sp.y * 0.5 + 0.5); u.sunVis.value = on ? Math.max(0, 1 - Math.max(Math.abs(sp.x), Math.abs(sp.y)) / 1.6) : 0;
    u.aspect.value = camera.aspect;
  }
  updateGantry();
  renderMotionBlur(sel, dt);
  composer.render();
}
requestAnimationFrame(loop);

setCam("auto");
