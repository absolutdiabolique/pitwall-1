// PITWALL Rally: the 3-D stage. World coordinates are the sim's own (metres; x east, y north, z up).
import * as THREE from "three";
import { loadRallyCar, makeModelCar, rallyCarReady } from "./car_model.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

THREE.Object3D.DEFAULT_UP.set(0, 0, 1);

const THEME = {
  forest:   { sky: 0x9fb4c0, fog: 0x8fa3a6, ground: [0.20, 0.27, 0.15], ground2: [0.29, 0.25, 0.17], sun: 0xfff1d6, fogD: [60, 520] },
  mountain: { sky: 0x8db7e8, fog: 0xa9c3dc, ground: [0.32, 0.36, 0.24], ground2: [0.45, 0.43, 0.38], sun: 0xffffff, fogD: [120, 900] },
  snow:     { sky: 0xc8d6e2, fog: 0xd9e2ea, ground: [0.86, 0.89, 0.93], ground2: [0.74, 0.79, 0.86], sun: 0xfff6ea, fogD: [50, 460] },
  mud:      { sky: 0x8c9690, fog: 0x7f8a84, ground: [0.22, 0.24, 0.13], ground2: [0.30, 0.24, 0.15], sun: 0xf3e9d8, fogD: [45, 420] },
  mixed:    { sky: 0xa4bccc, fog: 0x9fb2bb, ground: [0.24, 0.30, 0.17], ground2: [0.36, 0.33, 0.24], sun: 0xfff3dc, fogD: [80, 640] },
};
const SURF_RGB = {
  tarmac: [0.20, 0.21, 0.23], gravel: [0.55, 0.49, 0.40], dirt: [0.45, 0.35, 0.24], snow: [0.93, 0.95, 0.98],
  mud: [0.31, 0.24, 0.16], verge: [0.33, 0.33, 0.20], snowbank: [0.97, 0.98, 1.0],
};
const DUSTY = { gravel: [0.72, 0.65, 0.54, 1.0], dirt: [0.62, 0.50, 0.36, 0.8], snow: [0.97, 0.98, 1.0, 0.9], mud: [0.36, 0.28, 0.18, 0.5],
  verge: [0.55, 0.50, 0.38, 0.5], snowbank: [0.97, 0.98, 1.0, 1.0], tarmac: [0.6, 0.6, 0.6, 0.0] };

function hash(i) { const x = Math.sin(i * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); }

