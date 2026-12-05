// Render the field engine worklet offline in node: a demo WAV and a speed check, no browser needed.
//   node tools_web/engine_render.mjs demo out.wav     onboard lap-ish run, a trackside fly-by, then a 20-car pack
//   node tools_web/engine_render.mjs bench            ms of audio-thread time per second of audio, 24 cars
//   node tools_web/engine_render.mjs json             numbers for tests (levels, pitch, Doppler)
//   node tools_web/engine_render.mjs win onboard      RMS / peak every 0.5 s of a scene; SOLO=ex,turbo,... plays only those stems
import { writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const SR = 48000, BLOCK = 128, FPS = 30;
const here = path.dirname(fileURLToPath(import.meta.url));
const SOUND = path.join(here, "..", "static", "js", "sound");

globalThis.sampleRate = SR;
globalThis.currentTime = 0;
if (process.env.SOLO) { const m = { ex: 0, in: 0, mech: 0, turbo: 0, ers: 0, gear: 0, tyre: 0 }; for (const k of process.env.SOLO.split(",")) m[k] = 1; globalThis.__engineMix = m; }
let Proc = null;
globalThis.AudioWorkletProcessor = class { constructor() { this.port = { postMessage() {}, onmessage: null }; } };
globalThis.registerProcessor = (_n, c) => { Proc = c; };
await import(pathToFileURL(path.join(SOUND, "engine-worklet.js")).href);
const { packField, makeFieldState } = await import(pathToFileURL(path.join(SOUND, "fleet.js")).href);

/** Run `secs` of audio. scene(t) -> { cars, L, selected }; returns Float32Array L/R. */
export function render(secs, scene, opts = {}) {
  const p = new Proc(), st = makeFieldState(opts);
  const n = Math.round(secs * SR), outL = new Float32Array(n), outR = new Float32Array(n);
  const L = new Float32Array(BLOCK), R = new Float32Array(BLOCK), W0 = new Float32Array(BLOCK), W1 = new Float32Array(BLOCK);
  let nextFrame = 0, last = 0, cpu = 0;
  for (let i = 0; i < n; i += BLOCK) {
    const t = i / SR;
    globalThis.currentTime = t;
    if (t >= nextFrame) {
      const s = scene(t);
      const m = packField(st, s.cars, s.L, last ? t - last : 1 / FPS, t, s.selected);
      p.msg({ t: "f", ...m });
      last = t; nextFrame += 1 / FPS;
    }
    L.fill(0); R.fill(0); W0.fill(0); W1.fill(0);
    const c0 = performance.now();
    p.process([], [[L, R], [W0, W1]]);
    cpu += performance.now() - c0;
    const m = Math.min(BLOCK, n - i);
    outL.set(L.subarray(0, m), i); outR.set(R.subarray(0, m), i);
  }
  return { L: outL, R: outR, cpuMs: cpu };
}

// ---------------------------------------------------------------- scenes (sim coords: x, y metres; three = (x, up, -y))
const listenerAt = (x, y, h, fx, fy) => ({ x, y: h, z: -y, fx, fy: 0, fz: -fy, ux: 0, uy: 1, uz: 0, cut: false });

/** One car on a straight, accelerating hard from v0, lifting and braking at `brakeAt` s down to 22 m/s. */
function driveProfile(t, v0 = 15, brakeAt = 9) {
  let v = v0, x = 0, thr = 1, brk = 0;
  const dt = 1 / 120;
  for (let s = 0; s < t; s += dt) {
    if (s < brakeAt) { thr = 1; brk = 0; v += (14 * (1 - v / 98) ** 1.5) * dt; }
    else if (v > 24) { thr = 0; brk = 1; v -= 38 * dt; } else { thr = 0.6; brk = 0; v += 3 * dt; }
    x += v * dt;
  }
  return { v, x, thr, brk };
}

export const scenes = {
  onboard: (t) => {
    const d = driveProfile(t);
    const slide = t > 9.4 && t < 10.4, surf = t > 11 && t < 12 ? "kerb" : "asphalt";
    const car = { id: "sid", x: d.x, y: 0, h: 0, v: d.v, thr: d.thr, brk: d.brk, slide, surf, ers: d.thr > 0.5 ? 110 : -100 };
    return { cars: [car], L: listenerAt(d.x - 1.2, 0, 1.1, 1, 0), selected: "sid" };
  },
  flyby: (t) => {
    const car = { id: "will", x: -360 + 82 * t, y: 0, h: 0, v: 82, thr: 1, ers: 80 };
    return { cars: [car], L: listenerAt(0, -14, 1.7, 0, 1), selected: null };
  },
  pack: (t) => {
    const cars = [];
    for (let i = 0; i < 22; i++) {
      const lag = i * 0.55 + (i % 3) * 0.12;
      const v = 76 + (i % 5) * 1.5;
      cars.push({ id: "car" + i, x: -330 + v * (t - lag), y: (i % 2) * 3, h: 0, v, thr: 1, ers: i % 4 ? 70 : 0 });
    }
    return { cars, L: listenerAt(0, -16, 1.7, 0, 1), selected: null };
  },
};

function wav(file, chunks) {
  const n = chunks.reduce((s, c) => s + c.L.length, 0), b = Buffer.alloc(44 + n * 4);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 4, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20);
  b.writeUInt16LE(2, 22); b.writeUInt32LE(SR, 24); b.writeUInt32LE(SR * 4, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36); b.writeUInt32LE(n * 4, 40);
  let o = 44;
  for (const c of chunks) for (let i = 0; i < c.L.length; i++) {
    b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, c.L[i])) * 32767), o); b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, c.R[i])) * 32767), o + 2); o += 4;
  }
  writeFileSync(file, b);
}
const rms = (x, a = 0, b = x.length) => { let s = 0; a = Math.round(a); b = Math.round(b); for (let i = a; i < b; i++) s += x[i] * x[i]; return Math.sqrt(s / Math.max(1, b - a)); };
const peak = (x) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);

