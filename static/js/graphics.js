// Manual graphics overrides, independent of the Auto/High/Low stream-quality pick (js/quality.js): shadows,
// ambient occlusion and bloom can each be turned off, and the render resolution scaled, regardless of what quality
// tier is active. js/three/view3d.js folds these into its existing quality governor; js/ui/gfxpanel.js is the only
// way to reach them (the settings button next to the camera bar).
import { local } from "./store.js";

const KEY = "pw_gfx";
const DEFAULTS = { shadows: true, ao: true, bloom: true, resolution: 1 };

export const prefs = (() => {
  try { return Object.assign({}, DEFAULTS, JSON.parse(local.get(KEY) || "{}")); } catch { return { ...DEFAULTS }; }
})();

const watchers = new Set();
/** Call fn whenever a graphics setting changes. -> unsubscribe */
export function onGraphics(fn) { watchers.add(fn); return () => watchers.delete(fn); }
const notify = () => watchers.forEach((f) => { try { f(); } catch (e) { console.error(e); } });

export function setGraphicsPref(k, v) {
  prefs[k] = v;
  local.set(KEY, JSON.stringify(prefs));
  notify();
}
export const resetGraphics = () => { Object.assign(prefs, DEFAULTS); local.set(KEY, null); notify(); };
