"""Seeded track generator.

Shape: a star-shaped loop of control points around a centre (angles strictly increasing, so it never
crosses itself), counter-clockwise so the pit lane (right side) is on the outside. The widest gap becomes
the main straight (collinear points); track types change point count, radius wobble and corner pockets.
Then the existing Catmull-Rom + resample pipeline, scaled into the type's length band, and checks:
length, minimum radius, curvature change, clearance between parts of the track, a straight pit/grid
section around the line, at least two DRS straights, enough corners (some right-handers), and a lap-time
model in a sane band. A track that fails is regenerated from a derived seed; after 60 tries -> Classic.
"""
import datetime
import math
import random
import re

import numpy as np

from track import Track, PIT_OFFSET

TYPES = {
    #            points   wobble  length km     pockets  min radius  DRS straights
    "power":     ((9, 12), 0.22, (4.6, 5.6), (1, 2), 40.0, 2),
    "technical": ((15, 20), 0.36, (3.8, 4.6), (2, 3), 22.0, 1),
    "flowing":   ((10, 13), 0.28, (4.4, 5.4), (1, 2), 45.0, 2),
    "street":    ((14, 18), 0.34, (3.8, 4.4), (2, 4), 18.0, 1),
    "mixed":     ((12, 16), 0.30, (4.2, 5.2), (1, 2), 30.0, 2),
}
STRAIGHT_M = 1180.0      # main straight: the pit lane (420 m before the line, 270 after) + grid fit inside it
# Venues: invented places, named the way real circuits are (Monza, Suzuka, Interlagos): just the place, no
# "Speedway" / "Ring" / "Street Circuit". By race slot the names go round the whole list (16 races a day: no repeat
# within a day, each name back every 4 days).
VENUES = ("Valdoro", "Kessling", "Port Lazen", "Haruno", "Ashcombe", "Montessa", "Nordvik", "Sierra Calma",
          "Belrieux", "Altenbruck", "Kaimana", "Thornleigh", "Castelmora", "Skarholm", "Teramonte", "Glenmarra",
          "Vallonne", "Takamine", "Brackwater", "San Varo", "Wolfsried", "Fjellby", "Coravel", "Lindmoor",
          "Brenzano", "Mirovsk", "Bayhaven", "Saint-Avel", "Shirasagi", "Albaterra", "Hohenfeld", "Copper Flats",
          "Invercairn", "Sorvano", "Ravnby", "Duvallon", "Karvala", "Kingsmere", "Alcarra", "Ostwalde",
          "Riva Alta", "Pine Hollow", "Marenstein", "Zelvara", "Fairholm", "Le Mesnard", "Belovar", "Harrowfield",
          "Esperanza", "Montaval", "Silverpine", "Costa Arena", "Kaltenbach", "Stonebridge", "Vilanova", "Halvik",
          "Ridgeway", "Puerto Lindo", "Lucanne", "Tarvella", "Greywater", "Aldermoor", "Lochvale", "Saltmarsh")
_RID = re.compile(r"^(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})$")


def track_name(race_id=None, seed=0):
    """A race's venue. By race slot (YYYY-MM-DD-HHMM, 10-minute steps) so one day never repeats a name;
    a bare seed picks one at random."""
    m = _RID.match(race_id or "")
    if m:
        y, mo, d, hh, mm = map(int, m.groups())
        k = datetime.date(y, mo, d).toordinal() * 144 + hh * 6 + mm // 10   # 90-min races: 9 apart, coprime with 64
        return VENUES[k % len(VENUES)]
    return VENUES[seed % len(VENUES)]


