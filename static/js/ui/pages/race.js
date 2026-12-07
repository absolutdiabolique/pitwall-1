// /race/:id : results, qualifying grid, safety-car and weather timeline, and (later) the replay.
import { getData } from "../../net.js";
import * as C from "../components.js";
import { esc, lap, cap, raceTime, carParts, raceEpoch, day } from "../../fmt.js";
import { page, sampleNote, teamColor, loading, errorBox } from "./common.js";

export async function mount(el, { id }) {
  const main = page(el, loading());
  if (!/^\d{4}-\d{2}-\d{2}-\d{4}$/.test(id)) { main.innerHTML = errorBox("race ids look like 2026-12-01-1530"); return; }
  let res, sample;
  try { ({ data: res, sample } = await getData("/api/results?race=" + id, `results/${id}.json`)); } catch (e) { main.innerHTML = errorBox(e); return; }
  const r = res.results || res, q = res.quali || null, rb = res.race_b && res.race_b.rows && res.race_b.rows.length ? res.race_b : null;
  if (!r || !r.rows) { main.innerHTML = `<div class="empty">No results for race ${esc(id)} yet.</div>`; return; }
  let evs = [];
  try { const e = await getData(`/api/replay/${id}/events`, `events-${id}.json`); evs = Array.isArray(e.data) ? e.data : e.data.events || []; } catch {}
  const win = r.rows[0];
  const timeOfIn = (r, win) => (row) => row.time == null ? (row.classified ? `+${r.laps - row.laps} lap${r.laps - row.laps > 1 ? "s" : ""}` : "DNF")
    : row === win ? fmtTotal(row.time + (row.penalty || 0)) : "+" + (row.time + (row.penalty || 0) - win.time - (win.penalty || 0)).toFixed(3);
  const timeOf = timeOfIn(r, win);
  const table = (rows, tOf) => rows.map((row) => { const [o, n] = carParts(row.car); return `<tr style="${C.teamStyle(teamColor(row.owner))}" data-href="/team/${encodeURIComponent(row.owner)}"><td class="pos">${row.pos}</td>
          <td class="l"><div class="team"><i class="tick"></i><b>${esc(o)} <span class="muted">${esc(n)}</span></b>${row.api === 1 ? C.chip("v1") : ""}${row.fastest_lap ? C.chip("fastest") : ""}${row.penalty ? C.chip("+" + row.penalty + "s", "alert") : ""}</div></td>
          <td>${row.laps}</td><td>${tOf(row)}</td><td>${lap(row.best)}</td><td>${row.stops ?? "–"}</td><td><b>${row.points || ""}</b></td></tr>`; }).join("");
  const marks = evs.filter((e) => /sc|safety|rain|weather|fastest|crash|retired|penalty|flag|start/i.test((e.kind || "") + " " + (e.text || ""))).slice(0, 40);
  main.innerHTML = `<div class="title"><h1>${esc(cap(r.type || ""))} · ${esc(raceTime(id))}</h1><span class="muted">${day(raceEpoch(id))} · ${r.laps} laps${r.fastest && r.fastest.car ? ` · fastest lap ${esc(carParts(r.fastest.car).join(" "))} ${lap(r.fastest.time)}` : ""}</span>${sampleNote(sample)}</div>
    <div class="grid2"><div class="stack">
      <section class="card"><h2 class="card__h">Results<small>${r.rows.filter((x) => x.classified).length} classified</small></h2><div class="table-wrap"><table class="tbl tbl--compact">
        <thead><tr><th class="c">POS</th><th class="l">CAR</th><th>LAPS</th><th>TIME</th><th>BEST</th><th>STOPS</th><th>PTS</th></tr></thead><tbody>
        ${table(r.rows, timeOf)}
        </tbody></table></div></section>
      ${rb ? `<section class="card"><h2 class="card__h">Race B<small>teams outside the top 11 · same track, same start · its own points</small></h2><div class="table-wrap"><table class="tbl tbl--compact">
        <thead><tr><th class="c">POS</th><th class="l">CAR</th><th>LAPS</th><th>TIME</th><th>BEST</th><th>STOPS</th><th>PTS</th></tr></thead><tbody>
        ${table(rb.rows, timeOfIn(rb, rb.rows[0]))}
        </tbody></table></div></section>` : ""}</div>
      <div class="stack">
        <section class="card card--pad"><span class="label">Replay</span><div class="replay-ph">${C.icon.code}<span>Full replays and moment links (<code>/race/${esc(id)}?t=&amp;car=</code>) arrive with the replay stream.</span></div></section>
        <section class="card"><h2 class="card__h">Race control<small>safety car, weather, flags</small></h2>${marks.length ? `<ul class="rclog">${marks.map((e) => `<li class="k-${esc(e.kind)}"><span class="faint">${e.lap ? "L" + e.lap : ""}</span>${esc(e.text)}</li>`).join("")}</ul>` : `<div class="empty">Nothing from race control.</div>`}</section>
        ${q && q.grid ? `<section class="card"><h2 class="card__h">Grid<small>set by each team's #1 car</small></h2><div class="table-wrap"><table class="tbl tbl--compact"><tbody>${q.grid.map((g) => `<tr style="${C.teamStyle(teamColor(g.owner))}"><td class="pos">${g.pos}</td><td class="l"><div class="team"><i class="tick"></i><b>${esc(carParts(g.car).join(" "))}</b></div></td><td>${q.times && q.times[g.car] != null ? lap(q.times[g.car]) : ""}</td></tr>`).join("")}</tbody></table></div></section>` : ""}
      </div></div>`;
  main.addEventListener("click", (e) => { const tr = e.target.closest("tr[data-href]"); if (tr) { history.pushState(null, "", tr.dataset.href); dispatchEvent(new PopStateEvent("popstate")); } });
}
function fmtTotal(t) { const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60; return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + s.toFixed(3).padStart(6, "0"); }
