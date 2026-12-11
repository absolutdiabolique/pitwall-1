// Component helpers: each returns an HTML string with the classes from css/components.css,
// so the broadcast, the pages and the /design/ gallery all render the same markup.
// A few (toast, modal, BannerStack) also own a bit of behaviour.
import { esc, tyreCode, inkFor, lap, carParts } from "../fmt.js";

export const icon = {
  chevronL: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg>',
  chevronR: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>',
  chevronD: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
  cloud: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 18a4 4 0 0 1-.6-7.95A6 6 0 0 1 18 9.5a3.5 3.5 0 0 1-.5 8.5H7Z"/></svg>',
  rain: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 15a4 4 0 0 1-.6-7.95A6 6 0 0 1 18 6.5a3.5 3.5 0 0 1-.5 8.5H7Z"/><path d="m9 18-1 3M13 18l-1 3M17 18l-1 3"/></svg>',
  sun: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
  close: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  menu: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
  code: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="m8 7-5 5 5 5M16 7l5 5-5 5"/></svg>',
  user: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>',
  lock: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>',
  sound: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/></svg>',
  mute: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="m17 9.5 5 5M22 9.5l-5 5"/></svg>',
  sliders: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h7M15 7h5M4 17h11M19 17h1"/><circle cx="13" cy="7" r="2"/><circle cx="17" cy="17" r="2"/></svg>',
  unlock: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 7.7-1.5"/></svg>',
};

/** Inline style that sets the team accent (and the text colour that reads on it). */
export const teamStyle = (color) => (color ? `--team:${esc(color)};--team-ink:${inkFor(color)}` : "");

export const tick = (color, lg = false) => `<i class="tick${lg ? " tick--lg" : ""}" style="${teamStyle(color)}"></i>`;

export function tyre(compound, size = "") {
  const k = tyreCode(compound);
  return `<span class="tyre tyre--${k}${size ? " tyre--" + size : ""}" title="${esc(compound || "")}">${k}</span>`;
}

const CHIP = { drs: "DRS", sc: "SAFETY CAR", vsc: "VSC", live: "LIVE", fastest: "FASTEST LAP", pit: "PIT", rain: "RAIN", v1: "v1" };
/** chip("drs") or chip("MIXED") or chip("DEPLOY", "ghost") */
export function chip(text, kind) {
  const k = kind || (CHIP[text] ? text : "");
  return `<span class="chip${k ? " chip--" + k : ""}">${esc(CHIP[text] && !kind ? CHIP[text] : text)}</span>`;
}

/** Battery bar from a 0..1 state of charge; a v1 tag for cars with no battery. */
export function bat(soc, deploying = false) {
  if (soc == null) return '<span class="v1tag" title="API v1 bot: no battery">v1</span>';
  return `<span class="bat${deploying ? " bat--deploy" : ""}" title="Battery ${Math.round(soc * 100)}%"><i style="width:${(Math.max(0, Math.min(1, soc)) * 100).toFixed(1)}%"></i></span>`;
}

/** DRS: "on" (flap open), "avail" (in the window), or off. */
export const drsDot = (state) => `<span class="drsdot${state ? " drsdot--" + state : ""}"></span>`;

export function pips(level, max = 10) {
  let s = "";
  for (let i = 0; i < max; i++) s += `<i${i < level ? ' class="on"' : ""}></i>`;
  return `<div class="pips" aria-hidden="true">${s}</div>`;
}

/**
 * One timing-tower row.
 * r = {id, pos, color, owner, num, gapHTML, tyre, soc, deploying, drs:"on"|"avail"|"", cls:"own sel battle out up down"}
 */
export function towerRow(r) {
  const cls = (r.cls || "").split(/\s+/).filter(Boolean).map((c) => " trow--" + c).join("");
  return `<div class="trow${cls}" data-id="${esc(r.id)}" style="${teamStyle(r.color)}" role="button" tabindex="-1">`
    + `<span class="trow__p">${r.pos ?? "–"}</span><i class="tick"></i>`
    + (r.pen > 0   // time penalties: the name gives way, the "+5s" always shows
      ? `<span class="trow__n trow__n--pen"><span>${esc(r.owner)}${r.num ? `<em>${esc(r.num)}</em>` : ""}</span><b class="trow__pen" title="Time penalties">+${esc(Math.round(r.pen))}s</b></span>`
      : `<span class="trow__n">${esc(r.owner)}${r.num ? `<em>${esc(r.num)}</em>` : ""}</span>`)
    + `<span class="trow__g">${r.gapHTML ?? ""}</span>${r.tyre ? tyre(r.tyre) : "<span></span>"}${bat(r.soc, r.deploying)}${drsDot(r.drs)}</div>`;
}

