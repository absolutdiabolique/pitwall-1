// Accounts and your bot: log in / sign up, the script editor, uploads, car setup.
import { S, emit, local, myCars } from "../store.js";
import { api } from "../net.js";
import { modal, toast, toastErr, teamStyle } from "./components.js";
import { esc } from "../fmt.js";

export async function refreshMe() {
  if (!S.auth.token) { S.auth.user = null; S.auth.admin = false; return emit("auth", S.auth); }
  try {
    const me = await api("/api/me");
    if (!me.user) { S.auth.token = null; local.set("pw_token", null); }
    S.auth.user = me.user || null; S.auth.admin = !!me.admin;
  } catch { /* offline: keep the token */ }
  emit("auth", S.auth);
}

setInterval(async () => {   // your bot's print() output and errors, while you're watching
  if (!S.auth.user || document.hidden) return;
  try { S.myStatus = await api("/api/my/status"); } catch { S.myStatus = null; }
}, 4000);

export function openLogin(signup = false) {
  const m = modal(`<form class="acct" novalidate>
    <div class="modal__h"><h2></h2></div>
    <label class="field">Username<input class="input" name="user" autocomplete="username" spellcheck="false" autocapitalize="off" maxlength="16" required></label>
    <label class="field">Password<input class="input" name="pass" type="password" required></label>
    <label class="field" data-su>Confirm password<input class="input" name="pass2" type="password" autocomplete="new-password"></label>
    <p class="muted" data-su style="margin:0;font-size:13px">3–16 letters, numbers or _ · password 8+ characters. You get 2 cars, both driven by the script you upload.</p>
    <p class="err" hidden></p>
    <div class="modal__actions"><button type="button" class="btn btn--ghost" data-close>Cancel</button><button type="submit" class="btn btn--primary"></button></div>
    <p class="muted" style="margin:0;font-size:13px"><span data-sw></span> <a href="#" data-toggle></a></p></form>`, { label: "Log in" });
  const f = m.el.querySelector("form");
  const set = (on) => {
    signup = on;
    f.querySelector("h2").textContent = on ? "Create an account" : "Log in";
    f.querySelectorAll("[data-su]").forEach((x) => { x.hidden = !on; });
    f.querySelector('[type="submit"]').textContent = on ? "Sign up" : "Log in";
    f.pass.autocomplete = on ? "new-password" : "current-password";
    f.querySelector("[data-sw]").textContent = on ? "Have an account?" : "New here?";
    f.querySelector("[data-toggle]").textContent = on ? "Log in" : "Sign up";
  };
  set(signup);
  f.user.focus();
  f.querySelector("[data-close]").addEventListener("click", m.close);
  f.querySelector("[data-toggle]").addEventListener("click", (e) => { e.preventDefault(); set(!signup); });
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = f.querySelector(".err");
    try {
      if (signup && f.pass.value !== f.pass2.value) throw new Error("Passwords don't match");
      const j = await api(signup ? "/api/signup" : "/api/login", { user: f.user.value, password: f.pass.value });
      S.auth = { token: j.token, user: j.user, admin: !!j.admin };
      local.set("pw_token", j.token);
      m.close(); emit("auth", S.auth);
      toast(myCars().length ? `Welcome back, ${j.user}` : `Logged in as ${j.user}. Open My script and deploy to put your cars on track.`);
    } catch (x) { err.hidden = false; err.textContent = x.message; }
  });
}

export async function logout() {
  await api("/api/logout", {}).catch(() => {});
  S.auth = { token: null, user: null, admin: false }; S.myStatus = null; local.set("pw_token", null);
  emit("auth", S.auth);
}

export async function openScript() {
  if (!S.auth.user) return openLogin(false);
  let code;
  try { code = (await api("/api/my/bot")).code || (await api("/api/template")).code; } catch (e) { return toastErr(e); }
  scriptEditor({
    title: `bots/${S.auth.user}.py`, code, label: "Script editor", deployLabel: "Deploy ⌘S", setup: true,
    deploy: (src) => api("/api/my/bot", { code: src }).then(() => "deployed"),
    log: () => {
      const st = S.myStatus && S.myStatus.cars ? Object.values(S.myStatus.cars) : [];
      const e1 = st.find((x) => x.err);
      return { err: !!e1, text: e1 ? e1.err : st.flatMap((x) => x.log || []).slice(-8).join("\n") };
    },
  });
}

/** Practice: one car on the Classic track, all day, separate from the races (its own server; nothing is scored).
 *  Saving here never touches your race script. */
