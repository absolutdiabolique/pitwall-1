// "/" : the live broadcast. The 3D view fills the screen; these are the thin overlays on top:
// timing tower, event banner, battle panel, selected-car card, camera picker, start lights / quali sheet,
// and on phones the top-3 strip plus a bottom sheet.
import { S, on, select, unlock, selectedCar, multiCar, phase, serverNow, myCars } from "../store.js";
import { want, api, setView, getData } from "../net.js";
import { setQualityPref, nextPref } from "../quality.js";
import * as C from "./components.js";
import { esc, lap, gap as fmtGap, countdown, kmh, pct, tyreName, carParts, carLabel, hhmm, cap, inkFor, at, until } from "../fmt.js";
import { v3ready } from "../three/boot.js";
import { setMap } from "../map2d.js";
import { openScript, openLogin, openPractice } from "./account.js";
import { teamColor } from "./pages/common.js";
import { act } from "../track.js";
import { attachSound, toggleSound, onSound, soundState, setSoundView } from "../sound/index.js";
import { paintSoundBtn, toggleSoundPanel, closeSoundPanel } from "../sound/panel.js";
import { onGraphics } from "../graphics.js";
import { paintGfxBtn, toggleGfxPanel, closeGfxPanel } from "./gfxpanel.js";

const MOBILE = matchMedia("(max-width: 760px)");
const CAMS = [["auto", "Director"], ["chase", "Chase"], ["tv", "TV"], ["cockpit", "Onboard"], ["heli", "Heli"], ["map", "Map"]];
const ROW_H = 24;