export class World {
  constructor(canvas) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(62, 1, 0.3, 2500);
    this.camera.position.set(0, -30, 30);
    this.hemi = new THREE.HemisphereLight(0xdfe9f3, 0x3a3326, 1.1);
    this.scene.add(this.hemi);
    this.sun = new THREE.DirectionalLight(0xffffff, 2.2);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    const sc = this.sun.shadow.camera;
    sc.left = sc.bottom = -40; sc.right = sc.top = 40; sc.near = 1; sc.far = 300;
    this.sun.shadow.bias = -0.0008;
    this.scene.add(this.sun, this.sun.target);
    this.stageGroup = new THREE.Group();
    this.scene.add(this.stageGroup);
    this.cars = new Map();
    this.camMode = "chase";
    // drag orbits around the car being watched (any camera; it goes back to that camera ~12 s after the last
    // drag), the wheel zooms, a click on a car picks it (onPick). The "orbit" camera keeps the orbit for good.
    this.orbit = { yaw: 0, pitch: 0.45, dist: 16 };
    this.manualUntil = 0;
    this.onPick = null;
    this.bindOrbit(canvas);
    // the real car model (static/rally/models/rally_car.glb): cars are the simple box car until it loads
    loadRallyCar().catch((e) => console.warn("rally car model failed; keeping the simple cars", e));
    this.camPos = new THREE.Vector3(); this.camLook = new THREE.Vector3();
    this.tv = null;
    this.dust = new Dust(this.scene);
    this.clock = new THREE.Clock();
    addEventListener("resize", () => this.resize());
    this.resize();
  }

  resize() {
    const w = innerWidth, h = innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  // ---------------------------------------------------------------- the stage
  setStage(v) {
    this.stage = v;
    for (const o of [...this.stageGroup.children]) { this.stageGroup.remove(o); o.traverse?.((m) => { m.geometry?.dispose(); }); }
    const th = THEME[v.theme] || THEME.forest;
    this.theme = th;
    this.scene.background = new THREE.Color(th.sky);
    this.scene.fog = new THREE.Fog(th.fog, th.fogD[0], th.fogD[1]);
    this.sun.color.setHex(th.sun);
    const n = v.n;
    // headings and the s of each point
    const H = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = v.loop ? (i - 1 + n) % n : Math.max(0, i - 1), b = v.loop ? (i + 1) % n : Math.min(n - 1, i + 1);
      H[i] = Math.atan2(v.y[b] - v.y[a], v.x[b] - v.x[a]);
    }
    this.H = H;
    const raw = atob(v.rib_h);
    const buf = new Int16Array(raw.length / 2);
    for (let i = 0; i < buf.length; i++) buf[i] = (raw.charCodeAt(2 * i) | (raw.charCodeAt(2 * i + 1) << 8)) << 16 >> 16;
    const E = v.rib_e, RR = v.rib_road, rows = v.rib_rows;
    const nE = E.length, cols = 2 * nE + RR.length;
    const lat = (i, c) => {
      const hw = v.hw[i];
      if (c < nE) return -(hw + E[nE - 1 - c]);
      if (c < nE + RR.length) return RR[c - nE] * hw;
      return hw + E[c - nE - RR.length];
    };
    // terrain
    const R = rows.length;
    const pos = new Float32Array(R * cols * 3), col = new Float32Array(R * cols * 3);
    const g1 = th.ground, g2 = th.ground2;
    let zmin = Infinity;
    for (let r = 0; r < R; r++) {
      const i = rows[r], h = H[i], sx = -Math.sin(h), sy = Math.cos(h);
      // curvature here: on the inside of a tight bend the far ribs would cross each other (folded triangles),
      // so they stop short of the bend's centre
      const a = v.loop ? (i - 4 + n) % n : Math.max(0, i - 4), b = v.loop ? (i + 4) % n : Math.min(n - 1, i + 4);
      const span = v.loop ? 8 : b - a;
      const dh = Math.atan2(Math.sin(H[b] - H[a]), Math.cos(H[b] - H[a])), kk = dh / (span * v.ds || 1);
      const inner = Math.abs(kk) > 1e-4 ? 0.8 / Math.abs(kk) : Infinity;
      for (let c = 0; c < cols; c++) {
        let L = lat(i, c);
        if (L * kk > 0 && Math.abs(L) > inner) L = Math.sign(L) * Math.max(inner, v.hw[i] + 0.5);
        const k = (r * cols + c) * 3, z = buf[r * cols + c] / 50;
        pos[k] = v.x[i] + sx * L; pos[k + 1] = v.y[i] + sy * L; pos[k + 2] = z;
        zmin = Math.min(zmin, z);
        const road = c >= nE && c < nE + RR.length;
        const edge = Math.abs(Math.abs(L) - v.hw[i]);
        const t = hash(i * 31 + c * 7), mix = Math.min(1, Math.abs(L) / 40);
        let rgb;
        if (road) rgb = SURF_RGB[v.surface_names[v.surface[i]]] || SURF_RGB.gravel;
        else if (edge < 2.4) rgb = SURF_RGB[v.verge] || g2;
        else rgb = [g1[0] * (1 - mix) + g2[0] * mix, g1[1] * (1 - mix) + g2[1] * mix, g1[2] * (1 - mix) + g2[2] * mix];
        const j = 0.88 + 0.24 * t;
        col[k] = rgb[0] * j; col[k + 1] = rgb[1] * j; col[k + 2] = rgb[2] * j;
      }
    }
    const idx = [];
    for (let r = 0; r < (v.loop ? R : R - 1); r++) for (let c = 0; c < cols - 1; c++) {   // a loop closes back to row 0
      const r2 = (r + 1) % R;
      const a = r * cols + c, b = a + 1, d = r2 * cols + c, e = d + 1;
      idx.push(a, d, b, b, d, e);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    const terrain = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ vertexColors: true }));
    terrain.receiveShadow = true;
    this.stageGroup.add(terrain);
    // the ground far away, so the edges of the terrain never show sky
    const fl = new THREE.Mesh(new THREE.PlaneGeometry(8000, 8000), new THREE.MeshLambertMaterial({ color: new THREE.Color(g2[0] * 0.8, g2[1] * 0.8, g2[2] * 0.8) }));
    const cx = v.x.reduce((a, b) => a + b, 0) / n, cy = v.y.reduce((a, b) => a + b, 0) / n;
    fl.position.set(cx, cy, zmin - 6);
    this.stageGroup.add(fl);
    // gantries: one start/finish line on a loop; start, splits and finish on a point-to-point stage
    if (v.loop) { this.addGantry(0, 0xff2d55, "START / FINISH"); this.addGridBoxes(v); }
    else {
      this.addGantry(v.start_s, 0xffffff, "START");
      for (const s of v.splits) this.addGantry(s, 0x3d8bff, "SPLIT");
      this.addGantry(v.finish_s, 0xff2d55, "FINISH");
    }
    this.addTrees(v);
    this.addJumpMarkers(v);
    this.tv = null;
  }

  poseAt(s, latm = 0) {
    const v = this.stage, n = v.n;
    let f, i, j;
    if (v.loop) { f = (((s / v.ds) % n) + n) % n; i = Math.floor(f) % n; j = (i + 1) % n; }
    else { f = Math.min(Math.max(s / v.ds, 0), n - 1.001); i = Math.floor(f); j = i + 1; }
    const u = f - Math.floor(f);
    const x = v.x[i] + (v.x[j] - v.x[i]) * u, y = v.y[i] + (v.y[j] - v.y[i]) * u, z = v.z[i] + (v.z[j] - v.z[i]) * u;
    const h = this.H[i];
    return { x: x - Math.sin(h) * latm, y: y + Math.cos(h) * latm, z, h, hw: v.hw[i] };
  }

  addGantry(s, color, label) {
    const p = this.poseAt(s), g = new THREE.Group();
    const mat = new THREE.MeshLambertMaterial({ color: 0x222831 }), w = p.hw + 1.2;
    for (const sgn of [-1, 1]) {
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.25, 0.25, 5.6), mat);
      post.position.set(0, sgn * w, 2.8);
      g.add(post);
    }
    const bar = new THREE.Mesh(new THREE.BoxGeometry(0.2, 2 * w + 0.25, 0.2), mat);
    bar.position.set(0, 0, 5.5);
    g.add(bar);
    const c = document.createElement("canvas"); c.width = 512; c.height = 64;
    const x = c.getContext("2d");
    x.fillStyle = "#" + color.toString(16).padStart(6, "0"); x.fillRect(0, 0, 512, 64);
    if (label.includes("/")) {   // chequered ends on the start/finish banner
      for (let q = 0; q < 8; q++) for (let r = 0; r < 4; r++) { x.fillStyle = (q + r) % 2 ? "#ffffff" : "#0b0d12"; x.fillRect(q < 4 ? q * 16 : 448 + (q - 4) * 16, r * 16, 16, 16); }
    }
    x.fillStyle = color === 0xffffff ? "#0b0d12" : "#ffffff"; x.font = "900 italic 44px Titillium Web, sans-serif"; x.textAlign = "center"; x.fillText(label, 256, 47);
    const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
    for (const sgn of [-1, 1]) {      // a banner facing each way along the road
      const pl = new THREE.Mesh(new THREE.PlaneGeometry(2 * w, 0.9), new THREE.MeshBasicMaterial({ map: tex }));
      const m = new THREE.Matrix4().makeBasis(new THREE.Vector3(0, -sgn, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(-sgn, 0, 0));
      pl.quaternion.setFromRotationMatrix(m);
      pl.position.set(-sgn * 0.12, 0, 4.95);
      g.add(pl);
    }
    g.position.set(p.x, p.y, p.z);
    g.rotation.z = p.h;
    this.stageGroup.add(g);
  }

  addGridBoxes(v) {
    // the two-wide grid behind the line: a white bar across the road, then a box per slot
    const mat = new THREE.MeshBasicMaterial({ color: 0xf2f2f2 }), L = v.lap_length || v.n * v.ds;
    const line = this.poseAt(0);
    const bar = new THREE.Mesh(new THREE.PlaneGeometry(0.6, 2 * line.hw), mat);
    bar.position.set(line.x, line.y, line.z + 0.06); bar.rotation.z = line.h;
    this.stageGroup.add(bar);
    const g = v.grid || { row: 8, stagger: 4, slots: 12 };
    for (let k = 0; k < (g.slots || 12); k++) {
      const back = 6 + Math.floor(k / 2) * g.row + (k % 2) * g.stagger;
      const p0 = this.poseAt(L - back + 2.4), side = k % 2 ? -1 : 1;
      const lat = side * Math.min(1.55, p0.hw - 1.25), p = this.poseAt(L - back + 2.4, lat);
      const box = new THREE.Mesh(new THREE.PlaneGeometry(0.25, 2.0), mat);
      box.position.set(p.x, p.y, p.z + 0.06); box.rotation.z = p.h;
      this.stageGroup.add(box);
    }
  }

  addJumpMarkers(v) {
    const mat = new THREE.MeshLambertMaterial({ color: 0xffc53d });
    const geo = new THREE.ConeGeometry(0.22, 0.9, 8).rotateX(Math.PI / 2).translate(0, 0, 0.45);
    for (const j of v.jumps || []) {
      const hw = this.poseAt(j.s).hw;
      for (const sgn of [-1, 1]) {
        const p = this.poseAt(j.s - 3, sgn * (hw + 0.7));
        const m = new THREE.Mesh(geo, mat);
        m.position.set(p.x, p.y, p.z);
        this.stageGroup.add(m);
      }
    }
  }

  addTrees(v) {
    const kinds = { pine: [], birch: [], rock: [], spruce: [] }, names = ["pine", "birch", "rock", "spruce"];
    for (const t of v.trees) kinds[names[t[5]] || "pine"].push(t);
    const geoms = treeGeoms();
    const dummy = new THREE.Object3D(), color = new THREE.Color();
    for (const k of names) {
      const list = kinds[k];
      if (!list.length) continue;
      const mesh = new THREE.InstancedMesh(geoms[k], new THREE.MeshLambertMaterial({ vertexColors: true }), list.length);
      list.forEach((t, i) => {
        const [x, y, z, r, h] = t, rnd = hash(i * 13 + x);
        dummy.position.set(x, y, z - 0.1);
        dummy.rotation.set(0, 0, rnd * 6.28);
        if (k === "rock") dummy.scale.set(r * 1.25, r * (1 + rnd * 0.4), Math.max(0.4, h));
        else dummy.scale.set(h * (0.85 + 0.3 * rnd), h * (0.85 + 0.3 * rnd), h);
        dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix);
        const j = 0.8 + 0.4 * hash(i * 7 + y);
        color.setRGB(j, j, j);
        mesh.setColorAt(i, color);
      });
      mesh.castShadow = k !== "rock" ? false : true;
      mesh.receiveShadow = false;
      this.stageGroup.add(mesh);
    }
  }

  // ---------------------------------------------------------------- cars
  car(c) {
    let m = this.cars.get(c.id);
    if (m && m.procedural && rallyCarReady()) { this.scene.remove(m.group); m = null; }   // the model just loaded
    if (!m) {
      if (rallyCarReady()) {
        m = makeModelCar(c.color);
        const num = new THREE.Mesh(new THREE.PlaneGeometry(0.62, 0.62), new THREE.MeshBasicMaterial({ map: numberTexture(c.id, c.color), transparent: true, depthWrite: false }));
        num.position.set(-0.45, 0, 0.848); num.rotation.z = -Math.PI / 2;
        m.group.children[0].add(num);
      } else m = Object.assign(makeCar(c), { procedural: true });
      this.scene.add(m.group); this.cars.set(c.id, m);
    }
    return m;
  }

  dropMissing(ids) {
    for (const [id, m] of this.cars) if (!ids.has(id)) { this.scene.remove(m.group); this.cars.delete(id); }
  }

  updateCar(c, dt) {
    const m = this.car(c);
    m.group.visible = c.x != null;
    if (!m.group.visible) return;
    m.group.position.set(c.x, c.y, c.z);
    m.group.quaternion.set(c.q[1], c.q[2], c.q[3], c.q[0]);
    m.spin = (m.spin + (c.v || 0) * dt / 0.32) % (Math.PI * 2);
    const ride = c.ride || 0.6;
    for (let k = 0; k < 4; k++) {
      const w = m.wheels[k];
      w.position.z = -0.06 - (0.30 - (c.c?.[k] ?? 0.1));
      w.rotation.z = k < 2 ? (c.st || 0) : 0;
      w.children[0].rotation.y = m.spin;
    }
    m.brake.material.emissiveIntensity = (c.brk || 0) > 0.05 ? 2.5 : 0.25;
    m.group.children[0].material.opacity = c.status === "finished" || c.parked ? 0.55 : 1;
    // dust from the rear wheels on loose ground
    const d = DUSTY[c.surf];
    if (d && d[3] > 0 && c.v > 4 && !c.air) {
      const rate = d[3] * Math.min(1, (c.v - 4) / 18) * (c.sl ? 1.6 : 1) * 60 * dt;
      m.dustAcc = (m.dustAcc || 0) + rate;
      while (m.dustAcc >= 1) {
        m.dustAcc -= 1;
        const side = Math.random() < 0.5 ? -0.8 : 0.8;
        const p = new THREE.Vector3(-1.4, side, -0.45).applyQuaternion(m.group.quaternion).add(m.group.position);
        this.dust.emit(p, c, d);
      }
    }
  }

  // ---------------------------------------------------------------- cameras
  bindOrbit(canvas) {
    let drag = null;
    canvas.addEventListener("pointerdown", (e) => {
      if (e.button > 2) return;
      drag = { x: e.clientX, y: e.clientY, moved: 0 };
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      drag.x = e.clientX; drag.y = e.clientY; drag.moved += Math.abs(dx) + Math.abs(dy);
      if (drag.moved < 6) return;
      this.takeOrbit();
      this.orbit.yaw -= dx * 0.006;
      this.orbit.pitch = Math.max(0.04, Math.min(1.5, this.orbit.pitch + dy * 0.005));
    });
    const up = (e) => { if (drag && drag.moved < 6 && e.type === "pointerup") this.pick(e, canvas); drag = null; };
    canvas.addEventListener("pointerup", up);
    canvas.addEventListener("pointercancel", up);
    canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      this.takeOrbit();
      this.orbit.dist = Math.max(4, Math.min(600, this.orbit.dist * Math.exp(e.deltaY * 0.0012)));
    }, { passive: false });
  }

  // start (or extend) a manual orbit, beginning from wherever the camera is now so nothing jumps
  takeOrbit() {
    const now = performance.now();
    if (!this.orbiting() && this.focus) {
      const d = this.camera.position.clone().sub(this.focus.group.position);
      const r = Math.max(4, Math.min(600, d.length()));
      this.orbit = { yaw: Math.atan2(d.y, d.x), pitch: Math.max(0.04, Math.min(1.5, Math.asin(Math.max(-1, Math.min(1, d.z / r))))), dist: r };
      this.camera.fov = 62; this.camera.updateProjectionMatrix();
    }
    this.manualUntil = now + 12000;
  }

  orbiting() { return this.camMode === "orbit" || performance.now() < this.manualUntil; }

  pick(e, canvas) {   // click a car to watch it
    if (!this.onPick) return;
    const r = canvas.getBoundingClientRect(), ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2((e.clientX - r.left) / r.width * 2 - 1, -(e.clientY - r.top) / r.height * 2 + 1), this.camera);
    let best = null, bd = 1e9;
    for (const [id, m] of this.cars) {
      if (!m.group.visible) continue;
      const d = ray.ray.distanceToPoint(m.group.position);
      const range = m.group.position.distanceTo(this.camera.position);
      if (d < Math.max(2.2, range * 0.02) && range < bd) { bd = range; best = id; }
    }
    if (best != null) this.onPick(best);
  }

  setCam(mode) {
    this.camMode = mode;
    this.manualUntil = 0;
    if (mode === "orbit") this.orbit = { yaw: this.focus ? this.focus.group.rotation.z + Math.PI * 1.25 : 0, pitch: 0.45, dist: 18 };
    this.tv = null;
    this.camera.fov = 62;
    this.camera.updateProjectionMatrix();
  }

  frame(dt, focusCar) {
    const m = focusCar ? this.cars.get(focusCar.id) : null;
    this.focus = m && m.group.visible ? m : null;
    const cam = this.camera;
    if (this.focus) {
      const g = this.focus.group, P = g.position;
      const fwd = new THREE.Vector3(1, 0, 0).applyQuaternion(g.quaternion);
      const flat = new THREE.Vector3(fwd.x, fwd.y, 0).normalize();
      const k = 1 - Math.exp(-dt * 6);
      if (this.orbiting()) {
        const o = this.orbit, cp = Math.cos(o.pitch);
        const want = new THREE.Vector3(P.x + Math.cos(o.yaw) * cp * o.dist, P.y + Math.sin(o.yaw) * cp * o.dist, P.z + 0.6 + Math.sin(o.pitch) * o.dist);
        cam.position.copy(want);
        cam.up.set(0, 0, 1);
        cam.lookAt(P.x, P.y, P.z + 0.6);
        if (cam.fov !== 62) { cam.fov = 62; cam.updateProjectionMatrix(); }
        this.camPos.copy(want); this.camLook.copy(P);
      } else if (this.camMode === "chase") {
        const want = P.clone().addScaledVector(flat, -7.5).add(new THREE.Vector3(0, 0, 2.7));
        if (this.camPos.distanceTo(want) > 40) this.camPos.copy(want);
        this.camPos.lerp(want, k);
        this.camLook.lerp(P.clone().addScaledVector(flat, 3).add(new THREE.Vector3(0, 0, 0.9)), 1 - Math.exp(-dt * 10));
        if (this.camLook.distanceTo(P) > 30) this.camLook.copy(P);
        cam.position.copy(this.camPos);
        cam.up.set(0, 0, 1);
        cam.lookAt(this.camLook);
      } else if (this.camMode === "bonnet") {
        cam.position.copy(new THREE.Vector3(0.05, 0, 0.86).applyQuaternion(g.quaternion).add(P));
        cam.up.copy(new THREE.Vector3(0, 0, 1).applyQuaternion(g.quaternion));
        cam.lookAt(new THREE.Vector3(20, 0, 0.3).applyQuaternion(g.quaternion).add(P));
      } else if (this.camMode === "heli") {
        const want = P.clone().addScaledVector(flat, -26).add(new THREE.Vector3(14, 0, 30).applyAxisAngle(new THREE.Vector3(0, 0, 1), 0));
        if (this.camPos.distanceTo(want) > 120) this.camPos.copy(want);
        this.camPos.lerp(want, 1 - Math.exp(-dt * 1.5));
        cam.position.copy(this.camPos);
        cam.up.set(0, 0, 1);
        cam.lookAt(P);
      } else if (this.camMode === "trackside" && this.stage) {
        const s = focusCar.s ?? 0, L = this.stage.lap_length || this.stage.n * this.stage.ds;
        const rel = this.tv ? (this.stage.loop ? ((s - this.tv.s) % L + L * 1.5) % L - L / 2 : s - this.tv.s) : 0;
        if (!this.tv || rel > 12 || rel < -160 || P.distanceTo(this.tv.pos) > 220) {
          const ahead = 45 + Math.random() * 50, sgn = Math.random() < 0.5 ? -1 : 1;
          const p = this.poseAt(s + ahead, sgn * (this.poseAt(s + ahead).hw + 3 + Math.random() * 4));
          this.tv = { s: s + ahead, pos: new THREE.Vector3(p.x, p.y, p.z + 1.6 + Math.random() * 2) };
        }
        cam.position.copy(this.tv.pos);
        cam.up.set(0, 0, 1);
        cam.lookAt(P);
        const d = P.distanceTo(this.tv.pos);
        cam.fov = Math.max(14, Math.min(60, 2 * Math.atan(6 / d) * 57.3));
        cam.updateProjectionMatrix();
      }
      // shadows follow the car
      this.sun.position.copy(P).add(new THREE.Vector3(-60, -40, 110));
      this.sun.target.position.copy(P);
    } else if (this.stage) {
      // nobody on the stage: drift over the start line
      const p = this.poseAt(this.stage.start_s + 20), t = performance.now() / 9000;
      cam.position.set(p.x + Math.cos(t) * 40, p.y + Math.sin(t) * 40, p.z + 22);
      cam.up.set(0, 0, 1);
      cam.lookAt(p.x, p.y, p.z);
      this.sun.position.set(p.x - 60, p.y - 40, p.z + 110);
      this.sun.target.position.set(p.x, p.y, p.z);
    }
    this.dust.update(dt, this.theme);
    this.renderer.render(this.scene, cam);
  }
}

