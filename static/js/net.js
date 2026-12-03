// Network layer: REST helper, the live feed (WebSocket v3 -> v2 -> polling) and the fixture source.
//
// Live feed, /api/ws?v=N (binary):
//   type 2: deflate-raw JSON of the full state, about 1 Hz (cars, race, weather, sc, events)
//   type 1: v2 fast frame, 10 Hz: <BdH> type,t,n then n x <IffHhbBb> (19 B: id,x,y,h,v,thr,brk,str),
//           sparks (u8 count, then <ffB> each), then lidar of the one selected car (<I> id, 36 x u16, 36 hit chars)
//   type 3: v3 fast frame: same as type 1 with 3 more bytes per car (22 B): <BbB> battery u8 (/255),
//           ERS kW int8 (x150/127), flags u8 (1 DRS open, 2 deploying, 4 harvesting, 8 in pit lane, 16 retired, 32 penalty)
// A server that doesn't know v=3 answers with plain JSON text; we then reconnect with v=2.
import { S, emit, ingest, setTrack, local } from "./store.js";

// ---------------------------------------------------------------- REST
export async function resolveApi() {
  if (window.PITWALL_API) return String(window.PITWALL_API).replace(/\/$/, "");
  if (window.PITWALL_API_SOURCE) {   // a tiny JSON file ({"api": "https://..."}) the host updates when the server moves
    const src = window.PITWALL_API_SOURCE;
    const r = await fetch(src + (src.includes("?") ? "&" : "?") + "t=" + Date.now(), { cache: "no-store" });
    return String((await r.json()).api || "").replace(/\/$/, "");
  }
  return "";
}

export async function api(path, body, method = body === undefined || body === null ? "GET" : "POST") {
  const headers = {};
  if (body != null) headers["Content-Type"] = "application/json";
  if (S.auth.token) headers.Authorization = "Bearer " + S.auth.token;
  const r = await fetch(S.api + path, { method, headers, body: body != null ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || r.statusText || "request failed"); e.status = r.status; throw e; }
  return j;
}

/** GET from the race server; if it isn't there yet (v1 server, offline), use a fixture and flag it as sample data. */
export async function getData(path, fixture) {
  if (!S.sample) {
    try { return noteColors({ data: await api(path), sample: false }); } catch (e) { if (!fixture) throw e; }
  }
  const r = await fetch("/fixtures/" + fixture, { cache: "no-store" });
  if (!r.ok) throw new Error("no data");
  return noteColors({ data: await r.json(), sample: true });
}

// Standings carry each team's colour: remember them, so every page (not only the live one) colours teams right.
function noteColors(res) {
  const d = res.data || {};
  S.teamColors = S.teamColors || {};
  for (const k of ["constructors", "drivers"]) {
    for (const row of d[k] || []) {
      const owner = row.owner || String(row.name || "").split("#")[0];
      if (row.color && owner) S.teamColors[owner] = row.color;
    }
  }
  return res;
}

// ---------------------------------------------------------------- live feed
let ws = null, polling = false, lastEv = 0, fullSeq = 0, version = 3;
let wanted = 0, idleTimer = 0, hiddenTimer = 0, closedForIdle = false, lidarFor = null;
let slow = null, slowMap = new Map(), pendEv = [], slowQ = Promise.resolve();

function setConn(c) { if (S.conn !== c) { S.conn = c; emit("conn", c); } }

/** Pages that show live data call want(); the returned function releases it. With no takers for 15 s the socket closes. */
export function want() {
  wanted++;
  clearTimeout(idleTimer);
  if (closedForIdle && !document.hidden) { closedForIdle = false; connect(); }
  let done = false;
  return () => {
    if (done) return; done = true;
    if (--wanted <= 0) { wanted = 0; idleTimer = setTimeout(() => { if (!wanted && !S.driving) closeLive(); }, 15000); }
  };
}
function closeLive() {
  closedForIdle = true;
  if (ws) { try { ws.close(); } catch {} ws = null; }
}
document.addEventListener("visibilitychange", () => {   // background tabs stop streaming (bandwidth is what costs money)
  clearTimeout(hiddenTimer);
  if (document.hidden) hiddenTimer = setTimeout(() => { if (!S.driving && S.conn !== "fixtures") closeLive(); }, 15000);
  else if (closedForIdle && wanted && S.conn !== "fixtures") { closedForIdle = false; connect(); }
});

