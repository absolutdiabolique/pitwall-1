// Sound for the live broadcast: every car's engine, physically modelled on the audio thread (fleet.js →
// engine-worklet.js: firing pulses through exhaust pipes, turbo, the hybrid motor, gearbox, tyres, real Doppler and
// distance), with the older oscillator voices (engine.js) as the fallback where AudioWorklet is missing; tyres, contact, wheel guns, DRS, battery cues for the car on screen, start beeps and lights out, the crowd,
// rain, race-control stings and a generative score that follows the session. All synthesized with Web Audio.
// js/ui/broadcast.js attaches it while the live page is open; panel.js is the sound button's mixer.
// Browsers only allow sound after a tap or key press, so the audio graph is built on the first one.
import { S, on, local, phase, serverNow, renderTime, interpCars } from "../store.js";
import { pickVoices, musicLevel, lightsLit } from "./model.js";
import { EngineVoice } from "./engine.js";
import { createFleet } from "./fleet.js";
import { makeShared, SFX, Ambience, placeAt, gainN } from "./synth.js";
import { Score } from "./music.js";

const MOBILE = matchMedia("(max-width: 760px), (pointer: coarse)").matches;
const DEFAULTS = { on: true, master: 0.8, engines: 0.8, fx: 0.8, music: 0.5 };
export const prefs = (() => {
  try { return Object.assign({}, DEFAULTS, JSON.parse(local.get("pw_sound") || "{}")); } catch { return { ...DEFAULTS }; }
})();

const watchers = new Set();
/** Call fn whenever the sound settings or state change. -> unsubscribe */
export function onSound(fn) { watchers.add(fn); return () => watchers.delete(fn); }
const notify = () => watchers.forEach((f) => { try { f(); } catch (e) { console.error(e); } });

let A = null;      // the audio graph
let live = null;   // the attached live page
/** For debugging in the console: the audio graph (null until the first tap). */
export const graph = () => A;

/** on: the user wants sound; playing: it's actually coming out; waiting: on, but no tap/key press yet. */
export function soundState() {
  const playing = !!(A && live && prefs.on && A.ctx.state === "running");
  return { on: prefs.on, playing, waiting: prefs.on && !!live && !playing };
}
export function setPref(k, v) {
  prefs[k] = v;
  local.set("pw_sound", JSON.stringify(prefs));
  if (k === "on" && v) { build(); resume(); }
  mix(); notify();
}
export const toggleSound = () => setPref("on", !prefs.on);

function mix() {
  if (!A) return;
  const t = A.ctx.currentTime, b = A.buses;
  A.master.gain.setTargetAtTime(prefs.on && live ? prefs.master : 0, t, 0.08);
  b.engines.gain.setTargetAtTime(prefs.engines * (A.fleet ? 0.55 : 0.42), t, 0.05);   // onboard at full throttle ~0.3 RMS
  b.fx.gain.setTargetAtTime(prefs.fx * 0.9, t, 0.05);
  b.music.gain.setTargetAtTime(prefs.music * 1.25, t, 0.05);        // ~0.06 RMS racing: under the engines, still heard
  if (!prefs.on || !live) setTimeout(() => { if (A && (!prefs.on || !live) && A.ctx.state === "running") A.ctx.suspend().then(notify); }, 400);
}
function resume() {
  if (A && live && prefs.on && !document.hidden && A.ctx.state !== "running") A.ctx.resume().then(notify).catch(() => {});
}

function build() {
  if (A || !live) return;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  const ctx = new Ctx({ latencyHint: "interactive" });
  const sh = makeShared(ctx);
  const comp = ctx.createDynamicsCompressor();   // glue + a ceiling, so a big crash never clips
  comp.threshold.value = -16; comp.knee.value = 12; comp.ratio.value = 5; comp.attack.value = 0.004; comp.release.value = 0.3;
  const master = gainN(ctx, 0);
  master.connect(comp); comp.connect(ctx.destination);
  const bus = () => { const g = gainN(ctx, 1); g.connect(master); return g; };
  const buses = { engines: bus(), fx: bus(), music: bus() };
  const conv = ctx.createConvolver(); conv.buffer = sh.reverb;
  const verb = gainN(ctx, 1), verbOut = gainN(ctx, 0.5);
  verb.connect(conv); conv.connect(verbOut); verbOut.connect(master);
  A = { ctx, sh, master, buses, verb };
  A.voices = []; A.fleet = null;
  const fallback = () => { if (!A.voices.length) A.voices = Array.from({ length: MOBILE ? 3 : 6 }, () => new EngineVoice(A, !MOBILE)); };
  // phones: 3 cars in full detail and 10 in all; desktop: 8 and 24 (the rest of the field is too far to hear)
  createFleet(A, MOBILE ? { full: 3, total: 10 } : { full: 8, total: 24 })
    .then((f) => { if (f) { A.fleet = f; mix(); } else fallback(); })
    .catch((e) => { console.warn("engine worklet unavailable, using simple engines", e); fallback(); });
  A.amb = new Ambience(A);
  A.score = new Score(A);
  ctx.onstatechange = notify;
  mix();
}

