// Renders every token and component on /design/ with the real helpers.
import * as C from "/js/ui/components.js";
import { countdown, inkFor } from "/js/fmt.js";

const TEAMS = { sid: "#ff2d55", will: "#ffb800", nathan: "#2bd96b", logan: "#00c2ff", riaan: "#ff6b1a", sshd: "#f425af", pyzerest: "#a259ff", ohhorizon: "#d1f425" };
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const blk = (title, body, cls = "") => `<section class="blk ${cls}"><h2>${title}</h2>${body}</section>`;
const swatches = (list) => `<div class="sw">${list.map(([v, use]) => `<div><i style="background:var(${v})"></i><b>${v.slice(2)}</b>${css(v).toUpperCase()}${use ? " · " + use : ""}</div>`).join("")}</div>`;

const type = [[48, "287", "speed, countdown"], [32, "0.41", "gaps, page titles"], [24, "Today", "section heads"], [20, "OHHORIZON 1", "battle names"],
  [16, "Race 6 · 15:30", "card titles"], [14, "Tower rows and body text", "default"], [13, "Secondary detail, meta", "meta"], [12, "LABEL · BATTLE FOR P11", "caps labels"]]
  .map(([s, t, u]) => `<div class="ts"><span>${s}</span>${s === 12 ? `<span class="label">${t}</span>` : `<b style="font-size:var(--fs-${s});line-height:1.1;font-weight:${s <= 14 ? 400 : 700}">${t}</b>`}<span>${u}</span></div>`).join("");

const row = (r, note) => C.towerRow(r).replace(/<\/div>$/, `<span class="cap">${note}</span></div>`);
const tower = `<div class="tw-demo">
  ${row({ id: 1, pos: 1, color: TEAMS.sid, owner: "SID", num: 3, gapHTML: "Leader", tyre: "medium", soc: 0.74 }, "default")}
  ${row({ id: 2, pos: 3, color: TEAMS.sid, owner: "SID", num: 1, gapHTML: "+0.9", tyre: "medium", soc: 0.55, cls: "own" }, "your car")}
  ${row({ id: 3, pos: 5, color: TEAMS.nathan, owner: "NATHAN", num: 2, gapHTML: "+1.1", tyre: "medium", soc: 0.42, drs: "on" }, "DRS open")}
  ${row({ id: 4, pos: 6, color: TEAMS.logan, owner: "LOGAN", num: 1, gapHTML: "+0.3", tyre: "medium", soc: 0.66, drs: "avail" }, "DRS window")}
  ${row({ id: 5, pos: 11, color: TEAMS.sshd, owner: "SSHD", num: 2, gapHTML: "+5.6", tyre: "medium", soc: 0.33, cls: "battle" }, "battle")}
  ${row({ id: 6, pos: 12, color: TEAMS.ohhorizon, owner: "OHHORIZON", num: 1, gapHTML: "+0.4", tyre: "soft", soc: 0.68, drs: "on", cls: "sel battle" }, "selected")}
  ${row({ id: 7, pos: 13, color: TEAMS.riaan, owner: "RIAAN", num: 1, gapHTML: "+0.8", tyre: "hard", soc: 0.92, deploying: true }, "full deploy")}
  ${row({ id: 8, pos: 16, color: TEAMS.pyzerest, owner: "PYZEREST", num: 2, gapHTML: "+2.7", tyre: "medium", soc: null }, "v1 bot, no ERS")}
  ${row({ id: 9, pos: 22, color: TEAMS.ohhorizon, owner: "OHHORIZON", num: 2, gapHTML: "+1 LAP", tyre: "medium", soc: 0.58, cls: "out" }, "lapped")}
  ${row({ id: 10, pos: 23, color: TEAMS.pyzerest, owner: "PYZEREST", num: 3, gapHTML: C.chip("pit"), tyre: "hard", soc: null }, "in the pits")}
  ${row({ id: 11, pos: 4, color: TEAMS.will, owner: "WILL", num: 3, gapHTML: "+2.4", tyre: "hard", soc: 0.8, cls: "up" }, "just gained")}
</div>
<div class="row"><button class="btn btn--sm" id="flash">Replay the gain flash</button></div>`;

const chips = `<div class="row">${["drs", "sc", "live", "fastest", "pit", "rain"].map((k) => C.chip(k)).join("")}${C.chip("MIXED")}${C.chip("DEPLOY", "ghost")}${C.chip("v1")}${C.chip("+3", "good")}${C.chip("RETIRED", "alert")}<span style="--team:#ff2d55;--team-ink:#fff">${C.chip("YOUR TEAM", "team")}</span></div>
<div class="row"><span class="flag"></span>Green <span class="flag flag--sc"></span>Safety car <span class="flag flag--red"></span>Red <span class="flag flag--chequered"></span>Chequered</div>`;