export async function mount(el) {
  const PR = S.feed === "/practice";   // the practice track: lap times, no race
  const RB = S.feed === "/race-b";     // Race B: the teams outside the top 11, alongside the main race
  const release = want();
  const subs = [];
  // On Low quality the page starts on the map and fetches the 3D view (three.js + models, ~2 MB) only when the
  // viewer asks for it (a camera, or the Map/3D button on phones) or the connection recovers to High
  const lazy3d = S.quality === "low";
  let v3 = lazy3d ? null : await v3ready(), no3d = !lazy3d && !v3, gone = false, loading3d = false;
  document.getElementById("stage").hidden = false;
  let cam = "auto", last3d = "auto", userMap = false, topReady = false;   // userMap: the viewer picked the map (vs. a Low start)
  // the server sends only what this view draws (the sound adds just what the engines read: server.py feed_plan)
  const tellFeed = () => setView(cam === "map" ? "map" : "3d", soundState().playing);
  const setCamMode = async (k, byUser = false) => {
    if (byUser) userMap = k === "map";
    if (k !== "map" && !v3 && !no3d) {
      loading3d = true; repaintTop();
      v3 = await v3ready();
      loading3d = false;
      if (gone) return;
      if (v3) setSoundView(v3); else no3d = true;
      if (byUser ? userMap : userMap || S.quality === "low") { repaintTop(); return; }   // changed its mind meanwhile
    }
    if (k !== "map" && !v3) k = "map";
    if (k !== "map") last3d = k;
    if (k !== cam) act("cam", { mode: k });
    cam = k;
    if (k === "map") { v3 && v3.set3d(false); setMap(true); }
    else { setMap(false); if (v3) { v3.set3d(true); v3.setCam(k); } }
    camBar.querySelectorAll("[data-cam]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.cam === k)));
    tellFeed();
    repaintTop();
  };
  const repaintTop = () => { if (topReady) paintMobileTop(); };   // the phone top bar is built further down
  // a Low start put this viewer on the map; once the connection is good enough for High, give it the broadcast back
  const upgrade3d = () => { if (S.quality === "high" && cam === "map" && !userMap && !no3d && !loading3d) setCamMode(last3d); };

  el.innerHTML = `<div class="bc">
    <div class="bc__scrim"></div>
    <div class="bc__tower glass" id="tower"></div>
    <div class="bc__top"><div class="bc__pillslot" id="pill"></div><div class="bc__banner" id="banner"></div><div class="bc__pen glass" id="penclock" role="status" hidden></div></div>
    <div class="bc__center" id="center"></div>
    <div class="bc__battle glass" id="battle" hidden></div>
    <div class="bc__card glass" id="card" hidden></div>
    <div class="bc__cam glass pills" id="cam" role="group" aria-label="Camera"><button class="bc__lock" data-lock hidden></button>${CAMS.map(([k, n]) => `<button data-cam="${k}" aria-pressed="${k === "auto"}">${n}</button>`).join("")}<button class="bc__q" data-q></button><button class="bc__snd" data-snd aria-haspopup="dialog" aria-expanded="false"></button><button class="bc__gfx" data-gfx aria-haspopup="dialog" aria-expanded="false"></button></div>
    <div class="bc__credit">Car: “F1 NOVA”, built for Pitwall by a friend of the grid · press X to see inside</div>
    <div class="bc__mtop glass" id="mtop"></div>
    <a class="bc__odds glass" id="odds" href="/markets" aria-label="Win chances: open the markets"></a>
    <div class="sheet bc__sheet" id="sheet"><button class="sheet__handle" aria-label="Expand or collapse"></button>
      <div class="sheet__tabs" role="tablist"><button data-tab="car" role="tab">Car</button><button data-tab="standings" role="tab">Standings</button><button data-tab="grid" role="tab" hidden>Grid</button><button data-tab="rc" role="tab">Race control</button></div>
      <div class="sheet__body" id="sheetbody"></div></div>
  </div>`;
  const $ = (id) => el.querySelector("#" + id);
  const camBar = $("cam");
  camBar.addEventListener("click", (e) => {
    if (e.target.closest("[data-lock]")) return toggleLock();
    if (e.target.closest("[data-snd]")) { closeGfxPanel(); return toggleSoundPanel(sndBtn, el); }
    if (e.target.closest("[data-gfx]")) { closeSoundPanel(); return toggleGfxPanel(gfxBtn, el); }
    if (e.target.closest("[data-q]")) return cycleQuality();
    const b = e.target.closest("[data-cam]"); if (b) setCamMode(b.dataset.cam, true);
  });
  // stream quality: Auto (measured, js/quality.js) / High / Low. Low = fewer, leaner frames; it doesn't change how the 3D picture is drawn
  const qBtn = camBar.querySelector("[data-q]");
  function cycleQuality() { setQualityPref(nextPref()); act("quality", { pref: S.qualityPref }); }
  const qLabel = () => S.qualityPref === "auto" ? `Auto<span class="muted"> · ${S.quality === "low" ? "Low" : "High"}</span>` : S.qualityPref === "low" ? "Low" : "High";
  function paintQuality(b) {
    if (!b) return;
    const n = S.net || {}, html = qLabel();
    if (b._h !== html) { b.innerHTML = html; b._h = html; }
    b.setAttribute("aria-label", `Stream quality: ${S.qualityPref}${S.qualityPref === "auto" ? ", now " + S.quality : ""}. Change`);
    b.title = `Stream quality: ${S.qualityPref === "auto" ? "Auto (picks Low on a slow or unsteady connection)" : S.qualityPref === "low" ? "Low" : "High"}.`
      + ` Low sends fewer, smaller updates; the picture and the race itself are the same.`
      + (n.kbps ? ` Now ${n.kbps.toFixed(0)} kbit/s, ${(n.delay * 1000).toFixed(0)} ms behind.` : "");
  }
  subs.push(on("quality", () => { paintQuality(qBtn); paintMobileTop(); upgrade3d(); }));
  // sound (js/sound): engines, battery, effects and music while this page is open; the button opens its mixer
  const sndBtn = camBar.querySelector("[data-snd]");
  const detachSound = attachSound(v3);
  subs.push(onSound(tellFeed));   // engines and effects need the scene detail even on the map
  paintSoundBtn(sndBtn);
  // graphics settings (js/graphics.js): resolution, shadows, ambient occlusion, bloom - independent of stream quality
  const gfxBtn = camBar.querySelector("[data-gfx]");
  subs.push(onGraphics(() => { paintGfxBtn(gfxBtn); paintMobileTop(); }));
  paintGfxBtn(gfxBtn);
  // camera lock: picking a car locks onto it (the director varies the shot but never leaves it); one click unlocks,
  // or locks onto whatever car is on screen
  const lockBtn = camBar.querySelector("[data-lock]");
  function toggleLock() {
    if (S.locked != null) unlock();
    else if (S.selected != null) select(S.selected, "user");
    paintLock();
  }
  const shortName = (c) => { const [o, n] = carParts(c); return esc(o) + (multiCar() && n ? " " + esc(n) : ""); };
  function lockHTML(compact) {
    const lk = carById(S.locked), sel = carById(S.selected);
    if (lk) return `${C.icon.lock}<span>${compact ? "" : "Locked on "}<b>${shortName(lk)}</b></span>${compact ? C.icon.close : '<span class="muted">Unlock</span>'}`;
    return sel ? `${C.icon.unlock}<span>Lock on <b>${shortName(sel)}</b></span>` : "";
  }
  function paintLock() {
    const html = lockHTML(false);
    lockBtn.hidden = !html;
    lockBtn.setAttribute("aria-pressed", String(S.locked != null));
    lockBtn.title = S.locked != null ? "The camera stays on this car. Click (or press L) to let the director choose." : "Keep the camera on this car (L)";
    if (lockBtn._h !== html) { lockBtn.innerHTML = html; lockBtn._h = html; }
  }
  subs.push(on("lock", paintLock), on("select", paintLock));
  setCamMode(v3 ? "auto" : "map");
  paintQuality(qBtn);

  // ---------------------------------------------------------------- tower
  const towerEl = $("tower");
  let towerMode = "int", towerPicked = false, collapsed = MOBILE.matches ? false : localStorage.getItem("pw_tower") === "min";
  const rowEls = new Map(), flashes = new Map();
  towerEl.innerHTML = `<div class="tower__head" id="twh"></div><div class="tower__list" id="twl"></div><div id="twt"></div>`;
  const twl = $("twl"), twh = $("twh"), twt = $("twt");
  towerEl.addEventListener("click", (e) => {
    const m = e.target.closest("[data-mode]");
    if (m) { towerMode = m.dataset.mode; towerPicked = true; return paint(); }
    if (e.target.closest("[data-collapse]")) { collapsed = !collapsed; try { localStorage.setItem("pw_tower", collapsed ? "min" : ""); } catch {} return paint(); }
    const r = e.target.closest(".trow[data-id]");
    if (r && r.dataset.id) pick(+r.dataset.id);
  });
  function pick(id) { select(id, "user"); if (v3 && v3.director) v3.director.until = 0; }   // locks the camera on it
  subs.push(on("flash", ({ id, dir }) => flashes.set(id, { dir, at: performance.now() })));

  // ---------------------------------------------------------------- qualifying grid (GRID tower mode, Grid tab)
  // Saved when the grid forms (race/director.py form_grid): /api/results?race=<id> has it as quali (main race)
  // and race_b_quali (Race B). Until it loads, the live quali times stand in.
  let qg = { rid: null, data: null, at: 0 };
  function loadGrid(s) {
    const rid = s && s.race && s.race.race_id, ph = phase(s);
    if (!rid || PR || !["grid", "race", "results"].includes(ph)) return;
    if (qg.rid === rid && (qg.data || Date.now() - qg.at < 15000)) return;
    if (qg.rid !== rid) qg = { rid, data: null, at: 0 };
    qg.at = Date.now();
    getData("/api/results?race=" + rid, `results/${rid}.json`).then(({ data: j }) => { const q = RB ? j.race_b_quali : j.quali; if (q && q.grid && qg.rid === rid) { qg.data = q; paint(); paintSheet(); } }).catch(() => {});
  }
  const hasGrid = (s) => !PR && ["grid", "race", "results"].includes(phase(s)) && (!!qg.data || Object.keys(s.quali || {}).length > 0);
  /** The cars in grid order: [{car (live, may be missing), name, gpos, time}], then cars that weren't on it. */
  function gridRows(s) {
    const byName = new Map(s.cars.map((c) => [c.name, c]));
    const times = (qg.data && qg.data.times) || s.quali || {};
    let grid = qg.data && qg.data.grid ? qg.data.grid.map((g) => g.car)
      : Object.keys(times).sort((a, b) => times[a] - times[b]);
    const out = grid.map((name, i) => ({ car: byName.get(name), name, gpos: i + 1, time: times[name] }));
    const seen = new Set(grid);
    for (const c of s.cars.filter((c) => c.pos != null && !seen.has(c.name)).sort((a, b) => a.pos - b.pos)) out.push({ car: c, name: c.name, gpos: null, time: null });
    return out;
  }
  function gridGap(r, pole, racing) {
    const q = r.time == null ? `<span class="faint">no time</span>` : r.gpos === 1 ? lap(r.time) : "+" + (r.time - pole).toFixed(3);
    const c = r.car, d = racing && c && c.pos != null && r.gpos != null ? r.gpos - c.pos : 0;
    return q + (d ? ` <span class="${d > 0 ? "good" : "bad"}" title="${d > 0 ? "Up" : "Down"} ${Math.abs(d)} since the start">${d > 0 ? "▲" : "▼"}${Math.abs(d)}</span>` : "");
  }
  function gridRowHTML(r, pole, racing, mine) {
    const c = r.car || { id: "", color: teamColor(r.name.split("#")[0]) };
    const [o, n] = carParts(r.name);
    return C.towerRow({ id: c.id, pos: r.gpos ?? "–", color: c.color, owner: o, num: multiCar() ? n : "", gapHTML: gridGap(r, pole, racing),
      cls: [mine.has(c.id) && "own", c.id === S.selected && "sel", (!r.car || out(r.car)) && "out"].filter(Boolean).join(" ") });
  }
  function gridFoot() {
    const dnq = qg.data && qg.data.dnq;
    if (RB || !dnq || !dnq.length) return "";
    return `<div class="tower__foot"><span>Didn't qualify: ${dnq.map((o) => esc(String(o).toUpperCase())).join(", ")} · <a href="/race-b" data-external>racing in Race B</a></span></div>`;
  }

  function gapHTML(c, i, rows, inQ) {
    if (c.retired) return C.chip("OUT", "alert");
    if (inQ) return c.best != null ? lap(c.best) : "";
    if (c.inPit || (c.st && c.st !== "track")) return C.chip("pit");
    if (i === 0) return towerMode === "tyres" ? `${c.age ?? "–"} L` : "Leader";
    if (towerMode === "tyres") return `${c.age ?? "–"} L`;
    if (c.lapsDown >= 1) return fmtGap(0, c.lapsDown);
    return fmtGap(towerMode === "leader" ? c.lead : c.int);
  }
  const out = (c) => c.retired || c.st === "retired";
  function battlePair(rows) {   // a fight for a place: cars within 3 s
    const sel = rows.find((c) => c.id === S.selected);
    if (!sel) return null;
    const i = rows.indexOf(sel);
    const ahead = rows[i - 1], behind = rows[i + 1];
    if (ahead && sel.int != null && sel.int < 3.0 && !sel.lapsDown && !out(sel) && !out(ahead)) return [sel, ahead];
    if (behind && behind.int != null && behind.int < 3.0 && !behind.lapsDown && !out(behind) && !out(sel)) return [behind, sel];
    return null;
  }

  function paint() {
    const s = S.latest;
    if (!s) { towerEl.hidden = true; return; }
    const ph = phase(s), inQ = ph === "quali" || PR;
    loadGrid(s);
    const gridOk = hasGrid(s);
    if (towerMode === "grid" && !gridOk) towerMode = "int";
    const mode = gridOk && (towerMode === "grid" || (ph === "grid" && !towerPicked)) ? "grid" : towerMode;   // on the grid: the grid
    const rows = s.cars.filter((c) => c.pos != null).sort((a, b) => a.pos - b.pos);
    if (inQ) rows.sort((a, b) => (a.best ?? 1e9) - (b.best ?? 1e9));
    const pair = battlePair(rows);
    const mine = new Set(myCars().map((c) => c.id));
    const fastest = Math.min(...rows.map((c) => c.best ?? 1e9));
    towerEl.hidden = false;
    towerEl.classList.toggle("tower--collapsed", collapsed);
    towerEl.classList.add("tower");
    const sc = s.sc && s.sc.on;
    twh.className = "tower__head" + (sc && collapsed ? " tower__head--sc" : "");
    const head = collapsed
      ? (sc ? `<span>SC</span>` : `<span class="label">${PR ? "PRACTICE" : inQ ? "QUALI" : "LAP " + (s.race?.lap ?? rows[0]?.laps ?? "")}</span>`) + `<button class="btn--icon btn" data-collapse aria-label="Expand timing tower">${C.icon.chevronR}</button>`
      : PR ? `<span class="label">BEST LAPS</span><button class="btn btn--icon" data-collapse aria-label="Collapse timing tower">${C.icon.chevronL}</button>` : `<div class="seg" role="group" aria-label="Tower shows">${[["int", "INT"], ["leader", "LEADER"], ["tyres", "TYRES"], ...(gridOk ? [["grid", "GRID", "Qualifying: the starting grid and lap times"]] : [])].map(([k, n, t]) => `<button data-mode="${k}" class="${mode === k ? "on" : ""}"${t ? ` title="${t}"` : ""}>${n}</button>`).join("")}</div><button class="btn btn--icon" data-collapse aria-label="Collapse timing tower">${C.icon.chevronL}</button>`;
    if (twh._h !== head) { twh.innerHTML = head; twh._h = head; }
    if (mode === "grid" && !collapsed && !MOBILE.matches) return paintGridTower(s, mine);
    let list = rows;
    if (MOBILE.matches) list = rows.filter((c, i) => i < 3 || mine.has(c.id) || c.id === S.selected);
    twl.style.height = list.length * ROW_H + "px";
    const seen = new Set(), now = performance.now();
    list.forEach((c, i) => {
      seen.add(c.id);
      const [o, n] = carParts(c);
      const f = flashes.get(c.id), fl = f && now - f.at < 1600 ? f.dir : "";
      const cls = [mine.has(c.id) && "own", c.id === S.selected && "sel", pair && pair.some((p) => p.id === c.id) && "battle", (c.lapsDown >= 1 || c.retired) && "out", c.best === fastest && fastest < 1e9 && inQ && "fastest", fl].filter(Boolean).join(" ");
      const html = C.towerRow({ id: c.id, pos: inQ ? i + 1 : c.pos, color: c.color, owner: o, num: multiCar() ? n : "", gapHTML: gapHTML(c, i, rows, inQ),
        pen: inQ ? 0 : c.pen, tyre: c.tyre, soc: c.bat, deploying: c.deploying || (c.ers > 100), drs: c.drsOpen || c.drs > 40 ? "on" : c.drs_available ? "avail" : "", cls });
      let r = rowEls.get(c.id);
      if (!r) { r = document.createElement("div"); r.style.transform = `translateY(${i * ROW_H}px)`; twl.append(r); rowEls.set(c.id, r); }
      if (r._h !== html) { r.innerHTML = html; r._h = html; }
      const ty = `translateY(${i * ROW_H}px)`;
      if (r.style.transform !== ty) {
        const was = r._i ?? i;
        r.style.transform = ty;
        r._moveUntil = now + 450; r._up = i < was;
      }
      r._i = i;
      r.className = "tower__slot" + (r._moveUntil > now ? " is-moving" + (r._up ? " is-up" : "") : "");
    });
    for (const [id, r] of rowEls) if (!seen.has(id)) { r.remove(); rowEls.delete(id); }
    // team points (v1 style, live): only when players run several cars
    let foot = "";
    if (!collapsed && !MOBILE.matches && multiCar() && rows.length) {
      foot = `<div class="tower__foot"><span>${esc(s.race?.type ? cap(s.race.type) : "Classic")} · ${rows.length} cars</span><span>${s.weather && s.weather.wetness > 0.05 ? "wet " + pct(s.weather.wetness) + "%" : ""}</span></div>`;
    }
    if (twt._h !== foot) { twt.innerHTML = foot; twt._h = foot; }
    paintBattle(pair);
  }

  function paintGridTower(s, mine) {
    const g = gridRows(s), pole = g[0] && g[0].time, racing = phase(s) === "race" || phase(s) === "results";
    twl.style.height = g.length * ROW_H + "px";
    const seen = new Set(), now = performance.now();
    g.forEach((r, i) => {
      const key = r.car ? r.car.id : "g:" + r.name;
      seen.add(key);
      const html = gridRowHTML(r, pole, racing, mine);
      let el2 = rowEls.get(key);
      if (!el2) { el2 = document.createElement("div"); el2.style.transform = `translateY(${i * ROW_H}px)`; twl.append(el2); rowEls.set(key, el2); }
      if (el2._h !== html) { el2.innerHTML = html; el2._h = html; }
      const ty = `translateY(${i * ROW_H}px)`;
      if (el2.style.transform !== ty) { const was = el2._i ?? i; el2.style.transform = ty; el2._moveUntil = now + 450; el2._up = i < was; }
      el2._i = i;
      el2.className = "tower__slot" + (el2._moveUntil > now ? " is-moving" + (el2._up ? " is-up" : "") : "");
    });
    for (const [id, r] of rowEls) if (!seen.has(id)) { r.remove(); rowEls.delete(id); }
    const foot = gridFoot() || `<div class="tower__foot"><span>Grid from qualifying${racing ? " · ▲▼ places since the start" : ""}</span></div>`;
    if (twt._h !== foot) { twt.innerHTML = foot; twt._h = foot; }
    paintBattle(null);
  }

  // ---------------------------------------------------------------- battle panel
  const battleEl = $("battle");
  let battleSince = new Map();
  function paintBattle(pair) {
    if (!pair || PR || MOBILE.matches || phase() !== "race") { battleEl.hidden = true; return; }
    const [chaser, held] = pair;
    const key = chaser.id + ">" + held.id;
    if (!battleSince.has(key)) battleSince = new Map([[key, { at: performance.now(), g0: chaser.int }]]);
    const b = battleSince.get(key), secs = (performance.now() - b.at) / 1000;
    const trend = secs > 8 && b.g0 != null && chaser.int != null ? b.g0 - chaser.int : 0;
    const side = (c, right) => {
      const [o, n] = carParts(c);
      const name = `${esc(o)} ${multiCar() ? esc(n) : ""}`;
      const meta = [C.tyre(c.tyre), c.age != null ? `<span>${c.age} laps</span>` : "", c.bat != null ? `<span class="meter" style="width:84px"><i style="width:${pct(c.bat)}%"></i></span><span>${pct(c.bat)}%</span>` : C.chip("v1"), c.drsOpen || c.drs > 40 ? C.chip("drs") : ""];
      return `<div class="bt__side${right ? " r" : ""}" style="${C.teamStyle(c.color)}"><div class="bt__who">${right ? `<span class="bt__p">P${c.pos}</span>${name}${C.tick(c.color, true)}` : `${C.tick(c.color, true)}${name}<span class="bt__p">P${c.pos}</span>`}</div><div class="bt__meta">${(right ? meta.slice().reverse() : meta).join("")}</div></div>`;
    };
    battleEl.hidden = false;
    battleEl.innerHTML = `<div class="bt__h"><span class="label">Battle for P${held.pos}</span><span class="label faint">${secs > 60 ? Math.round(secs / 60) + " min" : Math.round(secs) + " s"}</span></div>
      <div class="bt__row">${side(chaser, false)}<div class="bt__gap"><b>${chaser.int != null ? chaser.int.toFixed(2) : "–"}</b><span class="${trend > 0.02 ? "good" : trend < -0.02 ? "bad" : "faint"}">${trend > 0.02 ? "closing" : trend < -0.02 ? "dropping back" : "holding"}</span></div>${side(held, true)}</div>`;
  }

  // ---------------------------------------------------------------- selected-car card
  const cardEl = $("card");
  const trace = { id: null, lap: null, pts: [], prev: [] };
  function paintCard(force = false) {
    const c = selectedCar();
    if (!c || (MOBILE.matches && !force)) { cardEl.hidden = true; return; }
    if (MOBILE.matches) cardEl.hidden = true;
    if (!MOBILE.matches) cardEl.hidden = false;
    const [o, n] = carParts(c);
    const L = S.track ? S.track.length : 4734;
    // speed trace for this lap (vs the last one), sampled by lap distance
    if (trace.id !== c.id) { trace.id = c.id; trace.pts = []; trace.prev = []; trace.lap = c.laps; }
    if (c.laps !== trace.lap) { trace.prev = trace.pts; trace.pts = []; trace.lap = c.laps; }
    if (c.s != null) trace.pts.push([c.s / L, c.v || 0]);
    if (trace.pts.length > 900) trace.pts.splice(0, 300);
    const path = (pts) => pts.length > 1 ? "M" + pts.map(([u, v]) => (u * 300).toFixed(1) + " " + (56 - Math.min(1, v / 95) * 50).toFixed(1)).join(" L") : "";
    const top = Math.max(0, ...trace.pts.map((p) => p[1]));
    const ahead = PR ? "" : c.pos > 1 && c.int != null ? `${fmtGap(c.int)} to P${c.pos - 1}` : c.pos === 1 ? "Leading" : "";
    const ers = c.ers != null && c.bat != null ? `${c.ers > 5 ? "DEPLOY" : c.ers < -5 ? "HARVEST" : "HOLD"}` : "";
    const setup = c.setup && typeof c.setup === "object" ? c.setup : null;
    const SU = [["downforce", "DF"], ["drag", "DRAG"], ["battery", "BATT"], ["tyres", "TYRE"], ["weight", "WGT"]];
    const mine = S.auth.user && c.owner === S.auth.user;
    cardEl.style.cssText = C.teamStyle(c.color);
    cardEl.innerHTML = `<div class="cc__h"><div class="cc__p">${c.pos ?? "–"}</div>${C.tick(c.color, true)}<div class="cc__nm">${esc(o)} ${multiCar() ? esc(n) : ""}<small>${esc(c.owner)} · API v${c.api || 1}</small></div><span class="muted cc__gap">${ahead}</span><button class="btn btn--icon btn--sm cc__lock" data-lock aria-pressed="${S.locked === c.id}" title="${S.locked === c.id ? "Camera locked on this car: click to unlock (L)" : "Lock the camera on this car (L)"}" aria-label="${S.locked === c.id ? "Unlock camera" : "Lock camera on this car"}">${S.locked === c.id ? C.icon.lock : C.icon.unlock}</button></div>
      <div class="cc__bd">
        <div class="cc__spd"><div><div class="cc__v">${kmh(c.v)}</div><div class="label">KM/H</div></div>
          <div class="cc__gear">${kmh(c.v) < 5 ? "N" : Math.min(8, 1 + Math.floor(kmh(c.v) / 44))}</div>
          <div class="cc__laps"><span class="muted">Last <b>${lap(c.last)}</b></span><span class="muted">Best <b class="good">${lap(c.best)}</b></span></div>
          <div class="pedals" aria-label="Throttle and brake"><span><i style="height:${pct(c.thr)}%"></i></span><span><i style="height:${pct(c.brk)}%"></i></span></div></div>
        ${c.bat != null ? `<div class="kv"><span class="kv__k">BATTERY</span><span class="meter meter--team"><i style="width:${pct(c.bat)}%"></i></span><span class="kv__v">${pct(c.bat)}% ${ers ? C.chip(ers, "ghost") : ""}</span></div>
          <div class="kv"><span class="kv__k">ERS</span><span class="meter"><i style="width:${pct(Math.abs(c.ers || 0) / 150)}%;background:var(--text-2)"></i></span><span class="kv__v">${Math.round(c.ers || 0)} kW</span></div>`
          : `<div class="kv"><span class="kv__k">BATTERY</span><span class="meter"></span><span class="kv__v">${C.chip("v1")} no ERS</span></div>`}
        <div class="kv"><span class="kv__k">TYRE</span><span class="meter"><i style="width:${pct(c.wear)}%;background:var(--tc)" class="tyre--${(c.tyre || "m")[0].toUpperCase()}"></i></span><span class="kv__v">${tyreName(c.tyre)} · ${pct(c.wear)}% worn${c.age != null ? ` · ${c.age} L` : ""}</span></div>
        ${penRow(c)}
        ${c.dmg > 0.02 ? `<div class="kv"><span class="kv__k">DAMAGE</span><span class="meter"><i style="width:${pct(c.dmg)}%;background:var(--alert)"></i></span><span class="kv__v">${pct(c.dmg)}%</span></div>` : ""}
        ${setup ? `<div class="cc__su" aria-label="Setup">${SU.map(([k, l]) => `<div><span class="label">${l} ${setup[k] ?? 0}</span>${C.pips(setup[k] ?? 0)}</div>`).join("")}</div>` : ""}
        <div class="cc__tel"><div class="cc__telh"><span>Speed · this lap vs last</span><span>${kmh(top)} km/h top</span></div>
          <svg viewBox="0 0 300 58" preserveAspectRatio="none" role="img" aria-label="Speed trace for the current lap">
            <line x1="0" y1="14" x2="300" y2="14" class="grid"/><line x1="0" y1="34" x2="300" y2="34" class="grid"/>
            <path d="${path(trace.prev)}" class="prev"/><path d="${path(trace.pts)}" class="cur"/></svg></div>
        ${mine ? `<div class="cc__act"><button class="btn btn--sm" data-act="script">My script</button><span class="muted">${c.err ? '<span class="err">bot error</span>' : c.alive === false ? "bot not running" : c.alive === null ? "bot parked for the break" : c.ms != null ? `drive() ${(+c.ms).toFixed(2)} ms` : ""}</span></div>` : ""}
      </div>`;
  }
  cardEl.addEventListener("click", (e) => { if (e.target.closest('[data-act="script"]')) PR ? openPractice() : openScript(); });
  // the card is redrawn several times a second, so a click can land on a replaced button: act on the press
  cardEl.addEventListener("pointerdown", (e) => { if (e.button === 0 && e.target.closest("[data-lock]")) { e.preventDefault(); toggleLock(); paintCard(); } });

  // ---------------------------------------------------------------- time penalties: served in the pit box
  // A car that owes time penalties is held stationary in its box at its next stop, before the crew touches it. When
  // the camera follows that car, the stop clock says so: otherwise a 15 s stop just looks like a botched one.
  const penEl = $("penclock");
  const serve = new Map();   // car id -> { total, doneAt } for the stop in progress
  const racing = () => !PR && phase() === "race";
  function serveInfo(c) {
    let sv = serve.get(c.id);
    const left = c.psv > 0 ? c.psv : 0;
    if (left > 0) {
      if (!sv || sv.doneAt) serve.set(c.id, sv = { total: left, doneAt: 0 });
      sv.total = Math.max(sv.total, left);
    } else if (sv && !sv.doneAt) sv.doneAt = performance.now();
    if (sv && sv.doneAt && (c.st !== "boxed" || performance.now() - sv.doneAt > 4000)) { serve.delete(c.id); sv = null; }
    return { left, total: sv ? sv.total : 0, justDone: !!(sv && sv.doneAt) };
  }
  const secs = (x) => (Math.round(x * 10) / 10).toFixed(x >= 10 ? 0 : 1);
  function penRow(c) {
    if (!racing()) return "";
    const p = serveInfo(c);
    if (p.left > 0) return `<div class="kv kv--pen"><span class="kv__k">PENALTY</span><span class="meter"><i style="width:${(100 * p.left / Math.max(p.total, 0.1)).toFixed(1)}%;background:var(--alert)"></i></span><span class="kv__v"><b>Serving</b> · ${secs(p.left)} s left</span></div>`;
    if (c.pen > 0.05) return `<div class="kv kv--pen"><span class="kv__k">PENALTY</span><span class="muted">next stop</span><span class="kv__v">${C.chip("+" + Math.round(c.pen) + " s", "live")} to serve</span></div>`;
    return "";
  }
  function paintPen() {
    const c = selectedCar();
    let html = "";
    if (c && racing() && (c.st === "boxed" || c.st === "pit_in")) {
      const p = serveInfo(c), [o, n] = carParts(c), who = `${C.tick(c.color, true)}<span>${esc(o)}${multiCar() && n ? " " + esc(n) : ""}</span>`;
      if (p.left > 0)
        html = `<div class="pc__h">${C.chip("PENALTY", "live")}${who}</div>
          <div class="pc__row"><b class="pc__t">${secs(p.left)}</b><span>Serving a <b>${Math.round(p.total)} s</b> time penalty.<br><span class="muted">Held in the box: the crew can't touch the car until it's done.</span></span></div>
          <div class="pc__bar"><i style="width:${(100 * p.left / Math.max(p.total, 0.1)).toFixed(1)}%"></i></div>`;
      else if (p.justDone && c.st === "boxed")
        html = `<div class="pc__h">${C.chip("SERVED", "good")}${who}</div><div class="pc__row"><span>${Math.round(p.total)} s penalty served. Crew at work.</span></div>`;
      else if (c.st === "pit_in" && c.pen > 0.05)
        html = `<div class="pc__h">${C.chip("PENALTY", "live")}${who}</div><div class="pc__row"><span>Pitting with a <b>${Math.round(c.pen)} s</b> penalty to serve: a long stop is coming.</span></div>`;
    } else if (c) serveInfo(c);
    penEl.hidden = !html;
    penEl.classList.toggle("bc__pen--on", !!html);
    if (html && penEl._h !== html) { penEl.innerHTML = html; penEl._h = html; }
  }

  // ---------------------------------------------------------------- banners
  const banners = new C.BannerStack($("banner"));
  const carById = (id) => S.latest && S.latest.cars.find((c) => c.id === id);
  const byName = (n) => S.latest && S.latest.cars.find((c) => c.name === n);
  const ready = performance.now() + 2500;   // skip the backlog that arrives on connect
  subs.push(on("events", (evs) => {
    if (performance.now() < ready) return;
    for (const e of evs) {
      const b = bannerFor(e);
      if (b) banners.push(b);
      pushRC(e);
    }
  }));
  function bannerFor(e) {
    const k = e.kind || "", t = e.text || "", car = e.car != null ? carById(e.car) : null;
    const color = car ? car.color : null;
    if (k === "sc" || /SAFETY CAR/i.test(t)) return { kind: /IN THIS LAP|ending|in this lap/i.test(t) ? "sc_end" : "sc", text: t.replace(/^SAFETY CAR:?\s*/i, ""), prio: 5 };
    if (k === "rain" || k === "weather") return { kind: "rain", text: t.replace(/^RAIN:?\s*/i, ""), prio: 3 };
    if (k === "fastest" || /fastest lap/i.test(t)) return { kind: "fastest", text: t.replace(/^FASTEST LAP:?\s*/i, ""), prio: 3 };
    if (k === "pit" && /stop|stationary/i.test(t)) return { kind: "pit", text: t.replace(/^PIT( STOP)?:?\s*/i, ""), prio: 2 };
    if (k === "overtake" || k === "pass") return { kind: "pass", text: t.replace(/^OVERTAKE:?\s*/i, ""), color, prio: 3 };
    if (k === "deploy" || k === "attack") return { kind: "deploy", text: t, color, prio: 3 };
    if (k === "crash" || k === "contact") return { kind: "contact", text: t, prio: 4 };
    if (k === "retired" || k === "dnf") return { kind: "retired", text: t, prio: 4 };
    if (k === "penalty") return { kind: "penalty", text: t.replace(/^PENALTY:?\s*/i, ""), prio: 3 };
    if (k === "start") return { kind: "start", text: t, prio: 5 };
    if (k === "flag" || /CHEQUERED/i.test(t)) return { kind: "flag", text: t.replace(/^CHEQUERED FLAG:?\s*/i, "").replace(/\s*\(laps already started still count\)/i, " · last laps count"), prio: 5 };
    if (k === "results") return { kind: "results", text: t.replace(/^RESULTS\s+[\d-]+:\s*/i, ""), prio: 4 };
    if (k === "quali" && /QUALI(FYING)? \d|QUALIFYING/.test(t)) return { kind: "quali", text: t, prio: 2 };
    if (k === "track") return { kind: "track", text: t.replace(/^NEXT RACE\s+[\d-]+:\s*/i, ""), prio: 2 };
    return null;
  }
  subs.push(on("director", (d) => {   // the 3D director's own calls: overtakes, moments, battles
    if (!["pass", "slide", "off", "contact", "stop"].includes(d.kind)) return;
    const c = carById(d.id);
    const text = d.text.replace(/^(OVERTAKE|CONTACT) · /, "");
    banners.push({ kind: d.kind === "stop" ? "pit" : d.kind, text, color: c ? c.color : null, prio: d.kind === "contact" ? 4 : 2, hold: 4000 });
  }));

  // race control log (mobile sheet tab)
  const rc = [];
  function pushRC(e) { rc.unshift(e); if (rc.length > 60) rc.length = 60; if (sheetTab === "rc") paintSheet(); }

  // ---------------------------------------------------------------- center: lights, countdowns, quali sheet, break card
  const center = $("center"), pillEl = $("pill");
  function paintCenter() {
    const s = S.latest, ph = phase(s), now = serverNow();
    let html = "", pill = "";
    if (!s) html = S.conn === "offline" ? `<div class="bc__panel glass"><span class="label">${PR ? "Practice server" : RB ? "Race B server" : "Race server"}</span><b>Offline right now</b><span class="muted">Trying again in a few seconds.</span></div>` : "";
    else if (PR) {
      const mine = myCars().length > 0;
      const btn = S.auth.user ? `<button class="btn btn--sm btn--primary" data-act="practice">${mine ? "My practice script" : "Run my bot here"}</button>` : `<button class="btn btn--sm btn--primary" data-act="login">Enter a bot</button>`;
      pill = `<div class="bc__pill glass"><span class="chip">PRACTICE</span><b>${esc(s.track_name || "Classic")}</b><span class="muted hide-sm">${s.cars.length} car${s.cars.length === 1 ? "" : "s"} · runs all day · not scored</span>${btn}</div>`;
      if (!s.cars.length) html = `<div class="bc__panel glass bc__next"><span class="label">Practice · ${esc(s.track_name || "Classic")}</span><b>Nobody is practising right now</b><span class="muted">Put your bot on the practice track any time, even during a race. Nothing here counts, and your race script isn't touched.</span><div class="row">${btn}<a class="btn btn--sm" href="/">Watch the race</a></div></div>`;
    }
    else if (RB && (ph === "break" || ph === "overnight" || ph === "results")) {
      const res = s.race && s.race.results;
      const win = res && res.rows && res.rows[0];
      html = `<div class="bc__panel glass bc__next">
        ${win ? `<span class="label">Last Race B · ${esc(res.name || cap(res.type || ""))}</span><b class="bc__win">${C.tick(byName(win.car)?.color, true)}${esc(carLabel(win.car))} won</b>` : `<span class="label">Race B</span><b>Nothing on track right now</b>`}
        <span class="muted">Teams that miss the top 11 in qualifying race here instead of sitting out: same track, same weather, lights out on the same second as the main race. The next one starts when the next main-race grid forms.</span>
        <div class="row"><a class="btn btn--primary btn--sm" href="/">Watch the main race</a><a class="btn btn--sm" href="/standings?view=race-b">Race B standings</a></div></div>`;
    }
    else if (ph === "grid" || (ph === "race" && S.race.at && S.race.at - now > -2 && S.race.at - now < 3600)) {
      const left = (s.race && s.race.lights_out_at) || S.race.at ? S.race.at - now : 0;
      const lit = left > 0 && left <= 5 ? Math.min(5, 6 - Math.ceil(left)) : 0;
      if (left > -2) html = `<div class="bc__panel glass bc__lights">${C.lights(lit, true)}<div class="countdown">${left > 0 ? countdown(left) : "GO"}<small>${left > 0 ? "to lights out" : ""}</small></div></div>`;
    } else if (ph === "quali") {
      const end = s.race && s.race.quali_ends_at;
      pill = end ? `<div class="bc__pill glass"><span class="chip chip--live">QUALIFYING</span><b>${end - now > 0 ? countdown(end - now) : "Last laps"}</b><span class="muted hide-sm">${end - now > 0 ? "left" : ""} · each team's #1 car sets the grid</span></div>` : "";
    } else if (ph === "break" || ph === "overnight" || ph === "results") {
      const nx = s.race && s.race.next;
      const res = s.race && s.race.results;
      const win = res && res.rows && res.rows[0];
      html = `<div class="bc__panel glass bc__next">
        ${win ? `<span class="label">Last race · ${esc(cap(res.type || ""))}</span><b class="bc__win">${C.tick(byName(win.car)?.color, true)}${esc(carLabel(win.car))} won</b>` : ""}
        ${nx ? `<span class="label">Next race · ${nx.name ? esc(nx.name) + " · " + (nx.length_km ? nx.length_km + " km · " : "") : ""}${esc(cap(nx.type))}</span><div class="countdown">${countdown(nx.quali_at - now)}<small>until qualifying</small></div><span class="muted">Qualifying at ${at(nx.quali_at, true)} · uploads and setup are open</span>` : `<span class="label">That's it for today</span><span class="muted">Racing resumes tomorrow morning.</span>`}
        <div class="row"><a class="btn btn--primary btn--sm" href="/schedule">Today's schedule</a>${S.auth.user ? `<button class="btn btn--sm" data-act="script">My script</button>` : `<button class="btn btn--sm" data-act="login">Enter a bot</button>`}</div></div>`;
    }
    const rb = s && s.race_b;
    if (!PR && !RB && !pill && rb && (rb.phase === "grid" || rb.phase === "race") && (rb.lineup || []).length)
      pill = `<a class="bc__pill bc__pill--link glass" href="/race-b" data-external><span class="chip chip--live">RACE B</span><b>${rb.phase === "race" && rb.lap ? "Lap " + rb.lap + "<span class=\"muted\">/" + (rb.laps_total || 50) + "</span>" : "Grid"}</b>${rb.leader ? `<span class="hide-sm">${esc(rb.leader.split("#")[0])} <span class="muted">leads</span></span>` : ""}<span class="muted">Watch ›</span></a>`;
    if (RB && s && (ph === "grid" || ph === "race") && !pill)
      pill = `<a class="bc__pill bc__pill--link glass" href="/" data-external><span class="chip">RACE B</span><b>${s.race && s.race.track ? esc(s.race.track) : ""}</b><span class="muted hide-sm">teams outside the top 11</span><span class="muted">Main race ›</span></a>`;
    if (center._h !== html) { center.innerHTML = html; center._h = html; }
    if (pillEl._h !== pill) { pillEl.innerHTML = pill; pillEl._h = pill; }
  }
  const onAct = (e) => { const a = e.target.closest("[data-act]"); if (!a) return; a.dataset.act === "practice" ? openPractice() : a.dataset.act === "script" ? openScript() : openLogin(true); };
  center.addEventListener("click", onAct);
  pillEl.addEventListener("click", onAct);

  // ---------------------------------------------------------------- mobile: top strip + sheet
  const sheet = $("sheet"), sheetBody = $("sheetbody");
  let sheetTab = "standings", sheetOpen = false;
  sheet.addEventListener("click", (e) => {
    const t = e.target.closest("[data-tab]");
    if (t) { sheetTab = t.dataset.tab; sheetOpen = true; paintSheet(); }
    if (e.target.closest(".sheet__handle")) { sheetOpen = !sheetOpen; paintSheet(); }
    const r = e.target.closest(".trow[data-id]");
    if (r && r.dataset.id) { pick(+r.dataset.id); sheetTab = "car"; paintSheet(); }
  });
  sheet.addEventListener("pointerdown", (e) => { if (e.button === 0 && e.target.closest("[data-lock]")) { e.preventDefault(); toggleLock(); paintSheet(); } });
  function paintSheet() {
    sheet.classList.toggle("is-open", sheetOpen);
    sheet.querySelectorAll("[data-tab]").forEach((b) => { b.classList.toggle("on", b.dataset.tab === sheetTab); b.setAttribute("aria-selected", String(b.dataset.tab === sheetTab)); });
    const s = S.latest;
    if (!s) { sheetBody.innerHTML = ""; return; }
    const gridOk = hasGrid(s), gt = sheet.querySelector('[data-tab="grid"]');
    if (gt.hidden === gridOk) gt.hidden = !gridOk;
    if (sheetTab === "grid" && !gridOk) sheetTab = "standings";
    let html = "";
    if (sheetTab === "grid") {
      const mine = new Set(myCars().map((c) => c.id)), g = gridRows(s), racing = phase(s) === "race" || phase(s) === "results";
      html = g.map((r) => gridRowHTML(r, g[0] && g[0].time, racing, mine)).join("") + gridFoot();
    } else if (sheetTab === "standings") {
      const mine = new Set(myCars().map((c) => c.id));
      html = s.cars.filter((c) => c.pos != null).sort((a, b) => PR ? (a.best ?? 1e9) - (b.best ?? 1e9) : a.pos - b.pos).map((c, i, rows) => {
        const [o, n] = carParts(c);
        return C.towerRow({ id: c.id, pos: c.pos, color: c.color, owner: o, num: multiCar() ? n : "", gapHTML: gapHTML(c, i, rows, phase() === "quali" || PR), pen: phase() === "quali" || PR ? 0 : c.pen, tyre: c.tyre, soc: c.bat, drs: c.drsOpen || c.drs > 40 ? "on" : "", cls: [mine.has(c.id) && "own", c.id === S.selected && "sel"].filter(Boolean).join(" ") });
      }).join("");
    } else if (sheetTab === "car") {
      paintCard(true);
      html = `<div class="bc__mcard">${cardEl.innerHTML}</div>`;
    } else {
      html = rc.length ? `<ul class="rclog">${rc.map((e) => `<li class="k-${esc(e.kind)}">${esc(e.text)}</li>`).join("")}</ul>` : `<div class="empty">Race control messages show up here.</div>`;
    }
    if (sheetBody._h !== html) { sheetBody.innerHTML = html; sheetBody._h = html; }
  }
  const mtop = $("mtop");
  topReady = true;
  mtop.addEventListener("click", (e) => {
    if (e.target.closest("[data-lock]")) { toggleLock(); paintMobileTop(); }
    if (e.target.closest("[data-q]")) cycleQuality();
    if (e.target.closest("[data-view]") && !loading3d) setCamMode(cam === "map" ? last3d : "map", true);
    const sb = e.target.closest("[data-snd]"); if (sb) { closeGfxPanel(); toggleSoundPanel(sb, el); }
    const gb = e.target.closest("[data-gfx]"); if (gb) { closeSoundPanel(); toggleGfxPanel(gb, el); }
  });
  function paintMobileTop() {
    const s = S.latest;
    if (!s || !MOBILE.matches) { mtop.innerHTML = ""; return; }
    const lapTxt = PR ? "Practice" : RB && !(s.race && s.race.lap) ? "Race B" : s.race && s.race.lap ? `L${s.race.lap}<span class="muted">/${s.race.laps_total || 50}</span>` : esc(cap(phase(s)));
    const lk = S.locked != null ? `<button class="bc__mlock" data-lock aria-label="Unlock the camera">${lockHTML(true)}</button>` : "";
    const snd = `<button class="bc__msnd" data-snd aria-haspopup="dialog"></button>`;   // painted in place: re-rendering it mid-tap would eat the tap
    const gfx = `<button class="bc__msnd" data-gfx aria-haspopup="dialog"></button>`;
    const q = `<button class="bc__mq" data-q></button>`;
    // phones have no camera bar: this flips between the 2D map (the lightest feed) and the 3D broadcast
    const vw = no3d ? "" : `<button class="bc__mq" data-view aria-label="${cam === "map" ? "Show the 3D broadcast" : "Show the 2D map"}">${loading3d ? "3D…" : cam === "map" ? "3D" : "Map"}</button>`;
    const html = `<span>${lapTxt}</span><span class="flag${s.sc && s.sc.on ? " flag--sc" : ""}"></span><span class="muted">${s.weather && s.weather.rain > 0.1 ? "Rain" : "Dry"}</span>${lk}${vw}${q}${snd}${gfx}`;
    if (mtop._h !== html) { mtop.innerHTML = html; mtop._h = html; }
    paintSoundBtn(mtop.querySelector("[data-snd]"));
    paintQuality(mtop.querySelector("[data-q]"));
    paintGfxBtn(mtop.querySelector("[data-gfx]"));
  }

  // ---------------------------------------------------------------- win chance: the market's price (set by the traders)
  const oddsEl = $("odds");
  let mkts = [], tOdds = 0, lastPh = null;
  const loadMk = () => api("/api/markets").then((r) => { mkts = r.markets || []; }).catch(() => {});
  loadMk();
  const mkIv = setInterval(() => { if (!document.hidden && mkts.some((m) => m.status === "open")) loadMk(); }, 5000);
  const slowIv = setInterval(() => { if (!document.hidden) loadMk(); }, 60000);
  function paintOdds() {
    const s = S.latest, ph = phase(s), now = performance.now();
    if (now - tOdds < 900) return; tOdds = now;
    if (s && ph !== lastPh) { if (lastPh) setTimeout(loadMk, 4000); lastPh = ph; }   // markets open / close with the session
    const open = mkts.filter((m) => m.status === "open");
    const m = (ph === "quali" && open.find((x) => x.kind === "pole")) || open.find((x) => x.kind === "race");   // pole during quali
    let html = "";
    if (m && s) {
      const p = Object.fromEntries(m.outcomes.filter((o) => !o.out).map((o) => [o.car, o.p]));
      const color = Object.fromEntries(m.outcomes.map((o) => [o.car, o.color]));
      const top = Object.entries(p).sort((a, b) => b[1] - a[1]).slice(0, 3);
      if (top.length) html = `<div class="od__h"><span class="label">${m.kind === "pole" ? "Pole chance" : "Win chance"}</span><span class="chip chip--live">LIVE</span></div>`
        + top.map(([car, v]) => { const [o, n] = carParts(car); const pc = v > 0 && v < 0.005 ? "<1" : Math.round(v * 100);
          return `<div style="${C.teamStyle(color[car])}"><div class="od__r"><i class="tick"></i><span>${esc(o)}${multiCar() && n ? ` <span class="muted">${esc(n)}</span>` : ""}</span><b>${pc}%</b></div><div class="od__bar"><i style="width:${(v * 100).toFixed(1)}%"></i></div></div>`; }).join("")
        + `<div class="od__f">Trade it on Markets →</div>`;
    }
    if (oddsEl._h !== html) { oddsEl.innerHTML = html; oddsEl._h = html; }
  }

  // ---------------------------------------------------------------- tick
  let t1 = 0;
  const tick = () => {
    const now = performance.now();
    if (now - t1 < 120) return; t1 = now;
    paint(); paintCenter(); paintMobileTop(); paintOdds(); paintLock(); paintQuality(qBtn); paintPen();
    if (MOBILE.matches) { if (sheetTab !== "rc") paintSheet(); } else paintCard();
  };
  subs.push(on("snap", tick));
  subs.push(on("select", () => { t1 = 0; tick(); }));
  subs.push(on("conn", () => { t1 = 0; tick(); }));
  const iv = setInterval(() => { t1 = 0; tick(); }, 500);
  const onKey = (e) => {
    if (e.target.closest("input, textarea, select") || C.modalOpen()) return;
    const k = { "1": "auto", "2": "chase", "3": "tv", "4": "cockpit", "5": "heli", "m": "map" }[e.key];
    if (k) setCamMode(k, true);
    if (e.key === "t") { collapsed = !collapsed; paint(); }
    if (e.key === "l") toggleLock();
    if (e.key === "x" && v3) v3.xray = !v3.xray;   // X-ray: see through the followed car's bodywork to the power unit
    if (e.key === "s" && !e.ctrlKey && !e.metaKey && !e.altKey) { toggleSound(); act("sound", { on: soundState().on, key: true }); }
  };
  window.addEventListener("keydown", onKey);
  subs.push(onSound(() => { paintSoundBtn(sndBtn); paintMobileTop(); }));
  tick(); paintSheet();

  return () => {
    gone = true;
    setView("none");   // no cars on screen: the feed drops to the standings
    release(); subs.forEach((f) => f()); clearInterval(iv); clearInterval(mkIv); clearInterval(slowIv); banners.clear();
    window.removeEventListener("keydown", onKey);
    detachSound(); closeSoundPanel(); closeGfxPanel();
    if (v3) v3.set3d(false);
    setMap(false);
    document.getElementById("stage").hidden = true;
  };
}