export async function openPractice() {
  if (!S.auth.user) return openLogin(false);
  let me, code;
  try {
    me = await api("/api/practice/me");
    code = me.code ?? ((await api("/api/my/bot")).code || (await api("/api/template")).code);
  } catch (e) { return toastErr(e); }
  let car = me.car, running = me.running;
  const stopBtn = `<button class="btn btn--ghost" data-stop ${running ? "" : "hidden"}>Stop</button>`;
  const ed = scriptEditor({
    title: `practice/${S.auth.user}.py`, code, label: "Practice script", deployLabel: (running ? "Restart" : "Run in practice") + " ⌘S",
    note: `Practice runs on the Classic track all day, apart from the races: nothing here counts, and your race script isn't touched. Saving restarts your car with the new code. ${me.cars}/${me.max} cars on track; a car stops 24 h after its last save.`,
    extra: stopBtn,
    deploy: async (src) => {
      await api("/api/practice/bot", { code: src });
      running = true; ed.el.querySelector("[data-stop]").hidden = false; ed.setDeployLabel("Restart ⌘S");
      if (!location.pathname.startsWith("/practice")) toast("Your car is on the practice track. Open Practice in the top bar to watch it.");
      return "running";
    },
    log: () => {
      if (!running) return { err: false, text: "Not running. Save to put your car on the practice track." };
      if (!car) return { err: false, text: "Starting…" };
      const head = `${car.status === "track" ? "On track" : car.status === "boxed" ? "In the pits" : cap1(car.status || "")} · lap ${car.laps + 1}${car.best ? " · best " + car.best.toFixed(3) + " s" : ""}${car.ms != null ? ` · drive() ${(+car.ms).toFixed(2)} ms` : ""}`;
      return { err: !!car.err, text: car.err ? car.err : [head, ...(car.log || []).slice(-8)].join("\n") };
    },
  });
  ed.el.querySelector("[data-stop]").addEventListener("click", async () => {
    try { await api("/api/practice/stop", {}); running = false; car = null; ed.el.querySelector("[data-stop]").hidden = true; ed.setDeployLabel("Run in practice ⌘S"); ed.status("stopped"); toast("Your practice car is off the track"); }
    catch (x) { toastErr(x); }
  });
  const iv = setInterval(async () => {
    if (!document.body.contains(ed.el)) return clearInterval(iv);
    try { const j = await api("/api/practice/me"); car = j.car; running = j.running; } catch {}
  }, 2000);
}
const cap1 = (t) => t.charAt(0).toUpperCase() + t.slice(1).replace(/_/g, " ");

/** The code editor modal shared by the race script and the practice script. */
function scriptEditor({ title, code, label, deployLabel, deploy, log, note = "", extra = "", setup = false }) {
  const color = myCars()[0]?.color || "#eef1f5";   // no car yet: a neutral button (team colour once you have one)
  const m = modal(`<div class="ed" style="${teamStyle(color)}">
    <div class="modal__h"><h2>${esc(title)}</h2><span class="muted ed__status"></span></div>
    ${note ? `<p class="muted ed__note">${esc(note)}</p>` : ""}
    <div class="ed__body"><pre class="ed__gutter" aria-hidden="true"></pre><textarea class="ed__code" spellcheck="false" autocapitalize="off" autocomplete="off" aria-label="Bot script"></textarea></div>
    <pre class="ed__log" aria-label="Your bot's output"></pre>
    <p class="err" hidden></p>
    <div class="modal__actions"><label class="btn btn--ghost">Upload .py<input type="file" accept=".py" hidden></label>${setup ? `<button class="btn btn--ghost" data-setup>Car setup</button>` : ""}${extra}<button class="btn" data-close>Close</button><button class="btn btn--team" data-deploy>${esc(deployLabel)}</button></div></div>`, { wide: true, label });
  const ed = m.el.querySelector(".ed__code"), gut = m.el.querySelector(".ed__gutter"), status = m.el.querySelector(".ed__status"), err = m.el.querySelector(".err");
  const logEl = m.el.querySelector(".ed__log");
  const sync = () => { gut.textContent = Array.from({ length: ed.value.split("\n").length }, (_, i) => i + 1).join("\n"); gut.scrollTop = ed.scrollTop; };
  ed.value = code; sync(); ed.focus(); ed.setSelectionRange(0, 0);
  ed.addEventListener("input", sync);
  ed.addEventListener("scroll", () => { gut.scrollTop = ed.scrollTop; });
  const run = async (src = ed.value, name = "your script") => {
    status.textContent = "saving…";
    try { const what = await deploy(src); status.textContent = what + " " + new Date().toLocaleTimeString(); err.hidden = true; toast(`${what === "deployed" ? "Deployed" : "Running"} ${name}`); }
    catch (x) { status.textContent = ""; err.hidden = false; err.textContent = x.message; }
  };
  ed.addEventListener("keydown", (e) => {
    if (e.key === "Tab") { e.preventDefault(); ed.setRangeText("    ", ed.selectionStart, ed.selectionEnd, "end"); sync(); }
    else if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); run(); }
  });
  m.el.querySelector("[data-deploy]").addEventListener("click", () => run());
  m.el.querySelector("[data-close]").addEventListener("click", m.close);
  if (setup) m.el.querySelector("[data-setup]").addEventListener("click", () => openSetup());
  m.el.querySelector('input[type="file"]').addEventListener("change", async (e) => {
    const f = e.target.files[0]; e.target.value = ""; if (!f) return;
    const src = await f.text(); ed.value = src; sync(); run(src, f.name);
  });
  const showLog = () => {
    const { err: bad, text } = log();
    logEl.classList.toggle("err", bad);
    logEl.textContent = text || "print() output from your bot shows up here.";
  };
  showLog();
  const iv = setInterval(() => { if (!document.body.contains(m.el)) clearInterval(iv); else showLog(); }, 1000);
  return { el: m.el, close: m.close, status: (t) => { status.textContent = t; }, setDeployLabel: (t) => { m.el.querySelector("[data-deploy]").textContent = t; } };
}

