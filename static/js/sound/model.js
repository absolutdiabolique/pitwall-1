// Pure sound logic, no Web Audio: the gearbox, Doppler, which cars get an engine voice, how intense the music is.
// Kept apart from the synths so tests can run it in node (tests/unit/test_sound_model.py).

// m/s at the rev limiter in each of the 8 gears. An upshift drops ~1,500-3,500 rpm, as an F1 car's does.
export const GEAR_TOP = [22, 32, 42, 51, 60, 69, 79, 95];
export const RPM_MAX = 12000, RPM_IDLE = 4200;

/** Gear and rpm at speed v (m/s), given the gear held last time (hysteresis: up at the limiter, down 8% below the
 *  gear underneath's limit, so the box never hunts between two gears). */
export function gearbox(v, held = 0) {
  v = Math.max(0, v || 0);
  let g = Math.max(0, Math.min(GEAR_TOP.length - 1, held | 0));
  while (g < GEAR_TOP.length - 1 && v > GEAR_TOP[g] * 0.985) g++;
  while (g > 0 && v < GEAR_TOP[g - 1] * 0.92) g--;
  return { gear: g, rpm: Math.max(RPM_IDLE, Math.min(RPM_MAX, (RPM_MAX * v) / GEAR_TOP[g])) };
}

export const SOUND_SPEED = 343;
/** Pitch factor for a source moving away from the listener at vr m/s (negative = closing in). */
export function doppler(vr) {
  return Math.max(0.72, Math.min(1.38, SOUND_SPEED / (SOUND_SPEED + (vr || 0))));
}

const running = (c) => !(c.retired || c.st === "retired");
/** Which cars get one of the n engine voices: the car on screen always, then whoever is loudest where the listener
 *  is (close, and on the throttle). Listener (lx, ly) in sim metres, lh its height. -> car ids, loudest first. */
export function pickVoices(cars, lx, ly, lh, selected, n, maxDist = 700) {
  const scored = [];
  for (const c of cars) {
    if (!running(c)) continue;
    const d = Math.hypot(c.x - lx, c.y - ly, lh || 0);
    if (c.id !== selected && d > maxDist) continue;
    const loud = (0.35 + Math.max(0, Math.min(1, c.thr ?? 0.7))) / Math.max(4, d);
    scored.push([c.id === selected ? 1e9 : loud, c.id]);
  }
  scored.sort((a, b) => b[0] - a[0]);
  return scored.slice(0, n).map((x) => x[1]);
}

/** How dramatic the music should be:
 *  0 calm (break, overnight, results) · 1 qualifying · 2 the build-up (grid, countdown, safety car)
 *  3 racing · 4 the last laps · 5 the flag is out (finale). */
export function musicLevel(s, now) {
  if (!s) return 0;
  const r = s.race || {}, ph = r.phase || s.phase || "race";
  if (ph === "quali") return 1;
  if (ph === "grid") return 2;
  if (ph !== "race") return 0;
  if (r.flag) return 5;
  if (r.lights_out_at && now < r.lights_out_at) return 2;
  if (s.sc && s.sc.on) return 2;
  if (r.laps_total && r.lap && r.laps_total - r.lap <= 2) return 4;
  return 3;
}

/** Start lights lit (0-5) with `left` seconds to lights out, matching the broadcast's lights panel. */
export function lightsLit(left) {
  return left > 0 && left <= 5 ? Math.min(5, 6 - Math.ceil(left)) : 0;
}
