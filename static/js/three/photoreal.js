// ============================================================ PITWALL photoreal look (?photo=1)
// Everything the default view draws with flat colours and lumpy low-poly shapes is replaced here with something that
// reads as a photograph: procedural PBR ground textures (grass blades, asphalt aggregate, gravel), leaf-card trees
// with volume-shaded crowns and light transmission, a sky environment with ground bounce, and a camera-motion-blur
// pass. view3d.js only imports this module when the page is opened with ?photo=1; the default view never loads it.
import * as THREE from "three";
import { ShaderPass } from "three/addons/postprocessing/ShaderPass.js";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";

export function rng(seed) {   // mulberry32: deterministic, so every render of a track gets the same trees and textures
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const mk = (w, h = w) => { const c = document.createElement("canvas"); c.width = w; c.height = h; return c; };

// ---------------------------------------------------------- texture helpers
function repeatTex(t, srgb) {
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 16;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
// tangent-space normal map from a canvas's luminance (wraps, so tiles stay seamless)
function boxBlurWrapped(h, N, r) {   // separable, wraps at the tile edge
  const t = new Float32Array(N * N), o = new Float32Array(N * N), w = 2 * r + 1;
  for (let y = 0; y < N; y++) { let a = 0; for (let k = -r; k <= r; k++) a += h[y * N + ((k + N) % N)];
    for (let x = 0; x < N; x++) { t[y * N + x] = a / w; a += h[y * N + ((x + r + 1) % N)] - h[y * N + ((x - r + N) % N)]; } }
  for (let x = 0; x < N; x++) { let a = 0; for (let k = -r; k <= r; k++) a += t[((k + N) % N) * N + x];
    for (let y = 0; y < N; y++) { o[y * N + x] = a / w; a += t[((y + r + 1) % N) * N + x] - t[((y - r + N) % N) * N + x]; } }
  return o;
}
function normalFromCanvas(src, strength, highpass = 0, blur = 0) {
  const N = src.width, sx = src.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, N, N).data;
  let h = new Float32Array(N * N);
  for (let i = 0; i < N * N; i++) h[i] = (sx[i * 4] * 0.3 + sx[i * 4 + 1] * 0.59 + sx[i * 4 + 2] * 0.11) / 255;
  if (blur) h = boxBlurWrapped(h, N, blur);
  if (highpass) { const lo = boxBlurWrapped(h, N, highpass); for (let i = 0; i < N * N; i++) h[i] -= lo[i]; }
  const c = mk(N), x = c.getContext("2d", { willReadFrequently: true }), img = x.createImageData(N, N), d = img.data;
  for (let y = 0; y < N; y++) for (let i = 0; i < N; i++) {
    const l = h[y * N + (i + N - 1) % N], r = h[y * N + (i + 1) % N], u = h[((y + N - 1) % N) * N + i], dn = h[((y + 1) % N) * N + i];
    const nx = (l - r) * strength, ny = (u - dn) * strength, il = 1 / Math.hypot(nx, ny, 1), o = (y * N + i) * 4;
    d[o] = (nx * il * 0.5 + 0.5) * 255; d[o + 1] = (ny * il * 0.5 + 0.5) * 255; d[o + 2] = (il * 0.5 + 0.5) * 255; d[o + 3] = 255;
  }
  x.putImageData(img, 0, 0);
  return repeatTex(new THREE.CanvasTexture(c), false);
}
// segments / discs that straddle the tile edge are drawn again on the far side, so tiles repeat with no seam
function wrapOffsets(minv, maxv, N) { const o = [0]; if (minv < 0) o.push(N); if (maxv > N) o.push(-N); return o; }
function strokeWrapped(x, N, segs) {
  x.beginPath();
  for (const [ax, ay, bx, by] of segs) {
    for (const dx of wrapOffsets(Math.min(ax, bx), Math.max(ax, bx), N)) for (const dy of wrapOffsets(Math.min(ay, by), Math.max(ay, by), N)) {
      x.moveTo(ax + dx, ay + dy); x.lineTo(bx + dx, by + dy);
    }
  }
  x.stroke();
}
function blobWrapped(x, N, px, py, r, stops) {
  for (const dx of wrapOffsets(px - r, px + r, N)) for (const dy of wrapOffsets(py - r, py + r, N)) {
    const g = x.createRadialGradient(px + dx, py + dy, 0, px + dx, py + dy, r);
    for (const [o, c] of stops) g.addColorStop(o, c);
    x.fillStyle = g; x.fillRect(px + dx - r, py + dy - r, r * 2, r * 2);
  }
}

// ---------------------------------------------------------- ground textures
// Mown grass seen from above: thousands of thin blades in layered greens (dark undergrowth first, sunlit tips last),
// clump-scale tonal blotches, a little thatch. One tile covers GRASS_TILE metres.
export const GRASS_TILE = 1.6;
export function grassTextures(N = 1024) {
  const R = rng(7), c = mk(N), x = c.getContext("2d", { willReadFrequently: true });
  x.fillStyle = "rgb(70,92,40)"; x.fillRect(0, 0, N, N);
  for (let i = 0; i < 420; i++) {   // clumps and bare-ish patches, 5-30 cm across
    const k = R(), r = 24 + R() * 120, a = 0.16 + R() * 0.16;
    const col = k < 0.4 ? `rgba(28,38,16,${a})` : k < 0.75 ? `rgba(128,150,66,${a})` : `rgba(138,128,64,${a * 0.8})`;
    blobWrapped(x, N, R() * N, R() * N, r, [[0, col], [1, col.replace(/[\d.]+\)$/, "0)")]]);
  }
  x.lineWidth = 2.1; x.lineCap = "round";
  const BUCKETS = 16, PER = 9000;
  for (let b = 0; b < BUCKETS; b++) {
    const t = b / (BUCKETS - 1), hue = 78 + R() * 22 - t * 6, sat = 32 + R() * 18, light = 14 + t * 34;
    x.strokeStyle = `hsl(${hue},${sat}%,${light}%)`;
    const segs = [];
    for (let i = 0; i < PER; i++) {
      const px = R() * N, py = R() * N, a = R() * Math.PI * 2, len = 11 + R() * 18;
      segs.push([px, py, px + Math.cos(a) * len, py + Math.sin(a) * len]);
    }
    strokeWrapped(x, N, segs);
  }
  x.fillStyle = "rgba(52,40,24,0.35)";
  for (let i = 0; i < 2500; i++) { const r = 1 + R() * 2.2, px = R() * N, py = R() * N; x.beginPath(); x.arc(px, py, r, 0, 7); x.fill(); }
  const px = x.getImageData(0, 0, N, N).data, lut = new Float32Array(256).map((_, i) => { const v = i / 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
  let mr = 0, mg = 0, mb = 0;
  for (let i = 0; i < px.length; i += 4) { mr += lut[px[i]]; mg += lut[px[i + 1]]; mb += lut[px[i + 2]]; }
  const mean = [mr / (N * N), mg / (N * N), mb / (N * N)];   // linear-light average of the texture
  const map = repeatTex(new THREE.CanvasTexture(c), true);
  return { map, normal: normalFromCanvas(c, 2.6, 5), mean };
}

// Asphalt: a dark bitumen binder packed with rounded stones of 5-20 mm in a spread of greys (a few warm granite, a few pale
// quartz), each with a soft contact shadow and a lit upper edge. A matching height map (every stone a different height)
// feeds the normal map, so the stones catch the sun at low angles. Big-scale variation (paving joints, patches, cracks,
// the racing line) is not in this tile, which repeats every 2.4 m: it is laid over it in the shader, in world space.
export const ASPHALT_TILE = 2.4;
export function asphaltTextures(N = 1024) {
  const R = rng(21), c = mk(N), x = c.getContext("2d", { willReadFrequently: true });
  const hc = mk(N), hx = hc.getContext("2d", { willReadFrequently: true });
  x.fillStyle = "rgb(38,37,35)"; x.fillRect(0, 0, N, N);
  hx.fillStyle = "rgb(34,34,34)"; hx.fillRect(0, 0, N, N);
  const pal = [[74, 73, 71, 22], [92, 91, 88, 26], [110, 108, 104, 20], [128, 125, 120, 12], [102, 94, 84, 9], [88, 92, 96, 6], [150, 146, 138, 2]];   // r, g, b, weight
  const wsum = pal.reduce((t, q) => t + q[3], 0);
  const pick = () => { let k = R() * wsum; for (const q of pal) { k -= q[3]; if (k <= 0) return q; } return pal[0]; };
  const layers = [[4200, 3.2, 4.7], [15000, 2.2, 3.3], [32000, 1.4, 2.3]];   // [count, min radius, max radius] in texels
  for (const [count, r0, r1] of layers) for (let i = 0; i < count; i++) {
    const r = r0 + R() * (r1 - r0), px = R() * N, py = R() * N, q = pick(), j = (R() - 0.5) * 16, sq = 0.72 + R() * 0.28, rot = R() * 3.14, hgt = 70 + R() * 150 | 0;
    for (const dx of wrapOffsets(px - r, px + r, N)) for (const dy of wrapOffsets(py - r, py + r, N)) {
      if (r > 2.0) { x.fillStyle = "rgba(20,19,18,0.5)"; x.beginPath(); x.ellipse(px + dx + 0.5, py + dy + 0.7, r * 1.08, r * sq * 1.08, rot, 0, 7); x.fill(); }   // contact shadow
      x.fillStyle = `rgb(${q[0] + j | 0},${q[1] + j | 0},${q[2] + j | 0})`; x.beginPath(); x.ellipse(px + dx, py + dy, r, r * sq, rot, 0, 7); x.fill();
      if (r > 2.6) { x.fillStyle = "rgba(255,250,240,0.16)"; x.beginPath(); x.ellipse(px + dx - r * 0.22, py + dy - r * 0.28, r * 0.55, r * sq * 0.5, rot, 0, 7); x.fill(); }   // lit upper edge
      hx.fillStyle = `rgb(${hgt},${hgt},${hgt})`; hx.beginPath(); hx.ellipse(px + dx, py + dy, r, r * sq, rot, 0, 7); hx.fill();
    }
  }
  for (let i = 0; i < 520; i++) {   // wear / oxidation mottling: broad, faint, lighter or darker
    const lt = R() < 0.55, a = 0.008 + R() * 0.014, col = lt ? `rgba(160,158,152,${a})` : `rgba(0,0,0,${a * 1.4})`;
    blobWrapped(x, N, R() * N, R() * N, 40 + R() * 190, [[0, col], [1, col.replace(/[\d.]+\)$/, "0)")]]);
  }
  const img = x.getImageData(0, 0, N, N), d = img.data;   // a little per-texel grain inside every stone, a few dark pits and pale chips
  for (let i = 0; i < N * N; i++) {
    const o = i * 4, g = (R() + R() + R() - 1.5) * 9, k = R();
    let v = g;
    if (k > 0.985) v += 22 + R() * 30; else if (k < 0.012) v -= 14 + R() * 8;
    d[o] = Math.max(0, Math.min(255, d[o] + v)); d[o + 1] = Math.max(0, Math.min(255, d[o + 1] + v)); d[o + 2] = Math.max(0, Math.min(255, d[o + 2] + v));
  }
  x.putImageData(img, 0, 0);
  const map = repeatTex(new THREE.CanvasTexture(c), true);
  return { map, normal: normalFromCanvas(hc, 1.8, 0, 1) };
}

// Gravel trap: rounded stones in tan / grey / white / brown, each with a dark contact edge.
export const GRAVEL_TILE = 2.0;
export function gravelTextures(N = 512) {
  const R = rng(33), c = mk(N), x = c.getContext("2d", { willReadFrequently: true });
  x.fillStyle = "rgb(88,78,64)"; x.fillRect(0, 0, N, N);
  const pal = ["rgb(172,158,130)", "rgb(150,138,116)", "rgb(190,180,158)", "rgb(120,108,92)", "rgb(206,200,186)", "rgb(138,124,98)", "rgb(98,92,86)"];
  for (let i = 0; i < 5200; i++) {
    const r = 2.2 + R() * 5.2, px = R() * N, py = R() * N, col = pal[(R() * pal.length) | 0];
    for (const dx of wrapOffsets(px - r, px + r, N)) for (const dy of wrapOffsets(py - r, py + r, N)) {
      x.fillStyle = "rgba(30,24,18,0.55)"; x.beginPath(); x.ellipse(px + dx + 0.6, py + dy + 0.8, r * 1.05, r * 0.9, 0, 0, 7); x.fill();
      x.fillStyle = col; x.beginPath(); x.ellipse(px + dx, py + dy, r, r * (0.72 + R() * 0.28), R() * 3, 0, 7); x.fill();
    }
  }
  const map = repeatTex(new THREE.CanvasTexture(c), true);
  return { map, normal: normalFromCanvas(c, 3.2, 10) };
}

// bark: vertical fissures
export function barkTexture() {
  const R = rng(5), w = 128, h = 256, c = mk(w, h), x = c.getContext("2d", { willReadFrequently: true });
  x.fillStyle = "rgb(118,104,90)"; x.fillRect(0, 0, w, h);
  for (let i = 0; i < 420; i++) {
    const px = R() * w, len = 20 + R() * 90, py = R() * h, lt = R() < 0.35;
    x.strokeStyle = lt ? `rgba(120,106,92,${0.18 + R() * 0.2})` : `rgba(18,14,10,${0.25 + R() * 0.3})`; x.lineWidth = 1 + R() * 2.2;
    x.beginPath(); x.moveTo(px, py); x.bezierCurveTo(px + R() * 6 - 3, py + len * 0.3, px + R() * 6 - 3, py + len * 0.7, px + R() * 8 - 4, py + len); x.stroke();
  }
  return repeatTex(new THREE.CanvasTexture(c), true);
}

// ---------------------------------------------------------- sky environment with ground bounce
// The stylised env map is sky only, so everything facing down (car undersides, leaf undersides, the shaded side of
// walls) lights up black. A real scene is full of sunlit grass bouncing a warm green-grey back up into the shadows.
export function groundBounceMesh(color = [0.13, 0.15, 0.075]) {
  const g = new THREE.SphereGeometry(300, 32, 12, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2);
  const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: new THREE.Color().setRGB(color[0], color[1], color[2]), side: THREE.BackSide, fog: false }));
  m.position.y = -0.5;
  return m;
}