def _shape(rng, ttype, target):
    """Control loop (counter-clockwise, unit radius) with the main straight along the bottom, heading east."""
    (n0, n1), wob, _, (p0, p1), _, _ = TYPES[ttype]
    scale = target / (2 * math.pi * 0.95)
    beta = math.asin(min(0.94, STRAIGHT_M / (2 * scale) * rng.uniform(1.0, 1.12)))   # straight long enough
    a_lo, a_hi = -math.pi / 2 + beta, 3 * math.pi / 2 - beta   # the rest of the loop, CCW from the straight's end
    n = rng.randint(n0, n1)
    step = (a_hi - a_lo) / (n + 1)
    ang = [a_lo + step * (i + 1) + rng.uniform(-0.3, 0.3) * step for i in range(n)]
    rad = [1.0 + rng.uniform(-wob, wob) for _ in range(n)]
    for _ in range(rng.randint(p0, p1)):                      # pockets: inward dips -> hairpins / right-handers
        k = rng.randrange(1, n - 1)
        rad[k] *= rng.uniform(0.6, 0.78)
    y0 = -math.cos(beta)
    A, B = (-math.sin(beta), y0), (math.sin(beta), y0)
    straight = [(A[0] + (B[0] - A[0]) * u, y0) for u in (0.0, 0.2, 0.4, 0.6, 0.8, 1.0)]
    pts = straight + [(r * math.cos(a), r * math.sin(a)) for r, a in zip(rad, ang)]
    start = (A[0] + (B[0] - A[0]) * 0.6, y0)                  # the line: pit entry 420 m before, exit 270 m after
    return pts, start


def _smooth(pts, keep, iters):
    """Laplacian smoothing of a closed dense polyline, except points flagged in `keep` (the straight)."""
    P = np.array(pts, dtype=float)
    keep = np.asarray(keep)
    for _ in range(iters):
        Q = 0.25 * np.roll(P, 1, 0) + 0.5 * P + 0.25 * np.roll(P, -1, 0)
        P[~keep] = Q[~keep]
    return [tuple(p) for p in P]


def _scale(pts, start, k):
    return [(x * k, y * k) for x, y in pts], (start[0] * k, start[1] * k)


def lap_model(t, mu=1.75 * 0.92, kd=0.00265, kdrag=0.00098, power=760e3, mass=800.0):
    """Quick point-mass lap time: corner limits, braking backwards, power-limited acceleration forwards."""
    n = t.n
    k = np.abs(np.array(t.k))
    g = 9.81
    den = k - mu * kd
    vc = np.where(den > 1e-6, np.sqrt(mu * g / np.maximum(den, 1e-6)), 100.0).clip(0, 100.0)
    ds = t.length / n
    v = vc.copy()
    for _ in range(2):
        for i in range(n - 1, -1, -1):
            v[i] = min(v[i], math.sqrt(v[(i + 1) % n] ** 2 + 2 * 0.85 * mu * g * ds))
        for i in range(n):
            vp = v[i - 1]
            acc = min(power / mass / max(vp, 1.0), 13.0) - kdrag * vp * vp
            v[i] = min(v[i], math.sqrt(max(vp * vp + 2 * max(acc, 0.0) * ds, 1.0)))
    return float(np.sum(ds / np.maximum(v, 1.0)))


def check(t, ttype):
    """-> (ok, reason, stats)."""
    _, _, (lmin, lmax), _, rmin, ndrs = TYPES[ttype]
    L, n = t.length, t.n
    k = np.array(t.k)
    ds = L / n
    if not (lmin * 1000 <= L <= lmax * 1000):
        return False, "length %.0f" % L, {}
    if np.abs(k).max() > 1.0 / rmin:
        return False, "radius %.0f" % (1 / np.abs(k).max()), {}
    if np.abs(np.diff(k)).max() / ds > 0.0012:
        return False, "curvature change", {}
    P = np.array(t.pts)
    sub = P[::4]
    si = np.arange(0, n, 4) * ds
    d = np.sqrt(((sub[:, None, :] - sub[None, :, :]) ** 2).sum(-1))
    gap = np.abs(si[:, None] - si[None, :])
    gap = np.minimum(gap, L - gap)
    if (d[gap > 250.0] < 90.0).any():
        return False, "too close to itself", {}
    # pit section and grid zone around the line
    def ks(s0, s1):
        idx = [int(((s % L) / ds)) % n for s in np.arange(s0, s1, ds)]
        return np.abs(k[idx]).max()
    if ks(L - 420.0, L + 270.0) > 1 / 400.0:
        return False, "pit section not straight", {}
    if ks(L - 320.0, L) > 1 / 2000.0:
        return False, "grid not straight", {}
    pit = np.array([t.point_at((s) % L, PIT_OFFSET - 6.0)[:2] for s in np.arange(L - 400.0, L + 250.0, 20.0)])
    far = np.array([abs(((i * ds - (L - 75.0)) + L / 2) % L - L / 2) > 420.0 for i in range(0, n, 4)])
    dp = np.sqrt(((pit[:, None, :] - sub[None, far, :]) ** 2).sum(-1))
    if dp.size and dp.min() < 60.0:
        return False, "pit lane too close to the track", {}
    # DRS straights (as the server computes them)
    look = int(round(150.0 / ds))
    straight = np.array([np.abs(k[(i + np.arange(look)) % n]).max() < 1 / 700 for i in range(n)])
    runs, cur = [], 0
    start = int(np.argmin(straight)) if not straight.all() else 0
    for j in range(n + 1):
        if j < n and straight[(start + j) % n]:
            cur += 1
        else:
            if cur:
                runs.append(cur * ds)
            cur = 0
    if sum(r >= 400.0 for r in runs) < ndrs:
        return False, "too few DRS straights", {}
    # corners: peaks of |k| above 1/150, at least two right-handers
    peaks = [i for i in range(n) if abs(k[i]) > 1 / 260 and abs(k[i]) >= abs(k[i - 1]) and abs(k[i]) > abs(k[(i + 1) % n])]
    if not 5 <= len(peaks) <= 24:
        return False, "%d corners" % len(peaks), {}
    if sum(k[i] < 0 for i in peaks) < 1:
        return False, "no right-handers", {}
    lm = lap_model(t)
    if not 46.0 <= lm <= 72.0:
        return False, "lap model %.1f s" % lm, {}
    return True, "ok", {"length": L, "corners": len(peaks), "right": int(sum(k[i] < 0 for i in peaks)),
                        "drs": len([r for r in runs if r >= 400]), "lap_model": lm, "min_radius": 1 / np.abs(k).max()}


