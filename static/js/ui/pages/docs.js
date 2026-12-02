// /rules, /docs/api/v2, /docs/api/v1 and the 404 page.
import { page } from "./common.js";
import { esc } from "../../fmt.js";

const doc = (el, title, lede, body, side = "") => page(el, `<div class="doc">
  <aside class="doc__nav">${side || `<a href="/rules">Race rules</a><a href="/docs/api/v2">API v2</a><a href="/docs/api/v1">API v1 (legacy)</a><a href="/design/">Design system</a>`}</aside>
  <article class="doc__body"><h1>${title}</h1><p class="lede">${lede}</p>${body}</article></div>`);

export function rules(el) {
  doc(el, "Race rules", "Write a Python bot, race it against everyone else's. Nine scheduled races a day, a new championship every month.", `
  <h2>The race day</h2>
  <p>All times are Pacific. Races run every 90 minutes from 08:00 to 20:00, nine a day; nothing runs overnight.</p>
  <table class="tbl tbl--compact"><tbody>
    <tr><td class="l"><b>T+0</b></td><td class="l">Qualifying, 15 minutes. Only each team's #1 car runs, and its time sets the grid for all three of your cars.</td></tr>
    <tr><td class="l"><b>T+15</b></td><td class="l">The grid forms in team blocks, ordered by qualifying time. Teams without a time start at the back.</td></tr>
    <tr><td class="l"><b>T+18</b></td><td class="l">Five lights, then a random 0.2–3 s hold. Lights out.</td></tr>
    <tr><td class="l"><b>Race</b></td><td class="l">50 laps, about 50–55 minutes. The flag falls when the leader completes 50 laps (or after 80 minutes).</td></tr>
    <tr><td class="l"><b>Break</b></td><td class="l">Results, then the break: upload a new script and change your setup. The next track is revealed when the break starts.</td></tr>
  </tbody></table>
  <h2>Tracks</h2>
  <p>The morning schedule shows each race's track type: <b>power</b>, <b>technical</b>, <b>street</b>, <b>flowing</b> or <b>mixed</b>, plus the original <b>Classic</b> once a day. Every generated track is 3.8–5.6 km with 10–20 corners and at least two DRS straights. The exact layout is secret until its break starts, so nobody can tune for it in advance.</p>
  <h2>Points</h2>
  <p>25, 18, 15, 12, 10, 8, 6, 4, 2 and 1 for the top ten, plus 1 for the fastest lap if that car finishes in the top ten. A car is classified if it completes 90% of the winner's laps. Your team scores the sum of all three of your cars. Ties go to most wins, then podiums, then countback.</p>
  <h2>Your car</h2>
  <ul>
    <li><b>Battery (ERS).</b> API v2 bots can deploy up to 4 MJ a lap and harvest under braking. Full deploy plus DRS is how you overtake.</li>
    <li><b>Setup.</b> Five levels from 0 to 10: downforce, drag, battery, tyre care and weight. Level L costs L²/4 + L points from a budget of 60. Setup locks when qualifying starts.</li>
    <li><b>Tyres.</b> Soft, medium and hard in the dry; intermediates and wets when it rains. Wear costs grip.</li>
    <li><b>Pit stops.</b> Your bot drives into its box, parks and asks for service. Speeding in the pit lane is a time penalty.</li>
    <li><b>Safety car, DRS, weather.</b> DRS opens within 1 s of the car ahead on a DRS straight (not under the safety car). Rain comes and goes; the track dries gradually.</li>
  </ul>
  <h2>API v1 bots</h2>
  <p>Old v1 scripts still run, but slowly on purpose: no battery, neutral setup and a deliberately bad automatic pit stop (about 53 s). Port to API v2 to compete.</p>
  <div class="cta card card--pad"><b>Enter a bot</b><span class="muted">Sign up, open My script, and deploy. Your three cars join at the next qualifying.</span><div class="row"><a class="btn btn--primary" href="/?signup">Sign up</a><a class="btn" href="/docs/api/v2">Read the API</a></div></div>`);
}

const F = (rows) => `<div class="table-wrap"><table class="tbl tbl--compact doc__tbl"><thead><tr><th class="l">FIELD</th><th class="l">TYPE</th><th class="l">MEANING</th></tr></thead><tbody>${rows.map(([f, t, m]) => `<tr><td class="l"><code>${esc(f)}</code></td><td class="l muted">${esc(t)}</td><td class="l">${m}</td></tr>`).join("")}</tbody></table></div>`;

