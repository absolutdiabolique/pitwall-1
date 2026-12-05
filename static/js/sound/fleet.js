// The bridge to engine-worklet.js: every frame, turn every running car into the numbers its engine model needs
// (rpm and gear from its speed, throttle, battery power, sliding, surface, pit limiter) and where it is relative to
// the listener (distance, ground-bounce path, left/right, front/back, closing speed for Doppler), then post them to
// the audio thread in one Float32Array. The worklet does all the sound; this file has no Web Audio in its logic so
// tests can run packField() in node (tests/unit/test_sound_worklet.py).
import { gearbox, pickVoices, RPM_IDLE } from "./model.js";

// Field layout, shared with engine-worklet.js (which can't import it).
export const FIELDS = ["rpm", "thr", "gear", "v", "ers", "slide", "surf", "lim", "brk",
  "dist", "hh", "pan", "front", "vr", "detail", "prio", "seed", "slot", "still"];
export const STRIDE = FIELDS.length;
const F = Object.fromEntries(FIELDS.map((k, i) => [k, i]));
export const MAX_SLOTS = 32;
const SURF = { kerb: 1, grass: 2, gravel: 3, sand: 3 };
const clamp01 = (x) => Math.max(0, Math.min(1, x));

/** A stable 1..2^24 seed per car, so each car keeps its own build (pipe lengths, cylinder scatter) every visit. */
export function seedOf(id) {
  let h = 2166136261;
  for (const ch of String(id)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0) % 16777213 + 1;   // < 2^24: exact in the Float32Array it travels in
}

/** Per-car memory between frames (held gear, smoothed throttle, slot) and the listener's own motion. */
export function makeFieldState({ full = 8, total = 24 } = {}) {
  return { cars: new Map(), free: Array.from({ length: MAX_SLOTS }, (_, i) => MAX_SLOTS - 1 - i), full, total, L: null, lv: [0, 0, 0] };
}

/** -> { n, a: Float32Array, ev: [[slot, ±1]], free: [slot], snap }
 *  cars: interpolated cars (sim coords: x, y metres, h heading, v m/s); L: listener in three.js coords (x, up, -y) with
 *  forward f* and up u* vectors and cut = camera cut; dt seconds since the last frame; t a clock in seconds. */
