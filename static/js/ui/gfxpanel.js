// The graphics settings button and its panel: a quality preset slider (Potato, Low, Medium, High, Ultra, Photo), then
// resolution, shadows, ambient occlusion and bloom on top of it (js/graphics.js), independent of the Auto/High/Low stream-quality button beside it (js/quality.js controls what the
// feed itself sends; this only controls how the 3D view draws it). Used by js/ui/broadcast.js (camera bar).
import { prefs, setGraphicsPref, resetGraphics, onGraphics, PRESETS, preset, setPreset, customised } from "../graphics.js";
import { icon } from "./components.js";
import { act } from "../track.js";

const TOGGLES = [["shadows", "Shadows"], ["ao", "Ambient occlusion"], ["bloom", "Bloom"]];
const isDefault = () => prefs.preset === "medium" && !customised();
const presetIdx = () => Math.max(0, PRESETS.findIndex((p) => p.key === prefs.preset));
const presetFill = (i) => i / (PRESETS.length - 1) * 100 + "%";
const presetLabel = () => preset().name + (customised() ? " · custom" : "");

/** Paint a settings button (an element with [data-gfx]) for the current state. */
export function paintGfxBtn(b) {
  if (!b) return;
  if (b._h == null) { b.innerHTML = icon.sliders; b._h = true; }
  b.classList.toggle("is-custom", !isDefault());
  b.setAttribute("aria-label", "Graphics settings" + (isDefault() ? "" : ` (${presetLabel()})`));
  b.title = `Graphics settings: quality preset (${preset().name}), resolution, shadows, ambient occlusion, bloom.`;
}

let open = null;   // { el, anchor, off }
export function closeGfxPanel() {
  if (!open) return;
  open.off.forEach((f) => f());
  open.el.remove();
  open.anchor.setAttribute("aria-expanded", "false");
  open = null;
}
/** Open (or close) the graphics panel next to the button that was pressed. */
export function toggleGfxPanel(anchor, host) {
  if (open) return closeGfxPanel();
  const el = document.createElement("div");
  el.className = "gfx glass"; el.setAttribute("role", "dialog"); el.setAttribute("aria-label", "Graphics");
  const res = Math.round(prefs.resolution * 100), pi = presetIdx();
  el.innerHTML = `<div class="snd__h"><b>Graphics</b><button class="btn btn--sm btn--ghost" data-reset>Reset</button></div>
    <div class="gfx__row"><span>Quality</span><b data-presetv>${presetLabel()}</b></div>
    <label class="slider gfx__q"><input type="range" min="0" max="${PRESETS.length - 1}" step="1" data-preset value="${pi}" style="--fill:${presetFill(pi)}" aria-label="Quality preset" aria-valuetext="${preset().name}"></label>
    <div class="gfx__ticks muted" aria-hidden="true">${PRESETS.map((p) => `<span>${p.name}</span>`).join("")}</div>
    <label class="slider"><span>Resolution</span><input type="range" min="50" max="150" step="10" data-res value="${res}" style="--fill:${(res - 50) / 100 * 100}%" aria-label="Resolution"><b data-resv>${res}%</b></label>
    ${TOGGLES.map(([k, n]) => `<div class="gfx__row"><span>${n}</span><label class="sw"><input type="checkbox" data-k="${k}"${prefs[k] ? " checked" : ""} aria-label="${n}"><i></i></label></div>`).join("")}
    <p class="snd__hint muted">Lower presets, a lower resolution or effects turned off draw a lighter picture on a slower machine. Photo is the heaviest and reloads the 3D view. This is separate from stream quality (next to it), which controls how much the feed itself sends.</p>`;
  host.append(el);
  anchor.setAttribute("aria-expanded", "true");
  const resInput = el.querySelector("[data-res]"), resVal = el.querySelector("[data-resv]");
  const qInput = el.querySelector("[data-preset]"), qVal = el.querySelector("[data-presetv]");
  el.addEventListener("input", (e) => {
    const q = e.target.closest("[data-preset]");
    if (q) { qVal.textContent = PRESETS[+q.value].name; q.style.setProperty("--fill", presetFill(+q.value)); return; }   // applied on release: Photo reloads
    const r = e.target.closest("[data-res]"); if (!r) return;
    resVal.textContent = r.value + "%"; r.style.setProperty("--fill", (r.value - 50) / 100 * 100 + "%");
    setGraphicsPref("resolution", +r.value / 100);
  });
  el.addEventListener("change", (e) => {
    if (e.target.closest("[data-preset]")) { const k = PRESETS[+qInput.value].key; act("graphics", { preset: k }); return setPreset(k); }
    if (e.target.closest("[data-res]")) return act("graphics", { resolution: +resInput.value });
    const cb = e.target.closest("[data-k]");
    if (cb) { setGraphicsPref(cb.dataset.k, cb.checked); act("graphics", { [cb.dataset.k]: cb.checked }); }
  });
  el.querySelector("[data-reset]").addEventListener("click", () => { resetGraphics(); act("graphics", { reset: true }); repaint(); });
  function repaint() {
    const i = presetIdx();
    qInput.value = i; qInput.style.setProperty("--fill", presetFill(i)); qInput.setAttribute("aria-valuetext", preset().name);
    qVal.textContent = presetLabel();
    resInput.value = Math.round(prefs.resolution * 100);
    resVal.textContent = resInput.value + "%";
    resInput.style.setProperty("--fill", (resInput.value - 50) / 100 * 100 + "%");
    TOGGLES.forEach(([k]) => { el.querySelector(`[data-k="${k}"]`).checked = prefs[k]; });
    paintGfxBtn(anchor);
  }
  // beside the button: above it when it's low on the screen (camera bar), below when high (phone strip)
  const r = anchor.getBoundingClientRect(), w = Math.min(300, innerWidth - 24);
  el.style.width = w + "px";
  el.style.left = Math.max(12, Math.min(innerWidth - w - 12, r.left + r.width / 2 - w / 2)) + "px";
  if (r.top > innerHeight / 2) el.style.bottom = innerHeight - r.top + 8 + "px"; else el.style.top = r.bottom + 8 + "px";
  const away = (e) => { if (!el.contains(e.target) && !e.target.closest("[data-gfx]")) closeGfxPanel(); };   // the button toggles it itself
  const esc = (e) => { if (e.key === "Escape") closeGfxPanel(); };
  document.addEventListener("pointerdown", away, true);
  document.addEventListener("keydown", esc);
  open = { el, anchor, off: [onGraphics(repaint), () => document.removeEventListener("pointerdown", away, true), () => document.removeEventListener("keydown", esc)] };
}