// ---------------------------------------------------------------- attach to the live page
const cooled = new Map();
function cool(key, secs) {   // true at most once every `secs` per key
  const now = performance.now();
  if (now - (cooled.get(key) || -1e9) < secs * 1000) return false;
  cooled.set(key, now); return true;
}

/** Start sound for the live page; v3 = the 3D view (its camera is the listener) or null. -> detach */
export function attachSound(v3) {
  live = { v3, t0: performance.now(), last: 0, lit: 0, outDone: false, L: null, prev: new Map(), selPrev: null, raf: 0 };
  const gesture = () => { if (prefs.on && live) { build(); resume(); mix(); notify(); } };
  const vis = () => { if (!A) return; if (document.hidden) A.ctx.suspend().then(notify); else resume(); };
  for (const ev of ["pointerdown", "keydown", "touchend"]) window.addEventListener(ev, gesture, true);
  document.addEventListener("visibilitychange", vis);
  const subs = [on("events", onEvents), on("snap", onSnap)];
  live.raf = requestAnimationFrame(frame);
  resume(); mix(); notify();
  return () => {
    cancelAnimationFrame(live.raf);
    subs.forEach((f) => f());
    for (const ev of ["pointerdown", "keydown", "touchend"]) window.removeEventListener(ev, gesture, true);
    document.removeEventListener("visibilitychange", vis);
    live = null;
    if (A) { const t = A.ctx.currentTime; A.voices.forEach((v) => v.id != null && v.release(t)); if (A.fleet) A.fleet.silence(); mix(); }
    notify();
  };
}

/** The 3D view loaded after the sound attached (it loads late on a bad connection): its camera is the listener now. */
export function setSoundView(v3) { if (live) live.v3 = v3; }

// ---------------------------------------------------------------- every frame (~30 Hz): listener, engines, cues
function frame(now) {
  if (!live) return;
  live.raf = requestAnimationFrame(frame);
  if (!A || A.ctx.state !== "running" || now - live.last < 30) return;
  const dt = live.last ? Math.min(0.1, (now - live.last) / 1000) : 0.033;
  live.last = now;
  const t = A.ctx.currentTime;
  const cars = interpCars(renderTime(now));
  const L = listener(cars);
  if (!L) return;
  placeListener(L, t);

  // engines: the car on screen plus the loudest others; off in the garage between sessions
  const s = S.latest, ph = phase(s);
  const session = ph === "quali" || ph === "grid" || ph === "race";
  const running = cars.filter((c) => session || (ph === "results" && (c.v || 0) > 1));
  if (A.fleet) A.fleet.update(running, L, dt, now / 1000, S.selected);
  const byId = new Map(running.map((c) => [c.id, c]));
  const ids = pickVoices(running, L.sx, L.sy, L.y, S.selected, A.voices.length);
  const want = new Set(ids);
  for (const v of A.voices) if (v.id != null && !want.has(v.id)) v.release(t);
  for (const id of ids) {
    let v = A.voices.find((x) => x.id === id);
    if (!v) { v = A.voices.find((x) => x.id == null && t >= x.freeAt); if (!v) continue; v.assign(id, t); }
    v.update(byId.get(id), L, dt, t, id === S.selected);
  }

  carCues(cars, L, t);
  lights(t);
  A.score.setLevel(musicLevel(s, serverNow()));
  const rain = s && s.weather ? Math.min(1, s.weather.rain || 0) : 0;
  A.amb.set(ph === "race" ? 0.09 : ph === "grid" ? 0.1 : ph === "quali" ? 0.05 : 0.02, rain * 0.16);
}

/** The camera in 3D; in the 2D map, a spot just above the car on screen. Three.js coords: (x, up, -y). */
function listener(cars) {
  const cam = live.v3 && live.v3.on && live.v3.camera;
  let L;
  if (cam) {
    const m = cam.matrixWorld.elements;
    L = { x: m[12], y: m[13], z: m[14], fx: -m[8], fy: -m[9], fz: -m[10], ux: m[4], uy: m[5], uz: m[6] };
  } else {
    const c = cars.find((x) => x.id === S.selected) || cars[0];
    if (!c) return null;
    L = { x: c.x, y: 22, z: -c.y, fx: Math.cos(c.h), fy: 0, fz: -Math.sin(c.h), ux: 0, uy: 1, uz: 0 };
  }
  const p = live.L;
  L.cut = !p || Math.hypot(L.x - p.x, L.y - p.y, L.z - p.z) > 25;   // a camera cut, not movement: no Doppler sweep
  L.sx = L.x; L.sy = -L.z;
  live.L = L;
  return L;
}
function placeListener(L, t) {
  const l = A.ctx.listener;
  if (l.positionX) {
    const set = (p, v) => (L.cut ? p.setValueAtTime(v, t) : p.setTargetAtTime(v, t, 0.015));
    set(l.positionX, L.x); set(l.positionY, L.y); set(l.positionZ, L.z);
    set(l.forwardX, L.fx); set(l.forwardY, L.fy); set(l.forwardZ, L.fz);
    set(l.upX, L.ux); set(l.upY, L.uy); set(l.upZ, L.uz);
  } else { l.setPosition(L.x, L.y, L.z); l.setOrientation(L.fx, L.fy, L.fz, L.ux, L.uy, L.uz); }
}

