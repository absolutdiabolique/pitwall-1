// Connection quality: High or Low for what the live feed sends. Only what the browser receives changes (how the 3D
// view is drawn is a separate matter, not tied to the connection); the simulation runs on the server and is the same for everyone.
//
// Auto watches the feed itself:
//   delay   a queue building up on a slow link: each state carries the server's wall clock when it was made
//           ("now"), so arrival - now is the one-way latency plus a constant clock offset. The delay is that minus its
//           minimum over the last 20 s. It uses no sim time, so a server that falls behind its speed (s.rate < s.speed)
//           or a physics stall can't look like a slow link, and a one-off step leaves the window after 20 s.
//   late    position frames that arrive much later than their interval (dropped or stalled)
//   poll    round-trip time of /api/snapshot when the socket isn't available
//   hint    navigator.connection (Data Saver, a 2G-class effectiveType, rtt > 1.5 s) where the browser has it
// It drops to Low after a few bad seconds and only climbs back after half a minute of good ones (hysteresis).
// A link that carries Low but not High would otherwise flip back and forth once a minute: each time High fails again
// within BOUNCE_MS of being tried, the wait before the next try doubles (1, 2, 4, 8 min, up to 16); ten steady
// minutes on High forget it.
// The viewer can pin High or Low instead (the button next to the cameras); the choice is kept in localStorage.
import { S, emit, local } from "./store.js";

export const PREFS = ["auto", "high", "low"];
const KEY = "pw_quality";
const BAD_SECS = 4, GOOD_SECS = 30, MIN_HOLD_MS = 60000;
const BOUNCE_MS = 45000, MAX_HOLD_MS = 16 * 60000, STEADY_MS = 10 * 60000;
const conn = typeof navigator !== "undefined" ? navigator.connection || null : null;

const stored = local.get(KEY);
S.qualityPref = PREFS.includes(stored) ? stored : "auto";
let detected = hintBad() ? "low" : "high";
S.quality = S.qualityPref === "auto" ? detected : S.qualityPref;
S.net = { delay: 0, late: 0, kbps: 0, rtt: 0, detected };

/** The browser's own guess: Data Saver on, or a 2G-class link (effectiveType already folds in a tiny downlink).
 *  downlink alone isn't used: some browsers report a token value (0.05 Mbit/s next to "4g"), and High needs ~0.03. */
export function hintBad() {
  if (!conn) return false;
  return !!conn.saveData || /2g$/.test(conn.effectiveType || "") || conn.rtt > 1500;
}

// ---------------------------------------------------------------- measurements
const WINDOW = 20;   // s of state latencies the delay is measured against
let D = 0, lastA = 0, rtt = 0, lastFrameAt = 0;
let lags = [];       // [arrival s, arrival - server now] for the states of the last WINDOW s
let sec = { frames: 0, late: 0, bytes: 0 };
const hist = [];   // the last 10 seconds of {frames, late, bytes}

/** Every message the live socket receives: its size, and for position frames the sim time and expected interval (s). */
export function noteFrame(bytes, t, interval) {
  sec.bytes += bytes;
  if (t == null) return;
  const a = performance.now() / 1000;
  lastFrameAt = a;
  sec.frames++;
  if (lastA && a - lastA > Math.max(2.2 * interval, interval + 0.5)) sec.late++;
  lastA = a;
}
/** A decoded state: when its message arrived (performance.now() s) and the server's wall clock in it (s.now, epoch s). */
export function noteState(at, serverNow) {
  if (!(serverNow > 0)) return;   // an older server without "now": no delay estimate, the other signals still work
  const o = at - serverNow;
  lags.push([at, o]);
  while (lags.length > 1 && lags[0][0] < at - WINDOW) lags.shift();
  let m = o;
  for (const l of lags) if (l[1] < m) m = l[1];
  D = Math.min(30, o - m);
}
/** A polled /api/snapshot: its round-trip time (s) and size. */
export function notePoll(secs, bytes) {
  rtt = rtt ? rtt + (secs - rtt) * 0.3 : secs;
  sec.bytes += bytes || 0;
  sec.frames++;
}
/** A new connection: the old one's backlog says nothing about this one. */
export function resetQuality() { D = 0; lastA = 0; rtt = 0; lastFrameAt = 0; lags = []; }

// ---------------------------------------------------------------- decision
let badRun = 0, goodRun = 0, changedAt = 0, hold = MIN_HOLD_MS;
function judge() {
  hist.push(sec); if (hist.length > 10) hist.shift();
  sec = { frames: 0, late: 0, bytes: 0 };
  const frames = hist.reduce((n, h) => n + h.frames, 0), late = hist.reduce((n, h) => n + h.late, 0);
  const bytes = hist.reduce((n, h) => n + h.bytes, 0);
  const lateFrac = frames ? late / frames : 0;
  const live = S.conn === "live", polling = S.conn === "polling";
  const stalled = live && lastFrameAt && performance.now() / 1000 - lastFrameAt > 3;
  Object.assign(S.net, { delay: D, late: lateFrac, kbps: bytes * 8 / 1000 / Math.max(1, hist.length), rtt });
  if (!live && !polling) { badRun = goodRun = 0; return; }
  const bad = D > 0.8 || (frames >= 5 && lateFrac > 0.3) || stalled || (polling && rtt > 2) || hintBad();
  const good = D < 0.25 && lateFrac < 0.08 && !stalled && (!polling || rtt < 0.8) && !hintBad();
  badRun = bad ? badRun + 1 : 0;
  goodRun = good ? goodRun + 1 : 0;
  const now = performance.now();
  if (detected === "high" && changedAt && now - changedAt > STEADY_MS) hold = MIN_HOLD_MS;   // High has held: forget the bounces
  if (detected === "high" && badRun >= BAD_SECS) {
    if (changedAt && now - changedAt < BOUNCE_MS) hold = Math.min(MAX_HOLD_MS, hold * 2);   // High didn't last: wait longer next time
    set("low");
  } else if (detected === "low" && goodRun >= GOOD_SECS && now - changedAt > hold) set("high");
  S.net.hold = hold;
  function set(q) { detected = q; changedAt = now; badRun = goodRun = 0; S.net.detected = q; apply(); }
}
setInterval(() => { if (!document.hidden) judge(); }, 1000);
document.addEventListener("visibilitychange", () => { lastA = 0; lastFrameAt = 0; lags = []; D = 0; });   // background tabs throttle timers
if (conn && conn.addEventListener) conn.addEventListener("change", () => { if (hintBad() && detected === "high") { detected = "low"; changedAt = performance.now(); badRun = goodRun = 0; S.net.detected = "low"; apply(); } });

function apply() {
  const q = S.qualityPref === "auto" ? detected : S.qualityPref;
  if (q === S.quality) { emit("quality", S.quality); return; }   // repaint the button (Auto's detail may have changed)
  S.quality = q;
  emit("quality", q);
}

/** The viewer's choice: "auto" | "high" | "low" (kept across visits). */
export function setQualityPref(p) {
  if (!PREFS.includes(p)) return;
  S.qualityPref = p;
  local.set(KEY, p === "auto" ? null : p);
  apply();
}
export const nextPref = (p = S.qualityPref) => PREFS[(PREFS.indexOf(p) + 1) % PREFS.length];
