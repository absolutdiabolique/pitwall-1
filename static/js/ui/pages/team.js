// /team/:name : one player's team: season points, their three cars, recent results, live status.
import { S, on } from "../../store.js";
import { getData } from "../../net.js";
import * as C from "../components.js";
import { esc, seasonName, carParts, raceTime, lap, tyreName, pct } from "../../fmt.js";
import { page, sampleNote, teamColor, teamApi, loading, errorBox } from "./common.js";

export async function mount(el, { name }) {
  const main = page(el, loading());
  let data, sample;
  try { ({ data, sample } = await getData("/api/standings", "standings.json")); } catch (e) { main.innerHTML = errorBox(e); return; }
  const t = (data.constructors || []).find((x) => x.name === name);
  const cars = (data.drivers || []).filter((d) => d.name.split("#")[0] === name).sort((a, b) => a.name.localeCompare(b.name));
  const color = teamColor(name);
  const leader = (data.constructors || [])[0];
  const render = () => {
    const live = S.latest ? S.latest.cars.filter((c) => c.owner === name).sort((a, b) => (a.num || 0) - (b.num || 0)) : [];
    main.innerHTML = `<div class="teamhead" style="${C.teamStyle(color)}">
        <i class="tick" style="width:6px;height:48px"></i>
        <div><h1>${esc(name)}</h1><div class="muted">${teamApi(name) || "Team"} · ${esc(seasonName(data.season))}${sampleNote(sample) ? " · " + sampleNote(sample) : ""}</div></div>
        <span class="sp"></span>
        ${t ? `<div class="stat"><b>P${t.pos}</b><small>in the championship</small></div><div class="stat"><b>${t.points}</b><small>${leader && leader.name !== name ? (leader.points - t.points) + " behind " + esc(leader.name) : "points, leading"}</small></div><div class="stat"><b>${t.wins}</b><small>wins</small></div><div class="stat"><b>${t.podiums}</b><small>podiums</small></div>` : ""}
      </div>
      ${!t && !live.length ? `<div class="empty">No team called ${esc(name)} has raced this season.</div>` : ""}
      ${t ? `<section class="card card--pad" style="${C.teamStyle(color)}"><div class="row-between"><span class="label">Points this season</span><span class="muted">${(t.history || []).length} races</span></div>${C.sparkline((t.history || []).map((h) => h.total), { w: 1100, h: 120, dot: true, mid: true, label: `${name}: points after each race` }).replace('class="spark"', 'class="spark spark--wide"')}</section>` : ""}
      <div class="cars3">${(cars.length ? cars : live.map((c) => ({ name: c.name }))).map((d) => {
        const lc = live.find((c) => c.name === d.name), [o, n] = carParts(d.name);
        return `<section class="card card--pad" style="${C.teamStyle(color)}"><div class="row-between"><b class="carttl">${C.tick(color, true)}${esc(o)} ${esc(n)}</b>${lc ? (lc.st === "track" ? C.chip("live") : C.chip("pit")) : ""}</div>
          ${d.points != null ? `<div class="row" style="gap:24px"><div class="stat"><b>${d.points}</b><small>points</small></div><div class="stat"><b>P${d.pos}</b><small>of the cars</small></div><div class="stat"><b>${d.wins}</b><small>wins</small></div></div><div>${C.form((d.finishes || []).slice(-8))}</div>` : ""}
          ${lc ? `<div class="kv"><span class="kv__k">NOW</span><span>P${lc.pos ?? "–"} · lap ${lc.laps ?? 0}</span><span class="kv__v">${C.tyre(lc.tyre)} ${pct(lc.wear)}%</span></div>${lc.bat != null ? `<div class="kv"><span class="kv__k">BATTERY</span><span class="meter meter--team"><i style="width:${pct(lc.bat)}%"></i></span><span class="kv__v">${pct(lc.bat)}%</span></div>` : ""}<div class="kv"><span class="kv__k">BEST</span><span>${lap(lc.best)}</span><span></span></div>` : ""}
        </section>`; }).join("")}</div>
      ${t && t.history && t.history.length ? `<section class="card"><h2 class="card__h">Results<small>latest first</small></h2><div class="table-wrap"><table class="tbl tbl--compact"><thead><tr><th class="l">RACE</th><th>POINTS</th><th>TOTAL</th></tr></thead><tbody>
        ${t.history.slice().reverse().map((h) => `<tr data-href="/race/${esc(h.race_id)}"><td class="l"><a href="/race/${esc(h.race_id)}">${esc(h.race_id.slice(0, 10))} · ${esc(raceTime(h.race_id))}</a></td><td>${h.points}</td><td><b>${h.total}</b></td></tr>`).join("")}</tbody></table></div></section>` : ""}`;
  };
  render();
  const iv = setInterval(render, 2000);
  return () => clearInterval(iv);
}
