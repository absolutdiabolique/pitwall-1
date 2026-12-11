// App state shared by the network layer, the 3D view and the UI. Replaces the old app.js globals.
// Everything reads S.*; changes go through the functions below, which emit events:
//   "track"    the track geometry changed (S.track)
//   "snap"     a new fast frame (10 Hz): positions + the latest full state
//   "state"    a new full state (about 1 Hz): standings, race, weather, events
//   "events"   new server events [{id, t, kind, text, car?}]
//   "select"   the selected car changed {id, by}
//   "director" the 3D director noticed something {kind, id, other, text}
//   "auth"     login state changed
//   "lock"     the camera lock changed (car id or null)
//   "conn"     connection status changed (S.conn)
//   "quality"  the live feed / graphics quality changed (S.quality: "high" | "low"; js/quality.js)
import { lerp, lerpAngle } from "./fmt.js";

export const NET_DELAY = 0.35;  // render this far (sim s) behind the newest frame; positions arrive 5x/s (v4)
const NET_DELAY_LOW = 0.9;      // ...and further on Low quality, where they arrive 2x/s and late more often

export const S = {
  api: "",                       // race server base URL ("" = same origin)
  feed: "",                      // live feed prefix: "" = the race, "/practice" = the practice track
  conn: "connecting",            // connecting | live | polling | offline | fixtures
  sample: false,                 // true when showing fixtures instead of the live server
  track: null, trackId: null,    // geometry from /api/track
  snaps: [],                     // buffer of recent frames for interpolation
  latest: null,                  // newest frame (full state merged with positions)
  selected: null, selBy: null,   // car id, and who picked it ("user" | "director" | "drive")
  locked: null,                  // car id the camera stays on (the viewer picked it); null = the director chooses
  opts: { lidar: true, hitbox: false, labels: false },
  clock: { offset: 0, rate: 1, init: false },
  race: { at: 0, skew: 0, phase: "race", quali: {}, names: [] },
  auth: { token: null, user: null, admin: false },
  myStatus: null,
  sparks: [],                    // new sparks since the last frame (3D effects pick them up)
  quality: "high",               // "high" | "low": what the feed sends and how heavy the 3D view is (js/quality.js)
  qualityPref: "auto",           // the viewer's choice: "auto" | "high" | "low"
  netDelay: NET_DELAY,           // the render delay in use: eases towards NET_DELAY or NET_DELAY_LOW
};

// ---------------------------------------------------------------- events
const subs = new Map();
export function on(evt, fn) {
  if (!subs.has(evt)) subs.set(evt, new Set());
  subs.get(evt).add(fn);
  return () => subs.get(evt).delete(fn);
}
export function emit(evt, data) {
  const set = subs.get(evt);
  if (set) for (const fn of [...set]) { try { fn(data); } catch (e) { console.error(evt, e); } }
}

// ---------------------------------------------------------------- local storage
export const local = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};
S.auth.token = local.get("pw_token");

// ---------------------------------------------------------------- selection
export function select(id, by = "user") {
  if (by === "user" && S.locked !== id) { S.locked = id; emit("lock", id); }   // picking a car locks the camera on it
  if (id === S.selected && by === S.selBy) return;
  const changed = id !== S.selected;
  S.selected = id; S.selBy = by;
  if (changed) emit("select", { id, by });
}
/** Let the director choose the cars again. */
export function unlock() {
  if (S.locked == null) return;
  S.locked = null;
  emit("lock", null);
}
export const selectedCar = () => (S.latest && S.selected != null ? S.latest.cars.find((c) => c.id === S.selected) : null) || null;
export const myCars = () => (S.latest && S.auth.user ? S.latest.cars.filter((c) => c.owner === S.auth.user) : []);
export const multiCar = () => ((S.latest && S.latest.cars_per_player) || 1) > 1;

// ---------------------------------------------------------------- derived race facts
/** The session phase, from the v2 race block if present, else the v1 phase. */
export function phase(s = S.latest) {
  if (!s) return "connecting";
  return (s.race && s.race.phase) || s.phase || "race";
}
/** Server time now (epoch s), corrected for clock skew. */
export const serverNow = () => Date.now() / 1000 + (S.race.skew || 0);