/** Ask the server for lidar of one car (only the 2D map draws it). */
export function setLidarCar(id) {
  lidarFor = id;
  if (ws && ws.readyState === 1 && ws.pwSel !== id) { ws.send(JSON.stringify({ sel: id })); ws.pwSel = id; }
}
export function send(msg) { if (ws && ws.readyState === 1) { ws.send(JSON.stringify(msg)); return true; } return false; }
export const socket = () => ws;

const inflateJSON = async (buf) =>
  JSON.parse(await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text());

function onFull(s) {   // a complete state (polling, JSON socket, or a type-2 frame)
  s._full = ++fullSeq;
  if (s.ev) lastEv = s.ev;
  checkTrack(s);
}

function onBinary(buf) {
  const dv = new DataView(buf), type = dv.getUint8(0);
  if (type === 2) {
    slowQ = slowQ.then(() => inflateJSON(buf.slice(1))).then((s) => {
      onFull(s);
      slow = s; slowMap = new Map(s.cars.map((c) => [c.id, c]));
      if (s.events && s.events.length) pendEv.push(...s.events);
    }).catch(() => {});
    return;
  }
  if ((type !== 1 && type !== 3) || !slow) return;
  const rec = type === 3 ? 22 : 19;
  let o = 1;
  const t = dv.getFloat64(o, true), n = dv.getUint16(o + 8, true); o += 10;
  const cars = [];
  for (let i = 0; i < n; i++, o += rec) {
    const base = slowMap.get(dv.getUint32(o, true));
    if (!base) continue;   // joined since the last full update: shows up within a second
    const c = Object.assign({}, base, {
      x: dv.getFloat32(o + 4, true), y: dv.getFloat32(o + 8, true), h: dv.getUint16(o + 12, true) / 65536 * 2 * Math.PI,
      v: dv.getInt16(o + 14, true) / 100, thr: dv.getInt8(o + 16) / 127, brk: dv.getUint8(o + 17) / 255, str: dv.getInt8(o + 18) / 127,
      pos: cars.length + 1 });
    if (type === 3) {
      const f = dv.getUint8(o + 21);
      if (base.bat != null) c.bat = dv.getUint8(o + 19) / 255;
      c.ers = dv.getInt8(o + 20) / 127 * 150;
      c.drsOpen = !!(f & 1); c.deploying = !!(f & 2); c.harvesting = !!(f & 4); c.inPit = !!(f & 8); c.retired = !!(f & 16); c.penalised = !!(f & 32);
    }
    if (base.lt != null && !slow.paused) c.lt = base.lt + Math.max(0, t - slow.t);
    cars.push(c);
  }
  const sparks = [];
  for (let k = dv.getUint8(o++); k > 0; k--, o += 9) sparks.push({ x: dv.getFloat32(o, true), y: dv.getFloat32(o + 4, true), p: dv.getUint8(o + 8) / 255 });
  const lid = o + 4 <= buf.byteLength ? dv.getUint32(o, true) : 0; o += 4;
  if (lid) {
    const c = cars.find((x) => x.id === lid), lidar = [];
    for (let r = 0; r < 36; r++, o += 2) lidar.push(dv.getUint16(o, true) / 10);
    if (c) { c.lidar = lidar; c.lhit = new TextDecoder().decode(new Uint8Array(buf, o, 36)); }
  }
  const s = Object.assign({}, slow, { t, cars, sparks, events: pendEv.splice(0) });
  delete s.ev;
  ingest(s);
  if (lidarFor !== ws.pwSel && ws.readyState === 1) { ws.send(JSON.stringify({ sel: lidarFor })); ws.pwSel = lidarFor; }
}

