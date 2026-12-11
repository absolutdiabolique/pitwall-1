// /schedule : today's races, the live one, the next countdown and the season so far.
import { S, on, phase, serverNow } from "../../store.js";
import { getData, want } from "../../net.js";
import * as C from "../components.js";
import { at, at as clockAt, until, esc, hhmm, countdown, cap, raceTime, seasonName, carLabel } from "../../fmt.js";
import { page, sampleNote, teamColor, loading, errorBox } from "./common.js";

const TYPE_META = { classic: "4.73 km · the original track", power: "Long straights, big stops", technical: "Tight and twisty", flowing: "Fast sweepers",
  street: "Walls close, 25 m corners", mixed: "A bit of everything" };

const trackLine = (r) => [cap(r.type), r.length_km ? r.length_km + " km" : "", r.turns ? r.turns + " corners" : ""].filter(Boolean).join(" · ");

export async function mount(el) {
  const main = page(el, loading());
  const release = want();
  let sched, sample = false, season = null, results = {};
  try { const r = await getData("/api/schedule", "schedule.json"); sched = r.data; sample = r.sample; } catch (e) { main.innerHTML = errorBox(e); return release; }
  const races = sched.races || [];
  const queue = !!sched.live_estimates;   // back to back: the last races, the live one, the next few, times are live estimates
  const ap = (r, t, zone) => (queue && r.est ? "~" : "") + at(t, zone);
  const label = (r) => queue ? (r.name || cap(r.type) + " track") : "race " + (races.indexOf(r) + 1);
  if (sample && sched.now) { const d = Math.round((Date.now() / 1000 - sched.now) / 5400) * 5400; /* keep fixture times on the 90-minute grid */ for (const r of races) { r.quali_at += d; r.reveal_at += d; } sched.now += d; }
  const now0 = sched.now || Date.now() / 1000;
  const resultsB = {};
  const loadResults = (rs) => Promise.all(rs.filter((r) => !(r.race_id in results)).map((r) => getData("/api/results?race=" + r.race_id, `results/${r.race_id}.json`).then((x) => { results[r.race_id] = x.data.results || x.data; if (x.data.race_b) resultsB[r.race_id] = x.data.race_b; }).catch(() => {})));
  const isDone = (r, now) => queue ? r.state === "done" : r.quali_at + 75 * 60 < now;
  await loadResults(races.filter((r) => isDone(r, now0)));
  try { season = (await getData("/api/standings", "standings.json")).data; } catch {}

  const render = () => {
    const s = S.latest, now = serverNow(), ph = phase(s);
    const liveId = s && s.race && s.race.race_id && ["quali", "grid", "race"].includes(ph) ? s.race.race_id
      : queue && (races.find((r) => r.state === "live" && r.phase !== "results") || {}).race_id || null;
    const next = queue ? races.find((r) => r.state === "next") || races.find((r) => r.state === "later") : races.find((r) => r.quali_at > now);
    const top3 = s ? s.cars.filter((c) => c.pos).sort((a, b) => a.pos - b.pos).slice(0, 3) : [];
    const liveRace = races.find((r) => r.race_id === liveId);
    const hero = liveRace || (s && ph === "race" && !s.race) ? `<a class="live" href="/" aria-label="Watch the race live">
        <div class="live__map">${S.track ? `<svg viewBox="0 0 160 100" aria-hidden="true"><path d="${C.trackPath(S.track.centerline)}"/></svg>` : ""}</div>
        <div class="live__tl">${C.chip("live")}<span class="chip chip--lg" style="background:var(--glass)">${ph === "race" && s.race ? `LAP ${s.race.lap} / ${s.race.laps_total}` : esc(ph.toUpperCase())}</span>${s && s.sc && s.sc.on ? C.chip("sc") : ""}</div>
        <div class="live__bl"><div><h1>${queue ? esc(liveRace ? label(liveRace) : "Live") : `Race ${liveRace ? races.indexOf(liveRace) + 1 + " · " + esc(cap(liveRace.type)) : "· Classic"}`}</h1><div class="muted">${S.track ? (S.track.length / 1000).toFixed(2) + " km · " : ""}${s ? s.cars.length + " cars" : ""}${queue && liveRace && liveRace.end_at ? " · done ~" + at(liveRace.end_at) + " (" + until(liveRace.end_at - now) + ")" : ""}</div></div>
        <div class="live__mini">${top3.map((c) => `<div class="mr" style="${C.teamStyle(c.color)}"><span class="p">${c.pos}</span><i class="tick"></i><span class="n">${C.carName(c)}</span><span class="g">${c.pos === 1 ? "Leader" : "+" + (c.lead ?? 0).toFixed(1)}</span></div>`).join("")}</div></div></a>`
      : `<div class="live live--idle"><div class="live__bl"><div><h1>No race on track</h1><div class="muted">${next ? "Qualifying for " + esc(label(next)) + " starts at " + ap(next, next.quali_at, true) + " · " + (queue && next.est ? "in ~" : "") + until(next.quali_at - now) : "Racing resumes tomorrow morning"}</div></div></div></div>`;
    const nextCard = next ? `<aside class="card card--pad nextrace">
        <div class="row-between"><span class="label">Next race</span>${C.chip(next.type.toUpperCase())}</div>
        <div><div class="countdown">${queue && next.est ? "~" : ""}${countdown(next.quali_at - now)}<small>to qualifying</small></div><div class="muted" style="margin-top:6px">${queue ? esc(label(next)) + " · qualifying ~" + at(next.quali_at, true) + (next.est ? " · live estimate, moves with the race on track" : "") : "Race " + (races.indexOf(next) + 1) + " · qualifying at " + at(next.quali_at, true)}</div></div>
        ${next.name ? `<div class="nextrace__trk">${C.trackMap(next.outline, next.name)}<div><b>${esc(next.name)}</b><div class="muted">${esc(trackLine(next))}</div></div></div>` : `<div class="muted">Track revealed at ${at(next.reveal_at, true)}</div>`}
        <div class="timeline">
          ${(queue ? [[next.name ? "Track revealed" : "Track reveal", next.reveal_at, !!next.name], ["Qualifying · #1 cars, 15 min", next.quali_at], ["Lights out · 50 laps (Race B too)", next.start_at || next.quali_at + 1080], ["Results", next.end_at]].filter((x) => x[1])
              : [[next.name ? "Track revealed" : "Track reveal", next.reveal_at, !!next.name], ["Qualifying · #1 cars, 15 min", next.quali_at], ["Grid forms", next.quali_at + 900], ["Lights out · 50 laps (Race B too)", next.quali_at + 1080]])
            .map(([t, at, on = at <= now]) => `<span class="dot${on ? " dot--on" : ""}"></span><span class="${on ? "past" : ""}">${t}</span><span class="t">${on || !queue || !next.est ? "" : "~"}${clockAt(at)}</span>`).join("")}
        </div>
        ${S.auth.user ? `<button class="btn btn--primary" data-setup>Edit setup for ${esc(label(next))}</button>` : `<a class="btn btn--primary" href="/rules">Enter a bot</a>`}
        <div class="note">Setup changes are open until qualifying starts. Scripts can be deployed any time, mid-race too: the new one takes over your cars on the next tick.</div></aside>`
      : `<aside class="card card--pad nextrace"><span class="label">Next race</span><b style="font-size:20px">Tomorrow morning</b><span class="muted">The day's schedule is published at midnight.</span></aside>`;
    const cards = races.map((r, i) => {
      const res = results[r.race_id], live = r.race_id === liveId, isNext = next && r.race_id === next.race_id;
      const status = live ? `<span class="st st--live">LIVE${ph === "race" && s.race ? `<span class="st__lap">LAP ${s.race.lap}</span>` : ""}</span>` : res ? `<span class="st">FINISHED</span>` : isNext ? `<span class="st st--next">NEXT</span>` : (queue ? r.state === "done" : r.quali_at < now) ? `<span class="st">DONE</span>` : queue && r.state === "live" ? `<span class="st">RESULTS</span>` : `<span class="st">${queue && r.quali_at > now ? "IN ~" + esc(until(r.quali_at - now).toUpperCase()) : "LATER"}</span>`;
      const map = r.outline ? C.trackMap(r.outline, r.name || `${cap(r.type)} track`)
        : live && S.track ? C.trackMap(S.track.centerline, `${cap(r.type)} track`)
        : !res ? `<div class="trackmap trackmap--hidden">${r.reveal_at > now ? (queue ? "Revealed when the race before starts" : "Revealed at " + at(r.reveal_at)) : "Revealing…"}</div>` : "";
      const win = res && res.rows && res.rows[0];
      const lead = live && s ? s.cars.find((c) => c.pos === 1) : null;
      const runner = res && res.rows && res.rows[1];
      const qt = live && ph !== "quali" && s && s.quali ? s.quali : {}, pole = Object.keys(qt).sort((a, b) => qt[a] - qt[b])[0];
      return `<a class="rc card${live ? " card--on" : ""}" href="${res || (live && ph !== "quali") ? "/race/" + r.race_id : live ? "/" : "#"}"${!res && !live ? ' aria-disabled="true" tabindex="-1"' : ""}>
        <div class="row-between"><span class="rc__tm">${live && queue && r.end_at ? "ends ~" + at(r.end_at) : ap(r, r.quali_at)}</span>${status}</div>${map}
        <div><div class="rc__ty">${esc(r.name || cap(r.type))}</div><div class="muted rc__meta">${esc(r.name ? trackLine(r) : r.type === "classic" ? TYPE_META.classic : res && res.length_km ? res.length_km + " km" : TYPE_META[r.type] || "")}</div></div>
        ${win ? `<div class="rc__win" style="${C.teamStyle(teamColor(win.owner))}"><i class="tick"></i><b>${esc(carLabel(win.car))}</b> won${runner && runner.time != null && win.time != null ? ` by ${(runner.time - win.time).toFixed(1)} s` : ""}</div>` : ""}
        ${resultsB[r.race_id] && resultsB[r.race_id].rows && resultsB[r.race_id].rows[0] ? `<div class="rc__win muted" style="${C.teamStyle(teamColor(resultsB[r.race_id].rows[0].owner))}"><i class="tick"></i>Race B: <b>${esc(carLabel(resultsB[r.race_id].rows[0].car))}</b></div>` : ""}
        ${lead ? `<div class="rc__win" style="${C.teamStyle(lead.color)}"><i class="tick"></i><b>${esc(carLabel(lead))}</b> leads</div>` : ""}
        ${pole ? `<div class="rc__win muted" style="${C.teamStyle(teamColor(pole.split("#")[0]))}"><i class="tick"></i><b>${esc(carLabel(pole))}</b> on pole · see the grid</div>` : ""}
      </a>`;
    }).join("");
    const cons = season && season.constructors ? season.constructors.slice(0, 3) : [];
    main.innerHTML = `<section class="hero">${hero}${nextCard}</section>
      <section class="sec"><div class="sech">${queue ? `<h2>Race queue</h2><span class="muted">Races run back to back, so start times are live estimates: they come from the race on track (the leader's pace, laps left, the 80-minute cap) and recent race pace, and tighten as it runs. Each track is revealed when the race before it starts.</span>`
        : `<h2>Today</h2><span class="muted">${races.length} races, ${races.length ? at(races[0].quali_at) + " to " + at(races[races.length - 1].quali_at, true) : ""} · races run back to back, so times are estimates; each track is revealed when the race before it starts</span>`}${sampleNote(sample)}</div>
        <div class="sched">${cards || '<div class="empty">No races scheduled today.</div>'}</div></section>
      ${cons.length ? `<section class="sec"><div class="sech"><h2>${esc(seasonName(season.season))}</h2><span class="muted">after ${(season.races || []).length} races</span><span class="sp"></span><a href="/standings">Full standings</a></div>
        <div class="season">${cons.map((t) => `<a class="sc2 card" href="/team/${encodeURIComponent(t.name)}" style="${C.teamStyle(teamColor(t.name))}"><span class="sc2__pos">${t.pos}</span><i class="tick tick--lg"></i><span class="sc2__nm">${esc(t.name)}</span><span class="sc2__pts">${t.points}<small>pts</small></span></a>`).join("")}</div></section>` : ""}`;
  };
  render();
  main.addEventListener("click", (e) => {
    if (e.target.closest("[data-setup]")) import("../account.js").then((m) => m.openSetup());
    const a = e.target.closest('a[aria-disabled="true"]'); if (a) e.preventDefault();
  });
  const iv = setInterval(render, 1000);
  const iv2 = setInterval(async () => {   // pick up reveals (name, map) without a reload
    if (sample || document.hidden) return;
    try {
      const fresh = (await getData("/api/schedule", "schedule.json")).data.races || [];
      if (queue) { await loadResults(fresh.filter((r) => r.state === "done")); races.splice(0, races.length, ...fresh); render(); }
      else for (const f of fresh) { const r = races.find((x) => x.race_id === f.race_id); if (r) Object.assign(r, f); }
    } catch {}
  }, queue ? 15000 : 30000);
  const off = on("track", render);
  return () => { clearInterval(iv); clearInterval(iv2); off(); release(); };
}