// ---------------------------------------------------------------- frames
/** Feed one frame (full state + positions) into the buffer. Called by net.js for every frame. */
export function ingest(s) {
  const prev = S.latest;
  normalize(s, prev);
  S.latest = s;
  const now = performance.now();
  const rate = s.paused ? 0 : (s.speed ?? 1);
  const target = s.t - now / 1000 * rate;
  const c = S.clock;
  if (!c.init || rate !== c.rate || Math.abs(target - c.offset) > 0.4) { c.offset = target; c.rate = rate; c.init = true; }
  else c.offset += (target - c.offset) * 0.08;
  const want = S.quality === "low" ? NET_DELAY_LOW : NET_DELAY;   // ease, so the cars never jump back or ahead
  S.netDelay += Math.max(-0.03, Math.min(0.03, want - S.netDelay));
  S.snaps.push(s);
  while (S.snaps.length > 2 && S.snaps[1].t < s.t - 2) S.snaps.shift();
  if (s.sparks && s.sparks.length) S.sparks.push(...s.sparks);
  if (S.sparks.length > 400) S.sparks.splice(0, S.sparks.length - 400);

  // race clock facts (v1 fields; v2 adds s.race.*)
  const R = S.race;
  if (s.now != null && s.now !== R.lastNow) {   // a fresh server clock reading (the ~1 Hz state), not the copy on position frames
    R.lastNow = s.now;
    const est = s.now - Date.now() / 1000;      // the real offset minus this message's network delay
    // keep the least-delayed reading, drifting down slowly: the clock (and every countdown) never steps backwards
    R.skew = R.skewInit && Math.abs(est - R.skew) < 2 ? Math.max(est, R.skew - 0.01) : est;
    R.skewInit = true;
  }
  const r2 = s.race || {};
  R.at = r2.lights_out_at ?? (r2.phase === "quali" ? r2.quali_ends_at : null) ?? s.start_at ?? 0;
  R.phase = phase(s); R.quali = s.quali || {}; R.names = s.cars.map((x) => x.name);

  if (S.selected != null && !s.cars.some((x) => x.id === S.selected)) S.selected = null;
  if (S.selected == null && s.cars.length) select(s.cars[0].id, "director");
  emit("snap", s);
  if (!prev || s._full !== prev._full) emit("state", s);
  if (s.events && s.events.length) emit("events", s.events);
}

/** Fill v2 fields the UI reads when a v1 server doesn't send them (gaps, battery). */
function normalize(s, prev) {
  const L = (S.track && S.track.length) || 4734;
  const cars = s.cars;
  for (const c of cars) {
    if (!c.owner) c.owner = String(c.name).split("#")[0];
    if (c.num == null) c.num = +String(c.name).split("#")[1] || 1;
    if (c.bat === undefined) c.bat = null;            // null = no battery (v1 bot or v1 server)
    if (!c.lidar && prev) { const p = prev.cars.find((x) => x.id === c.id); if (p && p.lidar) { c.lidar = p.lidar; c.lhit = p.lhit; } }
  }
  const ranked = cars.filter((c) => c.pos != null).sort((a, b) => a.pos - b.pos);
  if (ranked.length && ranked[0].int === undefined) {   // v1: estimate intervals from track progress and speed
    const prog = (c) => (c.laps || 0) * L + (c.s || 0);
    const lead = ranked[0];
    ranked.forEach((c, i) => {
      if (i === 0) { c.int = null; c.lead = null; return; }
      const d = prog(ranked[i - 1]) - prog(c), dl = prog(lead) - prog(c), v = Math.max(25, c.v || 25);
      c.int = d / v; c.lead = dl / v;
      c.lapsDown = Math.floor(dl / L);
    });
  } else {
    for (const c of ranked) c.lapsDown = c.lapsDown ?? 0;
  }
}

// ---------------------------------------------------------------- interpolation
export function simNow(now = performance.now()) { return now / 1000 * S.clock.rate + S.clock.offset; }
export function renderTime(now = performance.now()) { return simNow(now) - S.netDelay * Math.max(S.clock.rate, 0.0001); }