// ---------------------------------------------------------- foliage
// Leaf-cluster card: ~260 leaves painted back-to-front (deep leaves dark, outer ones light) on a transparent ground.
function toDataTexture(canvas, bleed) {
  const N = canvas.width, H = canvas.height, d = canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, N, H).data.slice();
  for (let i = 0; i < d.length; i += 4) if (d[i + 3] < 6) { d[i] = bleed[0]; d[i + 1] = bleed[1]; d[i + 2] = bleed[2]; }   // no black fringes in the mip chain
  const t = new THREE.DataTexture(d, N, H, THREE.RGBAFormat);
  t.colorSpace = THREE.SRGBColorSpace; t.generateMipmaps = true; t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
  t.anisotropy = 8; t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping; t.needsUpdate = true;
  return t;
}
function leafCardTexture(R, N = 512) {
  const c = mk(N), x = c.getContext("2d", { willReadFrequently: true });
  x.lineCap = "round";
  x.strokeStyle = "rgba(54,40,26,0.9)"; x.lineWidth = 4;   // a twig or two, mostly hidden
  for (let i = 0; i < 3; i++) { x.beginPath(); x.moveTo(N / 2 + (R() - 0.5) * 80, N * 0.94); x.quadraticCurveTo(N / 2 + (R() - 0.5) * 160, N / 2, N / 2 + (R() - 0.5) * 300, N * (0.2 + R() * 0.3)); x.stroke(); }
  const L = 300;
  for (let i = 0; i < L; i++) {
    const t = i / L, a = R() * Math.PI * 2, r = Math.pow(R(), 0.62) * 0.455 * N, px = N / 2 + Math.cos(a) * r, py = N / 2 + Math.sin(a) * r;
    const ang = R() * Math.PI * 2, len = 18 + R() * 16, wid = len * (0.4 + R() * 0.14);
    const hue = 82 + R() * 26, sat = 36 + R() * 20, lit = 12 + t * 26 + R() * 7;
    x.save(); x.translate(px, py); x.rotate(ang);
    x.fillStyle = `hsl(${hue},${sat}%,${lit}%)`;
    x.beginPath(); x.moveTo(0, 0); x.quadraticCurveTo(len * 0.5, -wid, len, 0); x.quadraticCurveTo(len * 0.5, wid, 0, 0); x.fill();
    x.strokeStyle = `hsla(${hue + 8},${sat - 8}%,${Math.min(70, lit + 14)}%,0.5)`; x.lineWidth = 1;
    x.beginPath(); x.moveTo(0, 0); x.lineTo(len * 0.92, 0); x.stroke();
    x.restore();
  }
  return toDataTexture(c, [56, 84, 30]);
}
// Spruce / fir bough: a stem, closely spaced branchlets, and herringbone needles swept towards each branchlet's tip.
// Root at the bottom of the canvas, tip at the top.
function frondTexture(R, W = 256, H = 512) {
  const c = mk(W, H), x = c.getContext("2d", { willReadFrequently: true });
  x.lineCap = "round";
  const mid = W / 2;
  x.strokeStyle = "rgb(60,46,32)"; x.lineWidth = 3.4; x.beginPath(); x.moveTo(mid, H); x.lineTo(mid, 4); x.stroke();
  for (let y = H - 14; y > 10; y -= 6) {
    const t = 1 - y / H, prof = Math.pow(Math.sin(Math.min(1, t * 1.05 + 0.04) * Math.PI), 0.6), bl = W * 0.47 * prof * (0.88 + R() * 0.24);
    for (const sd of [-1, 1]) {
      const ex = mid + sd * bl, ey = y - bl * 0.5, dx = ex - mid, dy = ey - y, L = Math.hypot(dx, dy), ux = dx / L, uy = dy / L;
      x.strokeStyle = "rgb(46,52,30)"; x.lineWidth = 1.7; x.beginPath(); x.moveTo(mid, y); x.lineTo(ex, ey); x.stroke();
      const m = Math.max(5, (L / 2.4) | 0);
      for (let k = 0; k < m; k++) {
        const f = (k + R() * 0.8) / m, bx = mid + dx * f, by = y + dy * f;
        for (const sg of [-1, 1]) {
          const ang = sg * (0.8 + R() * 0.55), ca = Math.cos(ang), sa = Math.sin(ang), nl = (8 + R() * 6) * (1 - f * 0.45);
          x.strokeStyle = `hsl(${104 + R() * 30},${28 + R() * 16}%,${11 + R() * 16 + (1 - f) * 4}%)`; x.lineWidth = 1.25;
          x.beginPath(); x.moveTo(bx, by); x.lineTo(bx + (ux * ca - uy * sa) * nl, by + (ux * sa + uy * ca) * nl); x.stroke();
        }
      }
    }
  }
  return toDataTexture(c, [30, 44, 24]);
}