/** Car setup for API v2 cars: five 0-10 levels; level L costs L*L/4 + L points of a 60-point budget. */
export async function openSetup() {
  if (!S.auth.user) return openLogin(false);
  const KEYS = [["downforce", "Downforce"], ["drag", "Drag"], ["battery", "Battery"], ["tyres", "Tyre care"], ["weight", "Weight"]];
  const cur = myCars()[0]?.setup || {};
  const lv = Object.fromEntries(KEYS.map(([k]) => [k, typeof cur[k] === "number" ? cur[k] : 5]));
  const cost = () => KEYS.reduce((a, [k]) => a + lv[k] * lv[k] / 4 + lv[k], 0);
  const color = myCars()[0]?.color || "#eef1f5";
  const m = modal(`<div style="${teamStyle(color)};display:contents">
    <div class="modal__h"><h2>Car setup</h2><span class="muted" data-cost></span></div>
    ${KEYS.map(([k, n]) => `<label class="slider"><span>${n}</span><input type="range" min="0" max="10" step="1" name="${k}" value="${lv[k]}" style="--fill:${lv[k] * 10}%" aria-label="${n}"><b>${lv[k]}</b></label>`).join("")}
    <label class="field" style="flex-direction:row;align-items:center;gap:8px"><input type="checkbox" name="locked"> Lock this setup (your bot's setup() is ignored)</label>
    <p class="muted" style="margin:0;font-size:13px">Changes apply in the break and lock when qualifying starts. API v1 bots always run the neutral setup.</p>
    <p class="err" hidden></p>
    <div class="modal__actions"><button class="btn btn--ghost" data-close>Cancel</button><button class="btn btn--team" data-save>Save setup</button></div></div>`, { label: "Car setup" });
  const costEl = m.el.querySelector("[data-cost]"), save = m.el.querySelector("[data-save]");
  const upd = () => { const c = cost(); costEl.textContent = `${c.toFixed(2)} / 60 pts`; costEl.classList.toggle("err", c > 60); save.disabled = c > 60; };
  upd();
  m.el.querySelectorAll('input[type="range"]').forEach((i) => i.addEventListener("input", () => {
    lv[i.name] = +i.value; i.style.setProperty("--fill", i.value * 10 + "%"); i.nextElementSibling.textContent = i.value; upd();
  }));
  m.el.querySelector("[data-close]").addEventListener("click", m.close);
  save.addEventListener("click", async () => {
    try { await api("/api/my/setup", { levels: lv, locked: m.el.querySelector('[name="locked"]').checked }); toast("Setup saved"); m.close(); }
    catch (x) { const e = m.el.querySelector(".err"); e.hidden = false; e.textContent = x.status === 404 ? "This server doesn't take setups yet (it arrives with the v2 race server)." : x.message; }
  });
}

