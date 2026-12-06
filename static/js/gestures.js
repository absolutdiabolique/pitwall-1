// Touch + mouse gestures for the race canvases: one pointer drags, two pointers pinch and pan.
// Callbacks get deltas per move, so a finger lifting or landing mid-gesture never makes the view jump.
//   drag(dx, dy)                one-pointer move, in CSS px
//   pinch(k, cx, cy, dx, dy)    two-pointer move: k = spread ratio since the last move (>1 = fingers apart),
//                               (cx, cy) = midpoint relative to the canvas, (dx, dy) = midpoint movement
//   tap(e)                      a press that barely moved and never became a pinch
export function gestures(el, { drag, pinch, tap, start } = {}) {
  const pts = new Map();
  let last = null, moved = 0, multi = false;
  const snap = () => {
    const p = [...pts.values()], r = el.getBoundingClientRect();
    if (p.length < 2) return p.length ? { n: 1, x: p[0].x, y: p[0].y } : null;
    const [a, b] = p;
    return { n: 2, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), r };
  };
  el.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (!pts.size) { moved = 0; multi = false; start?.(e); }
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { el.setPointerCapture(e.pointerId); } catch {}
    if (pts.size > 1) multi = true;
    last = snap();
  });
  el.addEventListener("pointermove", (e) => {
    const p = pts.get(e.pointerId);
    if (!p) return;
    p.x = e.clientX; p.y = e.clientY;
    const now = snap();
    if (!last || now.n !== last.n) { last = now; return; }
    const dx = now.x - last.x, dy = now.y - last.y;
    moved += Math.abs(dx) + Math.abs(dy);
    if (now.n === 1) drag?.(dx, dy, moved);
    else { moved += Math.abs(now.d - last.d); pinch?.(now.d / last.d, now.x - now.r.left, now.y - now.r.top, dx, dy); }
    last = now;
  });
  const end = (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.delete(e.pointerId);
    if (!pts.size && e.type === "pointerup" && !multi && moved < 6) tap?.(e);
    last = snap();
  };
  el.addEventListener("pointerup", end);
  el.addEventListener("pointercancel", end);
  el.addEventListener("lostpointercapture", end);
}

// Safari's own pinch-zoom (gesturestart) would scale the whole page under the race; the canvases handle pinch themselves.
export function lockPageZoom() {
  const live = () => document.body.dataset.route === "live";
  for (const ev of ["gesturestart", "gesturechange"]) document.addEventListener(ev, (e) => { if (live()) e.preventDefault(); }, { passive: false });
}
