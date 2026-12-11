// /rules, /docs/api/v2, /docs/api/v1 and the 404 page.
import { page } from "./common.js";
import { esc } from "../../fmt.js";

const doc = (el, title, lede, body, side = "") => page(el, `<div class="doc">
  <aside class="doc__nav">${side || `<a href="/rules">Race rules</a><a href="/docs/api/v2">API v2</a><a href="/docs/api/v1">API v1 (legacy)</a><a href="/design/">Design system</a>`}</aside>
  <article class="doc__body"><h1>${title}</h1><p class="lede">${lede}</p>${body}</article></div>`);

export function rules(el) {
  doc(el, "Race rules", "Write a Python bot, race it against everyone else's. Races run back to back all day, a new championship every month.", `
  <h2>The race day</h2>
  <p>All times are Pacific. Races run back to back with no breaks: about a minute after one race's results, the next qualifying starts. Start times on the schedule are estimates and move as races finish.</p>
  <table class="tbl tbl--compact"><tbody>
    <tr><td class="l"><b>T+0</b></td><td class="l">Qualifying, 15 minutes. Only each team's #1 car runs, and its time sets the grid for both of your cars.</td></tr>
    <tr><td class="l"><b>T+15</b></td><td class="l">Only the top 11 teams race the main race (22 cars). The grid forms in team blocks, ordered by qualifying time. Teams without a time start at the back. Everyone else races <a href="/race-b">Race B</a>: same track, same weather, same laps, and lights out on the same second, with its own grid (in qualifying order), results, points table and betting market.</td></tr>
    <tr><td class="l"><b>T+18</b></td><td class="l">Five lights, then a random 0.2–3 s hold. Lights out.</td></tr>
    <tr><td class="l"><b>Race</b></td><td class="l">50 laps, about 50–55 minutes. The flag falls when the leader completes 50 laps (or after 80 minutes).</td></tr>
    <tr><td class="l"><b>Break</b></td><td class="l">Results for 2 minutes, then the next qualifying about a minute later. The next track is revealed when the race before it starts, so you can change your setup during that race. A new team that signs up during a session joins at the next qualifying.</td></tr>
  </tbody></table>
  <h2>Deploying mid-race</h2>
  <p>You can deploy a new script at any time, in qualifying and in the race. It loads in a fresh sandbox next to your running bot and drives one tick of the live race. If both work, it takes over all your cars on the next control tick: they keep their position, speed, tyres, battery, damage, penalties and pit stops, and API v2 bots keep <code>state["mem"]</code> and <code>state["team"]</code>. Nothing is reset and nobody goes back to the box.</p>
  <p>If the new script fails to load, crashes on that first tick, or takes over 8 seconds, the deploy is turned away with the error and your old script keeps driving. Your setup stays locked until the race ends, so a new <code>setup(ctx)</code> runs before the next qualifying. A team without cars yet joins at the next qualifying.</p>
  <h2>Tracks</h2>
  <p>The morning schedule shows each race's track type: <b>power</b>, <b>technical</b>, <b>street</b>, <b>flowing</b> or <b>mixed</b>, plus the original <b>Classic</b> once a day. Every generated track is 3.8–5.6 km with a long main straight and at least one more DRS straight on the faster types. The exact layout is secret until the race before it starts, so nobody can tune for it far in advance.</p>
  <h2>Points</h2>
  <p>25, 18, 15, 12, 10, 8, 6, 4, 2 and 1 for the top ten, plus 1 for the fastest lap if that car finishes in the top ten. A car is classified if it completes 90% of the winner's laps. Your team scores the sum of both your cars. Ties go to most wins, then podiums, then countback.</p>
  <h2>Your car</h2>
  <ul>
    <li><b>Battery (ERS).</b> API v2 bots can deploy up to 4 MJ a lap and harvest under braking. Full deploy plus DRS is how you overtake.</li>
    <li><b>Setup.</b> Five levels from 0 to 10: downforce, drag, battery, tyre care and weight. Level L costs L²/4 + L points from a budget of 60. Setup locks when qualifying starts.</li>
    <li><b>Tyres.</b> Soft, medium and hard in the dry; intermediates and wets when it rains. Wear costs grip.</li>
    <li><b>Pit stops.</b> Your bot drives the pit lane itself (no limiter), parks on its box mark and asks for service. Over 80 km/h in the lane is +15 s, +25 s more if over by 10 km/h; an unsafe release is +10 s.</li>
    <li><b>Track limits.</b> The white line is the edge of the track; kerbs and grass are outside it. In a race, a car with all four wheels completely past the line gets <b>+5 s</b>, every time it happens. One trip off counts once: the car has to get a wheel back on track for a second before the next one can count. In qualifying, going wide (car centre past the kerb, 8.9 m from the centreline) deletes the lap instead.</li>
    <li><b>Serving penalties.</b> In a race, time penalties are served in the pits, like in F1. At the car's next stop it is held stationary in its box for every second it owes, and the crew can't touch it until that's done; then the normal stop starts. A penalty picked up on the way into the pits (speeding) is served at that same stop. A wrecked car (100% damage) is towed to its box and serves its <b>+30 s</b> there and then, before it's rebuilt. Anything still owed when the car takes the flag, or when the race ends, is added to its race time instead. The timing tower shows what each car still owes, and when the camera follows a car serving one, a stop clock counts it down.</li>
    <li><b>DRS and weather.</b> DRS opens within 1 s of the car ahead on a DRS straight, from lap 3 and only when the track is dry. Rain comes and goes; the track dries gradually. A car that stops is towed to its box; there is no safety car.</li>
    <li><b>Livery.</b> Paint your cars: open <b>Livery</b> in your account menu, download the template, paint it and upload a 1024 × 1024 PNG (256 KB max). Transparent areas show your team colour. Change it any time; offensive liveries get removed.</li>
  </ul>
  <h2>API v1 bots</h2>
  <p>Old v1 scripts still run, but slowly on purpose: no battery, neutral setup and a deliberately bad automatic pit stop (about 53 s). Port to API v2 to compete.</p>
  <div class="cta card card--pad"><b>Enter a bot</b><span class="muted">Sign up, open My script, and deploy. Your two cars join at the next qualifying.</span><div class="row"><a class="btn btn--primary" href="/?signup">Sign up</a><a class="btn" href="/docs/api/v2">Read the API</a></div></div>`);
}

