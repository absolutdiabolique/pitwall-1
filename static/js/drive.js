// Drive your 4th car by hand (where the server allows it): keyboard or touch, inputs go up the live socket at 30 Hz.
import { S, select } from "./store.js";
import { api, send, socket } from "./net.js";
import { toast } from "./ui/components.js";
import { v3ready } from "./three/boot.js";

const D = { keys: new Set(), thr: 0, brk: 0, str: 0, pit: false, inflight: 0, touch: { l: 0, r: 0, g: 0, b: 0 }, seen: false, authed: null };
let pad = null;

export async function startDrive() {
  if (!S.auth.user) return toast("Log in first", true);
  try {
    const r = await api("/api/drive/start", {});
    S.driving = true; S.driveId = r.id; D.thr = D.brk = D.str = 0; D.pit = false; D.seen = false;
    select(r.id, "drive");
    const v3 = await v3ready(); if (v3) { v3.set3d(true); v3.setCam("chase"); }
    showPad(true);
    toast("Your car is leaving the pits. Hold W to go.");
  } catch (e) { toast(e.status === 404 ? "Hand driving isn't available on this server" : e.message, true); }
}
export async function stopDrive() {
  if (!S.driving) return;
  S.driving = false; showPad(false);
  try { await api("/api/drive/stop", {}); } catch {}
}

function showPad(on) {
  if (!pad) {
    pad = document.createElement("div");
    pad.className = "drivepad";
    pad.innerHTML = `<div class="drivepad__help glass"><b>YOU'RE DRIVING</b><span class="muted">W/↑ throttle · S/↓ brake · A D/← → steer · Space DRS · B pit · Esc stop</span><button class="btn btn--sm">Stop driving</button></div>
      <div class="drivepad__touch"><div><button data-k="l">◀</button><button data-k="r">▶</button></div><div><button data-k="b">BRAKE</button><button data-k="g">GAS</button></div></div>`;
    pad.querySelector(".btn").addEventListener("click", stopDrive);
    for (const b of pad.querySelectorAll("[data-k]")) {
      const k = b.dataset.k;
      const dn = (e) => { e.preventDefault(); D.touch[k] = 1; b.classList.add("on"); }, up = (e) => { e.preventDefault(); D.touch[k] = 0; b.classList.remove("on"); };
      b.addEventListener("pointerdown", dn); b.addEventListener("pointerup", up); b.addEventListener("pointercancel", up); b.addEventListener("pointerleave", up);
    }
    document.body.append(pad);
  }
  pad.hidden = !on;
}

const KEYMAP = { ArrowUp: "g", KeyW: "g", ArrowDown: "b", KeyS: "b", ArrowLeft: "l", KeyA: "l", ArrowRight: "r", KeyD: "r", Space: "drs" };
window.addEventListener("keydown", (e) => {
  if (!S.driving || e.target.closest("input, textarea")) return;
  if (KEYMAP[e.code]) { D.keys.add(KEYMAP[e.code]); e.preventDefault(); e.stopPropagation(); }
  if (e.code === "KeyB") { D.pit = !D.pit; toast(D.pit ? "Boxing this lap" : "Pit stop cancelled"); }
  if (e.code === "Escape") stopDrive();
}, true);
window.addEventListener("keyup", (e) => { if (KEYMAP[e.code]) D.keys.delete(KEYMAP[e.code]); }, true);
window.addEventListener("blur", () => D.keys.clear());

let last = performance.now();
setInterval(() => {
  const now = performance.now(), dt = Math.min(0.2, (now - last) / 1000); last = now;
  if (!S.driving) return;
  const me = S.latest && S.latest.cars.find((c) => c.id === S.driveId);
  if (me) D.seen = true;
  if (S.latest && !me && D.seen) { S.driving = false; showPad(false); return toast("Your hand-driven car is back in the garage"); }
  if (S.selected !== S.driveId) select(S.driveId, "drive");
  const k = (n) => D.keys.has(n) || D.touch[n];
  const v = me ? me.v : 0;
  D.thr += ((k("g") ? 1 : 0) - D.thr) * Math.min(1, dt * 6);
  D.brk += ((k("b") ? 1 : 0) - D.brk) * Math.min(1, dt * 10);
  const lock = Math.max(0.16, Math.min(1, 1.05 - v / 95));   // speed-sensitive steering
  const wantS = ((k("l") ? 1 : 0) - (k("r") ? 1 : 0)) * lock;
  D.str += (wantS - D.str) * Math.min(1, dt * (wantS === 0 ? 9 : 5));
  if (me && me.st !== "track" && D.pit) D.pit = false;
  const ctrl = [+D.thr.toFixed(3), +D.brk.toFixed(3), +D.str.toFixed(3), k("drs") ? 100 : 0, D.pit];
  const ws = socket();
  if (ws && ws.readyState === 1) {
    if (D.authed !== ws) { send({ auth: S.auth.token }); D.authed = ws; }
    send({ d: ctrl });
    return;
  }
  if (D.inflight > 1) return;
  D.inflight++;
  api("/api/drive", { t: ctrl[0], b: ctrl[1], s: ctrl[2], drs: ctrl[3], pit: ctrl[4] }).catch(() => {}).finally(() => { D.inflight--; });
}, 33);
