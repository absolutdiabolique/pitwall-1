// The sound button and its mixer: on / off, and levels for the overall volume, engines, effects (tyres, crashes,
// battery cues, the crowd) and music. Used by js/ui/broadcast.js (camera bar on desktop, the top strip on phones).
import { prefs, setPref, soundState, onSound } from "./index.js";
import { icon } from "../ui/components.js";
import { act } from "../track.js";

const ROWS = [["master", "Volume"], ["engines", "Engines"], ["fx", "Effects"], ["music", "Music"]];

/** Paint a sound button (an element with [data-snd]) for the current state. */
export function paintSoundBtn(b) {
  if (!b) return;
  const st = soundState();
  const html = st.on ? icon.sound : icon.mute;
  if (b._h !== html) { b.innerHTML = html; b._h = html; }
  b.classList.toggle("is-waiting", st.waiting);
  b.setAttribute("aria-label", st.on ? "Sound settings (sound on)" : "Sound settings (sound off)");
  b.title = st.waiting ? "Sound: click anywhere to start it (S mutes)" : st.on ? "Sound on (S mutes)" : "Sound off (S)";
}

let open = null;   // { el, anchor, off }
export function closeSoundPanel() {
  if (!open) return;
  open.off.forEach((f) => f());
  open.el.remove();
  open.anchor.setAttribute("aria-expanded", "false");
  open = null;
}
/** Open (or close) the mixer next to the button that was pressed. */
export function toggleSoundPanel(anchor, host) {
  if (open) return closeSoundPanel();
  const el = document.createElement("div");
  el.className = "snd glass"; el.setAttribute("role", "dialog"); el.setAttribute("aria-label", "Sound");
  el.innerHTML = `<div class="snd__h"><b>Sound</b><label class="snd__sw"><input type="checkbox" data-on aria-label="Sound on"${prefs.on ? " checked" : ""}><i></i></label></div>
    <p class="snd__st muted" data-st></p>
    ${ROWS.map(([k, n]) => { const v = Math.round(prefs[k] * 100);
      return `<label class="slider snd__row"><span>${n}</span><input type="range" min="0" max="100" step="1" data-k="${k}" value="${v}" style="--fill:${v}%" aria-label="${n}"><b>${v}</b></label>`; }).join("")}
    <p class="snd__hint muted">Engines, tyres, the battery, pit stops and crashes come from the cars on screen; the music follows the race. Press S to mute.</p>`;
  host.append(el);
  anchor.setAttribute("aria-expanded", "true");
  const sw = el.querySelector("[data-on]"), stEl = el.querySelector("[data-st]");
  const paint = () => {
    const st = soundState();
    sw.checked = st.on;
    stEl.textContent = !st.on ? "Off" : st.waiting ? "Click or tap anywhere to start it." : "On";
    el.classList.toggle("is-off", !st.on);
  };
  sw.addEventListener("change", () => { setPref("on", sw.checked); act("sound", { on: sw.checked }); });
  el.addEventListener("input", (e) => {
    const r = e.target.closest("input[type=range]"); if (!r) return;
    setPref(r.dataset.k, +r.value / 100);
    r.style.setProperty("--fill", r.value + "%"); r.nextElementSibling.textContent = r.value;
  });
  el.addEventListener("change", (e) => { const r = e.target.closest("input[type=range]"); if (r) act("sound", { [r.dataset.k]: +r.value }); });
  // beside the button: above it when it's low on the screen (camera bar), below when high (phone strip)
  const r = anchor.getBoundingClientRect(), w = Math.min(300, innerWidth - 24);
  el.style.width = w + "px";
  el.style.left = Math.max(12, Math.min(innerWidth - w - 12, r.left + r.width / 2 - w / 2)) + "px";
  if (r.top > innerHeight / 2) el.style.bottom = innerHeight - r.top + 8 + "px"; else el.style.top = r.bottom + 8 + "px";
  const away = (e) => { if (!el.contains(e.target) && !e.target.closest("[data-snd]")) closeSoundPanel(); };   // the button toggles it itself
  const esc = (e) => { if (e.key === "Escape") closeSoundPanel(); };
  document.addEventListener("pointerdown", away, true);
  document.addEventListener("keydown", esc);
  open = { el, anchor, off: [onSound(paint), () => document.removeEventListener("pointerdown", away, true), () => document.removeEventListener("keydown", esc)] };
  paint();
}