def candidate(seed, ttype):
    rng = random.Random(seed)
    lmin, lmax = TYPES[ttype][2]
    target = rng.uniform(lmin, lmax) * 1000
    pts, start = _shape(rng, ttype, target)
    pts, start = _scale(pts, start, target / (2 * math.pi * 0.95))   # roughly the right size first
    from track import _catmull, _resample
    coarse, _ = _resample(_catmull(pts, samples=40), 10.0)     # smooth on a 10 m polyline (fast, wide)
    x0, x1 = pts[0][0], pts[5][0]
    y0 = start[1]
    band = 0.08 * (x1 - x0)
    keep = []
    for i, p in enumerate(coarse):           # snap the spline's bow back onto the straight, and pin it there
        near = x0 <= p[0] <= x1 and abs(p[1] - y0) < band
        if near:
            coarse[i] = (p[0], y0)
        keep.append(near and x0 + 0.2 * (x1 - x0) <= p[0] <= x1 - 0.15 * (x1 - x0))   # ends ease into the corners
    smooth = {"flowing": 450, "power": 400, "mixed": 420, "technical": 480, "street": 380}[ttype]
    coarse = _smooth(coarse, keep, smooth)                      # ~ +-(sqrt(iters/2)*10 m) of rounding
    dense, _ = _resample(_catmull(coarse, samples=3), 4.0)
    for _ in range(2):                                            # exactly the target length
        t = Track(dense, start, dense=True)
        f = target / t.length
        dense, start = [(x * f, y * f) for x, y in dense], (start[0] * f, start[1] * f)
    meta = {"id": "gen-%d" % (seed % 10 ** 12), "type": ttype, "seed": seed % 10 ** 12,
            "name": track_name(seed=seed),
            "scenery_seed": (seed // 7) % 10 ** 9}
    return Track(dense, start, meta, dense=True)


def generate(slot_or_seed, ttype=None, tries=300, drive_check=None):
    """A checked track for a schedule slot ({"race_id", "type"}) or (seed, type). Falls back to the Classic."""
    if isinstance(slot_or_seed, dict):
        from race.schedule import seed_for
        seed, ttype = seed_for("track-" + slot_or_seed["race_id"]), slot_or_seed["type"]
    else:
        seed = slot_or_seed
    if ttype not in TYPES:
        return Track()
    for attempt in range(tries):
        s = (seed * 1000003 + attempt * 7919) % (2 ** 61)
        try:
            t = candidate(s, ttype)
        except Exception:
            continue
        ok, why, stats = check(t, ttype)
        if ok and (drive_check is None or drive_check(t)):
            t.meta["stats"] = stats
            if isinstance(slot_or_seed, dict):
                t.meta["name"] = track_name(slot_or_seed["race_id"])
            return t
    return Track()
