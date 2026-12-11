// PITWALL Rally: live view, timing, results and the bot editor.
// The screen is the Grand Prix broadcast (same classes, same components): tower top left, the event bar and your
// account top right, banners top centre, the car card bottom right, cameras bottom left. Rally adds pace notes and a stage map.
import { World } from "./world.js";
import * as C from "/js/ui/components.js";
import { esc } from "/js/fmt.js";

const $ = (s, el = document) => el.querySelector(s);
const fmt = (t) => {
  if (t == null || !isFinite(t)) return "—";
  const m = Math.floor(t / 60), s = t - 60 * m;
  return m ? `${m}:${s.toFixed(1).padStart(4, "0")}` : s.toFixed(1);
};
const fmt3 = (t) => {
  if (t == null || !isFinite(t)) return "—";
  const m = Math.floor(t / 60), s = t - 60 * m;
  return m ? `${m}:${s.toFixed(3).padStart(6, "0")}` : s.toFixed(3);
};
const clock = (t) => { t = Math.max(0, Math.ceil(t || 0)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; };
const cap = (s) => s ? s[0].toUpperCase() + s.slice(1) : s;
const pct = (v) => Math.round(Math.max(0, Math.min(1, v || 0)) * 100);
const km = (m) => (m / 1000).toFixed(2);
const gapTxt = (g) => g == null ? "" : "+" + (g < 60 ? g.toFixed(1) : fmt(g));
const lapsDown = (n) => `+${n} LAP${n > 1 ? "S" : ""}`;
const lapLen = () => S.stage?.lap_length || S.stage?.length || 1;
const wrap = (p) => { const L = lapLen(); return ((p % L) + L) % L; };
const nameParts = (c) => [String(c.owner || String(c.name || "").split("#")[0]).toUpperCase(), String(c.num ?? String(c.name || "").split("#")[1] ?? "")];
const PHASE = { service: "Service park", tyre_zone: "Tyre zone", stage: "Stage live", stage_results: "Stage result", event_results: "Rally result", idle: "Starting" };
const SURF = { tarmac: "#a3abb8", gravel: "#d6b98f", dirt: "#b88b5a", snow: "#ffffff", mud: "#8a6a45", grass: "#6f8f4e" };
const THEME_SURF = { forest: "gravel", alpine: "tarmac", snow: "snow", desert: "gravel", mixed: "gravel" };

// ---------------------------------------------------------------- network
const API = String(window.PITWALL_API || "").replace(/\/$/, "");
const token = () => { try { return localStorage.getItem("pw_token"); } catch { return null; } };
const setToken = (t) => { try { t ? localStorage.setItem("pw_token", t) : localStorage.removeItem("pw_token"); } catch {} };
async function api(path, body) {
  const h = {};
  if (body != null) h["Content-Type"] = "application/json";
  if (token()) h.Authorization = "Bearer " + token();
  const r = await fetch(API + path, { method: body != null ? "POST" : "GET", headers: h, body: body != null ? JSON.stringify(body) : undefined, cache: "no-store" });
  const ct = r.headers.get("Content-Type") || "";
  const j = ct.includes("json") ? await r.json() : await r.text();
  if (!r.ok) throw new Error((j && j.error) || r.statusText);
  // a server from before the rally existed answers /rally/api/* with the site's index.html
  if (path.startsWith("/rally/api/") && path !== "/rally/api/template" && !ct.includes("json"))
    throw new Error("this PITWALL server has no rally yet - restart it (local.ps1) to pick up the rally code");
  return j;
}

// ---------------------------------------------------------------- state
const S = {
  fails: 0, snaps: [], stage: null, stageId: null, focus: null, follow: true, standings: null, user: null, myBot: null,
  tower: "stage", collapsed: false, traces: new Map(), traceStage: null, seen: new Set(), booted: false,
};
const world = new World($("#gl"));
world.onPick = (id) => focusOn(id, true);        // click a car in 3-D to watch it
window.__rally = { S, world };                   // for the console and headless checks
const banners = new C.BannerStack($("#banner"), 5000);
const DELAY = 0.35;     // seconds of sim time the view runs behind the newest snapshot (smooth interpolation)
let renderT = null;
const latest = () => S.snaps[S.snaps.length - 1];

async function poll() {
  try {
    const s = await api("/rally/api/snapshot");
    S.snaps.push(s);
    while (S.snaps.length > 12) S.snaps.shift();
    if (s.stage && s.stage.id !== S.stageId) loadStage(s.stage.id);
    onSnapshot(s);
    S.fails = 0;
    $("#boot").classList.add("gone");      // only once a snapshot has actually been drawn
  } catch (e) {
    console.error(e);
    if (++S.fails >= 8) $("#boot").classList.remove("gone");   // ~1 s of failures, not one blip
    $("#bootmsg").textContent = "Can't reach the rally server (" + e.message + "). Retrying…";
  }
  setTimeout(poll, document.hidden ? 1500 : 140);
}

async function loadStage(id) {
  S.stageId = id;
  try {
    const v = await api("/rally/api/stage");
    S.stage = v;
    world.setStage(v);
    drawMapBase();
  } catch (e) { S.stageId = null; }
}

async function pollStandings() {
  try { S.standings = await api("/rally/api/standings"); } catch {}
  setTimeout(pollStandings, document.hidden ? 10000 : 3000);
}

// ---------------------------------------------------------------- interpolation
function lerp(a, b, t) { return a + (b - a) * t; }
function slerp(q1, q2, t) {
  let [w1, x1, y1, z1] = q1, [w2, x2, y2, z2] = q2;
  let d = w1 * w2 + x1 * x2 + y1 * y2 + z1 * z2;
  if (d < 0) { w2 = -w2; x2 = -x2; y2 = -y2; z2 = -z2; d = -d; }
  if (d > 0.9995) { const r = [lerp(w1, w2, t), lerp(x1, x2, t), lerp(y1, y2, t), lerp(z1, z2, t)]; const n = Math.hypot(...r); return r.map((v) => v / n); }
  const th = Math.acos(d), s = Math.sin(th), a = Math.sin((1 - t) * th) / s, b = Math.sin(t * th) / s;
  return [a * w1 + b * w2, a * x1 + b * x2, a * y1 + b * y2, a * z1 + b * z2];
}
function carsAt(t) {
  const sn = S.snaps;
  if (!sn.length) return [];
  let i = sn.length - 1;
  while (i > 0 && sn[i - 1].t > t) i--;
  const b = sn[i], a = i > 0 ? sn[i - 1] : b;
  const f = b.t > a.t ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 1;
  const prev = new Map(a.cars.map((c) => [c.id, c]));
  return b.cars.map((cb) => {
    const ca = prev.get(cb.id);
    if (!ca || ca.x == null || cb.x == null || Math.hypot(cb.x - ca.x, cb.y - ca.y) > 25) return cb;
    return { ...cb, x: lerp(ca.x, cb.x, f), y: lerp(ca.y, cb.y, f), z: lerp(ca.z, cb.z, f), q: slerp(ca.q, cb.q, f),
      c: cb.c.map((v, k) => lerp(ca.c[k], v, f)), st: lerp(ca.st, cb.st, f), v: lerp(ca.v, cb.v, f), s: lerp(ca.s, cb.s, f) };
  });
}

let last = performance.now();
function frame(now) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  const newest = S.snaps.length ? latest().t : 0;
  if (renderT == null || Math.abs(newest - DELAY - renderT) > 2) renderT = newest - DELAY;
  renderT += dt;
  renderT += (newest - DELAY - renderT) * Math.min(1, dt * 2);   // drift back toward the target delay
  const cars = carsAt(renderT);
  const ids = new Set();
  let focus = null;
  for (const c of cars) {
    if (c.x == null) continue;
    ids.add(c.id);
    world.updateCar(c, dt);
    if (c.id === S.focus) focus = c;
  }
  world.dropMissing(ids);
  if (S.stage) world.frame(dt, focus);
  if (now - (S.cardT || 0) > 80) { S.cardT = now; paintCard(focus || (latest() && latest().cars.find((c) => c.id === S.focus))); }
  requestAnimationFrame(frame);
}