const tyres = `<div class="row" style="gap:var(--s-4)">${["soft", "medium", "hard", "inter", "wet"].map((t) => `<span style="display:flex;flex-direction:column;align-items:center;gap:4px;font-size:12px;color:var(--text-2)">${C.tyre(t, "lg")}${t[0].toUpperCase() + t.slice(1)}</span>`).join("")}</div>
<div class="row">${["soft", "medium", "hard", "inter", "wet"].map((t) => C.tyre(t)).join("")}<span class="muted" style="font-size:13px">16 px in the tower</span></div>`;

const teams = `<div class="sw">${Object.entries(TEAMS).map(([n, c]) => `<div><i style="background:${c}"></i><b>${n}</b>${c.toUpperCase()}</div>`).join("")}</div>
<p class="note">Chrome stays neutral. The only hue in the UI comes from the team you are looking at (<code>--team</code>), plus the fixed tyre and status colours. Text on a team colour uses <code>inkFor()</code>: lime gets ${inkFor(TEAMS.ohhorizon)}, red gets ${inkFor(TEAMS.sid)}.</p>`;

const spacing = `<div class="spc">${[4, 8, 12, 16, 20, 24, 32, 40, 48, 64].map((s) => `<div><i style="width:${s}px;height:${s}px"></i>${s}</div>`).join("")}</div>
<h2>Radii</h2><div class="rad">${[["r-1", 2], ["r-2", 4], ["r-3", 6], ["r-4", 10], ["r-5", 16], ["r-pill", "pill"]].map(([v, l]) => `<div style="border-radius:var(--${v})">${l}</div>`).join("")}</div>
<h2>Motion</h2><div class="mo"><b>120 ms</b><span>hover, press (--t-fast)</span><b>200 ms</b><span>overlay open, tower reorder, banner out (--t-med)</span><b>320 ms</b><span>banner in, ease-out (--t-slow)</span><b>6 s</b><span>banner hold (--banner-hold)</span></div>`;

const buttons = `<div class="row"><button class="btn btn--primary">Watch live</button><button class="btn">Standings</button><span style="--team:#ff2d55;--team-ink:#fff"><button class="btn btn--team">Lock in setup</button></span><button class="btn btn--ghost">Cancel</button><button class="btn" disabled>Disabled</button></div>
<div class="row"><button class="btn btn--sm">Small</button><button class="btn btn--icon" aria-label="Collapse">${C.icon.chevronL}</button>
<div class="seg" role="group" aria-label="Tower mode"><button class="on">INT</button><button>LEADER</button><button>TYRES</button></div></div>
<div class="glass pills" style="align-self:flex-start"><button class="on">Director</button><button>Chase</button><button>TV</button><button>Onboard</button><button>Heli</button><button>Map</button></div>
<nav class="tabs" aria-label="Example tabs"><a class="on" href="#">Teams</a><a href="#">Cars</a><a href="#">All-time</a><a href="#">v1 legacy</a></nav>`;

const meters = `<div class="kv"><span class="kv__k">BATTERY</span><span class="meter"><i style="width:68%"></i></span><span class="kv__v">68% ${C.chip("DEPLOY", "ghost")}</span></div>
<div class="kv"><span class="kv__k">THIS LAP</span><span class="meter"><i style="width:40%;background:var(--text-2)"></i></span><span class="kv__v">1.6 / 4.0 MJ</span></div>
<div class="kv"><span class="kv__k">TYRE</span><span class="meter"><i style="width:22%;background:var(--tyre-soft)"></i></span><span class="kv__v">Soft · 22% worn</span></div>
<div class="row" style="gap:16px">${[["DF", 6], ["DRAG", 4], ["BATT", 6], ["TYRE", 5], ["MASS", 4]].map(([k, v]) => `<div style="display:flex;flex-direction:column;gap:4px;width:52px"><span class="label">${k} ${v}</span>${C.pips(v)}</div>`).join("")}</div>
<div class="row"><div class="pedals" aria-label="Throttle 100%, brake 0%"><span><i style="height:100%"></i></span><span><i style="height:0%"></i></span></div><div class="pedals" aria-label="Throttle 0%, brake 80%"><span><i style="height:0%"></i></span><span><i style="height:80%"></i></span></div>
<span style="--team:#d1f425;width:84px">${C.bat(0.68, true)}</span><span style="width:84px">${C.bat(0.33)}</span>${C.drsDot("on")}${C.drsDot("avail")}${C.drsDot("")}</div>`;

