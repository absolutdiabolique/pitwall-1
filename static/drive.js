// ============================================================ PITWALL: drive your 4th car by hand
// Reads app.js globals (api, auth, latest, selected, toast) and window.v3 from view3d.js.
const D = { on: false, id: null, keys: new Set(), thr: 0, brk: 0, str: 0, pit: false, inflight: 0, touch: { l: 0, r: 0, g: 0, b: 0 } };
window.pwDrive = D;

const btn = Object.assign(document.createElement("button"), { id: "drivebtn", className: "drivebtn", textContent: "Drive", title: "Take your 4th car out of the pits and drive it yourself" });
document.querySelector(".authed").prepend(btn);
btn.addEventListener("click", () => (D.on ? stop() : start()));

const pad = document.createElement("div");
pad.id = "drivepad"; pad.hidden = true;
pad.innerHTML = `
  <div class="dp-help"><b>YOU'RE DRIVING</b><span>W / ↑ throttle · S / ↓ brake · A D / ← → steer · Space DRS · B pit · C camera · Esc stop</span><button id="dp-stop">Stop driving</button></div>
  <div class="dp-touch"><div class="dp-l"><button data-k="l">◀</button><button data-k="r">▶</button></div><div class="dp-r"><button data-k="b" class="brk">BRAKE</button><button data-k="g" class="gas">GAS</button></div></div>`;
document.getElementById("stage").appendChild(pad);
pad.querySelector("#dp-stop").addEventListener("click", () => stop());
for (const b of pad.querySelectorAll("[data-k]")) {
  const k = b.dataset.k;
  const on = (e) => { e.preventDefault(); D.touch[k] = 1; b.classList.add("on"); };
  const off = (e) => { e.preventDefault(); D.touch[k] = 0; b.classList.remove("on"); };
  b.addEventListener("pointerdown", on); b.addEventListener("pointerup", off); b.addEventListener("pointercancel", off); b.addEventListener("pointerleave", off);
}

async function start() {
  if (!auth.user) return toast("Log in first");
  btn.disabled = true;
  try {
    const r = await api("/api/drive/start", {});
    D.on = true; D.id = r.id; D.thr = D.brk = D.str = 0; D.pit = false; D.seen = false;
    selected = r.id;
    if (window.v3) { v3.set3d(true); v3.setCam("chase"); }
    pad.hidden = false; btn.textContent = "Stop"; btn.classList.add("on");
    toast("Your car is leaving the pits. Hold W to go.");
  } catch (e) { toast(e.message, true); }
  btn.disabled = false;
}
async function stop() {
  if (!D.on) return;
  D.on = false; pad.hidden = true; btn.textContent = "Drive"; btn.classList.remove("on");
  try { await api("/api/drive/stop", {}); } catch {}
}

const KEYMAP = { ArrowUp: "g", KeyW: "g", ArrowDown: "b", KeyS: "b", ArrowLeft: "l", KeyA: "l", ArrowRight: "r", KeyD: "r", Space: "drs" };
window.addEventListener("keydown", (e) => {
  if (!D.on || e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;
  if (KEYMAP[e.code]) { D.keys.add(KEYMAP[e.code]); e.preventDefault(); }
  if (e.code === "KeyB") { D.pit = !D.pit; toast(D.pit ? "Boxing this lap" : "Pit stop cancelled"); }
  if (e.code === "Escape") stop();
}, true);
window.addEventListener("keyup", (e) => { if (KEYMAP[e.code]) D.keys.delete(KEYMAP[e.code]); }, true);
window.addEventListener("blur", () => D.keys.clear());

// 20 Hz: smooth the digital inputs into analogue controls and send them
let last = performance.now();
setInterval(() => {
  const now = performance.now(), dt = Math.min(0.2, (now - last) / 1000); last = now;
  if (!D.on) return;
  const me = latest && latest.cars.find((c) => c.id === D.id);
  if (me) D.seen = true;
  if (latest && !me && D.seen) { D.on = false; pad.hidden = true; btn.textContent = "Drive"; btn.classList.remove("on"); return toast("Your hand-driven car is back in the garage"); }
  if (selected !== D.id) selected = D.id;
  const k = (n) => D.keys.has(n) || D.touch[n];
  const v = me ? me.v : 0;
  D.thr += ((k("g") ? 1 : 0) - D.thr) * Math.min(1, dt * 6);
  D.brk += ((k("b") ? 1 : 0) - D.brk) * Math.min(1, dt * 10);
  // speed-sensitive steering: full lock when slow, gentle at 300 km/h
  const lock = Math.max(0.16, Math.min(1, 1.05 - v / 95));
  const want = ((k("l") ? 1 : 0) - (k("r") ? 1 : 0)) * lock;
  D.str += (want - D.str) * Math.min(1, dt * (want === 0 ? 9 : 5));
  if (me && me.st !== "track" && D.pit) D.pit = false;   // request handled
  const ws = window.pwWS, ctrl = [+D.thr.toFixed(3), +D.brk.toFixed(3), +D.str.toFixed(3), k("drs") ? 100 : 0, D.pit];
  if (ws && ws.readyState === 1) {   // fast path: straight up the live socket
    if (D.authed !== ws) { ws.send(JSON.stringify({ auth: auth.token })); D.authed = ws; }
    ws.send(JSON.stringify({ d: ctrl }));
    return;
  }
  if (D.inflight > 1) return;
  D.inflight++;
  api("/api/drive", { t: ctrl[0], b: ctrl[1], s: ctrl[2], drs: ctrl[3], pit: ctrl[4] })
    .catch(() => {}).finally(() => { D.inflight--; });
}, 33);
