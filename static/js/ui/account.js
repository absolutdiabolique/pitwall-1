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
    <p class="muted" data-su style="margin:0;font-size:13px">3–16 letters, numbers or _ · password 8+ characters. You get 3 cars, all driven by the script you upload.</p>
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
  const color = myCars()[0]?.color;
  const m = modal(`<div class="ed" style="${teamStyle(color)}">
    <div class="modal__h"><h2>bots/${esc(S.auth.user)}.py</h2><span class="muted ed__status"></span></div>
    <div class="ed__body"><pre class="ed__gutter" aria-hidden="true"></pre><textarea class="ed__code" spellcheck="false" autocapitalize="off" autocomplete="off" aria-label="Bot script"></textarea></div>
    <pre class="ed__log" aria-label="Your bot's output"></pre>
    <p class="err" hidden></p>
    <div class="modal__actions"><label class="btn btn--ghost">Upload .py<input type="file" accept=".py" hidden></label><button class="btn btn--ghost" data-setup>Car setup</button><button class="btn" data-close>Close</button><button class="btn btn--team" data-deploy>Deploy ⌘S</button></div></div>`, { wide: true, label: "Script editor" });
  const ed = m.el.querySelector(".ed__code"), gut = m.el.querySelector(".ed__gutter"), status = m.el.querySelector(".ed__status"), err = m.el.querySelector(".err");
  const log = m.el.querySelector(".ed__log");
  const sync = () => { gut.textContent = Array.from({ length: ed.value.split("\n").length }, (_, i) => i + 1).join("\n"); gut.scrollTop = ed.scrollTop; };
  ed.value = code; sync(); ed.focus(); ed.setSelectionRange(0, 0);
  ed.addEventListener("input", sync);
  ed.addEventListener("scroll", () => { gut.scrollTop = ed.scrollTop; });
  const deploy = async (src = ed.value, name = "your script") => {
    status.textContent = "deploying…";
    try { await api("/api/my/bot", { code: src }); status.textContent = "deployed " + new Date().toLocaleTimeString(); err.hidden = true; toast(`Deployed ${name}`); }
    catch (x) { status.textContent = ""; err.hidden = false; err.textContent = x.message; }
  };
  ed.addEventListener("keydown", (e) => {
    if (e.key === "Tab") { e.preventDefault(); ed.setRangeText("    ", ed.selectionStart, ed.selectionEnd, "end"); sync(); }
    else if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); deploy(); }
  });
  m.el.querySelector("[data-deploy]").addEventListener("click", () => deploy());
  m.el.querySelector("[data-close]").addEventListener("click", m.close);
  m.el.querySelector("[data-setup]").addEventListener("click", () => openSetup());
  m.el.querySelector('input[type="file"]').addEventListener("change", async (e) => {
    const f = e.target.files[0]; e.target.value = ""; if (!f) return;
    const src = await f.text(); ed.value = src; sync(); deploy(src, f.name);
  });
  const showLog = () => {
    const st = S.myStatus && S.myStatus.cars ? Object.values(S.myStatus.cars) : [];
    const e1 = st.find((x) => x.err);
    log.classList.toggle("err", !!e1);
    log.textContent = e1 ? e1.err : st.flatMap((x) => x.log || []).slice(-8).join("\n") || "print() output from your bot shows up here.";
  };
  showLog();
  const iv = setInterval(() => { if (!document.body.contains(m.el)) clearInterval(iv); else showLog(); }, 2000);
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