function connect() {
  if (S.conn === "fixtures" || polling) return;
  if (ws && ws.readyState <= 1) return;
  const base = S.api || location.origin;
  let sock;
  try { sock = new WebSocket(base.replace(/^http/, "ws") + S.feed + "/api/ws?v=" + version); } catch { return startPolling(); }
  sock.binaryType = "arraybuffer";
  sock.pwSel = undefined;
  ws = sock;
  let opened = false, got = false;
  const giveUp = setTimeout(() => { if (!opened) { try { sock.close(); } catch {} startPolling(); } }, 6000);
  sock.onopen = () => { opened = true; clearTimeout(giveUp); setConn("live"); if (S.driving && S.auth.token) sock.send(JSON.stringify({ auth: S.auth.token })); };
  sock.onmessage = (m) => {
    if (typeof m.data === "string") {
      if (!got && version === 3) { version = 2; got = true; try { sock.close(); } catch {} return; }   // a v2-only server: it fell back to JSON
      const s = JSON.parse(m.data); onFull(s); ingest(s); return;
    }
    got = true;
    onBinary(m.data);
  };
  sock.onclose = () => {
    clearTimeout(giveUp);
    if (ws === sock) ws = null;
    if (closedForIdle) return;
    if (!opened) return startPolling();
    if (version === 2 && got && !slow) return connect();   // the v3 -> v2 step: reconnect at once
    setConn("connecting");
    setTimeout(async () => {   // dropped: the server may have moved
      try { if ((await resolveApi()) !== S.api) return location.reload(); } catch {}
      connect();
    }, 2000);
  };
}

async function startPolling() {
  if (polling) return;
  polling = true; setConn("polling");
  let fails = 0;
  for (;;) {
    if (!closedForIdle) {
      try {
        const r = await fetch(S.api + S.feed + "/api/snapshot?since=" + lastEv, { cache: "no-store" });
        const s = await r.json(); onFull(s); ingest(s); fails = 0; setConn("polling");
      } catch {
        if (++fails > 3) setConn("offline");
        if (fails % 10 === 0) { try { if ((await resolveApi()) !== S.api) return location.reload(); } catch {} }
      }
    }
    await new Promise((res) => setTimeout(res, document.hidden || closedForIdle ? 5000 : 300));
  }
}

// ---------------------------------------------------------------- track
let trackLoading = null;
async function loadTrack(id) {
  if (trackLoading) return trackLoading;
  trackLoading = (async () => {
    const geom = S.sample ? await (await fetch("/fixtures/track.json")).json() : await api(S.feed + "/api/track");
    setTrack(geom, id);
  })().finally(() => { trackLoading = null; });
  return trackLoading;
}
function checkTrack(s) {
  const id = s.track_id || null;
  if (id && S.track && S.trackId !== id && !trackLoading) {
    S.trackId = id;   // don't refetch on every frame while it loads
    loadTrack(id).catch(() => {});
  }
}

// ---------------------------------------------------------------- boot
/** Resolve the server, load the track and start the feed (or the fixture source with ?fixtures). */
export async function start() {
  const q = new URLSearchParams(location.search);
  if (q.has("fixtures") || local.get("pw_fixtures") === "1") return startFixtures(q.get("phase") || "race");
  S.api = await resolveApi();
  for (let tries = 0; ; tries++) {
    try { await loadTrack(); break; } catch {
      setConn("offline");
      await new Promise((r) => setTimeout(r, Math.min(15000, 3000 + tries * 2000)));
    }
  }
  if (!closedForIdle) connect();
}

// ---------------------------------------------------------------- fixtures
// A fake race built from /fixtures/state.json: cars lap the fixture track at curvature-limited speeds,
// so every overlay (battery, ERS, DRS, SC, weather, banners) can be built and checked without a server.
async function startFixtures(ph) {
  S.sample = true; setConn("fixtures");
  const [track, state, events] = await Promise.all(["track.json", "state.json", "events.json"].map((f) => fetch("/fixtures/" + f).then((r) => r.json())));
  setTrack(track);
  const { FixtureRace } = await import("./fixture-race.js");
  const race = new FixtureRace(track, state, events, ph);
  let last = performance.now();
  setInterval(() => {
    const now = performance.now(), dt = Math.min(0.25, (now - last) / 1000); last = now;
    const s = race.step(dt);
    if (s._fullTick) onFull(s);
    ingest(s);
  }, 100);
}
