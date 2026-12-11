// The graphics settings button and its panel: shadows, ambient occlusion, bloom and a render resolution scale
// (js/graphics.js), independent of the Auto/High/Low stream-quality button beside it (js/quality.js controls what the
// feed itself sends; this only controls how the 3D view draws it). Used by js/ui/broadcast.js (camera bar).
import { prefs, setGraphicsPref, resetGraphics, onGraphics } from "../graphics.js";
import { icon } from "./components.js";
import { act } from "../track.js";

const TOGGLES = [["shadows", "Shadows"], ["ao", "Ambient occlusion"], ["bloom", "Bloom"]];
const isDefault = () => prefs.shadows && prefs.ao && prefs.bloom && prefs.resolution === 1;

/** Paint a settings button (an element with [data-gfx]) for the current state. */
export function paintGfxBtn(b) {
  if (!b) return;
  if (b._h == null) { b.innerHTML = icon.sliders; b._h = true; }
  b.classList.toggle("is-custom", !isDefault());
  b.setAttribute("aria-label", "Graphics settings" + (isDefault() ? "" : " (customised)"));
  b.title = "Graphics settings: resolution, shadows, ambient occlusion, bloom.";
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
  const res = Math.round(prefs.resolution * 100);
  el.innerHTML = `<div class="snd__h"><b>Graphics</b><button class="btn btn--sm btn--ghost" data-reset>Reset</button></div>
    <label class="slider"><span>Resolution</span><input type="range" min="50" max="150" step="10" data-res value="${res}" style="--fill:${(res - 50) / 100 * 100}%" aria-label="Resolution"><b data-resv>${res}%</b></label>
    ${TOGGLES.map(([k, n]) => `<div class="gfx__row"><span>${n}</span><label class="sw"><input type="checkbox" data-k="${k}"${prefs[k] ? " checked" : ""} aria-label="${n}"><i></i></label></div>`).join("")}
    <p class="snd__hint muted">A lower resolution or effects turned off draw a lighter picture on a slower machine. This is separate from stream quality (next to it), which controls how much the feed itself sends.</p>`;
  host.append(el);
  anchor.setAttribute("aria-expanded", "true");
  const resInput = el.querySelector("[data-res]"), resVal = el.querySelector("[data-resv]");
  el.addEventListener("input", (e) => {
    const r = e.target.closest("[data-res]"); if (!r) return;
    resVal.textContent = r.value + "%"; r.style.setProperty("--fill", (r.value - 50) / 100 * 100 + "%");
    setGraphicsPref("resolution", +r.value / 100);
  });
  el.addEventListener("change", (e) => {
    if (e.target.closest("[data-res]")) return act("graphics", { resolution: +resInput.value });
    const cb = e.target.closest("[data-k]");
    if (cb) { setGraphicsPref(cb.dataset.k, cb.checked); act("graphics", { [cb.dataset.k]: cb.checked }); }
  });
  el.querySelector("[data-reset]").addEventListener("click", () => { resetGraphics(); act("graphics", { reset: true }); repaint(); });
  function repaint() {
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