// ---------------------------------------------------------------- choosing who to watch
function autoFocus(s) {
  const cur = s.cars.find((c) => c.id === S.focus);
  if (!S.follow && cur) return;
  if (cur && cur.status === "running" && cur.x != null) return;
  // follow the race leader, else pole on the grid, else anyone visible
  const byPos = (st) => s.cars.filter((c) => c.status === st && c.x != null).sort((a, b) => (a.pos ?? 99) - (b.pos ?? 99) || (a.order || 99) - (b.order || 99));
  const next = byPos("running")[0] || byPos("staged")[0] || s.cars.find((c) => c.x != null) || s.cars[0];
  if (next) S.focus = next.id;
}
function focusOn(id, lock = true) { S.focus = id; S.follow = !lock; paintLock(); const s = latest(); if (s) onSnapshot(s); }

// ---------------------------------------------------------------- HUD
function onSnapshot(s) {
  if (S.focus == null || !s.cars.some((c) => c.id === S.focus)) S.follow = true;
  autoFocus(s);
  recordTraces(s);
  paintRaceBar(s);
  paintTower(s);
  paintPill(s);
  paintCenter(s);
  paintOdds(s);
  paintNotes(s);
  paintMap(s);
  pushBanners(s);
  paintLock();
}
const put = (el, html) => { if (el._h !== html) { el.innerHTML = html; el._h = html; } };

// the event bar, top right: SS 2/3 · Fern Valley · Mixed 2.09 km · LIVE
function paintRaceBar(s) {
  const ev = s.event, st = s.stage, el = $("#racebar");
  const parts = [];
  if (ev) parts.push(`<div class="hide-sm"><span class="muted">${esc(ev.name)}</span></div>`);
  if (ev) parts.push(`<div><span class="label">SS</span><span class="big">${ev.stage_no}<span class="muted"> / ${ev.stages.length}</span></span></div>`);
  if (st) parts.push(`<div class="hide-sm"><span class="flag" style="background:${SURF[THEME_SURF[st.theme]] || "var(--text-2)"}"></span>${esc(st.name)}<span class="muted">${cap(st.theme)} · ${km(st.lap_length || st.stage_length)} km lap</span></div>`);
  if (st && s.phase === "stage" && st.laps) parts.push(`<div><span class="label">LAP</span><span class="big">${Math.max(1, st.lap || 0)}<span class="muted"> / ${st.laps}</span></span></div>`);
  parts.push(s.phase === "stage" ? (st?.flag === "chequered" ? `<div><span class="chip chip--flag">🏁 FLAG</span></div>` : `<div><span class="chip chip--live">LIVE</span></div>`)
    : `<div><span class="dot dot--caution"></span>${esc(PHASE[s.phase] || cap(s.phase))}<span class="muted">${clock(s.phase_left)}</span></div>`);
  el.hidden = false;
  put(el, parts.join(""));
}

// ---------------------------------------------------------------- tower
function rowHTML(r) {
  const cls = (r.cls || "").split(/\s+/).filter(Boolean).map((c) => " trow--" + c).join("");
  const [o, n] = r.parts;
  const name = r.pen > 0
    ? `<span class="trow__n trow__n--pen"><span>${esc(o)}${n ? `<em>${esc(n)}</em>` : ""}</span><b class="trow__pen" title="Time penalties">+${Math.round(r.pen)}s</b></span>`
    : `<span class="trow__n">${esc(o)}${n ? `<em>${esc(n)}</em>` : ""}</span>`;
  const tyre = r.tyre ? `<span class="tyre tyre--${esc(r.tyre)}" title="${esc(r.tyre)} tyres">${esc(r.tyre[0].toUpperCase())}</span>` : "<span></span>";
  const bar = r.prog != null ? `<span class="bat" title="${pct(r.prog)}% of this lap"><i style="width:${(r.prog * 100).toFixed(1)}%"></i></span>` : "<span></span>";
  return `<div class="trow${cls}" data-id="${r.id}" style="${C.teamStyle(r.color)}" role="button" tabindex="-1"><span class="trow__p">${r.pos ?? "–"}</span><i class="tick"></i>${name}<span class="trow__g">${r.gap}</span>${tyre}${bar}<span class="drsdot${r.dot ? " drsdot--" + r.dot : ""}"></span></div>`;
}
function stageGap(c, best, laps, interval) {
  if (c.status === "finished") return c.down ? lapsDown(c.down) : best != null && c.time > best + 0.05 ? "+" + (c.time - best).toFixed(1) : `<span class="run">🏁 ${fmt(c.time)}</span>`;
  if (c.status === "running") {
    if (c.down) return lapsDown(c.down);
    if (c.pos === 1 || c.gap == null) return `<span class="run">LAP ${c.lap}/${laps}</span>`;
    return gapTxt(interval ? c.int : c.gap);
  }
  if (c.status === "staged") return `<span class="wait">GRID ${c.order || ""}</span>`;
  if (c.status === "waiting") return `<span class="wait">${clock(c.start_in)}</span>`;
  if (c.status === "dnf") return `<span class="chip chip--alert" title="${esc(c.reason || "")}">DNF</span>`;
  return `<span class="wait">${c.status === "waiting_next" ? "next SS" : c.status === "service" ? "service" : esc(c.status)}</span>`;
}
function paintTower(s) {
  const el = $("#tower");
  if (!el._built) {
    el.innerHTML = `<div class="tower"><div class="tower__head" id="twh"></div><div id="twl"></div><div id="twt"></div></div>`;
    el._built = true;
    // pointerdown, not click: the rows are rebuilt on every snapshot (the stage clock ticks), so a click's
    // mousedown and mouseup land on different nodes and the click never fires
    el.addEventListener("pointerdown", (e) => {
      if (e.button) return;
      const m = e.target.closest("[data-mode]");
      if (m) { S.tower = m.dataset.mode; return paintTower(latest()); }
      if (e.target.closest("[data-collapse]")) { S.collapsed = !S.collapsed; return paintTower(latest()); }
      const r = e.target.closest(".trow[data-id]");
      if (r) focusOn(+r.dataset.id, true);
    });
  }
  if (!s) return;
  $(".tower", el).classList.toggle("tower--collapsed", S.collapsed);
  const onStage = s.phase === "stage" || s.phase === "stage_results";
  const mode = (S.tower === "stage" || S.tower === "int") && !onStage && (S.standings?.overall || []).length ? "rally" : S.tower;
  put($("#twh", el), S.collapsed
    ? `<span class="label">SS${s.event ? s.event.stage_no : ""}</span><button class="btn btn--icon" data-collapse aria-label="Expand timing tower">${C.icon.chevronR}</button>`
    : `<div class="seg" role="group" aria-label="Tower shows">${[["stage", "GAP", "This stage: gap to the leader"], ["int", "INT", "This stage: gap to the car ahead"], ["rally", "RALLY", "The whole rally: total time"], ["order", "GRID", "Grid order"]].map(([k, n, t]) => `<button data-mode="${k}" class="${mode === k ? "on" : ""}" title="${t}">${n}</button>`).join("")}</div><button class="btn btn--icon" data-collapse aria-label="Collapse timing tower">${C.icon.chevronL}</button>`);
  const L = s.stage ? (s.stage.lap_length || s.stage.stage_length) : 1, laps = s.stage?.laps || 1;
  const byId = new Map(s.cars.map((c) => [c.id, c]));
  let rows = [];
  if (mode === "rally") {
    const ov = S.standings?.overall || [];
    const lead = ov[0]?.time;
    rows = ov.map((r) => {
      const c = byId.get(r.id) || {};
      return { id: r.id, pos: r.pos, color: r.color, parts: nameParts(r), pen: 0, tyre: c.tyre,
        gap: r.pos === 1 ? fmt(r.time) : "+" + (r.time - lead).toFixed(1), cls: [r.id === S.focus ? "sel" : "", r.owner === S.user ? "own" : ""].join(" ") };
    });
    if (!rows.length) rows = s.cars.map((c) => ({ id: c.id, pos: c.order || "–", color: c.color, parts: nameParts(c), gap: `<span class="wait">no time</span>`, tyre: c.tyre, cls: c.id === S.focus ? "sel" : "" }));
  } else {
    const cars = s.cars.slice();
    if (mode === "order" || !onStage) cars.sort((a, b) => (a.order || 99) - (b.order || 99) || a.id - b.id);
    else cars.sort((a, b) => (a.pos ?? 99) - (b.pos ?? 99) || (a.order || 99) - (b.order || 99));
    const fin = cars.filter((c) => c.status === "finished" && !c.down).map((c) => c.time);
    const best = fin.length ? Math.min(...fin) : null;
    rows = cars.map((c, i) => ({
      id: c.id, pos: mode === "order" || !onStage ? (c.order || i + 1) : (c.pos ?? i + 1), color: c.color, parts: nameParts(c), pen: c.pen, tyre: c.tyre,
      gap: mode === "order" ? `<span class="wait">GRID ${c.order || "–"}</span>` : stageGap(c, best, laps, mode === "int"),
      prog: c.status === "running" && c.p != null ? Math.max(0, Math.min(1, (((c.p % L) + L) % L) / L)) : c.status === "finished" ? 1 : null,
      dot: c.status === "running" ? "on" : c.status === "staged" ? "avail" : "",
      cls: [c.id === S.focus ? "sel" : "", c.owner === S.user ? "own" : "", c.status === "dnf" ? "out" : ""].join(" "),
    }));
  }
  put($("#twl", el), rows.map(rowHTML).join(""));
  const foot = S.collapsed ? "" : `<div class="tower__foot"><span>${s.stage ? cap(s.stage.theme) + " · " : ""}${s.cars.length} car${s.cars.length === 1 ? "" : "s"}</span><a href="#results" data-act="results">Results ›</a></div>`;
  put($("#twt", el), foot);
}