/** Per-car moments: wheel guns at a stop near the camera; DRS and battery cues for the car on screen. */
function carCues(cars, L, t) {
  for (const c of cars) {
    const p = live.prev.get(c.id);
    if (p && c.st === "boxed" && p.st !== "boxed" && (c.id === S.selected || Math.hypot(c.x - L.sx, c.y - L.sy) < 150))
      SFX.wheelGun(A, t + 0.2, placeAt(A, c.x, c.y));
    live.prev.set(c.id, { st: c.st });
  }
  const sel = cars.find((c) => c.id === S.selected), q = live.selPrev;
  if (sel && q && q.id === sel.id && S.latest && phase(S.latest) === "race") {
    const kw = sel.ers || 0;
    if (sel.drsOpen && !q.drs) SFX.drs(A, t);
    if (kw > 110 && q.kw <= 110 && cool("boost", 4)) SFX.boost(A, t);
    if (sel.bat != null && sel.bat < 0.05 && (sel.deploying || kw > 5) && cool("lowbat", 20)) SFX.lowBattery(A, t);
    if (sel.bat != null && q.bat != null && sel.bat >= 0.995 && q.bat < 0.995 && cool("charged", 30)) SFX.charged(A, t);
  }
  live.selPrev = sel ? { id: sel.id, drs: !!sel.drsOpen, kw: sel.ers || 0, bat: sel.bat } : null;
}

/** A beep for each start light, then the boom at lights out. */
function lights(t) {
  const s = S.latest, ph = phase(s);
  const left = S.race.at && (ph === "grid" || ph === "race") ? S.race.at - serverNow() : null;
  if (left == null || left > 6) { live.lit = 0; live.outDone = false; return; }
  const lit = lightsLit(left);
  if (lit > live.lit) SFX.beep(A, t);
  if (left <= 0 && live.lit >= 3 && !live.outDone) {
    live.outDone = true;
    SFX.boom(A, t); SFX.crowd(A, t + 0.15, 1.3);
  }
  live.lit = lit;
}

// ---------------------------------------------------------------- server events and contact
function onEvents(evs) {
  if (!A || A.ctx.state !== "running" || performance.now() - live.t0 < 4000) return;   // not the backlog on arrival
  const t = A.ctx.currentTime;
  for (const e of evs) {
    const k = e.kind || "", tx = e.text || "";
    if (k === "overtake" || k === "pass") { if (cool("pass", 1.2)) { SFX.whoosh(A, t); SFX.crowd(A, t + 0.1, 0.5); } }
    else if (k === "deploy" || k === "attack") { if (cool("surge", 2)) SFX.surge(A, t); }
    else if (k === "fastest" || /fastest lap/i.test(tx)) SFX.chime(A, t, "purple");
    else if (k === "crash" || k === "contact") { if (cool("crash", 1)) { SFX.crunch(A, t, 0.9); SFX.crowd(A, t + 0.1, 1); } }
    else if (k === "retired" || k === "dnf") SFX.powerDown(A, t);
    else if (k === "penalty") SFX.buzz(A, t);
    else if (k === "sc" || /SAFETY CAR/i.test(tx)) { if (cool("sc", 6)) SFX.alert(A, t); }
    else if ((k === "rain" || k === "weather") && /rain/i.test(tx)) { if (cool("thunder", 30)) SFX.thunder(A, t); }
    else if (k === "flag" || /CHEQUERED/i.test(tx)) { if (cool("flag", 90)) { SFX.fanfare(A, t); SFX.crowd(A, t, 1.5); } }
    else if (k === "results" || k === "track") { if (cool("chime", 5)) SFX.chime(A, t, "soft"); }
  }
}
function onSnap(s) {
  if (!A || A.ctx.state !== "running" || !s.sparks || !s.sparks.length || !live.L) return;
  const t = A.ctx.currentTime, L = live.L;
  for (const sp of s.sparks) {   // contact where it happened, if it's near enough to hear
    if (sp.p < 0.12 || Math.hypot(sp.x - L.sx, sp.y - L.sy) > 260 || !cool("spark", 0.25)) continue;
    SFX.crunch(A, t, Math.min(1, sp.p * 1.3), placeAt(A, sp.x, sp.y));
  }
}