// a card (quad) pushed into shared attribute arrays. centre p, normal n, roll about n, half-size s, uv rect, shading k (0 deep .. 1 outer)
const _t = new THREE.Vector3(), _b = new THREE.Vector3(), _u = new THREE.Vector3();
function pushCard(g, p, nrm, roll, sx, sy, shade, vnor, uvr = [0, 0, 1, 1], tipFirst = false) {
  _u.set(Math.abs(nrm.y) > 0.9 ? 1 : 0, Math.abs(nrm.y) > 0.9 ? 0 : 1, 0);
  _t.crossVectors(_u, nrm).normalize(); _b.crossVectors(nrm, _t);
  const c = Math.cos(roll), s = Math.sin(roll);
  const tx = _t.x * c + _b.x * s, ty = _t.y * c + _b.y * s, tz = _t.z * c + _b.z * s;
  const bx = -_t.x * s + _b.x * c, by = -_t.y * s + _b.y * c, bz = -_t.z * s + _b.z * c;
  const base = g.pos.length / 3;
  for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    g.pos.push(p.x + (tx * u * sx + bx * v * sy), p.y + (ty * u * sx + by * v * sy), p.z + (tz * u * sx + bz * v * sy));
    g.nor.push(vnor.x, vnor.y, vnor.z);
    g.uv.push(uvr[0] + (u * 0.5 + 0.5) * (uvr[2] - uvr[0]), uvr[1] + (v * 0.5 + 0.5) * (uvr[3] - uvr[1]));
    g.col.push(shade, shade, shade); g.exp.push(shade);
  }
  g.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
}
const newGeo = () => ({ pos: [], nor: [], uv: [], col: [], exp: [], idx: [] });
function finishGeo(g) {
  const bg = new THREE.BufferGeometry();
  bg.setAttribute("position", new THREE.Float32BufferAttribute(g.pos, 3));
  bg.setAttribute("normal", new THREE.Float32BufferAttribute(g.nor, 3));
  bg.setAttribute("uv", new THREE.Float32BufferAttribute(g.uv, 2));
  bg.setAttribute("color", new THREE.Float32BufferAttribute(g.col, 3));
  bg.setAttribute("aExp", new THREE.Float32BufferAttribute(g.exp, 1));
  bg.setIndex(g.idx);
  bg.computeBoundingSphere();
  return bg;
}
// round-crowned broadleaf in unit size: cards scattered through an ellipsoid shell, normals bent outward so the whole
// crown shades as one lit volume instead of a pile of flat cards
function broadleafGeo(R, n, size) {
  const g = newGeo(), C = new THREE.Vector3(0, 0.62, 0), rad = [0.64, 0.5, 0.64];
  const dir = new THREE.Vector3(), p = new THREE.Vector3(), nrm = new THREE.Vector3(), vn = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    const u = R() * 2 - 1, th = R() * Math.PI * 2, s = Math.sqrt(1 - u * u);
    dir.set(s * Math.cos(th), u * 0.85 + 0.12, s * Math.sin(th)).normalize();
    const rr = 0.3 + 0.7 * Math.pow(R(), 0.5);
    p.set(dir.x * rad[0] * rr, dir.y * rad[1] * rr, dir.z * rad[2] * rr).add(C);
    nrm.copy(dir).add(_u.set(R() - 0.5, R() - 0.5, R() - 0.5).multiplyScalar(1.1)).normalize();
    vn.copy(dir).multiplyScalar(0.8).addScaledVector(nrm, 0.2).normalize();
    const sz = size * (0.8 + R() * 0.5), shade = 0.32 + 0.68 * Math.pow(rr, 1.3) * (0.82 + 0.18 * Math.max(0, dir.y + 0.3));
    pushCard(g, p, nrm, R() * Math.PI * 2, sz, sz, shade, vn);
  }
  return finishGeo(g);
}
// layered fir: tiers of drooping fronds around a central trunk, widest at the bottom
function coniferGeo(R, perTier, scale) {
  const g = newGeo(), T = 11, up = new THREE.Vector3(0, 1, 0);
  const root = new THREE.Vector3(), tip = new THREE.Vector3(), mid = new THREE.Vector3(), nrm = new THREE.Vector3(), vn = new THREE.Vector3(), dir = new THREE.Vector3();
  for (let t = 0; t < T; t++) {
    const k = t / (T - 1), y0 = 0.12 + k * 0.84, len0 = (0.44 * Math.pow(1 - k, 0.8) + 0.05) * scale, n = Math.max(3, Math.round(perTier * (1 - k * 0.55)));
    const droop = 0.7 - k * 0.5 + (R() - 0.5) * 0.15, ph = R() * 6.28;
    for (let i = 0; i < n; i++) {
      const a = ph + (i + (R() - 0.5) * 0.5) / n * Math.PI * 2;
      dir.set(Math.cos(a), 0, Math.sin(a));
      const y = y0 + (R() - 0.5) * 0.05, len = len0 * (0.72 + R() * 0.55), dp = droop + (R() - 0.5) * 0.35;
      root.set(dir.x * 0.02, y, dir.z * 0.02);
      tip.set(dir.x * len * Math.cos(dp), y - len * Math.sin(dp), dir.z * len * Math.cos(dp));
      mid.copy(root).add(tip).multiplyScalar(0.5);
      // frond plane: spanned by the frond axis and the horizontal perpendicular; its normal points up-and-out
      const axis = _b.copy(tip).sub(root).normalize(), side = _t.crossVectors(up, dir).normalize();
      nrm.crossVectors(axis, side).normalize(); if (nrm.y < 0) nrm.negate();
      vn.copy(dir).multiplyScalar(0.55).addScaledVector(up, 0.65).add(_u.set(R() - 0.5, R() - 0.5, R() - 0.5).multiplyScalar(0.5)).normalize();
      // local card: x along `side`, y along `axis` - build corners directly so the root sits at the trunk
      const hw = len * 0.5, base = g.pos.length / 3, sh = 0.3 + 0.7 * (0.5 + 0.5 * k) * (0.55 + 0.45 * R());
      const ax = axis.clone(), sd = side.clone();
      for (const [u, vv] of [[-1, 0], [1, 0], [1, 1], [-1, 1]]) {
        g.pos.push(root.x + sd.x * u * hw * 0.62 + ax.x * vv * len, root.y + sd.y * u * hw * 0.62 + ax.y * vv * len, root.z + sd.z * u * hw * 0.62 + ax.z * vv * len);
        g.nor.push(vn.x, vn.y, vn.z); g.uv.push(u * 0.5 + 0.5, 1 - vv); g.col.push(sh, sh, sh); g.exp.push(sh);
      }
      g.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  }
  return finishGeo(g);
}
// trunk (unit height) with a few forks reaching into the crown; non-uniform instance scale (thin, tall) is applied per tree
function trunkGeo(R) {
  const parts = [];
  const cyl = (r0, r1, h, seg) => new THREE.CylinderGeometry(r1, r0, h, seg, 3, true);
  parts.push(cyl(1.0, 0.45, 1, 7).translate(0, 0.5, 0));
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2 + R(), len = 2.2 + R() * 2.2, tilt = 0.8 + R() * 0.5;
    const b = cyl(0.55, 0.12, 1, 5).translate(0, 0.5, 0);
    b.scale(1, len * 0.22, 1); b.rotateZ(tilt); b.rotateY(a); b.translate(0, 0.62 + R() * 0.25, 0);
    parts.push(b);
  }
  let nv = 0; for (const p of parts) nv += p.attributes.position.count;
  const pos = new Float32Array(nv * 3), nor = new Float32Array(nv * 3), uv = new Float32Array(nv * 2), idx = [];
  let o = 0, base = 0;
  for (const p of parts) {
    pos.set(p.attributes.position.array, o * 3); nor.set(p.attributes.normal.array, o * 3); uv.set(p.attributes.uv.array, o * 2);
    for (const i of p.index.array) idx.push(i + base);
    o += p.attributes.position.count; base += p.attributes.position.count;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3)); g.setAttribute("normal", new THREE.BufferAttribute(nor, 3)); g.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

function foliageMaterial(map, time, { tint = 1, trans = 0.35 } = {}) {
  const m = new THREE.MeshStandardMaterial({
    map, vertexColors: true, roughness: 0.78, metalness: 0, side: THREE.DoubleSide,
    alphaTest: 0.42, alphaToCoverage: true, envMapIntensity: 0.85 * tint,
  });
  m.onBeforeCompile = (sh) => {
    sh.uniforms.time = time; sh.uniforms.trans = { value: trans };
    sh.vertexShader = sh.vertexShader
      .replace("#include <common>", "#include <common>\nuniform float time; attribute float aExp; varying float vExp;")
      .replace("#include <begin_vertex>", `#include <begin_vertex>
        vExp = aExp;
        float sw = sin(time * 1.6 + (instanceMatrix[3].x + instanceMatrix[3].z) * 0.045 + position.y * 5.0 + position.x * 7.0);
        transformed.x += sw * 0.012 * (position.y + 0.2); transformed.z += sw * 0.009 * (position.y + 0.2);`);
    sh.fragmentShader = sh.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying float vExp; uniform float trans;")
      // volume shading: the crown's smooth bent normals must not be flipped on back-facing cards
      .replace("#include <normal_fragment_begin>", "float faceDirection = 1.0; vec3 normal = normalize(vNormal); vec3 nonPerturbedNormal = normal;")
      // translucency: sunlight leaking through leaves towards a camera that looks into the sun
      .replace("#include <lights_fragment_end>", `#include <lights_fragment_end>
        #if NUM_DIR_LIGHTS > 0
        { vec3 Vv = normalize(vViewPosition); float tr = pow(clamp(-dot(Vv, directionalLights[0].direction), 0.0, 1.0), 2.5);
          reflectedLight.indirectDiffuse += diffuseColor.rgb * directionalLights[0].color * tr * trans * smoothstep(0.35, 0.9, vExp) * vec3(1.0, 1.0, 0.45); }
        #endif`);
  };
  return m;
}