// ---------------------------------------------------------------- models
function colored(geo, rgb) {
  const n = geo.attributes.position.count, c = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { c[3 * i] = rgb[0]; c[3 * i + 1] = rgb[1]; c[3 * i + 2] = rgb[2]; }
  geo.setAttribute("color", new THREE.BufferAttribute(c, 3));
  return geo.index ? geo.toNonIndexed() : geo;
}

function taper(geo, sx, sy, dx) {
  // shrink the top face of a box (a cabin with sloped glass)
  const p = geo.attributes.position;
  for (let i = 0; i < p.count; i++) if (p.getZ(i) > 0) { p.setX(i, p.getX(i) * sx + dx); p.setY(i, p.getY(i) * sy); }
  geo.computeVertexNormals();
  return geo;
}

function treeGeoms() {
  // unit height (scaled by the tree's height), canopy radius ~0.2
  const trunk = (r, h, rgb) => colored(new THREE.CylinderGeometry(r * 0.7, r, h, 6).rotateX(Math.PI / 2).translate(0, 0, h / 2), rgb);
  const cone = (r, h, z, rgb) => colored(new THREE.ConeGeometry(r, h, 7).rotateX(Math.PI / 2).translate(0, 0, z + h / 2), rgb);
  const pine = mergeGeometries([trunk(0.018, 0.5, [0.30, 0.20, 0.12]), cone(0.13, 0.42, 0.32, [0.09, 0.22, 0.11]),
    cone(0.10, 0.36, 0.52, [0.11, 0.26, 0.13]), cone(0.065, 0.26, 0.74, [0.13, 0.30, 0.15])]);
  const spruce = mergeGeometries([trunk(0.015, 0.3, [0.28, 0.19, 0.12]), cone(0.11, 0.5, 0.16, [0.06, 0.17, 0.10]),
    cone(0.085, 0.42, 0.42, [0.07, 0.20, 0.11]), cone(0.055, 0.32, 0.68, [0.08, 0.23, 0.12])]);
  const leaf = colored(new THREE.IcosahedronGeometry(0.13, 1).scale(1, 1, 1.4).translate(0, 0, 0.7), [0.38, 0.50, 0.20]);
  const leaf2 = colored(new THREE.IcosahedronGeometry(0.09, 1).translate(0.06, 0.04, 0.85), [0.44, 0.56, 0.24]);
  const birch = mergeGeometries([trunk(0.018, 0.75, [0.86, 0.85, 0.80]), leaf, leaf2]);
  const rock = colored(new THREE.DodecahedronGeometry(0.75, 0).scale(1, 0.85, 0.75).translate(0, 0, 0.3), [0.45, 0.44, 0.42]);
  return { pine, spruce, birch, rock };
}