// ---------------------------------------------------------------- top centre: the stage pill + banners
function paintPill(s) {
  const el = $("#pill"), st = s.stage;
  let html = "";
  if (s.phase === "stage" && st) {
    const on = s.cars.filter((c) => c.status === "running").length, done = s.cars.filter((c) => c.status === "finished").length;
    const lap = st.flag === "chequered" ? "🏁 chequered flag" : st.lap ? `lap ${st.lap}/${st.laps}` : "on the grid";
    const btn = S.user ? `<button class="btn btn--sm" data-act="bot">${S.myBot ? "My bot" : "Enter a bot"}</button>` : `<button class="btn btn--sm btn--primary" data-act="login">Enter a bot</button>`;
    html = `<div class="bc__pill glass"><span class="chip chip--rally">SS${s.event ? s.event.stage_no : ""}</span><b>${esc(st.name)}</b><span class="muted hide-sm">${lap} · ${on} racing${done ? " · " + done + " finished" : ""}</span>${btn}</div>`;
  }
  put(el, html);
}
const BANNER_OF = {
  stage: (e) => ({ kind: "track", key: "ON THE GRID" }),
  start: (e) => ({ kind: "start", key: "LIGHTS OUT" }),
  fastest: (e, c) => ({ kind: "fastest", color: c?.color }),
  flag: (e, c) => ({ kind: "flag", key: "CHEQUERED FLAG", prio: 2, color: c?.color }),
  finish: (e, c) => ({ kind: "slide", key: "FINISHED", color: c?.color }),
  pass: (e, c) => ({ kind: "pass", color: c?.color }),
  dnf: (e) => ({ kind: "retired", key: "OUT" }),
  retire: (e) => ({ kind: "retired", key: "RETIRED" }),
  recover: (e, c) => ({ kind: "off", key: "OFF THE ROAD", color: c?.color }),
  contact: (e) => ({ kind: "contact" }),
  result: (e) => ({ kind: "results", key: "STAGE WIN", prio: 2 }),
  winner: (e) => ({ kind: "results", key: "RALLY WIN", prio: 3, hold: 8000 }),
  event: (e) => ({ kind: "track", key: "NEW RALLY" }),
  service: (e) => ({ kind: "flag", key: "SERVICE" }),
};
function pushBanners(s) {
  const evs = s.events || [];
  const first = !S.booted;
  S.booted = true;
  for (const e of evs) {
    const k = e.t + "|" + e.text;
    if (S.seen.has(k)) continue;
    S.seen.add(k);
    if (first) continue;                    // don't replay the backlog on page load
    const f = BANNER_OF[e.kind];
    if (!f) continue;
    const c = e.car != null ? s.cars.find((x) => x.id === e.car) : null;
    banners.push({ ...f(e, c), text: e.text });
  }
  if (S.seen.size > 400) S.seen = new Set([...S.seen].slice(-200));
}

