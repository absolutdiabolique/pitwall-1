// Formatting helpers shared by every page. Times are seconds; the race day runs on Pacific time.
export const TZ = "America/Los_Angeles";

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/** Lap time: 56.083 under a minute, 1:02.345 above; an em dash when there is none. */
export function lap(t) {
  if (t == null || !isFinite(t)) return "—";
  if (t < 60) return t.toFixed(3);
  const m = Math.floor(t / 60);
  return m + ":" + (t - m * 60).toFixed(3).padStart(6, "0");
}

/** Interval in seconds: +0.4, or +1 LAP when a lap or more behind. */
export function gap(s, laps = 0) {
  if (laps >= 1) return `+${laps} LAP${laps > 1 ? "S" : ""}`;
  if (s == null || !isFinite(s)) return "";
  s = Math.max(0, s);   // a car alongside can read a hair negative: show +0.0, not +-0.0
  return "+" + (s < 10 ? s.toFixed(1) : Math.round(s));
}

/** Race clock: 12:03.4 */
export function clock(t) {
  const m = Math.floor(t / 60);
  return m + ":" + (t - 60 * m).toFixed(1).padStart(4, "0");
}

/** Countdown: 49:58, or 1:02:03 with hours. Never negative. */
export function countdown(sec) {
  const t = Math.max(0, Math.ceil(sec));
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(s).padStart(2, "0");
}

const hm = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
const dayFmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric" });
const monthFmt = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", year: "numeric" });

const localHM = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const ZONE = (() => { try { return new Intl.DateTimeFormat(undefined, { timeZoneName: "short" }).formatToParts(new Date()).find((p) => p.type === "timeZoneName").value; } catch { return ""; } })();
/** Epoch seconds -> the viewer's own clock time ("5:47 PM" / "17:47"), optionally with their zone ("5:47 PM PST"). */
export function at(epoch, zone = false) { return epoch == null ? "—" : localHM.format(new Date(epoch * 1000)) + (zone && ZONE ? " " + ZONE : ""); }
/** Seconds from now in words: "now", "40 s", "14 min", "1 h 12 min". */
export function until(sec) {
  const t = Math.max(0, Math.round(sec));
  if (t < 5) return "now";
  if (t < 60) return t + " s";
  const m = Math.round(t / 60);
  if (m < 60) return m + " min";
  const h = Math.floor(m / 60), r = m % 60;
  return h + " h" + (r ? " " + r + " min" : "");
}

/** Epoch seconds -> "15:30" in Pacific time (race ids are Pacific; use at() for anything a viewer reads). */
export function hhmm(epoch) { return epoch == null ? "—" : hm.format(new Date(epoch * 1000)); }
export function day(epoch) { return dayFmt.format(new Date(epoch * 1000)); }
/** "2026-12" -> "December 2026" */
export function seasonName(id) {
  const m = /^(\d{4})-(\d{2})$/.exec(id || "");
  return m ? monthFmt.format(new Date(Date.UTC(+m[1], +m[2] - 1, 1))) : "All-time";
}
/** "2026-12-01-1530" -> "15:30" */
export function raceTime(rid) { const m = /-(\d{2})(\d{2})$/.exec(rid || ""); return m ? m[1] + ":" + m[2] : rid; }
/** "2026-12-01-1530" -> epoch seconds of 2026-12-01 15:30 Pacific (DST-aware). */
export function raceEpoch(rid) {
  const m = /^(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})$/.exec(rid || "");
  if (!m) return null;
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 1000;
  for (const off of [8, 7]) {   // PST, then PDT
    const t = guess + off * 3600;
    if (hhmm(t) === m[4] + ":" + m[5]) return t;
  }
  return guess + 8 * 3600;
}

export const kmh = (v) => Math.round((v || 0) * 3.6);
export const pct = (f) => Math.round(Math.max(0, Math.min(1, f || 0)) * 100);
export const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : "");

/** Compound -> one-letter code used by the tyre glyph. */
export function tyreCode(compound) {
  return { soft: "S", medium: "M", hard: "H", inter: "I", intermediate: "I", wet: "W" }[compound] || "M";
}
export function tyreName(compound) {
  return { S: "Soft", M: "Medium", H: "Hard", I: "Inter", W: "Wet" }[tyreCode(compound)];
}

/** "sid#3" / {owner:"sid", num:3} -> ["SID", "3"] */
export function carParts(c) {
  if (typeof c === "string") { const [o, n] = c.split("#"); return [o.toUpperCase(), n || ""]; }
  const owner = (c.owner || String(c.name || "").split("#")[0] || "").toUpperCase();
  return [owner, String(c.num ?? String(c.name || "").split("#")[1] ?? "")];
}
export function carLabel(c) { const [o, n] = carParts(c); return n ? `${o} ${n}` : o; }

/** Text colour that reads on top of a team colour. */
export function inkFor(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return "#0b0d12";
  const n = parseInt(m[1], 16), lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const L = 0.2126 * lin(n >> 16) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  return L > 0.18 ? "#0b0d12" : "#ffffff";
}

export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, u) => a + (b - a) * u;
export function lerpAngle(a, b, u) { const d = ((b - a + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI; return a + d * u; }