/** Dominant frequency between lo and hi Hz in a window (autocorrelation-free: a plain DFT scan, fine for tests). */
function domFreq(x, at, len, lo, hi, step = 2) {
  let best = 0, bf = 0;
  for (let f = lo; f <= hi; f += step) {
    let re = 0, im = 0;
    for (let i = 0; i < len; i++) { const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / len), ph = (2 * Math.PI * f * i) / SR; re += x[at + i] * w * Math.cos(ph); im += x[at + i] * w * Math.sin(ph); }
    const m = re * re + im * im;
    if (m > best) { best = m; bf = f; }
  }
  return bf;
}

const mode = process.argv[2] || "demo";
if (mode === "win") {
  const r = render(14, scenes[process.argv[3] || "onboard"]);
  for (let t = 0; t < 14; t += 0.5) { const a = Math.round(t * SR), b = a + SR / 2; let pk = 0; for (let i = a; i < b; i++) pk = Math.max(pk, Math.abs(r.L[i])); console.log(t, rms(r.L, a, b).toFixed(3), pk.toFixed(2)); }
}
if (mode === "demo") {
  const gap = { L: new Float32Array(SR * 0.6), R: new Float32Array(SR * 0.6) };
  const a = render(14, scenes.onboard), b = render(9, scenes.flyby), c = render(16, scenes.pack);
  const gain = 1.6;   // roughly what the mixer's engine bus + compressor do
  for (const r of [a, b, c]) for (const ch of [r.L, r.R]) for (let i = 0; i < ch.length; i++) ch[i] = Math.tanh(ch[i] * gain);
  wav(process.argv[3] || "engine-demo.wav", [a, gap, b, gap, c]);
  console.log(JSON.stringify({ onboardRms: rms(a.L), flybyPeak: peak(b.L), packPeak: peak(c.L) }));
} else if (mode === "bench") {
  const r = render(10, scenes.pack, { full: 8, total: 24 });
  console.log(JSON.stringify({ cars: 22, audioSecs: 10, cpuMs: Math.round(r.cpuMs), msPerSec: +(r.cpuMs / 10).toFixed(1) }));
} else if (mode === "json") {
  const out = {};
  const a = render(12, scenes.onboard);
  out.onboard = { rms: rms(a.L, SR * 2, SR * 8), peak: Math.max(peak(a.L), peak(a.R)), finite: a.L.every(Number.isFinite) && a.R.every(Number.isFinite) };
  // firing frequency is rpm / 20 (6 cylinders, 4-stroke): check the engine actually sings at it
  const pr = (t) => { const d = driveProfile(t); return { v: d.v }; };
  out.onboard.v6 = pr(6).v;
  out.onboard.f6 = domFreq(a.L, SR * 6, 4096, 200, 700);
  const b = render(9, scenes.flyby);
  // the car passes the listener at t = 360 / 82 ≈ 4.39 s (+ ~40 ms of sound travel)
  out.flyby = {
    approach: domFreq(b.L, Math.round(SR * 2.6), 4096, 300, 900), leave: domFreq(b.L, Math.round(SR * 6.2), 4096, 300, 900),
    lBefore: rms(b.L, SR * 3.4, SR * 3.9), rBefore: rms(b.R, SR * 3.4, SR * 3.9), lAfter: rms(b.L, SR * 4.9, SR * 5.4), rAfter: rms(b.R, SR * 4.9, SR * 5.4),
    near: rms(b.L, SR * 4.2, SR * 4.6), far: rms(b.L, SR * 0.5, SR * 0.9),
  };
  const c = render(8, scenes.pack);
  out.pack = { peak: Math.max(peak(c.L), peak(c.R)), finite: c.L.every(Number.isFinite) };
  console.log(JSON.stringify(out));
}