// Builds every tree on the track's surroundings. Returns { update(camPos) }: near chunks use the dense crowns, far
// chunks the sparse ones (a handful of big cards that look the same at that distance).
export function buildTrees({ scene, span, cx, cy, W, clearOf, rnd, count, time, mobile, density = 1 }) {
  const R = rng(99), leaf = leafCardTexture(R), frond = frondTexture(R);
  const geos = {
    broad: [broadleafGeo(R, mobile ? 26 : 70, 0.34), broadleafGeo(R, 40, 0.42)],
    conif: [coniferGeo(R, mobile ? 8 : 13, 1.0), coniferGeo(R, 6, 1.12)],
  };
  const matBroad = foliageMaterial(leaf, time, { trans: 0.32 }), matConif = foliageMaterial(frond, time, { trans: 0.06 });
  const barkMat = new THREE.MeshStandardMaterial({ map: barkTexture(), roughness: 0.95, side: THREE.DoubleSide, color: 0xdad2c8 });
  barkMat.map.repeat.set(2, 1.4);
  const trunkG = trunkGeo(R);

  // placement: identical woodland layout to the stylised viewer (same seeded stream), so A/B comparisons line up
  const N = Math.round(count * density), pts = [];
  let tries = 0;
  while (pts.length < N && tries++ < N * 10) {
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
  const near = [];
  for (const list of chunks.values()) {
    const kinds = [[], []];
    for (const p of list) kinds[R() < 0.3 ? 1 : 0].push(p);
    kinds.forEach((arr, kind) => {
      if (!arr.length) return;
      const [hiG, loG] = kind ? geos.conif : geos.broad, mat = kind ? matConif : matBroad;
      const hi = new THREE.InstancedMesh(hiG, mat, arr.length), lo = new THREE.InstancedMesh(loG, mat, arr.length), tr = new THREE.InstancedMesh(trunkG, barkMat, arr.length);
      arr.forEach(([x, y], i) => {
        const s = kind ? 7 + R() * 9 : 6 + R() * 8, trunkH = kind ? s * 0.2 : s * (0.24 + R() * 0.16), rot = R() * Math.PI * 2;
        q.setFromAxisAngle(up, rot);
        const sy = kind ? s * 1.55 : s * 0.92, sxz = kind ? s * 0.78 : s * (0.9 + R() * 0.25);
        m4.compose(ps.set(x, trunkH * (kind ? 0.5 : 0.75), -y), q, sc.set(sxz, sy, sxz));
        hi.setMatrixAt(i, m4); lo.setMatrixAt(i, m4);
        m4.compose(ps.set(x, 0, -y), q, sc.set(s * (kind ? 0.026 : 0.03), trunkH + s * (kind ? 0.5 : 0.3), s * (kind ? 0.026 : 0.03))); tr.setMatrixAt(i, m4);
        // colour: the texture carries the real green; this only shifts hue/brightness tree to tree (and tints a few autumn-dry)
        const dry = R() < 0.07;
        if (kind) col.setRGB(0.8 + R() * 0.3, 0.9 + R() * 0.25, 0.85 + R() * 0.25);
        else if (dry) col.setRGB(1.5 + R() * 0.3, 1.1 + R() * 0.2, 0.55);
        else col.setRGB(0.85 + R() * 0.45, 0.95 + R() * 0.3, 0.7 + R() * 0.3);
        hi.setColorAt(i, col); lo.setColorAt(i, col);
      });
      for (const im of [hi, lo, tr]) im.computeBoundingSphere();
      hi.castShadow = lo.castShadow = tr.castShadow = true; hi.receiveShadow = lo.receiveShadow = true; tr.receiveShadow = true;
      hi.userData.noAO = lo.userData.noAO = true;   // the AO pre-pass draws cards as solid quads; leave foliage out of it
      scene.add(hi, lo, tr);
      near.push({ hi, lo, c: hi.boundingSphere.center, r: hi.boundingSphere.radius });
    });
  }
  const NEAR = 190;
  const update = (camPos) => {
    for (const t of near) { const isNear = t.c.distanceTo(camPos) - t.r < NEAR; t.hi.visible = isNear; t.lo.visible = !isNear; }
  };
  return { update, count: pts.length };
}

// ---------------------------------------------------------- ground materials (world-space sampled: no visible tiling)
const GLSL_NOISE = `
float h21(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vn(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x), mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y); }
float fbm(vec2 p){ float a = 0.5, s = 0.0; for (int i = 0; i < 4; i++) { s += a * vn(p); p = p * 2.03 + 17.1; a *= 0.5; } return s; }`;
const f1 = (v) => v.toFixed(3);
function hashStr(str) { let h = 5381; for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0; return (h >>> 0).toString(36); }
function groundShader(mat, { tex, normal, tile, bumpNear, bumpFar, albedo, rubber = null, rough = "", uniforms = null, defs = "", bumpScale = "1.0", post = "", tile2 = 3.7 }) {
  // three reuses one compiled program for every material whose onBeforeCompile *text* is the same, and the text of this
  // arrow function never changes (only the values it interpolates do). Without a key of its own, grass, asphalt and gravel
  // all ran whichever of them was compiled first. Materials with identical code still share, because the key is the code.
  const key = "ground:" + hashStr([tile, tile2, bumpNear, bumpFar, bumpScale, !!rubber, albedo, rough, post, defs].join("\u0001"));
  mat.customProgramCacheKey = () => key;
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.nrmTex = { value: normal };
    if (uniforms) Object.assign(sh.uniforms, uniforms);
    if (rubber) sh.uniforms.rubber = { value: rubber };
    sh.vertexShader = sh.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vWP;" + (rubber ? "\nattribute vec2 uvR; varying vec2 vUvR;" : ""))
      .replace("#include <fog_vertex>", "#include <fog_vertex>\nvWP = (modelMatrix * vec4(transformed, 1.0)).xyz;" + (rubber ? "\nvUvR = uvR;" : ""));
    sh.fragmentShader = sh.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vWP; uniform sampler2D nrmTex;" + (rubber ? "\nuniform sampler2D rubber; varying vec2 vUvR;" : "") + GLSL_NOISE + defs)
      .replace("#include <map_fragment>", `
        vec2 wp = vWP.xz; float dcam = length(vWP - cameraPosition);
        vec2 p1 = wp / ${f1(tile)};
        // anti-tiling: warp the lookup, add a rotated coarser layer, and let noise (not a constant) decide the blend, so no lattice ever lines up
        vec2 warp = 0.18 * vec2(vn(wp * 0.37), vn(wp * 0.31 + 4.0)) - 0.09;
        vec2 q = mat2(0.80, -0.60, 0.60, 0.80) * wp;
        vec3 ga = texture2D(map, p1 + warp).rgb, gb = texture2D(map, q / ${f1(tile * tile2)} + vec2(0.37, 0.71)).rgb;
        vec3 g = mix(ga, gb, 0.3 + 0.4 * vn(wp * 0.06));
        vec3 rb = ${rubber ? "texture2D(rubber, vUvR).rgb" : "vec3(0.0)"};
        ${albedo}
        diffuseColor.rgb *= g;`)
      .replace("#include <roughnessmap_fragment>", "#include <roughnessmap_fragment>\n" + rough)
      .replace("#include <lights_fragment_end>", "#include <lights_fragment_end>\n" + post)
      .replace("#include <normal_fragment_maps>", `#include <normal_fragment_maps>
        { vec3 nm = texture2D(nrmTex, p1).xyz * 2.0 - 1.0;
          float kb = mix(${f1(bumpNear)}, ${f1(bumpFar)}, smoothstep(5.0, 40.0, dcam)) * ${bumpScale};
          vec3 nW = normalize(vec3(nm.x * kb, 1.0, nm.y * kb));
          normal = normalize((viewMatrix * vec4(nW, 0.0)).xyz); }`);
  };
  return mat;
}
// the ground's colour variation as one function of world position, so the blades (vertex shader) and the ground
// texture under and beyond them (fragment shader) are always the same colour
const GRASS_MACRO = `
uniform sampler2D uTF; uniform vec4 uTFbox; uniform float uTFedge;
// The ground near a real circuit is not one lawn. Cars running wide wear the first couple of metres past the run-off
// to dry, thin grass, and the verges are mowed in passes alongside the track, the mower going one way on one stripe
// and back on the next. Each stripe's grass is bent along the pass, so it shows its sheen looking one way along the
// track and its shaded side looking the other: a stripe swaps between light and dark as the camera turns around.
// uTF (trackField) holds the distance to the centre line and the track's direction, both in world xz.
vec3 grassTrack(vec2 wp) {
  vec2 tuv = (wp - uTFbox.xy) / uTFbox.zw;
  vec4 tf = (tuv.x < 0.0 || tuv.x > 1.0 || tuv.y < 0.0 || tuv.y > 1.0) ? vec4(999.0, 1.0, 0.0, 0.0) : textureLod(uTF, tuv, 0.0);
  vec2 v = normalize(wp - cameraPosition.xz + vec2(1e-4));
  // stripes: 5.5 m passes alongside the track out to ~45 m, then straight passes across the open field
  float nearT = 1.0 - smoothstep(38.0, 52.0, tf.x);
  float bandT = fract(tf.x / 5.5 + 0.08 * (vn(wp * 0.05) - 0.5)), bandF = fract(dot(wp, vec2(0.82, 0.57)) / 7.0 + 0.08 * (vn(wp * 0.04) - 0.5));
  float altT = smoothstep(0.42, 0.58, bandT) * 2.0 - 1.0, altF = smoothstep(0.42, 0.58, bandF) * 2.0 - 1.0;
  float look = mix(dot(v, vec2(-0.57, 0.82)) * altF, dot(v, tf.yz) * altT, nearT);
  float wear = 0.0;
  if (tf.x < 900.0) {
    float de = tf.x - uTFedge;                                                     // metres past the edge of the run-off
    float reach = 0.4 + 3.6 * smoothstep(0.3, 0.75, vn(wp * 0.07 + 3.0));          // how far cars ran wide here: some places hardly, some a lot
    wear = (1.0 - smoothstep(0.0, reach, de + 0.6 * (vn(wp * 1.3) - 0.5))) * smoothstep(0.38, 0.62, fbm(wp * 0.45 + 2.0));
  }
  return vec3(look, wear, nearT);
}
vec3 grassWorn(vec3 g, float wear, vec2 wp) {
  g = mix(g, g * vec3(1.5, 1.12, 0.95), wear * 0.75);                             // dry, thin, flattened
  return mix(g, g * vec3(1.45, 0.86, 1.35), smoothstep(0.55, 0.9, wear * vn(wp * 2.3 + 5.0) * 1.6) * 0.8);   // bare soil where it's worn through
}
vec3 grassMacro(vec2 wp, float dcam) {
  vec3 g = vec3(1.0);
  float m1 = fbm(wp * 0.006), m2 = fbm(wp * 0.04 + 5.0), m3 = fbm(wp * 0.45 + 9.0);
  g *= mix(0.78, 1.2, m1) * mix(0.88, 1.12, m2) * mix(0.93, 1.07, m3);
  // tufts and clumps at 4 / 12 / 35 cm: what the eye reads as "grass" between 5 and 60 m, where the blade texture itself has mipped away
  float nd = 1.0 - smoothstep(25.0, 140.0, dcam);
  float t1 = vn(wp * 26.0), t2 = vn(wp * 8.0 + 3.0), t3 = vn(wp * 2.6 + 7.0);
  g *= 1.0 + nd * ((t1 - 0.5) * 0.46 + (t2 - 0.5) * 0.5 + (t3 - 0.5) * 0.4);
  g = mix(g, g * vec3(1.25, 1.1, 0.6), 0.5 * smoothstep(0.5, 0.78, fbm(wp * 0.0027 + 3.0)));          // sun-dried patches
  vec3 tk = grassTrack(wp);
  g *= 1.0 + mix(0.085, 0.12, tk.z) * tk.x * (1.0 - smoothstep(350.0, 900.0, dcam));   // mowing stripes
  return grassWorn(g, tk.y, wp);
}
float fbm2(vec2 p) { float a = 0.5, s = 0.0; for (int i = 0; i < 2; i++) { s += a * vn(p); p = p * 2.03 + 17.1; a *= 0.5; } return s * 1.25; }
vec3 grassMacroLite(vec2 wp, float dcam) {
  vec3 g = vec3(1.0);
  g *= mix(0.78, 1.2, fbm2(wp * 0.006)) * mix(0.88, 1.12, fbm2(wp * 0.04 + 5.0));
  float nd = 1.0 - smoothstep(25.0, 140.0, dcam);
  g *= 1.0 + nd * ((vn(wp * 26.0) - 0.5) * 0.46 + (vn(wp * 8.0 + 3.0) - 0.5) * 0.5 + (vn(wp * 2.6 + 7.0) - 0.5) * 0.4);
  g = mix(g, g * vec3(1.25, 1.1, 0.6), 0.5 * smoothstep(0.5, 0.78, fbm2(wp * 0.0027 + 3.0)));
  vec3 tk = grassTrack(wp);
  g *= 1.0 + mix(0.085, 0.12, tk.z) * tk.x;
  return grassWorn(g, tk.y, wp);
}`;
// Distance to the track's centre line and the track's direction there, for every ~1.2 m of ground within 70 m of the
// track, as a half-float texture over the circuit's bounding box (grassTrack() above reads it). Built once on the CPU
// by stamping each centre-line point's neighbourhood, about 50 ms for a 5 km lap.
const NO_FIELD = (() => { const t = new THREE.DataTexture(new Uint16Array([THREE.DataUtils.toHalfFloat(999), 0, 0, 0]), 1, 1, THREE.RGBAFormat, THREE.HalfFloatType); t.needsUpdate = true; return t; })();
export function setTrackField(grassMat, cl, heading, edge, { R = 70, N = 1024 } = {}) {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const [x, y] of cl) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, -y); z1 = Math.max(z1, -y); }
  x0 -= R; z0 -= R; const size = Math.max(x1 - x0, z1 - z0) + R, px = size / N;
  const dist = new Float32Array(N * N).fill(R * 4), dirx = new Float32Array(N * N), dirz = new Float32Array(N * N).fill(1);
  const rp = Math.ceil(R / px);
  for (let i = 0; i < cl.length; i++) {
    const wx = cl[i][0], wz = -cl[i][1], tx = Math.cos(heading[i]), tz = -Math.sin(heading[i]);   // sim (x, y) -> world (x, -y)
    const ci = Math.round((wx - x0) / px), cj = Math.round((wz - z0) / px);
    for (let j = Math.max(0, cj - rp); j <= Math.min(N - 1, cj + rp); j++) {
      const dz = z0 + (j + 0.5) * px - wz;
      for (let k = Math.max(0, ci - rp); k <= Math.min(N - 1, ci + rp); k++) {
        const dx = x0 + (k + 0.5) * px - wx, d = Math.hypot(dx, dz), o = j * N + k;
        if (d < dist[o]) { dist[o] = d; dirx[o] = tx; dirz[o] = tz; }
      }
    }
  }
  const data = new Uint16Array(N * N * 4), H = THREE.DataUtils.toHalfFloat;
  for (let o = 0; o < N * N; o++) { data[o * 4] = H(dist[o] >= R * 4 ? 999 : dist[o]); data[o * 4 + 1] = H(dirx[o]); data[o * 4 + 2] = H(dirz[o]); }
  const tex = new THREE.DataTexture(data, N, N, THREE.RGBAFormat, THREE.HalfFloatType);   // row j = world z0 + j px: matches the shader's (wp - box.xy) / box.zw
  tex.magFilter = tex.minFilter = THREE.LinearFilter; tex.needsUpdate = true;
  const u = grassMat.userData.tfU;
  u.uTF.value = tex; u.uTFbox.value.set(x0, z0, size, size); u.uTFedge.value = edge;
  return tex;
}
export function grassMaterial() {
  const { map, normal, mean } = grassTextures();
  const bladeU = { value: 0 };   // 1 once the blade field exists: the ground under it is then the dark undergrowth
  const maskU = { value: null }, maskCU = { value: new THREE.Vector3(1e9, 1e9, 112) };   // the blades' cover mask, so only ground that has blades on it darkens
  const tfU = { uTF: { value: NO_FIELD }, uTFbox: { value: new THREE.Vector4(0, 0, 1, 1) }, uTFedge: { value: 12 } };   // trackField(), set once the track is laid
  const m = groundShader(new THREE.MeshStandardMaterial({ map, roughness: 0.94, metalness: 0, envMapIntensity: 0.9 }), {
    normal, tile: GRASS_TILE, bumpNear: 1.1, bumpFar: 0.0,
    uniforms: { uBlade: bladeU, uMaskG: maskU, uMaskCG: maskCU, ...tfU }, defs: "\nuniform float uBlade; uniform sampler2D uMaskG; uniform vec3 uMaskCG;" + GRASS_MACRO,
    albedo: `
      g *= grassMacro(wp, dcam);
      float under = uBlade * (1.0 - smoothstep(9.0, 24.0, dcam));
      if (under > 0.0) {
        vec2 mq = vec2((wp.x - uMaskCG.x) / uMaskCG.z + 0.5, 0.5 - (wp.y - uMaskCG.y) / uMaskCG.z);
        float cov = (mq.x < 0.0 || mq.x > 1.0 || mq.y < 0.0 || mq.y > 1.0) ? 1.0 : textureLod(uMaskG, mq, 0.0).r;
        g *= mix(1.0, 0.6, under * (1.0 - smoothstep(0.05, 0.6, cov)));   // same falloff as the blades' height
      }`,
  });
  m.userData.mean = mean; m.userData.bladeU = bladeU; m.userData.maskU = maskU; m.userData.maskCU = maskCU; m.userData.tfU = tfU;
  return m;
}
// What a real circuit surface has that a tiling texture cannot: it was laid in passes (a joint between lanes, staggered
// cold joints across them, a slightly different tone per pass), has been patched, cracks, collects dust at its edges and
// rubber crumbs ("marbles") off the racing line, and holds water in its low spots. All of it is a function of world
// position (or, on the track proper, of distance along it and across it), so nothing repeats.
const ASPHALT_DEFS = `
uniform float uWetA; uniform float uTrackLen;
// sparse meandering cracks: each cs-metre cell may hold one; thin ones fade out instead of aliasing
float crackAt(vec2 p, float cs, float freq) {
  vec2 id = floor(p / cs), f = fract(p / cs) - 0.5;
  float h = h21(id + 3.7), ang = h * 25.13;
  vec2 n = vec2(cos(ang), sin(ang)), t = vec2(-n.y, n.x);
  float along = dot(f, t) * cs, across = dot(f, n) * cs + (vn(p * 1.7 + h * 40.0) - 0.5) * 0.45 + (vn(p * 7.0) - 0.5) * 0.07;
  float len = 0.5 * cs * mix(0.45, 0.92, fract(h * 7.31));
  float env = 1.0 - smoothstep(len * 0.6, len, abs(along));
  float w = max(0.006, fwidth(across) * 0.9);
  return step(freq, h) * env * (1.0 - smoothstep(0.0, w, abs(across))) * (0.006 / w);
}`;
export function asphaltMaterial(rubberTex, { tint = 1.0, trackLen = 0 } = {}) {
  const { map, normal } = asphaltTextures();
  const wetU = { value: 0 }, lanes = !!rubberTex && trackLen > 0;   // the track proper knows where it is along and across itself; the runoff strips do not
  const m = groundShader(new THREE.MeshStandardMaterial({ map, roughness: 0.9, metalness: 0, envMapIntensity: 0.75, color: new THREE.Color(tint, tint, tint) }), {
    normal, tile: ASPHALT_TILE, bumpNear: 0.9, bumpFar: 0.0, rubber: rubberTex, bumpScale: "(1.0 - 0.7 * puddle)", tile2: 1.37,   // the second, rotated layer of the anti-tiling blend: nearly the same scale, so stones stay stones (grass can afford a coarse one)
   
    post: "reflectedLight.indirectSpecular *= mix(0.45, 1.0, puddle);   // micro-rough stone shadows itself, so it mirrors far less sky than a smooth surface would; standing water does mirror it",
    uniforms: { uWetA: wetU, uTrackLen: { value: trackLen } }, defs: ASPHALT_DEFS,
    albedo: `
      g *= mix(0.84, 1.12, fbm(wp * 0.02)) * mix(0.95, 1.05, fbm(wp * 0.3));
      float lat = 0.0, sTr = 0.0, rpatch = 0.0, seam = 0.0, edgeZ = 0.0;
      ${lanes ? `
      lat = vUvR.y * 20.0 - 10.0; sTr = vUvR.x * uTrackLen;
      float lf = (lat + 7.5) / 3.75, ln = floor(lf), lh = h21(vec2(ln, 5.3));                    // four paving passes, each a touch different
      g *= 1.0 + (lh - 0.5) * 0.07;
      float jd = min(fract(lf), 1.0 - fract(lf)) * 3.75;                                          // metres to the nearest lengthways joint
      seam = 1.0 - smoothstep(0.0, max(0.02, fwidth(lat) * 1.2), jd);
      float sl = sTr / 43.0 + lh * 5.0, sn = floor(sl), sdj = min(fract(sl), 1.0 - fract(sl)) * 43.0;   // cross joints, staggered pass to pass
      g *= 1.0 + (h21(vec2(sn, ln + 1.7)) - 0.5) * 0.08;
      seam = max(seam, (1.0 - smoothstep(0.0, max(0.02, fwidth(sTr) * 1.2), sdj)) * 0.7);
      float sec = floor(sTr / 70.0);                                                              // a repair patch in about one 70 m section in five
      if (h21(vec2(sec, 9.1)) > 0.8) {
        float pc = mix(-5.5, 5.5, h21(vec2(sec, 2.2))), pa = mix(0.7, 2.2, h21(vec2(sec, 4.4)));
        float ps = (sec + mix(0.25, 0.75, h21(vec2(sec, 6.6)))) * 70.0, pb = mix(2.0, 8.0, h21(vec2(sec, 8.8)));
        float pd = max(abs(lat - pc) - pa, abs(sTr - ps) - pb) + (vn(wp * 0.9) - 0.5) * 0.25;
        rpatch = 1.0 - smoothstep(-0.05, 0.05, pd);
        seam = max(seam, (1.0 - smoothstep(0.0, 0.07, abs(pd))) * 0.85);                           // sealed edge
      }
      g *= 1.0 - 0.17 * rpatch;
      edgeZ = smoothstep(5.2, 7.2, abs(lat));                                                     // dust blown to the edges
      // resurfacing: the lap was relaid a section at a time over the years, so it changes tone (newer = darker and
      // bluer, older = paler and browner) at a joint straight across the track every few hundred metres
      float rsl = (sTr + 6.0 * (vn(vec2(lat * 0.35, 3.0)) - 0.5)) / 160.0 + 0.37, rsn = floor(rsl), age = h21(vec2(rsn, 12.7));
      g *= mix(0.86, 1.13, age) * mix(vec3(0.96, 0.98, 1.04), vec3(1.04, 1.0, 0.94), age);
      seam = max(seam, (1.0 - smoothstep(0.0, max(0.03, fwidth(sTr) * 1.2), min(fract(rsl), 1.0 - fract(rsl)) * 160.0)) * 0.9);
      ` : `
      g *= mix(0.84, 1.1, fbm(wp * 0.07 + 21.0));                                                  // run-off: blotchy, rarely driven, never relaid
      g = mix(g, g * vec3(1.1, 1.04, 0.92), 0.5 * smoothstep(0.55, 0.75, fbm(wp * 0.18 + 5.0)));  // dried mud and dust from the verge`}
      g *= 1.0 - 0.24 * seam * (1.0 - smoothstep(12.0, 40.0, dcam));
      float rr = rb.r * mix(0.82, 1.12, vn(wp * 2.6));                                            // the telemetry racing line, never a clean stripe
      ${lanes ? "rr *= mix(0.62, 1.3, vn(vec2(sTr * 0.06, lat * 3.2))) * mix(0.85, 1.15, vn(vec2(sTr * 0.5, lat * 9.0)));   // laid down by tyres: streaks along the direction of travel" : ""}
      g *= 1.0 - 0.56 * rr - 0.4 * rb.g;
      float offLine = 1.0 - clamp(rb.r * 2.0 + rb.g, 0.0, 1.0);
      g = mix(g, g * vec3(1.2, 1.14, 1.05), edgeZ * offLine * mix(0.5, 1.0, fbm(wp * 0.4 + 7.0)));   // dust and grit, warmer than the stone
      float marb = smoothstep(0.80, 0.93, vn(wp * 38.0)) * smoothstep(0.4, 0.8, fbm(wp * 0.8)) * offLine * (0.25 + 0.75 * edgeZ);   // rubber crumbs
      g *= 1.0 - 0.5 * marb * (1.0 - smoothstep(5.0, 16.0, dcam));
      float ck = clamp(crackAt(wp, 7.0, 0.78) + 0.6 * crackAt(wp * 1.37 + 40.0, 3.1, 0.86), 0.0, 1.0) * (1.0 - smoothstep(10.0, 30.0, dcam));
      g *= 1.0 - 0.6 * ck;
      float puddle = uWetA * smoothstep(0.55, 0.69, fbm(wp * 0.33 + 11.0)) * (0.5 + 0.5 * offLine);   // standing water in the low spots
      g *= 1.0 - 0.25 * puddle;`,
    rough: `roughnessFactor *= (1.0 - 0.3 * rb.r) * mix(0.9, 1.08, fbm(wp * 0.6));
      roughnessFactor *= (1.0 - 0.16 * rpatch + 0.1 * marb) * mix(1.0, 0.28, puddle);`,
  });
  m.userData.tint = tint; m.userData.wetU = wetU; m.userData.envBase = 0.75;   // the weather code scales these each frame
  return m;
}
export function gravelMaterial() {
  const { map, normal } = gravelTextures();
  return groundShader(new THREE.MeshStandardMaterial({ map, roughness: 0.97, metalness: 0, envMapIntensity: 0.8 }), {
    normal, tile: GRAVEL_TILE, bumpNear: 1.6, bumpFar: 0.0,
    albedo: "g *= mix(0.82, 1.1, fbm(wp * 0.15)) * mix(0.92, 1.06, fbm(wp * 1.7));",
  });
}

// ---------------------------------------------------------- blade grass
// Real blades near the camera, in the manner of cortiz2894/stylized-components' GrassField (MIT): every blade is a
// 3-segment tapered strip drawn as one opaque instanced batch with the wind done in the vertex shader (height-squared
// mask, so roots stay put), lit with a nearly-upward normal so a field of randomly rotated strips does not shimmer,
// shaded base-dark to tip-light, with sunlight transmitted through the tips when the camera looks into the sun and
// the shadow sampled once per blade. That demo covers one small meadow with a fixed 53k blades; a circuit is
// kilometres of ground, so here the blades live in two camera-following rings instead:
//   - blades have no CPU-side position: each keeps a fixed spot in a periodic lattice, and the vertex shader wraps it
//     to the lattice cell nearest the camera, so the field slides over the world with zero per-frame work
//   - a dense near ring and a coarse far ring crossfade by random thinning; blade size grows with distance so the
//     coverage the eye sees stays constant, and the ground texture (same colour function) takes over past ~45 m
//   - blades must stay off the road: the meshes that cover the grass (asphalt, kerbs, runoff, gravel, pit lane) are
//     rendered top-down around the camera into a small mask that is blurred, and each blade shrinks towards it
const BLADE_VS_DEFS = `
attribute vec4 aInst;
uniform vec3 uCam; uniform vec3 uFwd; uniform float uTimeG;
uniform float uRingS; uniform vec2 uFadeIn; uniform vec2 uFadeOut; uniform vec2 uSize;
uniform sampler2D uMask; uniform vec3 uMaskC;
uniform vec2 uWindDir; uniform float uWind; uniform vec3 uMean; uniform vec2 uGain;
varying float vBH; varying vec3 vGcol; varying vec3 vBladeN; varying float vRnd;
float hash11(float p) { p = fract(p * 0.1031); p *= p + 33.33; p *= p + p; return fract(p); }
`;
const BLADE_VERTEX = `
vec3 transformed = vec3(0.0, -500.0, 0.0);   // culled unless the checks below pass
vec3 bladeMid = vec3(0.0, -500.0, 0.0);
vBH = 0.0; vGcol = vec3(0.0); vBladeN = vec3(0.0, 1.0, 0.0); vRnd = 0.0;
{
  float hE = hash11(aInst.z * 311.0 + aInst.w * 517.0);
  vec2 rel = aInst.xy - uCam.xz; rel -= uRingS * floor(rel / uRingS + 0.5);   // the lattice cell nearest the camera
  float hd = length(rel);
  float keep = smoothstep(uFadeIn.x, uFadeIn.y, hd) * (1.0 - smoothstep(uFadeOut.x, uFadeOut.y, hd));
  bool vis = hE < keep;
  if (vis && hd > 3.0) vis = dot(rel / hd, uFwd.xy) > uFwd.z;   // outside the view cone: skip before any real work
  if (vis) {
    vec2 bxz = uCam.xz + rel;
    vec2 muv = vec2((bxz.x - uMaskC.x) / uMaskC.z + 0.5, 0.5 - (bxz.y - uMaskC.y) / uMaskC.z);
    float cov = (muv.x < 0.0 || muv.x > 1.0 || muv.y < 0.0 || muv.y > 1.0) ? 1.0 : textureLod(uMask, muv, 0.0).r;
    float shrink = 1.0 - smoothstep(0.05, 0.6, cov);   // shorter towards the road, gone at its edge
    if (shrink > 0.04) {
      float hA = hash11(aInst.z * 971.0), hB = hash11(aInst.z * 971.0 + 17.3), hC = hash11(aInst.w * 733.0 + 3.7), hD = hash11(aInst.w * 733.0 + 41.1);
      float bw = mix(0.036, 0.062, hB) * uSize.x, bh = mix(0.14, 0.34, hA) * uSize.y * shrink;
      float t = position.y, curve = mix(0.1, 0.5, hD), lean = (hC - 0.5) * 0.3, ang = hC * 43.7;
      float fwdOff = (curve * t * t + lean * t) * bh;   // blades arch over in the direction they face
      float ca = cos(ang), sa = sin(ang);
      vec3 lp = vec3(position.x * bw * (1.0 - 0.1 * t), t * bh * (1.0 - 0.3 * curve * t), fwdOff);
      vec3 off = vec3(ca * lp.x + sa * lp.z, lp.y, -sa * lp.x + ca * lp.z);
      // wind: travelling waves across the field, slow gusts modulating them, the tip moving most
      float ph = dot(bxz, uWindDir);
      float gust = 0.5 + 0.5 * sin(ph * 0.09 - uTimeG * 0.8);
      float wv = sin(ph * 0.8 + uTimeG * 2.2 + hA * 1.5) * 0.5 + sin(ph * 2.1 + uTimeG * 3.5) * 0.22;
      off.xz += uWindDir * (wv * (0.4 + 0.6 * gust) + 0.3 * gust) * uWind * bh * t * t;
      transformed = vec3(bxz.x, 0.0, bxz.y) + off;
      bladeMid = vec3(bxz.x, 0.5 * bh, bxz.y);
      vBH = t; vRnd = hA;
      vBladeN = normalize(vec3(sa, -(2.0 * curve * t + lean), ca));
      vGcol = uMean * grassMacroLite(bxz, hd) * mix(uGain.x, uGain.y, smoothstep(6.0, 44.0, hd));
    }
  }
}
`;
const BLADE_FRAG_DEFS = `
varying float vBH; varying vec3 vGcol; varying vec3 vBladeN; varying float vRnd; uniform float uWet;
`;
function bladeShape(seg) {
  const pos = new Float32Array((seg * 2 + 1) * 3);
  for (let i = 0; i < seg; i++) { const t = i / seg, w = 0.5 * Math.pow(1 - t, 1.2); pos.set([-w, t, 0], i * 6); pos.set([w, t, 0], i * 6 + 3); }
  pos.set([0, 1, 0], seg * 6);
  const idx = [];
  for (let i = 0; i < seg - 1; i++) { const l = i * 2; idx.push(l, l + 2, l + 1, l + 1, l + 2, l + 3); }
  idx.push((seg - 1) * 2, seg * 2, (seg - 1) * 2 + 1);
  return { pos: new THREE.BufferAttribute(pos, 3), index: new THREE.BufferAttribute(new Uint16Array(idx), 1) };
}
// The vertex shader has to run for every vertex of every submitted instance just to find out it is off-screen, so the
// lattice is cut into TILES x TILES draws and update() submits only the tiles that can be seen.
const TILES = 4;
function bladeTiles(shape, S, rho, density, seed) {
  const R = rng(seed), n = Math.ceil(Math.sqrt(rho * density) * S / TILES) * TILES, cell = S / n, per = n / TILES, out = [];
  for (let ty = 0; ty < TILES; ty++) for (let tx = 0; tx < TILES; tx++) {
    // a jittered grid: even coverage with no bald spots or clumps, which uniform random points would give
    const a = new Float32Array(per * per * 4);
    for (let j = 0; j < per; j++) for (let i = 0; i < per; i++) { const k = (j * per + i) * 4; a[k] = (tx * per + i + R()) * cell; a[k + 1] = (ty * per + j + R()) * cell; a[k + 2] = R(); a[k + 3] = R(); }
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute("position", shape.pos); g.setIndex(shape.index);
    g.setAttribute("aInst", new THREE.InstancedBufferAttribute(a, 4)); g.instanceCount = per * per;
    out.push({ g, cx: (tx + 0.5) * S / TILES, cz: (ty + 0.5) * S / TILES });
  }
  return out;
}
const GRASS_RINGS = [   // S: lattice period (>= 2 x outer radius). rho: blades/m2. w/h: blade size multipliers (coverage stays constant as the blades thin out)
  { S: 40, rho: 150, seg: 3, w: 1.0, h: 1.0, fadeIn: [-2, -1], fadeOut: [11, 17.5], seed: 101 },
  { S: 96, rho: 28, seg: 2, w: 2.1, h: 1.35, fadeIn: [8.5, 17.5], fadeOut: [30, 44], seed: 202 },
];
const MASK_N = 1024, MASK_SIZE = 112;
export function buildGrass({ scene, renderer, cover, time, density = 1, ground }) {
  const U = {
    uCam: { value: new THREE.Vector3() }, uFwd: { value: new THREE.Vector3(0, 0, -2) }, uTimeG: time,
    uMask: ground.userData.maskU, uMaskC: ground.userData.maskCU, ...ground.userData.tfU,
    uWindDir: { value: new THREE.Vector2(0.8, 0.6) }, uWind: { value: 0.55 },
    uMean: { value: new THREE.Vector3(...ground.userData.mean) }, uGain: { value: new THREE.Vector2(1.46, 1.9) }, uWet: { value: 0 },
  };
  // --- cover mask: top-down render of everything that hides the grass, blurred so blades taper away from it
  const rtOpts = { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false, generateMipmaps: false };
  const rtA = new THREE.WebGLRenderTarget(MASK_N, MASK_N, rtOpts), rtB = new THREE.WebGLRenderTarget(MASK_N, MASK_N, rtOpts);
  U.uMask.value = rtA.texture; U.uMaskC.value.set(1e9, 1e9, MASK_SIZE);
  const maskMat = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, fog: false, toneMapped: false });
  const maskScene = new THREE.Scene();
  for (const o of cover) {
    o.updateWorldMatrix(true, false);
    let m;
    if (o.isInstancedMesh) { m = new THREE.InstancedMesh(o.geometry, maskMat, o.count); m.instanceMatrix = o.instanceMatrix; }
    else m = new THREE.Mesh(o.geometry, maskMat);
    m.matrixAutoUpdate = false; m.matrix.copy(o.matrixWorld); m.matrixWorld.copy(o.matrixWorld); m.frustumCulled = false;
    maskScene.add(m);
  }
  const maskCam = new THREE.OrthographicCamera(-MASK_SIZE / 2, MASK_SIZE / 2, MASK_SIZE / 2, -MASK_SIZE / 2, 0.1, 60);
  maskCam.up.set(0, 0, -1);
  const blurMat = new THREE.ShaderMaterial({
    uniforms: { tIn: { value: null }, dir: { value: new THREE.Vector2() } },
    vertexShader: "varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }",
    fragmentShader: `uniform sampler2D tIn; uniform vec2 dir; varying vec2 vUv;
      void main() { float s = 0.0, w = 0.0; for (int i = -4; i <= 4; i++) { float k = 5.0 - abs(float(i)); s += k * texture2D(tIn, vUv + dir * float(i) * 2.2).r; w += k; } gl_FragColor = vec4(vec3(s / w), 1.0); }`,
    depthTest: false, depthWrite: false,
  });
  const quad = new FullScreenQuad(blurMat), texel = MASK_SIZE / MASK_N, _cc = new THREE.Color();
  function renderMask(cx, cz) {
    const prev = { rt: renderer.getRenderTarget(), ac: renderer.autoClear, a: renderer.getClearAlpha() }; renderer.getClearColor(_cc);
    const c0 = _cc.clone();
    maskCam.position.set(cx, 30, cz); maskCam.lookAt(cx, 0, cz); maskCam.updateMatrixWorld();
    renderer.autoClear = true; renderer.setClearColor(0x000000, 1);
    renderer.setRenderTarget(rtA); renderer.render(maskScene, maskCam);
    blurMat.uniforms.tIn.value = rtA.texture; blurMat.uniforms.dir.value.set(1 / MASK_N, 0); renderer.setRenderTarget(rtB); quad.render(renderer);
    blurMat.uniforms.tIn.value = rtB.texture; blurMat.uniforms.dir.value.set(0, 1 / MASK_N); renderer.setRenderTarget(rtA); quad.render(renderer);
    renderer.setRenderTarget(prev.rt); renderer.autoClear = prev.ac; renderer.setClearColor(c0, prev.a);
    U.uMaskC.value.set(cx, cz, MASK_SIZE);
  }
  // --- the blades
  const group = new THREE.Group(); group.name = "grass"; group.userData.noAO = true;
  let count = 0; const tiles = [];
  for (const r of GRASS_RINGS) {
    const mat = new THREE.MeshStandardMaterial({ side: THREE.DoubleSide, roughness: 0.82, metalness: 0, envMapIntensity: 0.9 });
    mat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, U, { uRingS: { value: r.S }, uFadeIn: { value: new THREE.Vector2(...r.fadeIn) }, uFadeOut: { value: new THREE.Vector2(...r.fadeOut) }, uSize: { value: new THREE.Vector2(r.w, r.h) } });
      sh.vertexShader = sh.vertexShader
        .replace("#include <common>", "#include <common>\n" + BLADE_VS_DEFS + GLSL_NOISE + GRASS_MACRO)
        .replace("#include <beginnormal_vertex>", "vec3 objectNormal = vec3(0.0, 1.0, 0.0);")
        .replace("#include <begin_vertex>", BLADE_VERTEX)
        .replace("#include <worldpos_vertex>", `#include <worldpos_vertex>
          #if defined( USE_ENVMAP ) || defined( DISTANCE ) || defined ( USE_SHADOWMAP ) || defined ( USE_TRANSMISSION ) || NUM_SPOT_LIGHT_COORDS > 0
            worldPosition = vec4(bladeMid, 1.0);   // one shadow lookup per blade: it is in the shadow or it is not, so blades never straddle a shadow edge
          #endif`);
      sh.fragmentShader = sh.fragmentShader
        .replace("#include <common>", "#include <common>\n" + BLADE_FRAG_DEFS)
        .replace("#include <color_fragment>", `#include <color_fragment>
          { float tt = smoothstep(0.0, 1.0, vBH);
            vec3 c = vGcol * mix(vec3(0.6, 0.66, 0.52), vec3(1.06, 1.08, 0.9), tt) * (0.86 + 0.28 * vRnd);   // dark in the thatch, sunlit at the tip
            diffuseColor.rgb = c * (1.0 - 0.25 * uWet); }`)
        // an almost-upward normal for every blade: lighting depends on where a blade stands, not how it happens to be turned
        .replace("#include <normal_fragment_begin>", `float faceDirection = gl_FrontFacing ? 1.0 : -1.0;
          vec3 normal = normalize((viewMatrix * vec4(normalize(vec3(0.0, 1.0, 0.0) + 0.35 * vBladeN * faceDirection), 0.0)).xyz); vec3 nonPerturbedNormal = normal;`)
        .replace("#include <lights_fragment_end>", `#include <lights_fragment_end>
          reflectedLight.directSpecular *= 0.2; reflectedLight.indirectSpecular *= 0.6;   // thin rough blades have no mirror sheen, which otherwise glares when looking into the sun
          reflectedLight.indirectDiffuse *= mix(0.45, 1.0, smoothstep(0.0, 0.7, vBH));   // sky light barely reaches the base of the sward
          #if NUM_DIR_LIGHTS > 0
          { vec3 Vv = normalize(vViewPosition); float tr = pow(clamp(-dot(Vv, directionalLights[0].direction), 0.0, 1.0), 3.0);
            float sh = 1.0;
            #if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
              sh = getShadow(directionalShadowMap[0], directionalLightShadows[0].shadowMapSize, directionalLightShadows[0].shadowBias, directionalLightShadows[0].shadowRadius, vDirectionalShadowCoord[0]);
            #endif
            reflectedLight.indirectDiffuse += diffuseColor.rgb * directionalLights[0].color * tr * 0.2 * smoothstep(0.2, 1.0, vBH) * sh * vec3(0.78, 1.0, 0.42); }
          #endif`);
    };
    for (const t of bladeTiles(bladeShape(r.seg), r.S, r.rho, density, r.seed)) {
      const mesh = new THREE.Mesh(t.g, mat);
      mesh.frustumCulled = false; mesh.receiveShadow = true; mesh.castShadow = false; mesh.userData.noAO = true;
      mesh.userData.tile = { ring: r, cx: t.cx, cz: t.cz, half: r.S / TILES / 2 };
      tiles.push(mesh); group.add(mesh); count += t.g.instanceCount;
    }
  }
  scene.add(group);
  ground.userData.bladeU.value = 1;
  const _d = new THREE.Vector3(), mc = { x: 1e9, z: 1e9 }, _pv = new THREE.Matrix4(), _fr = new THREE.Frustum(), _box = new THREE.Box3(), _lo = new THREE.Vector3(), _hi = new THREE.Vector3();
  let shown = 0;
  function update(camera) {
    const cp = camera.position;
    if (Math.hypot(cp.x - mc.x, cp.z - mc.z) > 8) { mc.x = Math.round(cp.x / texel) * texel; mc.z = Math.round(cp.z / texel) * texel; renderMask(mc.x, mc.z); }
    U.uCam.value.copy(cp);
    camera.getWorldDirection(_d);
    const horiz = Math.hypot(_d.x, _d.z);
    if (horiz < 0.3) U.uFwd.value.set(0, 0, -2);   // looking (nearly) straight down: everything near is in view
    else {   // a horizontal view cone, widened for pitch (a downward camera sees ground well to the side of its heading)
      const tanH = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) * camera.aspect, half = Math.min(2.6, Math.atan(tanH / Math.max(0.25, horiz)) + 0.25);
      U.uFwd.value.set(_d.x / horiz, _d.z / horiz, Math.cos(half));
    }
    // submit only the tiles that can be seen: inside the ring's distance range and the view frustum. A tile can sit across the
    // lattice seam (its blades then wrap to both sides of the camera), so both copies are tried.
    camera.updateMatrixWorld(); _pv.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse); _fr.setFromProjectionMatrix(_pv);
    shown = 0;
    for (const m of tiles) {
      const { ring: r, cx, cz, half } = m.userData.tile, S = r.S;
      let rx = cx - cp.x; rx -= S * Math.floor(rx / S + 0.5);
      let rz = cz - cp.z; rz -= S * Math.floor(rz / S + 0.5);
      const xs = Math.abs(rx) > S / 2 - half - 1 ? [rx, rx - Math.sign(rx) * S] : [rx], zs = Math.abs(rz) > S / 2 - half - 1 ? [rz, rz - Math.sign(rz) * S] : [rz];
      let vis = false;
      for (const x of xs) { for (const z of zs) {
        const dx = Math.max(Math.abs(x) - half, 0), dz = Math.max(Math.abs(z) - half, 0);
        if (Math.hypot(dx, dz) > r.fadeOut[1] || Math.hypot(Math.abs(x) + half, Math.abs(z) + half) < r.fadeIn[0]) continue;
        _lo.set(cp.x + x - half - 0.5, -0.2, cp.z + z - half - 0.5); _hi.set(cp.x + x + half + 0.5, 0.8, cp.z + z + half + 0.5);
        if (_fr.intersectsBox(_box.set(_lo, _hi))) { vis = true; break; }
      } if (vis) break; }
      m.visible = vis; if (vis) shown += m.geometry.instanceCount;
    }
  }
  return { group, update, count, get shown() { return shown; }, U, rings: GRASS_RINGS, renderMask, readMask: () => { const b = new Uint8Array(MASK_N * MASK_N * 4); renderer.readRenderTargetPixels(rtA, 0, 0, MASK_N, MASK_N, b); return b; } };
}

