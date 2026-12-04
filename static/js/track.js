// Site analytics: what people do here (visits, pages, clicks, camera / car choices, time watched, errors),
// batched to the race server's /api/t (analytics.py). Never records what anyone types: an input is described
// by its type and name only, and nothing inside an editable element is read.
// A batch is text/plain JSON with no custom headers, so it needs no CORS preflight and can go by sendBeacon.
import { S, on, local, phase } from "./store.js";

const rid = () => (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, "") : Math.random().toString(36).slice(2) + Date.now().toString(36)).slice(0, 24);
let isNew = false;
const vid = local.get("pw_vid") || (() => { const v = rid(); isNew = true; local.set("pw_vid", v); return v; })();   // this browser
let sid;                                                                                                            // this tab
try { sid = sessionStorage.getItem("pw_sid"); if (!sid) { sid = rid(); sessionStorage.setItem("pw_sid", sid); } } catch { sid = rid(); }

const q = [];
let seq = 0;
const ready = () => S.conn !== "connecting" && !S.sample;    // S.api is known (and it's the real server)

/** Record one event: kind + whatever describes it. */
export function track(k, data) {
  q.push({ k, t: Date.now(), p: location.pathname, n: seq++, ...data });
  if (q.length > 400) q.splice(0, q.length - 400);
  if (q.length >= 50) flush();
}

function flush(leaving) {
  if (!q.length || !ready()) return;
  const body = JSON.stringify({ tok: S.auth.token || undefined, sid, vid, ev: q.splice(0, 200) });
  const url = S.api + "/api/t";
  if (leaving && navigator.sendBeacon) { try { if (navigator.sendBeacon(url, body)) return; } catch {} }
  fetch(url, { method: "POST", body, keepalive: true, headers: { "Content-Type": "text/plain" } }).catch(() => {});
}
setInterval(() => flush(), 10_000);

// ---------------------------------------------------------------- the visit
const params = new URLSearchParams(location.search);
const camp = {};
for (const [k, v] of params) if (/^(utm_|ref$|src$|via$)/.test(k)) camp[k] = v.slice(0, 80);
const mq = (s) => matchMedia(s).matches;
const nav = navigator, con = nav.connection || {};
track("start", {
  ref: document.referrer.slice(0, 200), camp, new: isNew,
  vw: innerWidth, vh: innerHeight, sw: screen.width, sh: screen.height, dpr: devicePixelRatio,
  tz: Intl.DateTimeFormat().resolvedOptions().timeZone, lang: nav.language, langs: (nav.languages || []).slice(0, 4),
  touch: nav.maxTouchPoints || 0, mob: mq("(max-width: 760px)"), dark: mq("(prefers-color-scheme: dark)"),
  motion: mq("(prefers-reduced-motion: reduce)"), app: mq("(display-mode: standalone)"),
  mem: nav.deviceMemory, cpu: nav.hardwareConcurrency, net: con.effectiveType, save: con.saveData,
  gpu: gpuName(),
});
function gpuName() {
  try {
    const gl = document.createElement("canvas").getContext("webgl");
    const ext = gl && gl.getExtension("WEBGL_debug_renderer_info");
    const name = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)).slice(0, 100) : null;
    const lose = gl && gl.getExtension("WEBGL_lose_context");
    if (lose) lose.loseContext();      // don't hold a WebGL context the 3D view may need
    return name;
  } catch { return null; }
}
addEventListener("load", () => setTimeout(() => {
  const n = performance.getEntriesByType("navigation")[0];
  track("load", n ? { ttfb: Math.round(n.responseStart), dom: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd), size: n.transferSize }
    : { load: Math.round(performance.now()) });
}, 0));

// ---------------------------------------------------------------- pages: time on each and how far down they got
let page = { p: location.pathname, at: performance.now(), vis: 0, visAt: document.hidden ? null : performance.now(), depth: 0 };
function depth() {
  const h = document.documentElement.scrollHeight - innerHeight;
  return h > 0 ? Math.min(100, Math.round((scrollY / h) * 100)) : 100;
}
function visibleMs() { return Math.round(page.vis + (page.visAt != null ? performance.now() - page.visAt : 0)); }
function closePage() {
  track("seen", { p: page.p, ms: Math.round(performance.now() - page.at), vis: visibleMs(), depth: Math.max(page.depth, depth()) });
}
addEventListener("pw:route", (e) => {
  if (e.detail.path === page.p) return;
  closePage();
  const from = page.p;
  page = { p: e.detail.path, at: performance.now(), vis: 0, visAt: document.hidden ? null : performance.now(), depth: 0 };
  track("page", { name: e.detail.name, from });
});
let scrollT = 0;
addEventListener("scroll", () => {
  const now = performance.now();
  if (now - scrollT < 500) return; scrollT = now;
  page.depth = Math.max(page.depth, depth());
}, { passive: true });