// ---------------------------------------------------------------- centre: start lights, service, results
function mrRows(rows) {
  return `<div class="live__mini" style="margin:0;align-self:stretch">${rows.map((r) => `<div class="mr" style="${C.teamStyle(r.color)}"><span class="p">${r.pos}</span><i class="tick"></i><span class="n">${esc(nameParts(r)[0])}<em>${esc(nameParts(r)[1])}</em></span><span class="g">${r.gap}</span></div>`).join("")}</div>`;
}
function paintCenter(s) {
  const el = $("#center"), st = s.stage;
  const c = s.cars.find((x) => x.id === S.focus);
  const botBtn = S.user ? `<button class="btn btn--sm" data-act="bot">${S.myBot ? "My bot" : "Enter a bot"}</button>` : `<button class="btn btn--sm" data-act="login">Enter a bot</button>`;
  let html = "";
  const grid = s.cars.filter((x) => x.status === "staged");
  const t0 = grid.length ? Math.min(...grid.map((x) => x.start_in ?? 99)) : null;
  if (s.phase === "stage" && grid.length && t0 != null && t0 < 8) {
    const lit = st?.lights ?? Math.max(0, Math.min(5, 6 - Math.ceil(t0)));
    html = `<div class="bc__panel glass bc__lights">${C.lights(lit, true)}<div class="countdown">${lit ? lit : t0 > 5 ? "" : "GO"}<small>${grid.length} car${grid.length === 1 ? "" : "s"} on the grid · ${st?.laps || ""} laps of ${km(st?.lap_length || 0)} km</small></div></div>`;
  } else if ((s.phase === "service" || s.phase === "tyre_zone") && st) {
    const ss = s.event ? s.event.stage_no : "";
    html = `<div class="bc__panel glass bc__next">
      <span class="label">${s.phase === "service" ? "Service park" : "Tyre fitting zone"} · next up SS${ss}</span>
      <b>${esc(st.name)}</b>
      <div class="countdown">${clock(s.phase_left)}<small>until the stage opens</small></div>
      <span class="muted">${cap(st.theme)} · ${st.laps ? st.laps + " laps of " : ""}${km(st.lap_length || st.stage_length)} km · ${st.jumps} jump${st.jumps === 1 ? "" : "s"} · ${st.crests} crest${st.crests === 1 ? "" : "s"}. ${s.phase === "service" ? "Damage is repaired here, and bots pick their tyres." : "New tyres allowed, but no repairs."}</span>
      <div class="row"><button class="btn btn--primary btn--sm" data-act="results">Results</button>${botBtn}</div></div>`;
  } else if (s.phase === "stage_results" || s.phase === "event_results") {
    const ev = s.phase === "event_results";
    const src = ev ? (S.standings?.overall || []) : (S.standings?.stage || []).filter((r) => r.status === "finished");
    const lead = src[0];
    const rows = src.slice(0, 3).map((r, i) => ({ ...r, pos: i + 1, gap: i === 0 ? fmt3(r.time) : r.laps_down ? lapsDown(r.laps_down) : "+" + (r.time - lead.time).toFixed(1) }));
    html = `<div class="bc__panel glass bc__next">
      <span class="label">${ev ? esc(s.event?.name || "Rally") + " · final result" : "SS" + (s.event?.stage_no ?? "") + " " + esc(st?.name || "") + " · result"}</span>
      ${lead ? `<b class="bc__win">${C.tick(lead.color, true)}${esc(nameParts(lead).join(" "))} ${ev ? "wins the rally" : "wins the stage"}</b>${mrRows(rows)}` : `<b>Nobody finished</b>`}
      <span class="muted">${ev ? "A new rally starts" : "Next stage"} in ${clock(s.phase_left)}</span>
      <div class="row"><button class="btn btn--primary btn--sm" data-act="results">Full results</button>${botBtn}</div></div>`;
  } else if (s.phase === "idle" || !s.event) {
    html = `<div class="bc__panel glass"><span class="label">PITWALL Rally</span><b>Setting up the next rally</b><span class="muted">Back in a few seconds.</span></div>`;
  }
  put(el, html);
}

// top right: the rally leaders (where the Grand Prix shows win chances)
function paintOdds(s) {
  const el = $("#odds");
  const ov = S.standings?.overall || [];
  let rows = ov.slice(0, 3), label = "Rally leaders";
  const racing = s.phase === "stage" ? s.cars.filter((c) => c.pos != null && (c.status === "running" || c.status === "finished")).sort((a, b) => a.pos - b.pos).slice(0, 3) : [];
  if (racing.length > 1 && (s.stage?.lap || 0) >= 1) {   // during the race: the race order and the gaps
    const tail = Math.max(1, ...racing.map((c) => c.gap || 0));
    const html = `<div class="od__h"><span class="label">Race order · lap ${s.stage.lap}/${s.stage.laps}</span><span class="chip chip--live">LIVE</span></div>`
      + racing.map((c, i) => {
        const [o, n] = nameParts(c);
        const w = i === 0 ? 1 : c.down ? 0.2 : 1 - 0.75 * Math.min(1, (c.gap || 0) / tail);
        return `<div style="${C.teamStyle(c.color)}"><div class="od__r"><i class="tick"></i><span>${esc(o)} <span class="muted">${esc(n)}</span></span><b>${i === 0 ? "Leader" : c.down ? lapsDown(c.down) : gapTxt(c.gap)}</b></div><div class="od__bar"><i style="width:${(w * 100).toFixed(1)}%"></i></div></div>`;
      }).join("") + `<div class="od__f">Full results →</div>`;
    return put(el, html);
  }
  if (!rows.length) return put(el, "");
  const lead = rows[0].time, tail = rows[rows.length - 1].time;
  const html = `<div class="od__h"><span class="label">${label}</span>${s.phase === "stage" ? '<span class="chip chip--live">LIVE</span>' : `<span class="chip">SS${s.event?.stage_no ?? ""}/${s.event?.stages.length ?? ""}</span>`}</div>`
    + rows.map((r, i) => {
      const [o, n] = nameParts(r);
      const w = tail > lead ? 1 - 0.75 * (r.time - lead) / (tail - lead) : 1;
      return `<div style="${C.teamStyle(r.color)}"><div class="od__r"><i class="tick"></i><span>${esc(o)} <span class="muted">${esc(n)}</span></span><b>${i === 0 ? fmt(r.time) : "+" + (r.time - lead).toFixed(1)}</b></div><div class="od__bar"><i style="width:${(w * 100).toFixed(1)}%"></i></div></div>`;
    }).join("") + `<div class="od__f">Full results →</div>`;
  put(el, html);
}

// ---------------------------------------------------------------- pace notes (bottom centre)
function paintNotes(s) {
  const el = $("#notes");
  const c = s.cars.find((x) => x.id === S.focus);
  if (!S.stage || !c || c.p == null || c.status !== "running") { el.hidden = true; return; }
  const L = lapLen(), cp = wrap(c.p);
  const ahead = (n) => { const d = ((n.s - cp) % L + L) % L; const e = ((((n.s_end ?? n.s) - cp) % L) + L) % L; return d > L - 40 && e < 40 ? 0 : d; };
  const notes = (S.stage.pacenotes || []).map((n) => [ahead(n), n]).sort((a, b) => a[0] - b[0]).slice(0, 4);
  el.hidden = false;
  put(el, `<div class="nt__h"><span class="label">Pace notes · ${esc(nameParts(c).join(" "))}</span><span class="label faint">lap ${c.lap}/${S.stage.laps || latest()?.stage?.laps || ""} · ${km(L - cp)} km to the line</span></div>
    <div class="nt__row">${notes.map(([d, n]) => {
      const cls = n.type === "corner" ? `s${n.severity}` : n.type;
      return `<div class="nt nt--${esc(cls)}${d < 1 ? " nt--now" : ""}"><b>${esc(n.text.replace(/,? ?(into|and|\d+)$/, ""))}</b><small>${d < 1 ? "now" : Math.round(d) + " m"}</small></div>`;
    }).join("")}</div>`);
}