function numberTexture(num, color) {
  const c = document.createElement("canvas"); c.width = c.height = 128;
  const x = c.getContext("2d");
  x.fillStyle = "#ffffff"; x.beginPath(); x.arc(64, 64, 58, 0, 7); x.fill();
  x.fillStyle = "#0b0d12"; x.font = "900 72px Titillium Web, sans-serif"; x.textAlign = "center"; x.textBaseline = "middle";
  x.fillText(String(num), 64, 70);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function makeCar(c) {
  const group = new THREE.Group();
  const paint = new THREE.MeshStandardMaterial({ color: c.color, roughness: 0.45, metalness: 0.25, transparent: true });
  const dark = new THREE.MeshStandardMaterial({ color: 0x15181d, roughness: 0.7 });
  const glass = new THREE.MeshStandardMaterial({ color: 0x0c1118, roughness: 0.15, metalness: 0.6 });
  // body: a hatchback in two boxes, low and wide, with a wing
  const body = new THREE.Mesh(new THREE.BoxGeometry(4.0, 1.78, 0.62), paint);
  body.position.set(0, 0, -0.14);
  body.castShadow = true;
  group.add(body);
  const cab = new THREE.Mesh(taper(new THREE.BoxGeometry(2.2, 1.6, 0.56), 0.72, 0.84, -0.12), glass);
  cab.position.set(-0.35, 0, 0.43); cab.castShadow = true;
  group.add(cab);
  const roof = new THREE.Mesh(new THREE.BoxGeometry(1.5, 1.32, 0.08), paint);
  roof.position.set(-0.47, 0, 0.73); group.add(roof);
  const bonnet = new THREE.Mesh(taper(new THREE.BoxGeometry(1.2, 1.7, 0.16), 0.8, 0.95, -0.1), paint);
  bonnet.position.set(1.35, 0, 0.21); bonnet.castShadow = true; group.add(bonnet);
  const num = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 0.9), new THREE.MeshBasicMaterial({ map: numberTexture(c.num === 1 ? c.id : c.id, c.color), transparent: true }));
  num.position.set(-0.45, 0, 0.78); num.rotation.z = -Math.PI / 2; group.add(num);
  const wing = new THREE.Mesh(new THREE.BoxGeometry(0.35, 1.6, 0.06), dark);
  wing.position.set(-1.95, 0, 0.62); group.add(wing);
  for (const s of [-0.6, 0.6]) { const st = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.06, 0.3), dark); st.position.set(-1.9, s, 0.48); group.add(st); }
  const bump = new THREE.Mesh(new THREE.BoxGeometry(0.25, 1.8, 0.3), dark); bump.position.set(2.0, 0, -0.32); group.add(bump);
  const lamp = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xfff6d8, emissiveIntensity: 1.5 });
  for (const s of [-0.55, 0.55]) { const l = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.34, 0.14), lamp); l.position.set(2.0, s, 0.0); group.add(l); }
  for (const s of [-0.25, 0.25]) { const l = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.11, 0.06, 12), lamp); l.rotation.z = Math.PI / 2; l.position.set(2.1, s, -0.12); group.add(l); }
  const brake = new THREE.Mesh(new THREE.BoxGeometry(0.05, 1.5, 0.1), new THREE.MeshStandardMaterial({ color: 0x400000, emissive: 0xff2020, emissiveIntensity: 0.25 }));
  brake.position.set(-2.01, 0, 0.12); group.add(brake);
  const tyre = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.9 });
  const rim = new THREE.MeshStandardMaterial({ color: 0xd8d8d8, roughness: 0.4, metalness: 0.7 });
  const wheels = [];
  for (const [x, y] of [[1.2, 0.78], [1.2, -0.78], [-1.32, 0.78], [-1.32, -0.78]]) {
    const w = new THREE.Group();
    const spin = new THREE.Group();
    const t = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.32, 0.24, 18), tyre);
    const r = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 0.25, 6), rim);
    t.castShadow = true;
    spin.add(t, r);
    w.add(spin);
    w.position.set(x, y, -0.3);
    group.add(w);
    wheels.push(w);
  }
  return { group, wheels, spin: 0, brake };
}

