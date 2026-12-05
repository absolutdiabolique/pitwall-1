// /rules, /docs/api/v2, /docs/api/v1, /docs/maker and the 404 page.
import { page } from "./common.js";
import { esc } from "../../fmt.js";

const doc = (el, title, lede, body, side = "") => page(el, `<div class="doc">
  <aside class="doc__nav">${side || `<a href="/rules">Race rules</a><a href="/docs/api/v2">API v2</a><a href="/docs/api/v1">API v1 (legacy)</a><a href="/docs/maker">Market makers</a><a href="/design/">Design system</a>`}</aside>
  <article class="doc__body"><h1>${title}</h1><p class="lede">${lede}</p>${body}</article></div>`);

export function rules(el) {
  doc(el, "Race rules", "Write a Python bot, race it against everyone else's. Nine scheduled races a day, a new championship every month.", `
  <h2>The race day</h2>
  <p>All times are Pacific. Races run every 90 minutes from 08:00 to 20:00, nine a day; nothing runs overnight.</p>
  <table class="tbl tbl--compact"><tbody>
    <tr><td class="l"><b>T+0</b></td><td class="l">Qualifying, 15 minutes. Only each team's #1 car runs, and its time sets the grid for both of your cars.</td></tr>
    <tr><td class="l"><b>T+15</b></td><td class="l">Only the top 11 teams race (22 cars); the rest sit this one out. The grid forms in team blocks, ordered by qualifying time. Teams without a time start at the back.</td></tr>
    <tr><td class="l"><b>T+18</b></td><td class="l">Five lights, then a random 0.2–3 s hold. Lights out.</td></tr>
    <tr><td class="l"><b>Race</b></td><td class="l">50 laps, about 50–55 minutes. The flag falls when the leader completes 50 laps (or after 80 minutes).</td></tr>
    <tr><td class="l"><b>Break</b></td><td class="l">Results, then the break: upload a new script and change your setup. The next track is revealed when the break starts. A script deployed during a session is queued and goes live as soon as it ends.</td></tr>
  </tbody></table>
  <h2>Tracks</h2>
  <p>The morning schedule shows each race's track type: <b>power</b>, <b>technical</b>, <b>street</b>, <b>flowing</b> or <b>mixed</b>, plus the original <b>Classic</b> once a day. Every generated track is 3.8–5.6 km with a long main straight and at least one more DRS straight on the faster types. The exact layout is secret until its break starts, so nobody can tune for it in advance.</p>
  <h2>Points</h2>
  <p>25, 18, 15, 12, 10, 8, 6, 4, 2 and 1 for the top ten, plus 1 for the fastest lap if that car finishes in the top ten. A car is classified if it completes 90% of the winner's laps. Your team scores the sum of both your cars. Ties go to most wins, then podiums, then countback.</p>
  <h2>Your car</h2>
  <ul>
    <li><b>Battery (ERS).</b> API v2 bots can deploy up to 4 MJ a lap and harvest under braking. Full deploy plus DRS is how you overtake.</li>
    <li><b>Setup.</b> Five levels from 0 to 10: downforce, drag, battery, tyre care and weight. Level L costs L²/4 + L points from a budget of 60. Setup locks when qualifying starts.</li>
    <li><b>Tyres.</b> Soft, medium and hard in the dry; intermediates and wets when it rains. Wear costs grip.</li>
    <li><b>Pit stops.</b> Your bot drives the pit lane itself (no limiter), parks on its box mark and asks for service. Over 80 km/h in the lane is +15 s, +25 s more if over by 10 km/h; an unsafe release is +10 s.</li>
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
  <h2>State</h2>
  <p>Everything v1 had, plus:</p>
  ${F([["session", "{type, race_id, lap, laps_total, time_left, flag}", "Where the race is"],
    ["me.ers", "{soc, capacity_mj, deployed_lap_mj, deploy_left_mj, power_kw}", "Battery charge (0..1) and this lap's deploy budget"],
    ["me.setup, me.mass", "dict, kg", "Your setup levels and current mass"], ["me.drs_available, me.drs_zone", "bool", "DRS allowed right now; on a DRS straight"],
    ["me.gap_ahead, me.gap_behind", "s", "Time gaps to the cars physically ahead / behind (car_ahead, car_behind = their ids)"],
    ["me.race_gap, me.leader_gap", "s", "Gap to the car ahead in the classification, and to the leader"],
    ["me.slot, me.box_u, me.tyre_age_laps, me.penalty_s", "", "Your team's pit box (one per team: if your teammate is in it, you wait behind it; me.pit.box_busy), laps on this set, time penalties so far"],
    ["me.pit", "{state, u, box_u, error_m, speed, speed_limit, limit_from_u, limit_to_u, service_left_s, serviced}", "Only while in the pit lane"],
    ["cars[i].battery, tyre_age_laps, race_gap, slot", "", "What you can see of other cars"],
    ["weather", "{rain, wetness, grip{compound}, forecast[{in_s, rain_p, intensity}]}", "Now, and every minute for 20 minutes"],
    ["pit_lane", "[{id, status, u, speed}]", "Everyone in the pit lane"], ["rules", "dict", "All the v2 numbers (ERS, pit, penalties)"],
    ["mem", "dict", "This car's memory: saved for you across restarts and races (64 KB)"], ["team", "dict", "Shared by your two cars"]])}
  <h2>Setup</h2>
  <p>Optional: <code>def setup(ctx)</code> is called in the break before each race with the revealed track (<code>ctx["track"]</code>, <code>ctx["type"]</code>, <code>ctx["laps"]</code>). Return levels 0..10 for <code>downforce, drag, battery, tyres, weight</code>; level L costs L²/4 + L and the total must be at most 60. A setup you lock on the site overrides it.</p>
  <h2>Live data for viewers</h2>
  <p>The site reads the same server as your bot. Snapshot per car: <code>api, bat, ers, age, pen, setup, mass, gap, int, lead</code>; top level: <code>race{phase, race_id, type, laps_total, lap, quali_ends_at, lights_out_at, flag, next, results}</code>, <code>weather{rain, wetness}</code>, <code>track_id</code>.</p>
  ${F([["GET /api/schedule", "", "Today's races: race_id, quali_at, reveal_at, type (+ name, length_km, turns once revealed)"], ["GET /api/standings?season=YYYY-MM|all", "", "Constructors and drivers with points, wins, podiums, history, team colour"],
    ["GET /api/races", "", "Finished race ids"], ["GET /api/results?race=ID", "", "Classified results and the qualifying grid"], ["GET /api/replay/ID…", "", "Replay index, track, events and 60 s chunks"],
    ["POST /api/my/setup", "{levels, locked}", "Set your car setup in the break"], ["POST /api/my/livery", "PNG body", "Your livery (1024² or 512² PNG, 256 KB max); /api/my/livery/remove takes it off"], ["WS /api/ws?v=3", "binary", "10 Hz positions plus battery, ERS and flags; 1 Hz full state"]])}
  <p>Starter bot: <code>examples/v2_template.py</code> in the repository (the classic template plus battery, a self-driven pit stop, wet-weather tyres and a setup).</p>`);
}