// ---------------------------------------------------------------- car card (bottom right)
// speed against lap distance, this lap and the last one, per car
function recordTraces(s) {
  if (!s.stage) return;
  if (S.traceStage !== s.stage.id) { S.traceStage = s.stage.id; S.traces = new Map(); }
  const L = s.stage.lap_length || s.stage.length;
  for (const c of s.cars) {
    if (c.status !== "running" || c.p == null || c.v == null || c.p < 0) continue;
    let t = S.traces.get(c.id);
    if (!t) S.traces.set(c.id, (t = { lap: c.laps, cur: [], prev: [] }));
    if (c.laps !== t.lap) { t.prev = t.cur; t.cur = []; t.lap = c.laps; }
    const x = c.p - c.laps * L;
    if (!t.cur.length || x > t.cur[t.cur.length - 1][0] + 3) t.cur.push([x, c.v]);
  }
}
function tracePath(pts, x0, len, vmax) {
  return pts.map(([p, v], i) => `${i ? "L" : "M"}${(((p - x0) / len) * 300).toFixed(1)},${(60 - (v / vmax) * 54).toFixed(1)}`).join("");
}
function paintCard(c) {
  const el = $("#card");
  const s = latest();
  if (!c || !s || (c.x == null && !["finished", "dnf"].includes(c.status))) { el.hidden = true; return; }
  el.hidden = false;
  el.style.cssText = C.teamStyle(c.color);
  const [o, n] = nameParts(c);
  const live = c.x != null;
  const kmh = Math.round((c.v || 0) * 3.6);
  const st = S.stage;
  const x0 = 0, len = lapLen(), laps = s.stage?.laps || 1;
  // gap: to the winner once finished, else to the leader / the car ahead
  const fin = s.cars.filter((x) => x.status === "finished" && !x.down).map((x) => x.time);
  const best = fin.length ? Math.min(...fin) : null;
  const gap = c.status === "finished" ? (c.down ? lapsDown(c.down) : best != null && c.time > best + 0.05 ? `+${(c.time - best).toFixed(1)} to P1` : "🏁 winner")
    : c.status === "running" ? (c.pos === 1 ? "leading" : c.down ? lapsDown(c.down) : `${gapTxt(c.gap)} to P1 · ${gapTxt(c.int)} ahead`) : c.status === "dnf" ? "out" : c.status === "staged" ? `grid ${c.order || ""}` : c.status === "waiting" ? `starts in ${clock(c.start_in)}` : esc(c.status);
  const mine = S.user && c.owner === S.user;
  const lockOn = !S.follow;
  const lapsTxt = `<span class="muted">Last <b>${fmt3(c.last)}</b></span><span class="muted">Best <b>${fmt3(c.best)}</b></span>`;
  const steerDeg = (c.st || 0) * 57.3, steerX = 50 - Math.max(-1, Math.min(1, (c.st || 0) / 0.55)) * 50;
  const chips = [];
  if (c.air) chips.push(C.chip("AIRBORNE", "air"));
  if (c.sl) chips.push(C.chip("SLIDING", "rally"));
  if ((c.hb || 0) > 0.05) chips.push(C.chip("HANDBRAKE", "sc"));
  if (c.surf) chips.push(C.chip(c.surf.toUpperCase(), "ghost"));
  if (c.rec) chips.push(C.chip(`${c.rec}× RECOVERED`, "ghost"));
  if (c.status === "dnf") chips.push(C.chip("DNF", "alert"));
  const wheels = ["FL", "FR", "RL", "RR"].map((w, k) => {
    const v = c.c ? c.c[k] : 0, air = c.wc && !c.wc[k], spin = c.spin && c.spin[k];
    return `<div class="${air ? "air" : ""}${spin ? " spin" : ""}"><span class="label">${w}${air ? " · AIR" : spin ? " · SPIN" : ""}</span><span class="meter meter--thin"><i style="width:${Math.min(100, (v / 0.22) * 100).toFixed(0)}%"></i></span></div>`;
  }).join("");
  // speed trace: this lap against the last one
  const tr = S.traces.get(c.id);
  const mineT = tr ? tr.cur : [], leadT = tr ? tr.prev : [];
  const top = Math.max(0, ...mineT.map((p) => p[1]));
  const vmax = Math.max(30, top, ...leadT.map((p) => p[1]));
  el.innerHTML = `<div class="cc__h"><div class="cc__p">${c.pos || c.order || "–"}</div>${C.tick(c.color, true)}<div class="cc__nm">${esc(o)} ${esc(n)}<small>${esc(c.owner)} · ${c.house ? "house bot" : "rally bot"} · ${esc(c.tyre || "")} tyres</small></div><span class="muted cc__gap">${gap}</span><button class="btn btn--icon btn--sm cc__lock" data-lock aria-pressed="${lockOn}" title="${lockOn ? "Camera locked on this car: click to follow the action again (L)" : "Lock the camera on this car (L)"}">${lockOn ? C.icon.lock : C.icon.unlock}</button></div>
    <div class="cc__bd">
      <div class="cc__spd"><div><div class="cc__v">${live ? kmh : "–"}</div><div class="label">KM/H</div></div>
        <div class="cc__gear">${!live ? "–" : c.g === -1 ? "R" : c.g === 0 ? "N" : c.g ?? "–"}</div>
        <div class="cc__laps"><span class="muted">Lap <b>${Math.min(laps, c.lap || 1)}/${laps}</b> · <b>${fmt(c.time)}</b></span>${lapsTxt}</div>
        <div class="pedals" aria-label="Throttle and brake"><span><i style="height:${pct(c.thr)}%"></i></span><span><i style="height:${pct(c.brk)}%"></i></span></div></div>
      <div class="kv"><span class="kv__k">RPM</span><span class="meter"><i style="width:${pct((c.rpm || 0) / 7500)}%;background:linear-gradient(90deg,var(--good),var(--caution) 80%,var(--alert))"></i></span><span class="kv__v">${live ? (c.rpm || 0).toLocaleString() : "–"}</span></div>
      <div class="kv"><span class="kv__k">STEER</span><span class="steer"><i style="left:${steerX.toFixed(1)}%"></i></span><span class="kv__v">${Math.abs(steerDeg).toFixed(0)}° ${steerDeg > 0.5 ? "L" : steerDeg < -0.5 ? "R" : ""}</span></div>
      <div class="kv"><span class="kv__k">DAMAGE</span><span class="meter"><i style="width:${pct(c.dmg)}%;background:var(--alert)"></i></span><span class="kv__v">${pct(c.dmg)}%</span></div>
      ${c.pen > 0.05 ? `<div class="kv"><span class="kv__k">PENALTY</span><span class="muted">${c.rec ? c.rec + " recover" + (c.rec > 1 ? "ies" : "y") : "added to the time"}</span><span class="kv__v">${C.chip("+" + Math.round(c.pen) + " s", "live")}</span></div>` : ""}
      ${live ? `<div class="cc__su4" aria-label="Suspension travel">${wheels}</div>` : ""}
      ${chips.length ? `<div class="cc__chips">${chips.join("")}</div>` : ""}
      <div class="cc__tel"><div class="cc__telh"><span>Speed · this lap${leadT.length ? " vs the last" : ""}</span><span>${Math.round(top * 3.6)} km/h top</span></div>
        <svg viewBox="0 0 300 64" preserveAspectRatio="none" aria-hidden="true"><line x1="0" y1="20" x2="300" y2="20" class="grid"/><line x1="0" y1="40" x2="300" y2="40" class="grid"/>
          <path d="${tracePath(leadT, x0, len, vmax)}" class="prev"/><path d="${tracePath(mineT, x0, len, vmax)}" class="cur"/></svg></div>
      ${mine ? `<div class="cc__act"><button class="btn btn--sm" data-act="bot">My bot</button><span class="muted">${S.myBot?.status?.bot ? (S.myBot.status.bot.running ? `bot running${Object.keys(S.myBot.status.bot.ms || {}).length ? " · drive() " + Object.values(S.myBot.status.bot.ms)[0] + " ms" : ""}` : '<span class="err">bot not running</span>') : ""}</span></div>` : ""}
    </div>`;
}

