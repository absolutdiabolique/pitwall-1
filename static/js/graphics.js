// Manual graphics overrides, independent of the Auto/High/Low stream-quality pick (js/quality.js): a quality preset
// (Potato, Low, Medium, High, Ultra, Photo), and on top of it shadows, ambient occlusion and bloom can each be turned off and the render
// resolution scaled, regardless of what quality tier is active. js/three/view3d.js folds these into its existing
// quality governor; js/ui/gfxpanel.js is the only way to reach them (the settings button next to the camera bar).
import { local } from "./store.js";

const KEY = "pw_gfx";
// The quality slider's stops, lightest to heaviest. Picking one sets the panel's resolution and switches; shadowRes
// (the sun's shadow map) and smaa (antialiasing) come only from the preset. Medium is the site's standard look.
// Photo swaps in the photoreal materials, trees and grass (js/three/photoreal.js), so it reloads the 3D view.
export const PRESETS = [
  { key: "potato", name: "Potato", resolution: 0.6, shadows: false, ao: false, bloom: false, shadowRes: 1024, smaa: false },
  { key: "low", name: "Low", resolution: 0.8, shadows: true, ao: false, bloom: true, shadowRes: 1024, smaa: true },
  { key: "medium", name: "Medium", resolution: 1, shadows: true, ao: true, bloom: true, shadowRes: 2048, smaa: true },
  { key: "high", name: "High", resolution: 1.25, shadows: true, ao: true, bloom: true, shadowRes: 4096, smaa: true },
  { key: "ultra", name: "Ultra", resolution: 1.5, shadows: true, ao: true, bloom: true, shadowRes: 8192, smaa: true },
  { key: "photo", name: "Photo", resolution: 1, shadows: true, ao: true, bloom: true, shadowRes: 4096, smaa: true, photo: true },
];
const DEFAULTS = { preset: "medium", shadows: true, ao: true, bloom: true, resolution: 1 };

export const prefs = (() => {
  try { return Object.assign({}, DEFAULTS, JSON.parse(local.get(KEY) || "{}")); } catch { return { ...DEFAULTS }; }
})();
if (!PRESETS.some((p) => p.key === prefs.preset)) prefs.preset = DEFAULTS.preset;

/** The active preset's full settings. */
export const preset = () => PRESETS.find((p) => p.key === prefs.preset) || PRESETS.find((p) => p.key === "medium");
/** Whether any switch or the resolution differs from what the active preset set. */
export const customised = () => { const p = preset(); return ["resolution", "shadows", "ao", "bloom"].some((k) => prefs[k] !== p[k]); };

const watchers = new Set();
/** Call fn whenever a graphics setting changes. -> unsubscribe */
export function onGraphics(fn) { watchers.add(fn); return () => watchers.delete(fn); }
const notify = () => watchers.forEach((f) => { try { f(); } catch (e) { console.error(e); } });
const save = () => local.set(KEY, JSON.stringify(prefs));

export function setGraphicsPref(k, v) {
  prefs[k] = v;
  save();
  notify();
}
/** Move the quality slider: the preset's resolution and switches replace any manual ones. */
export function setPreset(key) {
  const p = PRESETS.find((x) => x.key === key);
  if (!p) return;
  Object.assign(prefs, { preset: p.key, resolution: p.resolution, shadows: p.shadows, ao: p.ao, bloom: p.bloom });
  save();
  notify();
}
export const resetGraphics = () => { Object.assign(prefs, DEFAULTS); local.set(KEY, null); notify(); };