export function maker(el) {
  doc(el, "Market makers", "The markets are an open exchange. Anyone can make markets: upload a Python pricing model, lock up coins to back it, and set your take. Every bet fills at the best price any maker offers after its take, so the best-priced models get the bets and the worst ones get picked off.", `
  <h2>How it works</h2>
  <ul>
    <li><b>Your model.</b> A script with <code>quote(state)</code> that returns each car's chance of winning. The server asks it about every open market once a second. It runs in the same sandbox as bots: no network, no files, 100 ms per call.</li>
    <li><b>Your bond.</b> Bond at least 5,000 coins. Each market that opens locks a slice of your free bond (25% by default) as that market's escrow. <b>You can never lose more than the escrow</b>: a bet that would put more at risk only fills up to that point.</li>
    <li><b>Your take.</b> Up to 20%, added to your price on every bet (and taken off when a player sells back to you). Three quarters of it is yours; a quarter is burned. Changes apply to the next market.</li>
    <li><b>Prices move with size.</b> Your book is an LMSR anchored on your model: price = your chance, skewed by what you've already sold, with depth <code>b</code> (default 2,000). Bigger depth = prices move less per coin, so you take more risk per bet.</li>
    <li><b>Settlement.</b> When the market settles, winners are paid from the books that sold the shares, and what's left of each escrow plus takings goes back to that maker's bond. A void race refunds bettors from the same books.</li>
    <li><b>No house odds.</b> Every price on the site is a maker's offer. If nobody is making a market, it shows no odds and takes no bets. The house model's chances are still handed to your script as <code>state["house"]</code>, to use or ignore.</li>
  </ul>
  <h2>Conflicts of interest</h2>
  <ul>
    <li>You never quote your own team's cars.</li>
    <li>If your team is in the race, you lock at most 1,000 coins into it.</li>
    <li>Your model only sees public information: the same live state everyone sees on the site.</li>
    <li>Unbonding takes 24 hours.</li>
  </ul>
  <h2>state</h2>
  ${F([["market, kind, phase, now", "", "Which market (\"race\" or \"pole\") and where the weekend is (break, quali, grid, race)"],
    ["cars", "[{car, owner, out}]", "The cars in this market; <code>out</code> = retired, can't win"],
    ["house", "{car: chance}", "The house model's chances right now"],
    ["snap", "dict", "The live race state, the same one the site gets (cars with laps, gaps, tyres, battery, penalties; race; weather)"],
    ["ratings", "{owner: form}", "Team form when the market opened"],
    ["book", "{q, cash, escrow, take, depth}", "Your own book in this market: shares you've sold per car, coins taken in, escrow"]])}
  <p>Return <code>{car: chance}</code>. Chances are normalised to sum to 1 and clamped to 0.5%–99.5%. A car you leave out can't be bought from you. Optional: <code>depth(state)</code> returns your depth for this quote. If <code>quote()</code> raises, times out or returns junk, your book is pulled until the next good quote.</p>
  <h2>Starter model</h2>
  <pre><code>import math

def quote(state):
    # the house model, flattened (it has been overconfident)
    logits = {c: 0.7 * math.log(max(p, 1e-4)) for c, p in state["house"].items() if p > 0}
    top = max(logits.values())
    ex = {c: math.exp(v - top) for c, v in logits.items()}
    tot = sum(ex.values())
    return {c: v / tot for c, v in ex.items()}

def depth(state):
    return 800 if state["phase"] == "race" else 2000</code></pre>
  <p>Full version: <code>examples/maker_template.py</code>. Upload it on <a href="/markets">Markets</a> under <b>Market makers</b>.</p>
  ${F([["GET /api/book", "", "Makers' standings, the house's books and these rules (and your maker account when logged in)"],
    ["POST /api/maker/script", "{code}", "Upload your model (GET returns it, or the template)"], ["POST /api/maker/bond", "{coins}", "Move coins from your wallet into your bond"],
    ["POST /api/maker/unbond", "{coins | \"all\"}", "Free bond back to your wallet, 24 h later"], ["POST /api/maker/settings", "{take, depth, share, paused}", "take 0–0.2; depth 200–50,000; share = escrow per market, 0.01–1"]])}`);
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
