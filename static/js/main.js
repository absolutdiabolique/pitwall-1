// PITWALL client entry: top bar, routes, live feed, accounts.
import { S, on, phase, serverNow, myCars, local } from "./store.js";
import { start, api } from "./net.js";
import { route, startRouter, navigate } from "./router.js";
import { refreshMe, openLogin, openScript, openSetup, openLivery, openPractice, openVerify, logout } from "./ui/account.js";
import { authConfig } from "./ui/google.js";
import { at, until, esc, hhmm, countdown, cap, pct } from "./fmt.js";
import { icon, toastErr } from "./ui/components.js";
import "./track.js";   // site analytics (what people click and watch), see analytics.py

route("/", () => import("./ui/broadcast.js"), { name: "live" });
route("/practice", () => import("./ui/broadcast.js"), { name: "live" });   // same full-screen layout as the race
if (/^\/practice\/?$/.test(location.pathname)) S.feed = "/practice";   // this page shows the practice track's feed
route("/race-b", () => import("./ui/broadcast.js"), { name: "live" });     // Race B: the teams outside the top 11
if (/^\/race-b\/?$/.test(location.pathname)) S.feed = "/race-b";
route("/schedule", () => import("./ui/pages/schedule.js"), { name: "schedule" });
route("/standings", () => import("./ui/pages/standings.js"), { name: "standings" });
route("/markets", () => import("./ui/pages/markets.js"), { name: "markets" });
route("/team/:name", () => import("./ui/pages/team.js"), { name: "team" });
route("/race/:id", () => import("./ui/pages/race.js"), { name: "race" });
route("/rules", () => import("./ui/pages/docs.js").then((m) => ({ mount: m.rules })), { name: "rules" });
route("/docs/api", () => import("./ui/pages/docs.js").then((m) => ({ mount: m.apiV2 })), { name: "docs" });
route("/docs/api/v2", () => import("./ui/pages/docs.js").then((m) => ({ mount: m.apiV2 })), { name: "docs" });
route("/docs/api/v1", () => import("./ui/pages/docs.js").then((m) => ({ mount: m.apiV1 })), { name: "docs" });
route("/404", () => import("./ui/pages/docs.js").then((m) => ({ mount: m.notFound })), { name: "404", notFound: true });

// ---------------------------------------------------------------- top bar
const bar = document.getElementById("topbar");
const NAV = [["/", "Live"], ["/race-b", "Race B"], ["/practice", "Practice"], ["/schedule", "Schedule"], ["/standings", "Standings"], ["/markets", "Markets"], ["/rules", "Rules"], ["/docs/api/v2", "API"]];
bar.innerHTML = `<a class="wordmark" href="/" aria-label="PITWALL home">PIT<b>WALL</b></a>
  <nav class="topbar__nav" aria-label="Site"><div class="pills">${NAV.map(([h, n]) => `<a href="${h}">${n}</a>`).join("")}</div></nav>
  <div class="topbar__sp"></div>
  <div class="topbar__race glass" id="racebar" hidden></div>
  <div class="topbar__acct" id="acct"></div>
  <button class="btn btn--icon topbar__menu" id="menubtn" aria-label="Menu" aria-expanded="false">${icon.menu}</button>`;
const navLinks = [...bar.querySelectorAll(".topbar__nav a")];
function markNav() {
  const p = location.pathname;
  navLinks.forEach((a) => {
    const h = a.getAttribute("href");
    const on = h === "/" ? p === "/" : p.startsWith(h) || (h === "/standings" && p.startsWith("/team")) || (h === "/schedule" && p.startsWith("/race")) || (h.startsWith("/docs") && p.startsWith("/docs"));
    a.toggleAttribute("aria-current", on); if (on) a.setAttribute("aria-current", "page");
  });
  document.body.classList.remove("menu-open"); bar.querySelector("#menubtn").setAttribute("aria-expanded", "false");
}
window.addEventListener("pw:route", markNav);
bar.querySelector("#menubtn").addEventListener("click", (e) => {
  const open = document.body.classList.toggle("menu-open");
  e.currentTarget.setAttribute("aria-expanded", String(open));
});