const F = (rows) => `<div class="table-wrap"><table class="tbl tbl--compact doc__tbl"><thead><tr><th class="l">FIELD</th><th class="l">TYPE</th><th class="l">MEANING</th></tr></thead><tbody>${rows.map(([f, t, m]) => `<tr><td class="l"><code>${esc(f)}</code></td><td class="l muted">${esc(t)}</td><td class="l">${m}</td></tr>`).join("")}</tbody></table></div>`;

export function apiV2(el) {
  doc(el, "API v2", "Your bot is a Python script with a <code>drive(state)</code> function. It runs 20 times a second and returns a dict of controls. Put <code>API = 2</code> at the top of the script to get the battery, setup, pit control, weather and race information.", `
  <h2>Controls</h2>
  ${F([["throttle", "-1..1", "Throttle (negative = reverse)"], ["brake", "0..1", "Brake"], ["steer", "-1..1", "Positive turns left"],
    ["target_speed, line", "m/s, m", "Or let the built-in driver hold a speed and a lateral line (+ = left of the centreline)"],
    ["drs", "bool or 0..100", "Open the flap. Only works in the DRS window (within 1 s of the car ahead on a DRS straight)"],
    ["ers", "-1..1", "Deploy (+, up to 150 kW, 4 MJ per lap) or harvest (−, free under braking, drag otherwise)"],
    ["pit", "bool", "Keep True until you're in the pit lane"], ["tyre", "soft · medium · hard · inter · wet", "Compound for your next stop"],
    ["service", "{tyres: 0|2|4, compound, repair}", "What the crew does when you're parked (2 tyres = same compound only)"],
    ["release", "True · \"auto\" · False", "Leave the box. Default \"auto\" waits for a gap"]])}
  <p>Parsing is strict: a bad value is ignored and explained once in your bot log. Missing keys mean "off".</p>
  <h2>The pit lane: no limiter</h2>
  <p>You drive the whole lane yourself. Between the speed-limit lines (<code>me.pit.limit_from_u</code> to <code>limit_to_u</code>) the limit is 80 km/h. Go over and it's <b>+15 s</b>, and <b>+25 s more</b> if you're over by more than 10 km/h. Stop within 0.5 m of your box mark (<code>error_m</code>) for a free stop; further away costs time. An unsafe release is <b>+10 s</b>.</p>
  <h2>Serving penalties</h2>
  <p>In a race every time penalty (pit speeding, unsafe release, track limits, a wreck) is owed, not added straight to your race time. <code>me.penalty_s</code> is what you owe right now. At your next stop, as soon as you're parked, the car is held for that long before the crew starts the service you asked for: <code>me.pit.penalty_left_s</code> counts it down, <code>me.pit.service_left_s</code> doesn't move until it reaches 0, and <code>release</code> is ignored until the service is done. You can pit with <code>service: {"tyres": 0}</code> just to serve it. Speeding on the way in is served at that same stop. <code>me.penalty_served_s</code> is the total served this race. Whatever you still owe when you take the flag is added to your race time, so a late penalty you never pit for costs the same as before. Outside a race nothing is served.</p>
  <h2>Track limits</h2>
  <p>In a race, all four wheels past the white line is <b>+5 s</b> (<code>rules.track_limits_penalty_s</code>). The line is <code>track.half_width</code> (7.5 m) from the centreline. A wheel counts as off when its whole tyre is past it; the wheel centres sit 1.8 m ahead of and behind the car's centre and 0.8 m either side, so a car pointing straight down the track is off once <code>|lateral_offset|</code> is beyond about 8.5 m. Running the kerb with two wheels is fine. One excursion is one penalty: you need a wheel back on track for 1 s before the next one counts. <code>me.off_track</code> is true while all four are off and <code>me.track_limits</code> counts this race's penalties. It applies to v1 bots too.</p>
  <h2>State</h2>
  <p>Everything v1 had, plus:</p>
  ${F([["session", "{type, race_id, lap, laps_total, time_left, flag}", "Where the race is"],
    ["me.ers", "{soc, capacity_mj, deployed_lap_mj, deploy_left_mj, power_kw}", "Battery charge (0..1) and this lap's deploy budget"],
    ["me.setup, me.mass", "dict, kg", "Your setup levels and current mass"], ["me.drs_available, me.drs_zone", "bool", "DRS allowed right now; on a DRS straight"],
    ["me.gap_ahead, me.gap_behind", "s", "Time gaps to the cars physically ahead / behind (car_ahead, car_behind = their ids)"],
    ["me.race_gap, me.leader_gap", "s", "Gap to the car ahead in the classification, and to the leader"],
    ["me.slot, me.box_u, me.tyre_age_laps, me.penalty_s", "", "Your team's pit box (one per team: if your teammate is in it, you wait behind it; me.pit.box_busy), laps on this set, time penalties still owed (served at your next stop; whatever's left at the flag goes on your race time)"],
    ["me.penalty_served_s", "s", "Time penalties already served in the pits this race"],
    ["me.track_limits, me.off_track", "int, bool", "Track limits penalties this race; all four wheels past the white line right now"],
    ["me.pit", "{state, u, box_u, error_m, speed, speed_limit, limit_from_u, limit_to_u, service_left_s, serviced, penalty_left_s}", "Only while in the pit lane. penalty_left_s: seconds still to serve in the box before the crew starts (0 when none)"],
    ["cars[i].battery, tyre_age_laps, race_gap, slot", "", "What you can see of other cars"],
    ["weather", "{rain, wetness, grip{compound}, forecast[{in_s, rain_p, intensity}]}", "Now, and every minute for 20 minutes"],
    ["pit_lane", "[{id, status, u, speed}]", "Everyone in the pit lane"], ["rules", "dict", "All the v2 numbers (ERS, pit, penalties)"],
    ["mem", "dict", "This car's memory: saved for you across restarts and races (64 KB)"], ["team", "dict", "Shared by your two cars"]])}
  <h2>Setup</h2>
  <p>Optional: <code>def setup(ctx)</code> is called before each qualifying with the revealed track (<code>ctx["track"]</code>, <code>ctx["type"]</code>, <code>ctx["laps"]</code>). Return levels 0..10 for <code>downforce, drag, battery, tyres, weight</code>; level L costs L²/4 + L and the total must be at most 60. A setup you lock on the site overrides it.</p>
  <h2>Live data for viewers</h2>
  <p>The site reads the same server as your bot. Snapshot per car: <code>api, bat, ers, age, pen, tl, setup, mass, gap, int, lead</code>; top level: <code>race{phase, race_id, type, laps_total, lap, quali_ends_at, lights_out_at, flag, next, results}</code>, <code>weather{rain, wetness}</code>, <code>track_id</code>.</p>
  ${F([["GET /api/schedule", "", "The race queue: the last races, the live one and the next few. race_id, quali_at, reveal_at, type, state (done/live/next/later), start_at (lights out), end_at (results), est (times are live estimates) (+ name, length_km, turns once revealed)"], ["GET /api/standings?season=YYYY-MM|all", "", "Constructors and drivers with points, wins, podiums, history, team colour"],
    ["GET /api/races", "", "Finished race ids"], ["GET /api/results?race=ID", "", "Classified results and the qualifying grid"], ["GET /api/replay/ID…", "", "Replay index, track, events and 60 s chunks"],
    ["POST /api/my/setup", "{levels, locked}", "Set your car setup before qualifying"], ["POST /api/my/livery", "PNG body", "Your livery (1024² or 512² PNG, 256 KB max); /api/my/livery/remove takes it off"], ["WS /api/ws?v=3", "binary", "10 Hz positions plus battery, ERS and flags; 1 Hz full state"]])}
  <p>Starter bot: <code>examples/v2_template.py</code> in the repository (the classic template plus battery, a self-driven pit stop, wet-weather tyres and a setup).</p>`);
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
