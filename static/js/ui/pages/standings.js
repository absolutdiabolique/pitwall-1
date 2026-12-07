// /standings : constructors (teams) and drivers (cars) for a monthly season, or all-time.
import { S } from "../../store.js";
import { getData } from "../../net.js";
import * as C from "../components.js";
import { esc, seasonName, carParts } from "../../fmt.js";
import { page, sampleNote, teamColor, teamApi, loading, errorBox } from "./common.js";

const thisSeason = () => new Date().toISOString().slice(0, 7);

export async function mount(el, _p, q) {
  let tab = q.get("view") || "teams", season = q.get("season") || thisSeason();
  const main = page(el, loading());
  async function load() {
    main.innerHTML = loading();
    const sid = tab === "alltime" ? "all" : season;
    const RB = tab === "race-b";
    let data, sample;
    try { ({ data, sample } = await getData((RB ? "/api/race-b/standings?season=" : "/api/standings?season=") + sid, sid === "all" ? "standings-alltime.json" : "standings.json")); }
    catch (e) { main.innerHTML = errorBox(e); return; }
    if (data.season && sid !== "all") season = data.season;
    const nRaces = sid === "all" ? data.races : (data.races || []).length;
    const me = S.auth.user;
    const cons = data.constructors || [], drv = data.drivers || [];
    const lead = (rows) => (rows[0] ? rows[0].points : 0);
    const spark = (t) => C.sparkline((t.history || []).map((h) => h.total), { w: 120, h: 28, label: `${t.name} points over the season` });
    const last5 = (t) => C.form((t.finishes || []).slice(-5));
    const teamsTable = (rows) => `<section class="card"><h2 class="card__h">Teams<small>points from both cars</small></h2><div class="table-wrap"><table class="tbl">
      <thead><tr><th class="c">POS</th><th class="l">TEAM</th><th>POINTS</th><th>GAP</th><th>WINS</th><th>PODIUMS</th><th class="l">LAST 5 (BEST CAR)</th><th class="l">SEASON</th></tr></thead><tbody>
      ${rows.map((t) => `<tr class="${t.name === me ? "own" : ""}" data-href="/team/${encodeURIComponent(t.name)}" style="${C.teamStyle(teamColor(t.name))}">
        <td class="pos">${t.pos}</td><td class="l"><div class="team"><i class="tick"></i><div><b>${esc(t.name)}</b><small>${teamApi(t.name)}</small></div></div></td>
        <td class="big">${t.points}</td><td class="muted">${t.pos === 1 ? "" : "−" + (lead(rows) - t.points)}</td><td>${t.wins}</td><td>${t.podiums}</td>
        <td class="l">${last5(t)}</td><td class="l">${spark(t)}</td></tr>`).join("") || `<tr><td colspan="8" class="c muted">No races finished yet.</td></tr>`}
      </tbody></table></div><div class="card__foot"><span>Ties: most wins, then podiums, then countback</span><span>Click a team for its cars and results</span></div></section>`;
    const carsTable = (rows, limit) => `<section class="card"><h2 class="card__h">Cars<small>${limit ? "top " + limit : rows.length + " cars"}</small></h2><div class="table-wrap"><table class="tbl tbl--compact">
      <thead><tr><th class="c">POS</th><th class="l">CAR</th><th>PTS</th><th>WINS</th>${limit ? "" : "<th>PODIUMS</th><th>STARTS</th><th class=\"l\">LAST 5</th>"}</tr></thead><tbody>
      ${rows.slice(0, limit || 999).map((d) => { const [o, n] = carParts(d.name); const own = d.name.split("#")[0];
        return `<tr class="${own === me ? "own" : ""}" data-href="/team/${encodeURIComponent(own)}" style="${C.teamStyle(teamColor(own))}"><td class="pos">${d.pos}</td><td class="l"><div class="team"><i class="tick"></i><b>${esc(o)} <span class="muted">${esc(n)}</span></b></div></td><td><b>${d.points}</b></td><td>${d.wins}</td>${limit ? "" : `<td>${d.podiums}</td><td>${d.starts}</td><td class="l">${last5(d)}</td>`}</tr>`; }).join("") || `<tr><td colspan="7" class="c muted">No races finished yet.</td></tr>`}
      </tbody></table></div></section>`;
    main.innerHTML = `<div class="title"><h1>${tab === "alltime" ? "All-time" : RB ? "Race B · " + esc(seasonName(season)) : "Season · " + esc(seasonName(season))}</h1>
        <span class="muted">${RB ? "Teams outside the top 11 in qualifying race Race B, alongside the main race. Scored separately. " : ""}${nRaces || 0} races · F1 points (25-18-15-12-10-8-6-4-2-1), +1 for fastest lap in the top 10</span>${sampleNote(sample)}
        <span class="sp"></span>${tab !== "alltime" ? `<label class="season-pick"><span class="sr-only">Season</span><input class="input" type="month" value="${esc(season)}"></label>` : ""}</div>
      <nav class="tabs" aria-label="Standings views">${[["teams", "Teams"], ["cars", "Cars"], ["race-b", "Race B"], ["alltime", "All-time"]].map(([k, n]) => `<a href="/standings?view=${k}${k !== "alltime" ? "&season=" + season : ""}" data-tab="${k}" class="${tab === k ? "on" : ""}">${n}</a>`).join("")}</nav>
      ${tab === "cars" ? carsTable(drv) : `<div class="grid2">${teamsTable(cons)}${carsTable(drv, 12)}</div>`}`;
  }
  main.addEventListener("click", (e) => {
    const t = e.target.closest("[data-tab]");
    if (t) { e.preventDefault(); tab = t.dataset.tab; history.replaceState(null, "", t.getAttribute("href")); load(); return; }
    const tr = e.target.closest("tr[data-href]");
    if (tr && !e.target.closest("a")) { history.pushState(null, "", tr.dataset.href); dispatchEvent(new PopStateEvent("popstate")); }
  });
  main.addEventListener("change", (e) => { if (e.target.type === "month" && e.target.value) { season = e.target.value; history.replaceState(null, "", `/standings?view=${tab}&season=${season}`); load(); } });
  await load();
}