// ---------------------------------------------------------------- stage map (bottom left)
const map = $("#minimap"), mctx = map.getContext("2d");
let mapBase = null, mapTf = null;
function drawMapBase() {
  const v = S.stage;
  if (!v) return;
  $("#mapbox").hidden = false;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let i = 0; i < v.n; i++) { x0 = Math.min(x0, v.x[i]); x1 = Math.max(x1, v.x[i]); y0 = Math.min(y0, v.y[i]); y1 = Math.max(y1, v.y[i]); }
  const W = map.width, pad = 26, sc = (W - 2 * pad) / Math.max(x1 - x0, y1 - y0);
  const ox = (W - (x1 - x0) * sc) / 2, oy = (W - (y1 - y0) * sc) / 2;
  mapTf = (x, y) => [ox + (x - x0) * sc, W - (oy + (y - y0) * sc)];
  const off = document.createElement("canvas"); off.width = off.height = W;
  const g = off.getContext("2d");
  g.lineCap = g.lineJoin = "round";
  g.strokeStyle = "rgba(255,255,255,.14)"; g.lineWidth = 12; g.beginPath();
  for (let i = 0; i < v.n; i += 2) { const [a, b] = mapTf(v.x[i], v.y[i]); i ? g.lineTo(a, b) : g.moveTo(a, b); }
  if (v.loop) g.closePath();
  g.stroke();
  g.lineWidth = 4;
  for (let i = 0; i < (v.loop ? v.n : v.n - 2); i += 2) {
    const j = v.loop ? Math.min(i + 2, v.n) % v.n : i + 2;
    const [a, b] = mapTf(v.x[i], v.y[i]), [c, d] = mapTf(v.x[j], v.y[j]);
    g.strokeStyle = SURF[v.surface_names[v.surface[i]]] || "#ccc";
    g.beginPath(); g.moveTo(a, b); g.lineTo(c, d); g.stroke();
  }
  const mark = (s, color) => { const i = Math.min(v.n - 1, Math.round(s / v.ds)); const [a, b] = mapTf(v.x[i], v.y[i]); g.fillStyle = color; g.beginPath(); g.arc(a, b, 7, 0, 7); g.fill(); };
  if (v.loop) {   // the start/finish line: a chequered tick across the road
    const [a, b] = mapTf(v.x[0], v.y[0]), [c, d] = mapTf(v.x[2], v.y[2]);
    const ang = Math.atan2(d - b, c - a);
    g.save(); g.translate(a, b); g.rotate(ang);
    for (let q = 0; q < 2; q++) for (let r = -2; r < 2; r++) { g.fillStyle = (q + r) % 2 ? "#0b0d12" : "#ffffff"; g.fillRect(q * 5 - 5, r * 5, 5, 5); }
    g.restore();
  } else { mark(v.start_s, "#ffffff"); v.splits.forEach((s) => mark(s, "#3d8bff")); mark(v.finish_s, "#ff2d55"); }
  for (const j of v.jumps || []) { const i = Math.round(j.s / v.ds) % v.n; const [a, b] = mapTf(v.x[i], v.y[i]); g.fillStyle = "#ffc53d"; g.fillRect(a - 5, b - 5, 10, 10); }
  mapBase = off;
}
function paintMap(s) {
  if (!mapBase) return;
  mctx.clearRect(0, 0, map.width, map.width);
  mctx.drawImage(mapBase, 0, 0);
  for (const c of s.cars) {
    if (c.x == null) continue;
    const [a, b] = mapTf(c.x, c.y), f = c.id === S.focus;
    mctx.fillStyle = c.color; mctx.strokeStyle = f ? "#fff" : "rgba(0,0,0,.6)"; mctx.lineWidth = f ? 4 : 2;
    mctx.beginPath(); mctx.arc(a, b, f ? 11 : 8, 0, 7); mctx.fill(); mctx.stroke();
  }
}

// ---------------------------------------------------------------- cameras, lock, keys
const camButtons = [...document.querySelectorAll("#cam [data-cam]")];
function setCam(m) { world.setCam(m); camButtons.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.cam === m))); }
camButtons.forEach((b) => b.addEventListener("click", () => setCam(b.dataset.cam)));
function paintLock() {
  const b = $("#cam [data-lock]"), s = latest();
  const c = s && s.cars.find((x) => x.id === S.focus);
  b.hidden = !c;
  if (!c) return;
  const nm = esc(nameParts(c).join(" "));
  b.setAttribute("aria-pressed", String(!S.follow));
  put(b, !S.follow ? `${C.icon.lock}<span>Locked on <b>${nm}</b></span><span class="muted">Unlock</span>` : `${C.icon.unlock}<span>Lock on <b>${nm}</b></span>`);
}
const toggleLock = () => { S.follow = !S.follow; paintLock(); const s = latest(); if (s) onSnapshot(s); };
addEventListener("keydown", (e) => {
  if (e.target.closest("textarea, input") || C.modalOpen()) return;
  const order = camButtons.map((b) => b.dataset.cam);
  if (e.key === "c" || e.key === "C") setCam(order[(order.indexOf(world.camMode) + 1) % order.length]);
  if (e.key === "l" || e.key === "L") toggleLock();
  if (e.key === "f" || e.key === "F") { S.follow = true; paintLock(); }
  const s = latest();
  if (!s) return;
  const vis = s.cars.filter((c) => c.x != null).sort((a, b) => (a.pos ?? 99) - (b.pos ?? 99) || (a.order || 0) - (b.order || 0));
  const i = vis.findIndex((c) => c.id === S.focus);
  if ((e.key === "]" || e.key === "ArrowRight") && vis.length) focusOn(vis[(i + 1) % vis.length].id);
  if ((e.key === "[" || e.key === "ArrowLeft") && vis.length) focusOn(vis[(i - 1 + vis.length) % vis.length].id);
});

// every button with data-act / data-lock, wherever it sits
// (pointerdown again: the card and the centre panel repaint several times a second)
document.addEventListener("pointerdown", (e) => {
  if (e.button || e.target.closest(".scrim")) return;
  if (e.target.closest("[data-lock]")) { e.preventDefault(); return toggleLock(); }
  const a = e.target.closest("[data-act]");
  if (a) {
    e.preventDefault();
    const k = a.dataset.act;
    if (k === "results") return openResults();
    if (k === "bot") return openBot();
    if (k === "login") return openLogin(false);
  }
  if (e.target.closest("#odds")) { e.preventDefault(); openResults(); }
});

// ---------------------------------------------------------------- top bar: site nav + account
const NAV = [["/", "Grand Prix"], ["/race-b", "Race B"], ["/practice", "Practice"], ["/rally", "Rally"], ["/schedule", "Schedule"], ["/standings", "Standings"], ["/markets", "Markets"], ["/rules", "Rules"], ["/rally/docs", "API"]];
$("#nav").innerHTML = NAV.map(([h, n]) => `<a href="${h}"${h === "/rally" ? ' aria-current="page"' : ""}>${n}</a>`).join("");
const acct = $("#acct");
function paintAcct() {
  if (!S.user) {
    acct.innerHTML = `<button class="btn btn--ghost btn--sm" data-a="signup">Sign up</button><button class="btn btn--primary btn--sm" data-a="login">Log in</button>`;
    return;
  }
  const mine = latest()?.cars.find((c) => c.owner === S.user);
  acct.innerHTML = `<div class="menu"><button class="acct glass" data-a="menu" aria-haspopup="true" aria-expanded="false"><i style="background:${esc(mine?.color || "var(--text-2)")}"></i>${esc(S.user)}${C.icon.chevronD}</button>
    <div class="menu__list glass" hidden role="menu">
      <button role="menuitem" data-a="bot">My rally bot</button><button role="menuitem" data-a="results">Rally results</button><a role="menuitem" href="/rally/docs">Rally API</a>
      <hr><a role="menuitem" href="/">Grand Prix</a><hr><button role="menuitem" data-a="logout">Log out</button></div></div>`;
}
acct.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-a]"); if (!b) return;
  const list = $(".menu__list", acct);
  if (list && b.dataset.a !== "menu") list.hidden = true;
  switch (b.dataset.a) {
    case "login": return openLogin(false);
    case "signup": return openLogin(true);
    case "menu": list.hidden = !list.hidden; b.setAttribute("aria-expanded", String(!list.hidden)); return;
    case "bot": return openBot();
    case "results": return openResults();
    case "logout": await api("/api/logout", {}).catch(() => {}); setToken(null); S.user = null; S.myBot = null; paintAcct(); return;
  }
});
document.addEventListener("click", (e) => { if (!e.target.closest(".menu")) { const l = $(".menu__list", acct); if (l) l.hidden = true; } });