// race-state bar: lap X/50, flag, weather, next race
const raceBar = bar.querySelector("#racebar");
function paintRaceBar() {
  const s = S.latest;
  if (!s) { raceBar.hidden = S.conn !== "offline"; raceBar.innerHTML = S.conn === "offline" ? `<div><span class="dot dot--alert"></span>Server offline</div>` : ""; return; }
  const ph = phase(s), r = s.race || {}, now = serverNow();
  const parts = [];
  if (S.feed === "/practice") {   // the practice track
    const html = `<div><span class="big">Practice</span></div><div class="hide-sm"><span class="muted">${esc(s.track_name || "Classic")} ·</span>${s.cars.length} car${s.cars.length === 1 ? "" : "s"}<span class="muted">· not scored</span></div>`;
    raceBar.hidden = false;
    if (raceBar._h !== html) { raceBar.innerHTML = html; raceBar._h = html; }
    return;
  }
  if (S.feed === "/race-b") parts.push(`<div><span class="big">Race B</span></div>`);
  if (ph === "race") parts.push(`<div><span class="label">Lap</span><span class="big">${r.lap ?? (Math.max(0, ...s.cars.map((c) => c.laps || 0)) + 1)}${r.laps_total ? `<span class="muted"> / ${r.laps_total}</span>` : ""}</span></div>`);
  else {
    const far = !r.next || r.next.quali_at - now > 2 * 3600;   // "Overnight" only when racing is hours away
    parts.push(`<div><span class="big">${ph === "quali" ? "Qualifying" : ph === "grid" ? "Grid" : ph === "results" ? "Results" : ph === "overnight" && far ? "Overnight" : ph === "break" || ph === "overnight" ? "Break" : cap(ph)}</span></div>`);
  }
  const sc = s.sc && s.sc.on, flag = r.flag;
  parts.push(`<div><span class="flag${sc ? " flag--sc" : flag ? " flag--chequered" : ""}"></span>${sc ? (s.sc.ending ? "SC in this lap" : "Safety car") : flag ? "Chequered" : "Green"}</div>`);
  if (s.weather) {
    const w = s.weather, wet = w.wetness > 0.05;
    parts.push(`<div class="hide-sm">${w.rain > 0.1 ? icon.rain : icon.cloud}${w.rain > 0.1 ? "Rain" : wet ? "Drying" : "Dry"}${wet ? `<span class="muted">· ${pct(w.wetness)}% wet</span>` : ""}</div>`);
  }
  if (!S.feed && s.race_b && (s.race_b.phase === "grid" || s.race_b.phase === "race"))
    parts.push(`<div class="hide-sm"><a class="plain" href="/race-b" data-external><span class="muted">Race B</span>${s.race_b.phase === "race" && s.race_b.lap ? "L" + s.race_b.lap : "Grid"}</a></div>`);
  if (r.next && (ph === "break" || ph === "overnight" || ph === "results"))
    parts.push(`<div class="hide-sm"><span class="muted">Qualifying</span>${at(r.next.quali_at)}<span class="muted">· ${until(r.next.quali_at - now)}</span></div>`);
  if (S.sample) parts.push(`<div><span class="sample">Sample data</span></div>`);
  const html = parts.join("");
  raceBar.hidden = false;
  if (raceBar._h !== html) { raceBar.innerHTML = html; raceBar._h = html; }
}
on("state", paintRaceBar);
on("conn", paintRaceBar);
setInterval(paintRaceBar, 1000);