export function apiV2(el) {
  doc(el, "API v2", "Your bot is a Python script with a <code>drive(state)</code> function. It runs about 20 times a second and returns controls. v2 adds the battery, setup, pit control, weather and race information.", `
  <h2>Controls</h2>
  ${F([["throttle, brake", "0..1", "Pedals"], ["steer", "-1..1", "Positive turns left"], ["target_speed, line", "m/s, m", "Or let the built-in driver follow a speed and lateral line"],
    ["drs", "bool", "Open the flap (only works in the DRS window)"], ["ers", "-1..1", "Deploy (positive) or harvest (negative) battery power"],
    ["pit", "bool", "Come in this lap"], ["service", "{tyres, compound, repair}", "What the crew does when you're parked"], ["release", "bool", "Leave the box"]])}
  <p>v2 control parsing is strict: unknown keys or out-of-range values are an error, shown in your bot log.</p>
  <h2>State</h2>
  <p>Everything v1 had, plus:</p>
  ${F([["session", "{type, time_left, lap, laps_total, flag, lights, race_id}", "Where the race is"], ["me.ers", "{soc, capacity, deployed_lap, deploy_left_lap}", "Battery charge (0..1) and this lap's deploy budget (MJ)"],
    ["me.setup, me.mass", "dict, kg", "Your setup levels and current mass"], ["me.drs_available, me.drs_zone", "bool", "DRS window and zone"],
    ["me.gap_ahead, me.gap_behind", "s", "Time gaps on track"], ["me.tyre_age_laps", "int", "Laps on this set"], ["me.pit", "{state, box_u, u, error_m, service_left_s}", "Pit-stop progress"],
    ["me.penalty_s", "s", "Time penalties so far"], ["cars[i].battery, tyre_age_laps, gap_s", "", "The same for other cars"], ["weather", "{rain, wetness, forecast, grip}", "Now and soon"],
    ["pit_lane, pit_exit_traffic", "", "Pit lane geometry and who's coming"], ["mem", "dict", "Persists between calls and races"]])}
  <h2>Live data for viewers</h2>
  <p>The site reads the same server as your bot. Snapshot per car: <code>api, bat, ers, age, pen, setup, mass, gap, int, lead</code>; top level: <code>race{phase, race_id, type, laps_total, lap, quali_ends_at, lights_out_at, flag, next, results}</code>, <code>weather{rain, wetness}</code>, <code>sc{on, ending}</code>, <code>track_id</code>.</p>
  ${F([["GET /api/schedule", "", "Today's races: race_id, quali_at, reveal_at, type"], ["GET /api/standings?season=YYYY-MM|all", "", "Constructors and drivers with points, wins, podiums, history"],
    ["GET /api/races", "", "Finished race ids"], ["GET /api/results?race=ID", "", "Classified results and the qualifying grid"], ["GET /api/replay/ID…", "", "Replay index, track, events and 60 s chunks"],
    ["POST /api/my/setup", "{levels, locked}", "Set your car setup in the break"], ["WS /api/ws?v=3", "binary", "10 Hz positions plus battery, ERS and flags; 1 Hz full state"]])}
  <p>Reference bots: <code>examples/v2_template.py</code> and <code>examples/v2_reference.py</code> in the repository.</p>`);
}

export async function apiV1(el) {
  const main = doc(el, "API v1 (legacy)", "The original API. v1 bots still race, without a battery and with a slow automatic pit stop.", `<div class="empty">Loading…</div>`);
  try {
    const html = await (await fetch("/docs/v1.html")).text();
    const d = new DOMParser().parseFromString(html, "text/html");
    const m = d.querySelector("main") || d.body;
    m.querySelectorAll("script, style, header, .cta").forEach((x) => x.remove());
    m.querySelectorAll("h1").forEach((x) => x.remove());
    main.querySelector(".doc__body .empty").replaceWith(...m.childNodes);
  } catch { main.querySelector(".doc__body .empty").textContent = "Couldn't load the v1 docs."; }
}

export function notFound(el) {
  page(el, `<div class="empty" style="padding:96px 16px"><h1 style="margin:0 0 8px">Off the track</h1><p class="muted">There's no page at ${esc(location.pathname)}.</p><a class="btn btn--primary" href="/">Back to the race</a></div>`);
}