const counts = `<div class="countdown" id="cd">49:58<small>to qualifying</small></div>
<div id="lights">${C.lights(3)}</div>
<div class="row"><button class="btn btn--sm" id="go">Run the start sequence</button></div>
<h2>Sparkline</h2>
<div style="--team:#ff2d55">${C.sparkline([0, 25, 43, 58, 83, 101, 126, 144, 169, 187, 212], { w: 240, h: 48, dot: true, mid: true, label: "sid: points over the season" })}</div>
<div class="row" style="gap:16px"><span style="--team:#ffb800">${C.sparkline([0, 18, 33, 51, 63, 81, 99, 112], { label: "will" })}</span><span style="--team:#00c2ff">${C.sparkline([0, 12, 12, 22, 40, 41, 53, 61], { area: false, label: "logan" })}</span></div>
<h2>Toast</h2><div class="row"><button class="btn btn--sm" id="toastok">Show a toast</button><button class="btn btn--sm" id="toastbad">Show an error</button></div>`;

const banners = [
  { kind: "pass", color: TEAMS.nathan, html: "<b>NATHAN 2</b> takes P5 from <b>LOGAN 1</b>", sub: "Turn 4 · lap 23" },
  { kind: "sc", text: "Stopped car at Turn 11 · RIAAN 3" },
  { kind: "rain", text: "Light rain from lap 34 · track 12% wet and rising" },
  { kind: "fastest", html: "<b>SID 1</b> · 56.083 · lap 29" },
  { kind: "pit", html: "<b>LOGAN 3</b> · 2.4 s stationary · parked 0.3 m off the mark" },
  { kind: "deploy", color: TEAMS.ohhorizon, html: "<b>OHHORIZON 1</b> · 4.0 MJ attack lap · DRS open" },
  { kind: "contact", html: "<b>WILL 1</b> and <b>RIAAN 2</b> · Turn 7" },
];
const bannerBlk = `${banners.map((b) => C.banner(b)).join("")}
<p class="note">Overtake and battery banners take the colour of the team that made the move. Caution, rain, fastest lap and pit stops use fixed status colours. On the broadcast one shows at a time from a priority queue (<code>BannerStack</code>).</p>
<div class="stage" id="bstage" aria-label="Banner preview"></div>
<div class="row"><button class="btn btn--sm" id="play">Play the queue</button></div>`;

const modalBlk = `<div class="modal" style="width:100%;animation:none;--team:#ff2d55;--team-ink:#fff">
  <div class="modal__h"><h2>Car setup</h2><span class="muted">57.25 / 60 pts</span></div>
  ${[["Downforce", 6], ["Drag", 4], ["Battery", 6], ["Tyre care", 5], ["Weight", 4]].map(([k, v]) => `<label class="slider"><span>${k}</span><input type="range" min="0" max="10" value="${v}" style="--fill:${v * 10}%" aria-label="${k}"><b>${v}</b></label>`).join("")}
  <div class="muted" style="font-size:13px">Locks when qualifying starts at 15:30.</div>
  <div class="modal__actions"><button class="btn btn--ghost">Cancel</button><button class="btn btn--team" id="openmodal">Open as a real modal</button></div>
</div>
<p class="note">The team colour shows up in your own controls: here sid's red on the save button and slider fill.</p>`;

const cardTable = `<div class="cardcol">
  <div class="card card--raised card--pad-sm"><span class="label">Next race</span><b style="font-size:20px">15:30 · Mixed</b><span class="muted" style="font-size:13px">Track revealed at ~15:05</span></div>
  <div class="table-wrap"><table class="tbl tbl--compact"><thead><tr><th class="c">POS</th><th class="l">TEAM</th><th>POINTS</th><th>WINS</th><th class="l">LAST 5</th><th class="l">SEASON</th></tr></thead><tbody>
    <tr style="--team:#ff2d55"><td class="pos">1</td><td class="l"><div class="team"><i class="tick"></i><div><b>sid</b><small>API v2</small></div></div></td><td class="big">884</td><td>13</td><td class="l">${C.form([1, 3, 1, 2, 1])}</td><td class="l">${C.sparkline([0, 80, 190, 300, 420, 560, 700, 884], { w: 100, h: 24 })}</td></tr>
    <tr style="--team:#ffb800"><td class="pos">2</td><td class="l"><div class="team"><i class="tick"></i><div><b>will</b><small>API v2</small></div></div></td><td class="big">669</td><td>6</td><td class="l">${C.form([2, 1, 4, null, 3])}</td><td class="l">${C.sparkline([0, 60, 150, 240, 330, 430, 540, 669], { w: 100, h: 24 })}</td></tr>
  </tbody></table></div></div>
<div class="row"><div style="width:240px">${C.trackMap([[0, 0], [400, 0], [600, 120], [560, 300], [300, 260], [160, 380], [-60, 300], [-120, 120]], "Sample track outline")}</div><div style="width:240px"><div class="trackmap trackmap--hidden">Revealed at ~15:05</div></div></div>`;

