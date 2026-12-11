// PITWALL Rally: the 3-D rally car model (static/rally/models/rally_car.glb), rigged for the game.
// Car frame (same as the physics): metres, +X forward, +Y left, +Z up, origin = centre of mass.
// The GLB holds a node "body" (everything sprung) and four wheel nodes wheel_FL/FR/RL/RR at the hub centres,
// each with one child (the spinning part: tyre, rim, brake disc). Materials: "paint" (recoloured per car),
// "brakelight" (glows under braking), plus trim, glass, headlight, interior, tyre, rim, metal.
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

const WHEELS = ["wheel_FL", "wheel_FR", "wheel_RL", "wheel_RR"];
let template = null;
let loading = null;

/** Load the GLB once; resolves to the shared template (geometry is shared by every car made from it). */
export async function loadRallyCar(url = "/rally/models/rally_car.glb") {
  if (template) return template;
  if (!loading) {
    loading = new GLTFLoader().loadAsync(url).then((gltf) => {
      template = prepare(gltf.scene);
      return template;
    }).catch((e) => { loading = null; throw e; });
  }
  return loading;
}

/** true once loadRallyCar() has resolved, so makeModelCar() can be called */
export function rallyCarReady() { return template !== null; }

function prepare(scene) {
  scene.updateMatrixWorld(true);
  const body = scene.getObjectByName("body");
  const wheels = WHEELS.map((n) => scene.getObjectByName(n));
  if (!body || wheels.some((w) => !w)) throw new Error("rally_car.glb: missing body/wheel nodes");
  const tune = (m) => {
    switch (m.name) {
      case "paint": m.color.set(0xffffff); m.metalness = 0.3; m.roughness = 0.42; break;
      case "brakelight": m.color.set(0x4a0606); m.emissive.set(0xa00000); m.emissiveIntensity = 0.25; m.roughness = 0.3; break;
      case "headlight": m.emissive.set(0xfff4dc); m.emissiveIntensity = 0.6; break;
      case "glass": m.transparent = true; m.opacity = 0.72; m.depthWrite = false; break;
    }
  };
  const seen = new Set();
  const all = [body, ...wheels];
  for (const root of all) root.traverse((o) => {
    if (!o.isMesh) return;
    const ms = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of ms) if (!seen.has(m)) { seen.add(m); tune(m); }
  });
  return {
    body,
    wheels: wheels.map((w) => ({ hub: w.position.clone(), spin: w.children[0] })),
  };
}

/** A new car: { group, wheels: [FL, FR, RL, RR], spin, brake }. Call only after loadRallyCar() resolved.
 *  color: CSS colour string such as "#ff2d55". Geometry is shared; materials are cloned per car. */
export function makeModelCar(color) {
  if (!template) throw new Error("makeModelCar() before loadRallyCar() resolved");
  const clones = new Map();
  const cloneMat = (m) => {
    let c = clones.get(m);
    if (!c) { c = m.clone(); clones.set(m, c); }
    return c;
  };
  const adopt = (root, shadow) => {
    root.traverse((o) => {
      if (!o.isMesh) return;
      o.material = Array.isArray(o.material) ? o.material.map(cloneMat) : cloneMat(o.material);
      const n = o.material.name;
      o.castShadow = shadow && n !== "glass" && n !== "interior";
      o.receiveShadow = false;
    });
    return root;
  };

  const group = new THREE.Group();
  group.name = "rally_car";

  // children[0]: the sprung body. It's a Group, so it carries a `material` stand-in whose opacity fades
  // every material of this car (body and wheels) - the game sets group.children[0].material.opacity.
  const body = new THREE.Group();
  body.name = "body";
  const shell = adopt(template.body.clone(), true);
  shell.position.set(0, 0, 0);
  body.add(shell);
  group.add(body);

  const wheels = template.wheels.map((t, k) => {
    const w = new THREE.Group();
    w.name = WHEELS[k];
    w.position.copy(t.hub);
    const spin = adopt(t.spin.clone(), true);
    spin.position.set(0, 0, 0);
    spin.rotation.set(0, 0, 0);
    w.add(spin);            // children[0]: rotation.y spins it about the axle (local Y)
    group.add(w);
    return w;
  });

  let paint = null, brakeMat = null, brakeMesh = null;
  for (const [, c] of clones) {
    if (c.name === "paint") paint = c;
    if (c.name === "brakelight") brakeMat = c;
  }
  if (paint) paint.color.set(color);
  shell.traverse((o) => { if (o.isMesh && o.material === brakeMat) brakeMesh = o; });
  if (!brakeMat) brakeMat = new THREE.MeshStandardMaterial({ color: 0x400000, emissive: 0xff2020, emissiveIntensity: 0.25 });
  const brake = brakeMesh || { material: brakeMat };

  const fade = [...clones.values()].map((m) => ({ m, opacity: m.opacity, transparent: m.transparent }));
  let opacity = 1;
  body.material = {
    get opacity() { return opacity; },
    set opacity(v) {
      if (v === opacity) return;
      opacity = v;
      for (const f of fade) {
        f.m.opacity = f.opacity * v;
        const tr = f.transparent || v < 1;
        if (tr !== f.m.transparent) { f.m.transparent = tr; f.m.needsUpdate = true; }
      }
    },
    get color() { return paint ? paint.color : null; },
    paint,
  };

  return { group, wheels, spin: 0, brake };
}
