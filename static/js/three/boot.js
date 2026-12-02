// Loads the 3D view on demand (three.js is ~600 KB), once. Resolves to window.v3, or null without WebGL.
let p = null;
export function v3ready() {
  if (!p) {
    const gl = (() => { try { const c = document.createElement("canvas"); return !!(c.getContext("webgl2") || c.getContext("webgl")); } catch { return false; } })();
    p = gl ? import("./view3d.js").then(() => window.v3).catch((e) => { console.warn("3D view unavailable", e); return null; }) : Promise.resolve(null);
  }
  return p;
}