async function refreshMe() {
  if (!token()) { S.user = null; return paintAcct(); }
  try {
    const me = await api("/api/me");
    if (!me.user) setToken(null);
    S.user = me.user || null;
  } catch {}
  paintAcct();
  if (S.user) pollMyBot();
}
async function pollMyBot() {
  if (!S.user) return;
  try { S.myBot = await api("/api/rally/my"); if (!acct._colored && latest()?.cars.some((c) => c.owner === S.user)) { acct._colored = true; paintAcct(); } } catch {}
  setTimeout(pollMyBot, document.hidden ? 10000 : 2500);
}

function openLogin(signup = false) {
  const m = C.modal(`<form class="acct" novalidate>
    <div class="modal__h"><h2></h2></div>
    <label class="field">Username<input class="input" name="user" autocomplete="username" spellcheck="false" autocapitalize="off" maxlength="16" required></label>
    <label class="field">Password<input class="input" name="pass" type="password" required></label>
    <label class="field" data-su>Confirm password<input class="input" name="pass2" type="password" autocomplete="new-password"></label>
    <p class="muted" data-su style="margin:0;font-size:13px">The same account as the Grand Prix. 3–16 letters, numbers or _ · password 8+ characters.</p>
    <p class="err" hidden></p>
    <div class="modal__actions"><button type="button" class="btn btn--ghost" data-close>Cancel</button><button type="submit" class="btn btn--primary"></button></div>
    <p class="muted" style="margin:0;font-size:13px"><span data-sw></span> <a href="#" data-toggle></a></p></form>`, { label: "Log in" });
  const f = $("form", m.el);
  const set = (on) => {
    signup = on;
    $("h2", f).textContent = on ? "Create an account" : "Log in";
    f.querySelectorAll("[data-su]").forEach((x) => { x.hidden = !on; });
    $('[type="submit"]', f).textContent = on ? "Sign up" : "Log in";
    f.pass.autocomplete = on ? "new-password" : "current-password";
    $("[data-sw]", f).textContent = on ? "Have an account?" : "New here?";
    $("[data-toggle]", f).textContent = on ? "Log in" : "Sign up";
  };
  set(signup);
  f.user.focus();
  $("[data-close]", f).addEventListener("click", m.close);
  $("[data-toggle]", f).addEventListener("click", (e) => { e.preventDefault(); set(!signup); });
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $(".err", f);
    try {
      if (signup && f.pass.value !== f.pass2.value) throw new Error("Passwords don't match");
      const j = await api(signup ? "/api/signup" : "/api/login", { user: f.user.value, password: f.pass.value });
      setToken(j.token); S.user = j.user;
      m.close(); paintAcct(); pollMyBot();
      C.toast(`Logged in as ${j.user}. Open My rally bot to enter.`);
    } catch (x) { err.hidden = false; err.textContent = x.message; }
  });
}