// account
const acct = bar.querySelector("#acct");
let googleOn = false;
function paintAcct() {
  if (!S.auth.user) {
    acct.innerHTML = `<button class="btn btn--ghost btn--sm" data-a="signup">Sign up</button><button class="btn btn--primary btn--sm" data-a="login">Log in</button>`;
    return;
  }
  const color = myCars()[0]?.color || "var(--text-2)";
  acct.innerHTML = `<div class="menu"><button class="acct glass" data-a="menu" aria-haspopup="true" aria-expanded="false"><i style="background:${esc(color)}"></i>${esc(S.auth.user)}${icon.chevronD}</button>
    <div class="menu__list glass" hidden role="menu">
      <button role="menuitem" data-a="script">My script</button><button role="menuitem" data-a="practice">Practice</button><button role="menuitem" data-a="setup">Car setup</button><button role="menuitem" data-a="livery">Livery</button><a role="menuitem" href="/markets">Markets</a>
      <a role="menuitem" href="/team/${encodeURIComponent(S.auth.user)}">My team</a>
      ${S.auth.verified ? `<span role="menuitem" class="muted" aria-disabled="true">Verified ✓</span>` : googleOn ? `<button role="menuitem" data-a="verify">Verify with Google</button>` : ""}
      ${S.auth.admin ? `<hr><button role="menuitem" data-a="pause">Pause / resume</button><button role="menuitem" data-a="speed">Sim speed…</button>` : ""}
      <hr><button role="menuitem" data-a="logout">Log out</button></div></div>`;
}
acct.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-a]"); if (!b) return;
  const list = acct.querySelector(".menu__list");
  const close = () => { if (list) { list.hidden = true; acct.querySelector('[data-a="menu"]').setAttribute("aria-expanded", "false"); } };
  switch (b.dataset.a) {
    case "login": return openLogin(false);
    case "signup": return openLogin(true);
    case "menu": list.hidden = !list.hidden; b.setAttribute("aria-expanded", String(!list.hidden)); return;
    case "script": close(); return openScript();
    case "practice": close(); return openPractice();
    case "setup": close(); return openSetup();
    case "livery": close(); return openLivery();
    case "verify": close(); return openVerify();
    case "logout": close(); return logout();
    case "pause": close(); return api("/api/control", { action: S.latest && S.latest.paused ? "resume" : "pause" }).catch(toastErr);
    case "speed": {
      close();
      const v = Number(window.prompt ? window.prompt("Sim speed (0.1 to 50)", "1") : 1);
      if (isFinite(v) && v > 0) api("/api/control", { action: "speed", value: Math.min(50, Math.max(0.1, v)) }).then(() => api("/api/control", { action: "resume" })).catch(toastErr);
    }
  }
});
document.addEventListener("click", (e) => { if (!e.target.closest(".menu")) { const l = acct.querySelector(".menu__list"); if (l) l.hidden = true; } });
on("auth", paintAcct);
on("state", () => { if (S.auth.user && !acct._colored && myCars().length) { acct._colored = true; paintAcct(); } });

// ---------------------------------------------------------------- boot
paintAcct();
startRouter(document.getElementById("view"));
start().then(refreshMe).then(() => authConfig()).then((c) => { googleOn = !!c.google_client_id; verifyBy = c.verify_by || null; paintAcct(); paintVerify(); });

// "verify by" banner: logged-in players who haven't linked Google yet (the site's deadline comes from the server)
let verifyBy = null;
const vb = document.createElement("div");
vb.className = "verify-strip glass"; vb.hidden = true; vb.setAttribute("role", "status");
document.body.append(vb);
function paintVerify() {
  const snoozed = Number(local.get("pw_verify_snooze") || 0) > Date.now();
  const show = !!(googleOn && verifyBy && S.auth.user && !S.auth.verified && (!snoozed || S.auth.benched));
  vb.hidden = !show;
  if (!show) return;
  const d = new Date(verifyBy);
  const when = d.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const left = Math.max(0, Math.ceil((d - Date.now()) / 86400000));
  if (S.auth.benched || d <= Date.now()) {
    vb.innerHTML = `<span><b>Your team is benched until you verify with Google.</b> <span class="muted">Your cars, script and coins are safe; verify and you're back from the next qualifying.</span></span>
    <button class="btn btn--primary btn--sm" data-v>Verify now</button>`;
    return;
  }
  vb.innerHTML = `<span><b>Verify your account with Google by ${esc(when)}</b> <span class="muted">(${left === 0 ? "today" : left === 1 ? "1 day left" : left + " days left"}). One Google account per player.</span></span>
    <button class="btn btn--primary btn--sm" data-v>Verify now</button><button class="btn btn--ghost btn--sm" data-x aria-label="Hide for today">✕</button>`;
}
vb.addEventListener("click", (e) => {
  if (e.target.closest("[data-v]")) return openVerify();
  if (e.target.closest("[data-x]")) { local.set("pw_verify_snooze", String(Date.now() + 12 * 3600e3)); paintVerify(); }
});
on("auth", paintVerify);
if (new URLSearchParams(location.search).has("signup")) { history.replaceState(null, "", location.pathname); openLogin(true); }
if (location.pathname === "/rules/" ) navigate("/rules", { replace: true });
if (location.pathname === "/bets") navigate("/markets", { replace: true });