const sheet = `<div class="sheet-demo"><div class="sheet" style="position:absolute"><div class="sheet__handle"></div>
  <div class="sheet__tabs" role="tablist"><button role="tab">Car</button><button class="on" role="tab" aria-selected="true">Standings</button><button role="tab">Race control</button></div>
  <div class="sheet__body">${C.towerRow({ id: 1, pos: 1, color: TEAMS.sid, owner: "SID", num: 3, gapHTML: "Leader", tyre: "medium", soc: 0.74 })}${C.towerRow({ id: 2, pos: 2, color: TEAMS.will, owner: "WILL", num: 2, gapHTML: "+1.8", tyre: "hard", soc: 0.61 })}${C.towerRow({ id: 3, pos: 8, color: TEAMS.riaan, owner: "RIAAN", num: 2, gapHTML: "+4.2", tyre: "hard", soc: 0.52, cls: "own" })}</div>
</div></div><p class="note">Mobile only: the tower shrinks to the top 3 plus your cars, and everything else lives in this sheet.</p>`;

document.getElementById("gal").innerHTML = [
  blk("Type · Titillium Web", type),
  blk("Neutrals", swatches([["--ink-0", "page"], ["--ink-1", "card"], ["--ink-2", "raised"], ["--ink-3", "line"], ["--line-2"], ["--line-3"], ["--text-3"], ["--text-2"], ["--text"]])
    + "<h2>Semantic</h2>" + swatches([["--good", "PB, DRS, gain"], ["--fastest", "overall best"], ["--caution", "SC, yellow"], ["--alert", "live, out, loss"], ["--info", "rain"]])),
  blk("Tyres", tyres + "<h2>Accent = the team colour</h2>" + teams),
  blk("Spacing · 4-pt", spacing),
  blk("Timing tower row · states", tower, "wide"),
  blk("Chips and flags", chips),
  blk("Buttons and controls", buttons),
  blk("Meters, setup, pedals", meters),
  blk("Countdown and start lights", counts),
  blk("Banners · driven by server events", bannerBlk, "wide"),
  blk("Modal · car setup", modalBlk),
  blk("Card and table", cardTable, "wide"),
  blk("Bottom sheet", sheet),
].join("");

// ---- behaviour demos
let left = 49 * 60 + 58;
setInterval(() => { left = left > 0 ? left - 1 : 49 * 60 + 58; document.getElementById("cd").innerHTML = `${countdown(left)}<small>to qualifying</small>`; }, 1000);
document.getElementById("go").addEventListener("click", () => {
  let n = 0; const el = document.getElementById("lights");
  const step = () => { el.innerHTML = C.lights(n); if (n++ < 5) setTimeout(step, 1000); else setTimeout(() => { el.innerHTML = C.lights(0); }, 900); };
  step();
});
document.getElementById("flash").addEventListener("click", () => {
  const r = document.querySelector('.tw-demo [data-id="11"]');
  r.classList.remove("trow--up"); void r.offsetWidth; r.classList.add("trow--up");
});
const stack = new C.BannerStack(document.getElementById("bstage"), 2400);
document.getElementById("play").addEventListener("click", () => banners.forEach((b) => stack.push(b)));
document.getElementById("toastok").addEventListener("click", () => C.toast("Deployed sid_v2.py · all 3 cars restart at the next break"));
document.getElementById("toastbad").addEventListener("click", () => C.toast("Uploads open in the break (in 14:02)", true));
document.getElementById("openmodal").addEventListener("click", () => {
  const m = C.modal(`<div style="--team:#ff2d55;--team-ink:#fff;display:contents"><div class="modal__h"><h2>Car setup</h2><span class="muted">57.25 / 60 pts</span></div>
    <p class="muted" style="margin:0">Esc, Cancel or a click outside closes this.</p><div class="modal__actions"><button class="btn btn--ghost" data-close>Cancel</button><button class="btn btn--team" data-close>Lock in setup</button></div></div>`, { label: "Car setup" });
  m.el.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", m.close));
});
document.querySelectorAll(".slider input").forEach((i) => i.addEventListener("input", () => { i.style.setProperty("--fill", i.value * 10 + "%"); i.nextElementSibling.textContent = i.value; }));