/** Cars at sim time rt, interpolated between buffered frames (cubic Hermite, its tangents the car's velocity as measured
 *  from where the car actually was in the frames either side, not from where it is pointing: a car that is spinning or
 *  sliding after a collision travels one way while facing another, and pointing the curve along the nose made every
 *  frame interval bulge sideways, which the skid marks then drew as a zigzag). */
const running = (c) => !(c.retired || c.st === "retired");   // retired cars leave the track (still listed as OUT)
/** Metres between two frames dt apart beyond which a car teleported instead of driving (40 m at High's 0.2 s). */
export const teleportDist = (ca, cb, dt) => Math.max(40, 1.5 * Math.max(Math.abs(ca.v || 0), Math.abs(cb.v || 0)) * Math.max(0, dt) + 10);
const carMaps = new WeakMap();   // frame -> Map(id -> car): built once per frame, not every render
const carsById = (snap) => { let m = carMaps.get(snap); if (!m) carMaps.set(snap, m = new Map(snap.cars.map((c) => [c.id, c]))); return m; };
export function interpCars(rt) {
  const snaps = S.snaps;
  if (!snaps.length) return [];
  let a = snaps[0], b = snaps[snaps.length - 1];
  if (rt <= a.t) return a.cars.filter(running);
  if (rt >= b.t) return b.cars.filter(running);
  let bi = snaps.length - 1;
  for (let i = snaps.length - 1; i > 0; i--) { if (snaps[i - 1].t <= rt) { a = snaps[i - 1]; b = snaps[i]; bi = i; break; } }
  const u = b.t > a.t ? (rt - a.t) / (b.t - a.t) : 1;
  const before = snaps[bi - 2], after = snaps[bi + 1];   // the frames either side of this pair, where the car was just before and after
  const prev = carsById(a);
  return b.cars.filter(running).map((cb) => {
    const ca = prev.get(cb.id);
    const dt = b.t - a.t;
    // a jump further than the car could drive in the gap is a teleport (pit box, respawn): show it where it is now.
    // The bound grows with the gap: on Low (frames 0.5 s apart) a car at 100 m/s covers 50 m between frames.
    if (!ca || Math.hypot(cb.x - ca.x, cb.y - ca.y) > teleportDist(ca, cb, dt)) return cb;
    if (dt > 0 && dt < 0.75) {   // Hermite along the velocity: good up to Low quality's 2 frames/s
      const u2 = u * u, u3 = u2 * u, h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u, h01 = -2 * u3 + 3 * u2, h11 = u3 - u2;
      // velocity at each end of the pair: the chord from the frame before to the next (centred), or just the pair's own
      // chord where there is no neighbour (the newest or oldest frame) or the neighbour is a teleport away
      const along = (from, to, tf, tt) => from && Math.hypot(to.x - from.x, to.y - from.y) <= teleportDist(from, to, tt - tf) ? [(to.x - from.x) / (tt - tf), (to.y - from.y) / (tt - tf)] : null;
      const cp = before && carsById(before).get(cb.id), cn = after && carsById(after).get(cb.id);
      const own = [(cb.x - ca.x) / dt, (cb.y - ca.y) / dt];
      const va = (cp && along(cp, cb, before.t, b.t)) || own, vb = (cn && along(ca, cn, a.t, after.t)) || own;
      return Object.assign({}, cb, {
        x: h00 * ca.x + h10 * va[0] * dt + h01 * cb.x + h11 * vb[0] * dt,
        y: h00 * ca.y + h10 * va[1] * dt + h01 * cb.y + h11 * vb[1] * dt,
        h: lerpAngle(ca.h, cb.h, u), v: lerp(ca.v, cb.v, u),
        thr: lerp(ca.thr || 0, cb.thr || 0, u), brk: lerp(ca.brk || 0, cb.brk || 0, u), str: lerp(ca.str || 0, cb.str || 0, u) });
    }
    return Object.assign({}, cb, { x: lerp(ca.x, cb.x, u), y: lerp(ca.y, cb.y, u), h: lerpAngle(ca.h, cb.h, u), v: lerp(ca.v, cb.v, u) });
  });
}

export function setTrack(geom, want) {
  const id = want || (geom && (geom.id || geom.track_id)) || "classic";
  S.track = geom; S.trackId = id;
  emit("track", geom);
}