/**
 * SVG sparkline. values: numbers (e.g. cumulative points). Colour comes from --team on an ancestor.
 * opts: {w, h, area, dot, mid, label, min, max}
 */
export function sparkline(values, opts = {}) {
  const w = opts.w ?? 120, h = opts.h ?? 28, pad = 2;
  const label = opts.label ? ` role="img" aria-label="${esc(opts.label)}"` : ' aria-hidden="true"';
  if (!values || values.length < 2) return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"${label}><line class="spark__base" x1="0" y1="${h - 0.5}" x2="${w}" y2="${h - 0.5}"/></svg>`;
  const lo = opts.min ?? Math.min(...values), hi = opts.max ?? Math.max(...values), span = hi - lo || 1;
  const pts = values.map((v, i) => [(i / (values.length - 1)) * (w - 2 * pad) + pad, h - pad - ((v - lo) / span) * (h - 2 * pad)]);
  const d = pts.map((p, i) => (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1)).join(" ");
  const last = pts[pts.length - 1];
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"${label}>`
    + `<line class="spark__base" x1="0" y1="${h - 0.5}" x2="${w}" y2="${h - 0.5}"/>`
    + (opts.mid ? `<line class="spark__mid" x1="0" y1="${h / 2}" x2="${w}" y2="${h / 2}"/>` : "")
    + (opts.area !== false ? `<path class="spark__area" d="${d} L${last[0].toFixed(1)} ${h} L${pts[0][0].toFixed(1)} ${h} Z"/>` : "")
    + `<path class="spark__line" d="${d}"/>`
    + (opts.dot ? `<circle class="spark__dot" cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="3"/>` : "")
    + "</svg>";
}

/** SVG path for a track centreline ([[x,y],...]) fitted into w x h with padding; y is flipped (sim y is up). */
export function trackPath(cl, w = 160, h = 100, pad = 8) {
  if (!cl || cl.length < 3) return "";
  let minx = 1e9, miny = 1e9, maxx = -1e9, maxy = -1e9;
  for (const [x, y] of cl) { if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y; }
  const k = Math.min((w - 2 * pad) / (maxx - minx || 1), (h - 2 * pad) / (maxy - miny || 1));
  const ox = (w - (maxx - minx) * k) / 2, oy = (h - (maxy - miny) * k) / 2;
  const step = Math.max(1, Math.floor(cl.length / 220));
  let d = "";
  for (let i = 0; i < cl.length; i += step) d += (d ? "L" : "M") + (ox + (cl[i][0] - minx) * k).toFixed(1) + " " + (h - oy - (cl[i][1] - miny) * k).toFixed(1);
  return d + "Z";
}
export function trackMap(cl, label = "Track outline") {
  return cl ? `<div class="trackmap"><svg viewBox="0 0 160 100" role="img" aria-label="${esc(label)}"><path d="${trackPath(cl)}"/></svg></div>` : "";
}

/** Last-five finishing positions (1 = win, <=3 podium, null = DNF). */
export function form(finishes) {
  return `<span class="form">${(finishes || []).map((p) => p == null ? '<span class="dnf">DNF</span>' : `<span class="${p === 1 ? "win" : p <= 3 ? "pod" : ""}">${p}</span>`).join("")}</span>`;
}

export function lights(n, lg = false) {
  let s = "";
  for (let i = 0; i < 5; i++) s += `<i${i < n ? ' class="on"' : ""}></i>`;
  return `<div class="lights${lg ? " lights--lg" : ""}" role="img" aria-label="Start lights, ${n} of 5 on">${s}</div>`;
}

const BANNER = {
  pass: ["OVERTAKE", "team"], overtake: ["OVERTAKE", "team"], deploy: ["FULL DEPLOY", "team"], attack: ["BATTERY ATTACK", "team"],
  sc: ["SAFETY CAR", "sc"], sc_end: ["SAFETY CAR IN", "sc"], rain: ["RAIN", "rain"], dry: ["DRYING", "rain"],
  fastest: ["FASTEST LAP", "fastest"], pit: ["PIT STOP", ""], stop: ["PIT STOP", ""], contact: ["CONTACT", "alert"], retired: ["RETIRED", "alert"],
  penalty: ["PENALTY", "alert"], slide: ["MOMENT", "team"], off: ["OFF TRACK", "team"], start: ["LIGHTS OUT", "flag"], flag: ["CHEQUERED FLAG", "flag"],
  quali: ["QUALIFYING", "flag"], leader: ["LEADER", "team"], battle: ["BATTLE", "team"], results: ["RESULTS", "flag"], track: ["NEXT TRACK", "flag"],
};
/** b = {kind, key?, html? | text?, color?, sub?} */
export function banner(b, extra = "") {
  const [key, variant] = BANNER[b.kind] || [String(b.kind || "").toUpperCase(), ""];
  const body = b.html ?? esc(b.text || "");
  return `<div class="banner glass${variant ? " banner--" + variant : ""}${extra ? " " + extra : ""}" style="${teamStyle(b.color)}" role="status">`
    + `<div class="banner__k"${variant === "team" && b.color ? ` style="color:${inkFor(b.color)}"` : ""}>${esc(b.key || key)}</div>`
    + `<div class="banner__t">${variant === "team" && b.color ? tick(b.color, true) : ""}<span class="banner__msg">${body}</span>${b.sub ? `<span class="muted">${esc(b.sub)}</span>` : ""}</div></div>`;
}