/** Livery: a PNG painted on your cars (any time, races included). Template download, 3D preview, upload, remove. */
export async function openLivery() {
  if (!S.auth.user) return openLogin(false);
  const LIMIT = 256 * 1024;
  const color = myCars()[0]?.color || S.teamColors?.[S.auth.user] || "#c8ccd2";
  const m = modal(`<div style="${teamStyle(color)};display:contents">
    <div class="modal__h"><h2>Livery</h2><span class="muted" data-st></span></div>
    <div class="liv__view" aria-label="Your car, drag to turn it"><span class="muted liv__load">Loading the car…</span></div>
    <p class="muted" style="margin:0;font-size:13px">Download the template, paint inside the outlines in any image editor, and upload it. Transparent areas show your team colour. A 1024 × 1024 PNG up to 256 KB; other images are scaled to fit. Your cars repaint straight away, mid-race too.</p>
    <p class="err" hidden></p>
    <div class="modal__actions"><button class="btn btn--ghost" data-tpl>Download template</button><button class="btn btn--ghost" data-rm hidden>Remove livery</button>
      <label class="btn btn--ghost">Choose image<input type="file" accept="image/png,image/jpeg,image/webp" hidden></label>
      <button class="btn" data-close>Close</button><button class="btn btn--team" data-up disabled>Upload</button></div></div>`, { wide: true, label: "Livery" });
  const $ = (q) => m.el.querySelector(q);
  const err = $(".err"), st = $("[data-st]"), up = $("[data-up]"), rm = $("[data-rm]");
  const fail = (x) => { err.hidden = false; err.textContent = x.message || String(x); };
  const lib = () => import("../three/livery.js");
  let view = null, shown = null, blob = null;
  const show = (t) => { shown = t; view?.setTexture(t); };   // what the preview should show (applied once it's loaded)
  const status = (cur) => { rm.hidden = !cur; st.textContent = cur ? "Livery on" : "Plain team colour"; };

  $("[data-close]").addEventListener("click", m.close);
  $("[data-tpl]").addEventListener("click", async () => {
    try {
      const c = await (await lib()).buildTemplate();
      const a = Object.assign(document.createElement("a"), { href: c.toDataURL("image/png"), download: "pitwall-livery-template.png" });
      document.body.append(a); a.click(); a.remove();
    } catch (x) { fail(x); }
  });
  const encode = (img, n) => new Promise((res) => {
    const c = document.createElement("canvas"); c.width = c.height = n;
    c.getContext("2d").drawImage(img, 0, 0, n, n);
    c.toBlob((b) => res({ b, c }), "image/png");
  });
  $('input[type="file"]').addEventListener("change", async (e) => {
    const f = e.target.files[0]; e.target.value = ""; if (!f) return;
    err.hidden = true; up.disabled = true; blob = null;
    try {
      const img = await createImageBitmap(f);
      const exact = f.type === "image/png" && f.size <= LIMIT && img.width === img.height && (img.width === 1024 || img.width === 512);
      let { b, c } = await encode(img, 1024);
      if (!exact && b.size > LIMIT) ({ b, c } = await encode(img, 512));
      if (!exact && b.size > LIMIT) throw new Error(`That image is too detailed to fit in 256 KB as a PNG (${Math.round(b.size / 1024)} KB at 512 × 512). Flat colours compress far better than photos.`);
      blob = exact ? f : b;
      const [L, THREE] = await Promise.all([lib(), import("three")]);
      show(L.prepTexture(new THREE.CanvasTexture(c)));
      st.textContent = `${f.name} · ${Math.round(blob.size / 1024)} KB · not uploaded yet`;
      up.disabled = false;
    } catch (x) { fail(x); }
  });
  up.addEventListener("click", async () => {
    if (!blob) return;
    up.disabled = true; err.hidden = true;
    try {
      const r = await fetch(S.api + "/api/my/livery", { method: "POST", headers: { "Content-Type": "image/png", Authorization: "Bearer " + S.auth.token }, body: blob });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(r.status === 404 ? "This server doesn't take liveries yet." : j.error || r.statusText);
      blob = null; status(j.livery);
      toast("Livery uploaded: your cars repaint within a second");
    } catch (x) { up.disabled = false; fail(x); }
  });
  rm.addEventListener("click", async () => {
    try {
      await api("/api/my/livery/remove", {});
      blob = null; up.disabled = true; status(null); show(null);
      toast("Livery removed");
    } catch (x) { fail(x); }
  });

  // load the current livery and the 3D preview in the background
  api("/api/me").then(async (me) => {
    if (blob || shown) return;           // they already picked something
    status(me.livery);
    if (me.livery) { const t = await (await lib()).liveryTexture(`${S.api}/api/livery/${encodeURIComponent(S.auth.user)}.png?v=${me.livery}`); if (!blob && !shown) show(t); }
  }).catch(() => {});
  try {
    const L = await lib();
    const v = await L.mountPreview($(".liv__view"), color);
    if (!document.body.contains(m.el)) return v.dispose();
    view = v; $(".liv__load")?.remove();
    if (shown) view.setTexture(shown);
    const iv = setInterval(() => { if (!document.body.contains(m.el)) { clearInterval(iv); view.dispose(); } }, 1000);
  } catch { const l = $(".liv__load"); if (l) l.textContent = "The 3D preview couldn't load here; uploads still work."; }
}