export function packField(st, cars, L, dt, t, selected, now = t) {
  // listener velocity (for Doppler of a moving camera), not across a cut
  if (st.L && !L.cut && dt > 0) {
    const k = Math.min(1, dt * 6);
    st.lv[0] += ((L.x - st.L.x) / dt - st.lv[0]) * k; st.lv[1] += ((L.y - st.L.y) / dt - st.lv[1]) * k; st.lv[2] += ((L.z - st.L.z) / dt - st.lv[2]) * k;
  } else st.lv = [0, 0, 0];
  st.L = { x: L.x, y: L.y, z: L.z };
  const [lvx, lvy, lvz] = st.lv;
  const rx = L.fy * L.uz - L.fz * L.uy, ry = L.fz * L.ux - L.fx * L.uz, rz = L.fx * L.uy - L.fy * L.ux;   // right = f × u

  const ranked = pickVoices(cars, L.x, -L.z, L.y, selected, st.total);
  const rank = new Map(ranked.map((id, i) => [id, i]));
  const a = new Float32Array(cars.length * STRIDE), ev = [], seen = new Set();
  let n = 0;
  for (const c of cars) {
    let m = st.cars.get(c.id);
    const detail = rank.has(c.id) ? (rank.get(c.id) < st.full || c.id === selected ? 2 : 1) : 0;
    if (!m) {
      if (!detail) continue;                     // silent and never voiced: nothing to send
      if (!st.free.length) continue;
      m = { slot: st.free.pop(), g: 0, thr: 0.5, pv: null, seed: seedOf(c.id), fresh: true, seen: now };
      st.cars.set(c.id, m);
    }
    m.seen = now; seen.add(c.id);

    // throttle: the car's own; a bot that doesn't send one gets one from how it's accelerating
    let thr = c.thr;
    if (typeof thr !== "number") {
      const acc = m.pv != null && dt > 0 ? (c.v - m.pv) / dt : 0;
      thr = acc > 0.4 ? 1 : acc < -3 ? 0 : 0.45;
    }
    m.pv = c.v; thr = clamp01(thr);
    m.thr += (thr - m.thr) * Math.min(1, dt * 14);

    const boxed = c.st === "boxed", pit = boxed || c.inPit || c.st === "pit_in" || c.st === "pit_out";
    const v = Math.max(0, c.v || 0), still = !boxed && v < 2;
    const gb = gearbox(v, m.g);
    if (!m.fresh && gb.gear !== m.g && !still) ev.push([m.slot, gb.gear > m.g ? (m.thr > 0.4 ? 1 : 0) : -1]);
    m.g = gb.gear;
    const wob = Math.sin(t * 4.3 + (m.seed % 97));
    const rpm = boxed ? RPM_IDLE * (1 + 0.02 * Math.sin(t * 2.7 + m.seed)) : still ? RPM_IDLE + m.thr * 4300 + 250 * wob : gb.rpm;

    // where it is, from the listener
    const px = c.x - L.x, py = 0.55 - L.y, pz = -c.y - L.z;
    const d = Math.max(0.5, Math.hypot(px, py, pz)), ux = px / d, uy = py / d, uz = pz / d;
    const cvx = v * Math.cos(c.h || 0), cvz = -v * Math.sin(c.h || 0);
    const vr = (cvx - lvx) * ux + (0 - lvy) * uy + (cvz - lvz) * uz;   // + = moving apart

    const kw = typeof c.ers === "number" ? c.ers : c.deploying ? 60 : c.harvesting ? -60 : 0;
    const o = n * STRIDE;
    a[o + F.rpm] = rpm; a[o + F.thr] = boxed ? 0 : m.thr; a[o + F.gear] = gb.gear; a[o + F.v] = v;
    a[o + F.ers] = pit ? 0 : kw; a[o + F.slide] = c.slide && v > 10 && !pit ? 1 : 0; a[o + F.surf] = SURF[c.surf || c.surface] || 0;
    a[o + F.lim] = pit && !boxed && v > 10 ? 1 : 0; a[o + F.brk] = clamp01(c.brk || 0);
    a[o + F.dist] = d; a[o + F.hh] = Math.max(0, L.y) * 0.55;
    a[o + F.pan] = Math.max(-1, Math.min(1, ux * rx + uy * ry + uz * rz));
    a[o + F.front] = ux * L.fx + uy * L.fy + uz * L.fz;
    a[o + F.vr] = Math.max(-160, Math.min(160, vr));
    a[o + F.detail] = detail; a[o + F.prio] = c.id === selected ? 1 : 0.72;
    a[o + F.seed] = m.seed; a[o + F.slot] = m.slot; a[o + F.still] = still ? 1 : 0;
    m.fresh = false;
    n++;
  }
  // cars gone for a couple of seconds give their slot back
  const free = [];
  for (const [id, m] of st.cars) if (!seen.has(id) && now - m.seen > 2) { st.cars.delete(id); st.free.push(m.slot); free.push(m.slot); }
  return { n, a, ev, free, snap: !!L.cut };
}

/** Load the worklet and wire it into the mixer. -> fleet, or null where AudioWorklet isn't available. */
export async function createFleet(A, opts) {
  const ctx = A.ctx;
  if (!ctx.audioWorklet || typeof AudioWorkletNode === "undefined") return null;
  await ctx.audioWorklet.addModule(new URL("./engine-worklet.js", import.meta.url));
  const node = new AudioWorkletNode(ctx, "field-engines", { numberOfInputs: 0, numberOfOutputs: 2, outputChannelCount: [2, 2] });
  const send = new GainNode(ctx, { gain: 0.6 });
  node.connect(A.buses.engines, 0); node.connect(send, 1); send.connect(A.verb);
  const st = makeFieldState(opts);
  return {
    node, st,
    update(cars, L, dt, t, selected) {
      const m = packField(st, cars, L, dt, t, selected);
      node.port.postMessage({ t: "f", n: m.n, a: m.a, ev: m.ev, free: m.free, snap: m.snap }, [m.a.buffer]);
    },
    /** Fade every car out (leaving the page, garage time). */
    silence() { node.port.postMessage({ t: "mute" }); },
  };
}