// ---------------------------------------------------------- camera motion blur
// Reprojects every pixel's world position through the previous frame's view-projection and blurs along the screen-space
// difference, so a tracking shot streaks the verge and the barrier. The camera's own pan would also smear the car it is
// following (which is sharp in a real panned photograph), so a screen-space ellipse around the followed car is exempt.
// Needs the depth pre-pass view3d.js renders for it (renderMotionBlur()).
export function makeMotionBlur() {
  return new ShaderPass({
    uniforms: {
      tDiffuse: { value: null }, tDepth: { value: null },
      invVP: { value: new THREE.Matrix4() }, prevVP: { value: new THREE.Matrix4() },
      cameraNear: { value: 0.1 }, cameraFar: { value: 9000 }, strength: { value: 0.7 }, maxLen: { value: 0.045 }, jitter: { value: 0 },
      carUv: { value: new THREE.Vector2(0.5, 0.5) }, carR: { value: new THREE.Vector2(0.1, 0.1) }, carDepth: { value: 40 }, hasCar: { value: 0 },
    },
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader: `
      uniform sampler2D tDiffuse, tDepth; uniform mat4 invVP, prevVP; uniform float cameraNear, cameraFar, strength, maxLen, jitter, carDepth, hasCar;
      uniform vec2 carUv, carR; varying vec2 vUv;
      float unpackDepth(vec4 v){ const vec4 bitSh = vec4(1.0/16777216.0, 1.0/65536.0, 1.0/256.0, 1.0); return dot(v, bitSh); }
      float linearDepth(float z){ float ndc = z * 2.0 - 1.0; return (2.0 * cameraNear * cameraFar) / (cameraFar + cameraNear - ndc * (cameraFar - cameraNear)); }
      float h(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233)) + jitter) * 43758.5453); }
      void main(){
        vec4 c = texture2D(tDiffuse, vUv);
        float z = min(unpackDepth(texture2D(tDepth, vUv)), 0.99999);
        vec4 world = invVP * vec4(vUv * 2.0 - 1.0, z * 2.0 - 1.0, 1.0); world /= world.w;
        vec4 pc = prevVP * world; vec2 prevUv = (pc.xy / pc.w) * 0.5 + 0.5;
        vec2 v = (vUv - prevUv) * strength;
        if (hasCar > 0.5) {   // the followed car (and the wheels' arches around it) stays sharp
          float inside = 1.0 - smoothstep(0.85, 1.3, length((vUv - carUv) / carR));
          float zm = 1.0 - smoothstep(3.0, 9.0, abs(linearDepth(z) - carDepth));
          v *= 1.0 - inside * zm;
        }
        float len = length(v);
        if (len < 0.0003) { gl_FragColor = c; return; }
        if (len > maxLen) v *= maxLen / len;
        vec3 acc = c.rgb; float wsum = 1.0;
        float j = h(vUv * 1731.0) - 0.5;
        for (int i = 1; i <= 10; i++) { float t = (float(i) + j) / 10.0 - 0.5; acc += texture2D(tDiffuse, vUv + v * t).rgb; wsum += 1.0; }
        gl_FragColor = vec4(acc / wsum, c.a);
      }`,
  });
}