// ---------------------------------------------------------------- results (modal)
function openResults() {
  let tab = "stage";
  const m = C.modal(`<div class="rs"><div class="modal__h"><h2>Rally results</h2><button class="btn btn--icon" data-close aria-label="Close">${C.icon.close}</button></div>
    <div class="tabs" role="tablist">${[["stage", "This stage"], ["overall", "Rally"], ["champ", "Championship"], ["history", "Past rallies"]].map(([k, n]) => `<button role="tab" data-r="${k}" aria-selected="${k === tab}">${n}</button>`).join("")}</div>
    <div class="rs__body" id="rsbody"><div class="empty">Loading…</div></div></div>`, { wide: true, label: "Rally results" });
  $("[data-close]", m.el).addEventListener("click", m.close);
  m.el.querySelectorAll("[data-r]").forEach((b) => b.addEventListener("click", () => {
    tab = b.dataset.r;
    m.el.querySelectorAll("[data-r]").forEach((x) => x.setAttribute("aria-selected", String(x === b)));
    load();
  }));
  const team = (r) => `<div class="team" style="${C.teamStyle(r.color)}"><i class="tick"></i><div><b>${esc(nameParts(r)[0])} ${esc(nameParts(r)[1])}</b><small>${esc(r.owner || "")}${r.classified === false ? " · late entry" : ""}</small></div></div>`;
  const body = $("#rsbody", m.el);
  let timer = 0;
  async function load() {
    clearTimeout(timer);
    if (!document.body.contains(m.el)) return;
    try {
      if (tab === "history") {
        const h = await api("/rally/api/history");
        body.innerHTML = h.events.length ? h.events.map((ev) => `<h3>${esc(ev.name)}</h3><p class="rs__sub">${new Date(ev.finished * 1000).toLocaleString()} · ${ev.stages.map((s) => esc(s.name) + " (" + esc(s.theme) + ")").join(", ")}</p>
          <div class="table-wrap"><table class="tbl tbl--compact"><tr><th class="c">#</th><th class="l">Driver</th><th>Time</th><th>Pts</th></tr>
          ${ev.overall.slice(0, 10).map((d) => `<tr><td class="pos">${d.pos}</td><td class="l">${team(d)}</td><td>${fmt3(d.time)}</td><td class="big">${d.points || ""}</td></tr>`).join("")}</table></div>`).join("")
          : `<div class="empty">No rally has finished yet.</div>`;
      } else {
        const st = await api("/rally/api/standings");
        S.standings = st;
        const own = (r) => (r.owner === S.user ? ' class="own"' : "");
        if (tab === "stage") {
          const rows = st.stage || [];
          body.innerHTML = `<p class="rs__sub">${esc(st.event || "")} · SS${st.stage_no}</p>` + (rows.length ? `<div class="table-wrap"><table class="tbl tbl--compact"><tr><th class="c">#</th><th class="l">Driver</th><th>Grid</th><th>Laps</th><th>Best lap</th><th>Time</th><th>Gap</th></tr>
            ${rows.map((r) => `<tr${own(r)}><td class="pos">${r.pos}</td><td class="l">${team(r)}</td><td>${r.grid ?? "–"}</td><td>${r.laps ?? "–"}</td><td>${fmt3(r.best_lap)}</td>
              <td>${r.status === "finished" ? `<b>${fmt3(r.time)}</b>` + (r.penalty ? ` <span class="faint">(+${r.penalty})</span>` : "") : r.status === "dnf" ? C.chip("DNF", "alert") : `<span class="faint">${esc(r.status)}</span>`}</td>
              <td>${r.laps_down ? lapsDown(r.laps_down) : r.diff ? "+" + r.diff.toFixed(1) : r.status === "dnf" ? `<span class="faint">${esc(r.reason || "")}</span>` : r.status === "running" && r.gap ? gapTxt(r.gap) : ""}</td></tr>`).join("")}</table></div>` : `<div class="empty">The stage hasn't started yet.</div>`);
        } else if (tab === "overall") {
          const rows = st.overall || [];
          body.innerHTML = `<p class="rs__sub">${esc(st.event || "")} after ${Math.max(0, ...rows.map((r) => r.stages))} stage(s). Each lap down costs the winner's average lap; a stage you don't finish counts as the slowest finisher's time + 60 s.</p>` +
            (rows.length ? `<div class="table-wrap"><table class="tbl tbl--compact"><tr><th class="c">#</th><th class="l">Driver</th><th>Stages</th><th>Total</th><th>Gap</th></tr>
            ${rows.map((r) => `<tr${own(r)}><td class="pos">${r.pos}</td><td class="l">${team(r)}</td><td>${r.stage_times.map((t) => fmt(t)).join(" · ")}${r.dnfs ? ` ${C.chip(r.dnfs + " DNF", "alert")}` : ""}</td><td><b>${fmt3(r.time)}</b></td><td>${r.diff ? "+" + r.diff.toFixed(1) : ""}</td></tr>`).join("")}</table></div>` : `<div class="empty">No stage has finished yet.</div>`);
        } else {
          const c = st.championship;
          body.innerHTML = `<p class="rs__sub">${c.events} rall${c.events === 1 ? "y" : "ies"}. Points 25-18-15-12-10-8-6-4-2-1 for the rally, plus 5-4-3-2-1 on the final (power) stage.</p>
            <h3>Drivers</h3><div class="table-wrap"><table class="tbl tbl--compact"><tr><th class="c">#</th><th class="l">Driver</th><th>Wins</th><th>Pts</th></tr>${c.drivers.map((d, i) => `<tr${own(d)}><td class="pos">${i + 1}</td><td class="l">${team(d)}</td><td>${d.wins}</td><td class="big">${d.points}</td></tr>`).join("") || '<tr><td colspan="4" class="l faint">No points yet</td></tr>'}</table></div>
            <h3>Teams</h3><div class="table-wrap"><table class="tbl tbl--compact"><tr><th class="c">#</th><th class="l">Team</th><th>Pts</th></tr>${c.teams.map((d, i) => `<tr${own(d)}><td class="pos">${i + 1}</td><td class="l"><b>${esc(d.owner)}</b></td><td class="big">${d.points}</td></tr>`).join("") || '<tr><td colspan="3" class="l faint">No points yet</td></tr>'}</table></div>`;
        }
      }
    } catch (e) { body.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
    timer = setTimeout(load, 3000);
  }
  load();
}

// ---------------------------------------------------------------- your bot (modal, the Grand Prix script editor)
async function openBot() {
  if (!S.user) return openLogin(false);
  let my;
  try { my = await api("/api/rally/my"); S.myBot = my; } catch (e) { return C.toastErr(e); }
  let code = my.code;
  if (code == null) { try { code = await api("/rally/api/template"); } catch { code = "def drive(state):\n    return {\"target_speed\": 15}\n"; } }
  const entered = my.code != null;
  const color = latest()?.cars.find((c) => c.owner === S.user)?.color || "#eef1f5";
  const m = C.modal(`<div class="ed" style="${C.teamStyle(color)}">
    <div class="modal__h"><h2>rally/${esc(S.user)}.py</h2><span class="muted ed__status"></span></div>
    <p class="muted ed__note">${entered ? "Your bot is entered. Deploy any time: a new script takes over your car on the next tick." : "Not entered yet: this is the starter bot. Edit it, then Enter rally: your car joins at the next service."} <a href="/rally/docs">API reference</a></p>
    <div class="ed__cars" id="edcars"></div>
    <div class="ed__body"><pre class="ed__gutter" aria-hidden="true"></pre><textarea class="ed__code" spellcheck="false" autocapitalize="off" autocomplete="off" aria-label="Bot script"></textarea></div>
    <pre class="ed__log" aria-label="Your bot's output"></pre>
    <p class="err" hidden></p>
    <div class="modal__actions"><label class="btn btn--ghost">Upload .py<input type="file" accept=".py" hidden></label><button class="btn btn--ghost" data-tpl>Load the starter bot</button>${entered ? '<button class="btn btn--ghost" data-stop>Withdraw</button>' : ""}<button class="btn" data-close>Close</button><button class="btn btn--team" data-deploy>${entered ? "Deploy ⌘S" : "Enter rally"}</button></div></div>`, { wide: true, label: "Rally bot" });
  const ed = $(".ed__code", m.el), gut = $(".ed__gutter", m.el), status = $(".ed__status", m.el), err = $(".err", m.el), logEl = $(".ed__log", m.el);
  const sync = () => { gut.textContent = Array.from({ length: ed.value.split("\n").length }, (_, i) => i + 1).join("\n"); gut.scrollTop = ed.scrollTop; };
  ed.value = code; sync(); ed.focus(); ed.setSelectionRange(0, 0);
  ed.addEventListener("input", sync);
  ed.addEventListener("scroll", () => { gut.scrollTop = ed.scrollTop; });
  const run = async (src = ed.value, name = "your script") => {
    status.textContent = "saving…";
    try {
      await api("/api/rally/bot", { code: src });
      status.textContent = "deployed " + new Date().toLocaleTimeString(); err.hidden = true;
      C.toast(entered ? `Deployed ${name}` : `Entered: your car joins at the next service`);
      $("[data-deploy]", m.el).textContent = "Deploy ⌘S";
    } catch (x) { status.textContent = ""; err.hidden = false; err.textContent = x.message; }
  };
  ed.addEventListener("keydown", (e) => {
    if (e.key === "Tab") { e.preventDefault(); ed.setRangeText("    ", ed.selectionStart, ed.selectionEnd, "end"); sync(); }
    else if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); run(); }
  });
  $("[data-deploy]", m.el).addEventListener("click", () => run());
  $("[data-close]", m.el).addEventListener("click", m.close);
  $("[data-tpl]", m.el).addEventListener("click", async () => { try { ed.value = await api("/rally/api/template"); sync(); } catch (e) { C.toastErr(e); } });
  $("[data-stop]", m.el)?.addEventListener("click", async () => { try { await api("/api/rally/stop", {}); C.toast("Withdrawn from the rally"); m.close(); } catch (e) { C.toastErr(e); } });
  $('input[type="file"]', m.el).addEventListener("change", async (e) => {
    const f = e.target.files[0]; e.target.value = ""; if (!f) return;
    const src = await f.text(); ed.value = src; sync(); run(src, f.name);
  });
  const show = () => {
    const st = S.myBot?.status;
    const cars = st?.cars || [];
    put($("#edcars", m.el), cars.map((c) => `<span><b>${esc(c.name)}</b> ${esc(c.status)}${c.late ? " (late entry)" : ""} · damage ${Math.round(c.damage * 100)}% · tyres ${esc(c.tyre)} → ${esc(c.next_tyre)}${(c.results || []).map((r, i) => ` · SS${i + 1} ${r.status === "finished" ? fmt3(r.time) : esc(r.reason || r.status)}`).join("")}</span>`).join("")
      + (st?.bot ? `<span>${st.bot.running ? "bot process running" : '<span class="err">bot not running</span>'}${Object.keys(st.bot.ms || {}).length ? " · drive() " + Object.values(st.bot.ms)[0] + " ms" : ""}</span>` : ""));
    const lines = st?.bot ? [...(st.bot.fatal ? ["[fatal] " + st.bot.fatal] : []), ...st.bot.log] : [];
    const bad = lines.some((l) => /\[(error|fatal)\]/.test(l));
    logEl.classList.toggle("err", bad);
    const txt = lines.join("\n") || "print() output from your bot shows up here.";
    if (logEl.textContent !== txt) { logEl.textContent = txt; logEl.scrollTop = logEl.scrollHeight; }
  };
  show();
  const iv = setInterval(() => { if (!document.body.contains(m.el)) clearInterval(iv); else show(); }, 1000);
}

// ---------------------------------------------------------------- boot
paintTower(null);
paintAcct();
refreshMe();
if (location.hash === "#bot") openBot();
if (location.hash === "#results") openResults();
const qp = new URLSearchParams(location.search);
if (qp.get("cam")) setCam(qp.get("cam"));
if (qp.get("car")) { S.focus = +qp.get("car"); S.follow = false; }
poll();
pollStandings();
requestAnimationFrame(frame);