/** Betting: fake coins (1000 to start). Back a team to win the next race; winners split the whole pot. */
export async function openBets() {
  const m = modal(`<div class="bets"><div class="modal__h"><h2>Bets</h2><span class="muted" data-bal></span></div><div data-body><p class="muted">Loading…</p></div><p class="err" hidden></p>
    <div class="modal__actions"><button class="btn" data-close>Close</button></div></div>`, { label: "Bets" });
  const $ = (q) => m.el.querySelector(q), err = $(".err");
  $("[data-close]").addEventListener("click", m.close);
  const color = (t) => S.teamColors?.[t] || (S.latest?.cars || []).find((c) => c.owner === t)?.color || "#888";
  const paint = (v) => {
    $("[data-bal]").textContent = v.balance != null ? `${v.balance.toLocaleString()} coins` : "";
    const odds = (t) => { const p = v.pool[t] || 0; return p ? `×${((v.pot) / p).toFixed(2)}` : "—"; };
    $("[data-body]").innerHTML = `
      <p class="muted" style="margin:0;font-size:13px">Pick the team that wins race <b>${esc(String(v.race_id || "").slice(-4).replace(/(\d\d)(\d\d)/, "$1:$2"))}</b>${v.type ? ` (${esc(v.type)})` : ""}. Winners split the whole pot by stake; if nobody backed the winner, everyone gets refunded. Everyone starts with ${v.start.toLocaleString()} fake coins.</p>
      <p style="margin:0">Pot <b>${v.pot.toLocaleString()}</b> coins</p>
      ${S.auth.user ? `<label class="field">Stake<input class="input" type="number" min="10" step="10" value="${Math.min(100, v.balance || 0)}" data-amt></label>` : `<p class="muted">Log in to bet.</p>`}
      <div class="bets__teams">${v.teams.map((t) => `<button class="btn btn--ghost bets__t" data-team="${esc(t)}" ${S.auth.user ? "" : "disabled"}><i style="background:${esc(color(t))}"></i>${esc(t)}<span class="muted">${(v.pool[t] || 0).toLocaleString()} · ${odds(t)}</span></button>`).join("") || `<p class="muted">No teams racing yet.</p>`}</div>
      ${v.my_bets.length ? `<h3 style="margin:8px 0 0;font-size:14px">Your bets</h3><table class="tbl" style="font-size:13px"><tbody>${v.my_bets.map((b) => `<tr><td class="l">${esc(b.race_id.slice(-4))}</td><td class="l">${esc(b.team)}</td><td>${b.amount}</td><td>${b.settled ? (b.paid ? `<b style="color:var(--good)">+${b.paid}</b>` : `<span class="muted">lost</span>`) : `<span class="muted">open</span>`}</td></tr>`).join("")}</tbody></table>` : ""}
      <h3 style="margin:8px 0 0;font-size:14px">Richest</h3><table class="tbl" style="font-size:13px"><tbody>${v.leaderboard.map((r, i) => `<tr><td class="l">${i + 1}</td><td class="l">${esc(r.user)}</td><td>${r.coins.toLocaleString()}</td></tr>`).join("")}</tbody></table>`;
  };
  const load = async () => { try { paint(await api("/api/bets")); } catch (x) { err.hidden = false; err.textContent = x.status === 404 ? "Betting isn't on this server yet." : x.message; } };
  m.el.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-team]"); if (!b) return;
    if (!S.auth.user) return openLogin(false);
    err.hidden = true;
    try { paint(await api("/api/bets", { team: b.dataset.team, amount: Number($("[data-amt]").value) })); toast(`Bet placed on ${b.dataset.team}`); }
    catch (x) { err.hidden = false; err.textContent = x.message; }
  });
  await load();
  const iv = setInterval(() => { if (!document.body.contains(m.el)) clearInterval(iv); else if (!m.el.contains(document.activeElement) || document.activeElement.tagName !== "INPUT") load(); }, 5000);
}