// ---------------------------------------------------------------- dust
class Dust {
  constructor(scene) {
    this.N = 1600;
    this.pos = new Float32Array(this.N * 3);
    this.col = new Float32Array(this.N * 4);
    this.size = new Float32Array(this.N);
    this.vel = new Float32Array(this.N * 3);
    this.life = new Float32Array(this.N);
    this.max = new Float32Array(this.N);
    this.i = 0;
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(this.pos, 3));
    g.setAttribute("color", new THREE.BufferAttribute(this.col, 4));
    g.setAttribute("size", new THREE.BufferAttribute(this.size, 1));
    this.geo = g;
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false,
      uniforms: { scale: { value: innerHeight / 2 } },
      vertexShader: `attribute float size; attribute vec4 color; varying vec4 vC;
        void main(){ vC = color; vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_PointSize = size * 300.0 / max(0.5, -mv.z); gl_Position = projectionMatrix * mv; }`,
      fragmentShader: `varying vec4 vC; void main(){ vec2 p = gl_PointCoord - 0.5; float d = dot(p, p); if (d > 0.25) discard;
        gl_FragColor = vec4(vC.rgb, vC.a * (1.0 - d * 4.0)); }`,
    });
    this.points = new THREE.Points(g, mat);
    this.points.frustumCulled = false;
    scene.add(this.points);
  }
  emit(p, c, rgb) {
    const i = this.i = (this.i + 1) % this.N;
    this.pos[3 * i] = p.x; this.pos[3 * i + 1] = p.y; this.pos[3 * i + 2] = p.z;
    const sp = 0.25 * (c.v || 0);
    this.vel[3 * i] = (Math.random() - 0.5) * 2.5; this.vel[3 * i + 1] = (Math.random() - 0.5) * 2.5; this.vel[3 * i + 2] = 0.6 + Math.random() * 1.6 + sp * 0.05;
    this.life[i] = this.max[i] = 1.4 + Math.random() * 1.8;
    this.col[4 * i] = rgb[0]; this.col[4 * i + 1] = rgb[1]; this.col[4 * i + 2] = rgb[2]; this.col[4 * i + 3] = 0;
    this.size[i] = 0.6;
  }
  update(dt) {
    for (let i = 0; i < this.N; i++) {
      if (this.life[i] <= 0) { this.col[4 * i + 3] = 0; continue; }
      this.life[i] -= dt;
      const f = this.life[i] / this.max[i];
      this.pos[3 * i] += this.vel[3 * i] * dt; this.pos[3 * i + 1] += this.vel[3 * i + 1] * dt; this.pos[3 * i + 2] += this.vel[3 * i + 2] * dt;
      this.vel[3 * i + 2] *= 1 - dt * 0.8;
      this.size[i] = 0.6 + (1 - f) * 3.2;
      this.col[4 * i + 3] = Math.max(0, 0.42 * f * Math.min(1, (1 - f) * 8));
    }
    this.geo.attributes.position.needsUpdate = true;
    this.geo.attributes.color.needsUpdate = true;
    this.geo.attributes.size.needsUpdate = true;
  }
}