let visT = performance.now();
document.addEventListener("visibilitychange", () => {
  const now = performance.now();
  if (document.hidden) { if (page.visAt != null) page.vis += now - page.visAt; page.visAt = null; }
  else page.visAt = now;
  track("vis", { st: document.visibilityState, after: Math.round(now - visT) });
  visT = now;
  if (document.hidden) flush(true);
});
addEventListener("pagehide", () => { closePage(); track("end", { ms: Math.round(performance.now()) }); flush(true); });

// ---------------------------------------------------------------- clicks and keys
const HIT = "a,button,input,select,textarea,label,summary,[role=button],[role=tab],[role=link],[data-a],[data-car],[data-cam],[data-k]";
function tagOf(el) {
  let s = el.tagName.toLowerCase();
  if (el.id) s += "#" + el.id.slice(0, 30);
  const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
  return cls.length ? s + "." + cls.join(".") : s;
}
function where(el) {             // a short CSS-ish path: "main > div.mk-card > button.chip-btn"
  const parts = [];
  for (let e = el; e && e !== document.body && parts.length < 5; e = e.parentElement) parts.unshift(tagOf(e));
  return parts.join(" > ");
}
function describe(target) {
  const el = target.closest(HIT) || target;
  const o = { el: tagOf(el), at: where(el) };
  const editable = el.isContentEditable || !!el.closest("[contenteditable=''],[contenteditable=true]");
  if (el.matches("input,textarea,select")) { o.type = el.type || el.tagName.toLowerCase(); if (el.name) o.name = el.name; }   // never the value
  else if (!editable) {
    const txt = (el.getAttribute("aria-label") || el.innerText || "").replace(/\s+/g, " ").trim();
    if (txt && (el !== target || txt.length <= 80)) o.txt = txt.slice(0, 80);
  }
  const href = el.getAttribute && el.getAttribute("href");
  if (href) o.href = href.slice(0, 160);
  const data = {};
  for (const a of el.attributes || []) if (a.name.startsWith("data-") && Object.keys(data).length < 6) data[a.name.slice(5)] = a.value.slice(0, 40);
  if (Object.keys(data).length) o.data = data;
  return o;
}
document.addEventListener("click", (e) => {
  if (!(e.target instanceof Element)) return;
  track("click", { ...describe(e.target), x: Math.round(e.clientX), y: Math.round(e.clientY), sy: Math.round(scrollY), vw: innerWidth, vh: innerHeight });
}, { capture: true, passive: true });
const KEYS = new Set(["1", "2", "3", "4", "5", "m", "t", "l", "s", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", " "]);
document.addEventListener("keydown", (e) => {
  const t = e.target;
  if (!KEYS.has(e.key) || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  if (t instanceof Element && (t.closest("input,textarea,select,[contenteditable]") || t.isContentEditable)) return;   // typing: never
  track("key", { key: e.key });
}, { capture: true, passive: true });

// ---------------------------------------------------------------- what they're doing in the app
const carName = (id) => { const c = S.latest && S.latest.cars.find((x) => x.id === id); return c ? c.name : id; };
on("select", ({ id, by }) => { if (by === "user") track("act", { a: "select", car: carName(id) }); });
on("auth", (a) => track("act", { a: "auth", user: a.user || null }));
on("lock", (id) => track("act", { a: id == null ? "unlock" : "lock", car: id == null ? null : carName(id) }));
on("conn", (c) => track("conn", { c }));
export const act = (a, data) => track("act", { a, ...data });

// a heartbeat while the tab is visible: what's on screen when nobody clicks
setInterval(() => {
  if (document.hidden) return;
  const s = S.latest;
  const r = (s && s.race) || {};
  track("beat", { ph: s ? phase(s) : null, race: r.race_id || null, lap: r.lap || null, sel: S.selected != null ? carName(S.selected) : null, conn: S.conn });
}, 60_000);

// ---------------------------------------------------------------- errors
let errs = 0;
addEventListener("error", (e) => {
  if (errs++ > 20) return;
  track("err", { msg: String(e.message || "").slice(0, 200), src: String(e.filename || "").split("/").pop().slice(0, 60), line: e.lineno, col: e.colno });
});
addEventListener("unhandledrejection", (e) => {
  if (errs++ > 20) return;
  track("err", { msg: String((e.reason && (e.reason.message || e.reason)) || "").slice(0, 200), promise: true });
});