/** Shows one banner at a time: 320 ms in, holds, 200 ms out. Higher priority jumps the queue. */
export class BannerStack {
  constructor(el, hold = 6000) { this.el = el; this.hold = hold; this.q = []; this.cur = null; this.timer = 0; }
  push(b) {
    if (!b || (!b.text && !b.html)) return;
    const id = b.dedupe || b.kind + "|" + (b.text || b.html);
    if (this.cur && this.cur._id === id) return;
    if (this.q.some((x) => x._id === id)) return;
    const item = Object.assign({ prio: 1 }, b, { _id: id });
    this.q.push(item); this.q.sort((a, c) => c.prio - a.prio);
    if (this.q.length > 4) this.q.length = 4;
    if (!this.cur) this.next();
    else if (item.prio > this.cur.prio + 1) this.dismiss();
  }
  next() {
    const b = this.q.shift();
    this.cur = b || null;
    if (!b) { this.el.innerHTML = ""; return; }
    this.el.innerHTML = banner(b, "is-in");
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.dismiss(), b.hold || this.hold);
  }
  dismiss() {
    const node = this.el.firstElementChild;
    clearTimeout(this.timer);
    if (!node) return this.next();
    node.classList.remove("is-in"); node.classList.add("is-out");
    this.timer = setTimeout(() => this.next(), 200);
  }
  clear() { clearTimeout(this.timer); this.q = []; this.cur = null; this.el.innerHTML = ""; }
}

// ---------------------------------------------------------------- toast
let toastHost = null;
export function toast(msg, bad = false, ms = 3500) {
  if (!toastHost) { toastHost = Object.assign(document.createElement("div"), { className: "toasts" }); toastHost.setAttribute("aria-live", "polite"); document.body.append(toastHost); }
  const t = document.createElement("div");
  t.className = "toast" + (bad ? " toast--bad" : "");
  t.innerHTML = `<span class="dot"></span><span>${esc(msg)}</span>`;
  toastHost.append(t);
  while (toastHost.children.length > 3) toastHost.firstChild.remove();
  setTimeout(() => { t.classList.add("is-out"); setTimeout(() => t.remove(), 220); }, ms);
}
export const toastErr = (e) => toast(e?.message || String(e), true);

// ---------------------------------------------------------------- modal
/** Opens a modal. content: HTML string or element. Returns {el, close}. Esc and clicking the scrim close it. */
export function modal(content, { wide = false, label = "Dialog", onClose } = {}) {
  const scrim = document.createElement("div");
  scrim.className = "scrim";
  const box = document.createElement("div");
  box.className = "modal" + (wide ? " modal--wide" : "");
  box.setAttribute("role", "dialog"); box.setAttribute("aria-modal", "true"); box.setAttribute("aria-label", label);
  if (typeof content === "string") box.innerHTML = content; else box.append(content);
  scrim.append(box);
  const prev = document.activeElement;
  let closed = false;
  const close = () => {
    if (closed) return; closed = true;
    scrim.remove(); document.removeEventListener("keydown", onKey, true);
    if (prev && prev.focus) prev.focus();
    onClose && onClose();
  };
  const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
  scrim.addEventListener("mousedown", (e) => { if (e.target === scrim) close(); });
  document.addEventListener("keydown", onKey, true);
  document.body.append(scrim);
  const f = box.querySelector("[autofocus], input, textarea, button.btn--primary, button");
  if (f) f.focus();
  return { el: box, close };
}
export const modalOpen = () => !!document.querySelector(".scrim");

/** Car name as markup: OWNER<em>num</em> */
export function carName(c) { const [o, n] = carParts(c); return `${esc(o)}${n ? `<em>${esc(n)}</em>` : ""}`; }
export { lap };
