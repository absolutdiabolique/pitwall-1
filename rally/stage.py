"""Rally stages: procedural closed loops of forest road (raced for many laps), with the terrain around them.

Coordinates: x, y on the ground plane (metres), z up. `s` is distance along the loop from the start / finish line
(s = 0), 0 <= s < length; it wraps back to 0 at the line. The grid sits just behind the line, on a straight.
Lateral offset `lat` is + to the LEFT of the direction of travel (as in the Grand Prix).
Point i and point (i + 1) % n are neighbours: the road closes on itself.

Everything is deterministic from (seed, theme, length), so the server, the bots and the viewer agree.
"""
import base64
import math
import random
import array

DS = 2.0                 # centreline spacing (m)
START_S = 0.0            # the start / finish line
CROWN = 0.025            # road crown: the edges sit this much lower per metre from the middle
DITCH_W = 1.4            # metres of ditch beside the road
TREE_KINDS = ("pine", "birch", "rock", "spruce")

# surface: mu (peak grip), B / C (tyre curve: B sets the slip angle of the peak, C how much grip a slide keeps),
# roll (rolling resistance x load), kin (grip kept while the wheels spin or lock), rough (bump height, m),
# dust (how much dust it throws, for the viewer)
SURFACES = {
    "tarmac": {"mu": 1.10, "B": 13.0, "C": 1.45, "roll": 0.014, "kin": 0.78, "rough": 0.004, "dust": 0.0},
    "gravel": {"mu": 0.94, "B": 11.0, "C": 1.32, "roll": 0.034, "kin": 0.93, "rough": 0.030, "dust": 1.0},
    "dirt":   {"mu": 0.96, "B": 11.0, "C": 1.38, "roll": 0.026, "kin": 0.88, "rough": 0.022, "dust": 0.7},
    "snow":   {"mu": 0.50, "B": 10.0, "C": 1.22, "roll": 0.030, "kin": 0.95, "rough": 0.015, "dust": 0.6},
    "mud":    {"mu": 0.56, "B": 9.0, "C": 1.20, "roll": 0.065, "kin": 0.95, "rough": 0.035, "dust": 0.25},
    "verge":  {"mu": 0.45, "B": 7.0, "C": 1.18, "roll": 0.110, "kin": 0.85, "rough": 0.050, "dust": 0.4},
    "snowbank": {"mu": 0.38, "B": 7.0, "C": 1.20, "roll": 0.140, "kin": 0.95, "rough": 0.030, "dust": 0.9},
}
ROAD_SURFACES = ("tarmac", "gravel", "dirt", "snow", "mud")
SURF_INDEX = {k: i for i, k in enumerate(SURFACES)}
SURF_NAMES = list(SURFACES)

THEMES = {
    #           road      patches (surface, share)        half-width  trees/m2 (near, mid, far)
    #           jumps, kickers (series of 2-3 small jumps), bumps (rough whoops sections), crests: (min, max) per lap
    #           hills: elevation amplitude (m), cross: side slope, grade: steepest road gradient
    "forest":   {"road": "gravel", "patch": [("dirt", 0.25)], "hw": 3.35, "trees": (0.050, 0.030, 0.012), "kinds": (0, 0, 3, 1),
                 "jumps": (5, 7), "kickers": (1, 2), "bumps": (1, 3), "crests": (2, 4), "hills": 12.0, "cross": 0.4, "verge": "verge", "ditch": 0.35, "grade": 0.10},
    "mountain": {"road": "tarmac", "patch": [("gravel", 0.12)], "hw": 3.6, "trees": (0.012, 0.012, 0.008), "kinds": (2, 0, 3, 2),
                 "jumps": (1, 3), "kickers": (0, 1), "bumps": (0, 1), "crests": (3, 5), "hills": 30.0, "cross": 0.8, "verge": "verge", "ditch": 0.25, "grade": 0.12},
    "snow":     {"road": "snow", "patch": [("gravel", 0.10)], "hw": 3.45, "trees": (0.040, 0.030, 0.014), "kinds": (3, 3, 0, 1),
                 "jumps": (3, 5), "kickers": (1, 2), "bumps": (1, 2), "crests": (2, 4), "hills": 10.0, "cross": 0.35, "verge": "snowbank", "ditch": -0.45, "grade": 0.09},
    "mud":      {"road": "gravel", "patch": [("mud", 0.30)], "hw": 3.2, "trees": (0.055, 0.035, 0.014), "kinds": (1, 1, 0, 3),
                 "jumps": (3, 5), "kickers": (1, 2), "bumps": (2, 3), "crests": (2, 3), "hills": 9.0, "cross": 0.35, "verge": "verge", "ditch": 0.40, "grade": 0.09},
    "mixed":    {"road": "tarmac", "patch": [], "hw": 3.5, "trees": (0.030, 0.022, 0.010), "kinds": (0, 1, 2, 3),
                 "jumps": (3, 5), "kickers": (1, 2), "bumps": (1, 2), "crests": (2, 4), "hills": 16.0, "cross": 0.55, "verge": "verge", "ditch": 0.30, "grade": 0.10},
}

# pace-note corner scale (as co-drivers call it): 1 = hairpin ... 6 = nearly flat
SEVERITY_R = ((1, 0.0, 15.0), (2, 15.0, 25.0), (3, 25.0, 40.0), (4, 40.0, 65.0), (5, 65.0, 100.0), (6, 100.0, 180.0))

_A = ("Black", "Raven", "Silver", "Hollow", "Elk", "Frost", "Cedar", "Wolf", "Ember", "Moss", "Granite", "Juniper",
      "Storm", "Larch", "Fern", "Copper", "Owl", "Thunder", "Bracken", "Lynx", "Heron", "Ash", "Birch", "Iron")
_B = ("Ridge", "Forest", "Pass", "Run", "Woods", "Hollow", "Descent", "Climb", "Crossing", "Valley", "Gorge", "Trail",
      "Fell", "Moor", "Clearing", "Bends")
_R1 = ("Nord", "Ash", "Kest", "Vel", "Tor", "Mar", "Hal", "Sil", "Dra", "Bram", "Lun", "Oster", "Cal", "Vint")
_R2 = ("wald", "vale", "rel", "mark", "heim", "moor", "dal", "fjell", "wood", "stad", "berg", "holm")


def event_name(seed):
    r = random.Random(seed * 7919 + 3)
    return "Rally " + r.choice(_R1) + r.choice(_R2)


def stage_name(rng):
    return rng.choice(_A) + " " + rng.choice(_B)


def _hash01(ix, iy, seed):
    h = (ix * 374761393 + iy * 668265263 + seed * 1274126177) & 0xFFFFFFFF
    h = ((h ^ (h >> 13)) * 1274126177) & 0xFFFFFFFF
    return ((h ^ (h >> 16)) & 0xFFFF) / 32767.5 - 1.0


def vnoise(x, y, seed):
    """Smooth value noise in [-1, 1]."""
    ix, iy = math.floor(x), math.floor(y)
    fx, fy = x - ix, y - iy
    fx = fx * fx * (3 - 2 * fx)
    fy = fy * fy * (3 - 2 * fy)
    a = _hash01(ix, iy, seed)
    b = _hash01(ix + 1, iy, seed)
    c = _hash01(ix, iy + 1, seed)
    d = _hash01(ix + 1, iy + 1, seed)
    return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy


def _smooth(vals, passes):
    n = len(vals)
    for _ in range(passes):
        vals = [vals[0]] + [(vals[i - 1] + 2 * vals[i] + vals[i + 1]) * 0.25 for i in range(1, n - 1)] + [vals[-1]]
    return vals


def _csmooth(vals, passes):
    """smoothing around a closed loop"""
    n = len(vals)
    for _ in range(passes):
        vals = [(vals[i - 1] + 2 * vals[i] + vals[(i + 1) % n]) * 0.25 for i in range(n)]
    return vals


def sstep(u):
    u = 0.0 if u < 0 else 1.0 if u > 1 else u
    return u * u * (3 - 2 * u)


class Stage:
    def __init__(self, seed, theme=None, length=None, name=None):
        rng = random.Random(seed)
        self.seed = seed
        self.theme = theme if theme in THEMES else rng.choice(sorted(THEMES))
        self.T = T = THEMES[self.theme]
        self.name = name or stage_name(rng)
        target = float(length or rng.uniform(1700, 2600))
        self.loop = True
        self._build_loop(rng, target)
        n = self.n
        self.length = n * DS                       # one lap
        self.start_s = START_S
        self.finish_s = self.length                # the same line, a lap later
        self.stage_length = self.length
        self.splits = [self.length / 3.0, 2 * self.length / 3.0]     # sector boundaries
        self._build_width(rng)
        self._build_surface(rng)
        self._build_elevation(rng)
        self.noise_seed = seed & 0xFFFF
        self._build_grid()
        self._build_trees(rng)
        self._tree_gaps()
        self.pacenotes = self._pacenotes()
        self._public = None
        self._viewer = None

    def wrap_s(self, s):
        return s % self.length

    # ------------------------------------------------------------ the road: a closed loop
    def _build_loop(self, rng, target):
        """A star-shaped polygon (so it never crosses itself) whose corners are rounded off with arcs of chosen
        radii: straights between real corners, hairpins where a corner turns far enough. Smoothed so curvature
        ramps in and out, scaled to the target length, then sampled every DS metres around the loop."""
        best = None
        for attempt in range(80):
            pts = self._loop_points(rng, target)
            if pts is None:
                continue
            xs, ys = pts
            score = self._loop_check(xs, ys)
            if score is not None and (best is None or score > best[0]):
                best = (score, xs, ys)
                if score > 0:
                    break
        if best is None:                                         # (never seen) a plain rounded square
            r = target / (2 * math.pi)
            m = int(target / DS)
            best = (0, [r * math.cos(2 * math.pi * i / m) for i in range(m)], [r * math.sin(2 * math.pi * i / m) for i in range(m)])
        _, xs, ys = best
        n = len(xs)
        # start / finish: on the longest straight, with most of it behind the line for the grid
        k = self._curv(xs, ys)
        straight = [abs(v) < 1 / 260.0 for v in k]
        bi, bl, i = 0, 0, 0
        while i < 2 * n:                                        # runs of straight road (wrapping)
            if straight[i % n]:
                j = i
                while j < i + n and straight[j % n]:
                    j += 1
                if j - i > bl:
                    bi, bl = i, j - i
                i = j + 1
            else:
                i += 1
        seam = (bi + int(bl * 0.72)) % n
        xs = xs[seam:] + xs[:seam]
        ys = ys[seam:] + ys[:seam]
        self.n = n
        self.X, self.Y = xs, ys
        self.S = [i * DS for i in range(n)]
        self.TX, self.TY = [], []
        for i in range(n):
            j = (i + 1) % n
            dx, dy = xs[j] - xs[i], ys[j] - ys[i]
            dl = math.hypot(dx, dy) or 1.0
            self.TX.append(dx / dl)
            self.TY.append(dy / dl)
        self.H = [math.atan2(ty, tx) for tx, ty in zip(self.TX, self.TY)]
        self.K = self._curv(xs, ys)

    @staticmethod
    def _curv(xs, ys):
        n = len(xs)
        h = [math.atan2(ys[(i + 1) % n] - ys[i], xs[(i + 1) % n] - xs[i]) for i in range(n)]
        k = [((h[i] - h[i - 1] + math.pi) % (2 * math.pi) - math.pi) / DS for i in range(n)]
        return _csmooth(k, 2)

    def _loop_points(self, rng, target):
        N = rng.randint(10, 15)
        R0 = target / (2 * math.pi)
        ang = sorted(2 * math.pi * (k + rng.uniform(-0.28, 0.28)) / N for k in range(N))
        rad = [R0 * rng.uniform(0.55, 1.25) for _ in range(N)]
        for _ in range(rng.randint(1, 3)):                     # a pocket: the road dives in and back out
            rad[rng.randrange(N)] *= rng.uniform(0.38, 0.6)
        P = [(r * math.cos(a), r * math.sin(a)) for r, a in zip(rad, ang)]
        for _pass in range(3):                                 # rounding shortens the loop: scale and redo
            path = self._fillet(P, rng)
            if path is None:
                return None
            ln = sum(math.hypot(path[(i + 1) % len(path)][0] - path[i][0], path[(i + 1) % len(path)][1] - path[i][1])
                     for i in range(len(path)))
            f = target / ln
            if abs(f - 1) < 0.01:
                break
            P = [(x * f, y * f) for x, y in P]
        # smooth the polyline (curvature ramps in and out), then resample at exactly DS
        m = len(path)
        for _ in range(6):
            path = [((path[i - 1][0] + 2 * path[i][0] + path[(i + 1) % m][0]) / 4,
                     (path[i - 1][1] + 2 * path[i][1] + path[(i + 1) % m][1]) / 4) for i in range(m)]
        cum = [0.0]
        for i in range(m):
            a, b = path[i], path[(i + 1) % m]
            cum.append(cum[-1] + math.hypot(b[0] - a[0], b[1] - a[1]))
        total = cum[-1]
        n = max(200, int(round(total / DS)))
        f = n * DS / total                                       # scale so the spacing is exactly DS
        xs, ys = [], []
        j = 0
        for q in range(n):
            d = q * total / n
            while cum[j + 1] < d:
                j += 1
            a, b = path[j], path[(j + 1) % m]
            u = (d - cum[j]) / max(1e-9, cum[j + 1] - cum[j])
            xs.append((a[0] + (b[0] - a[0]) * u) * f)
            ys.append((a[1] + (b[1] - a[1]) * u) * f)
        return xs, ys

    def _fillet(self, P, rng):
        """round each corner of the closed polygon P with an arc; returns a dense polyline (~0.5 m steps)"""
        N = len(P)
        turn, rads, tl = [], [], []
        for k in range(N):
            a, b, c = P[k - 1], P[k], P[(k + 1) % N]
            h1 = math.atan2(b[1] - a[1], b[0] - a[0])
            h2 = math.atan2(c[1] - b[1], c[0] - b[0])
            phi = (h2 - h1 + math.pi) % (2 * math.pi) - math.pi
            turn.append(phi)
            deg = abs(math.degrees(phi))
            if deg > 140:
                R = rng.uniform(10.5, 14.0)
            elif deg > 75:
                R = rng.choice((rng.uniform(14, 24), rng.uniform(22, 45)))
            else:
                R = rng.uniform(25, 110)
            rads.append(R)
        for _ in range(30):                                       # fit: the arcs mustn't eat more than an edge
            tl = [R * math.tan(abs(phi) / 2) for R, phi in zip(rads, turn)]
            bad = False
            for k in range(N):
                ln = math.hypot(P[(k + 1) % N][0] - P[k][0], P[(k + 1) % N][1] - P[k][1])
                if tl[k] + tl[(k + 1) % N] > ln - 12:
                    bad = True
                    for q in (k, (k + 1) % N):
                        rads[q] = max(10.0, rads[q] * 0.85)
            if not bad:
                break
        else:
            return None
        out = []
        for k in range(N):
            b, c = P[k], P[(k + 1) % N]
            hin = math.atan2(b[1] - P[k - 1][1], b[0] - P[k - 1][0])
            hout = math.atan2(c[1] - b[1], c[0] - b[0])
            # arc at corner k: from b - tl*dir_in to b + tl*dir_out
            sx, sy = b[0] - math.cos(hin) * tl[k], b[1] - math.sin(hin) * tl[k]
            R, phi = rads[k], turn[k]
            sg = 1.0 if phi > 0 else -1.0
            cx, cy = sx - math.sin(hin) * R * sg, sy + math.cos(hin) * R * sg
            steps = max(2, int(R * abs(phi) / 0.5))
            a0 = math.atan2(sy - cy, sx - cx)
            for q in range(steps):
                a = a0 + sg * abs(phi) * q / steps
                out.append((cx + R * math.cos(a), cy + R * math.sin(a)))
            # straight to the next corner's arc
            ex, ey = b[0] + math.cos(hout) * tl[k], b[1] + math.sin(hout) * tl[k]
            nx, ny = c[0] - math.cos(hout) * tl[(k + 1) % N], c[1] - math.sin(hout) * tl[(k + 1) % N]
            ln = math.hypot(nx - ex, ny - ey)
            steps = max(1, int(ln / 0.5))
            for q in range(steps):
                out.append((ex + (nx - ex) * q / steps, ey + (ny - ey) * q / steps))
        return out

    def _loop_check(self, xs, ys):
        """None if unusable; else a score (> 0 = good): far-apart parts of the loop stay apart, no corner too tight"""
        n = len(xs)
        k = self._curv(xs, ys)
        if max(abs(v) for v in k) > 1 / 9.5:
            return None
        cell = 25.0
        grid = {}
        for i in range(0, n, 2):
            grid.setdefault((int(xs[i] // cell), int(ys[i] // cell)), []).append(i)
        gap = int(140 / DS)
        worst = 1e9
        for i in range(0, n, 3):
            cx, cy = int(xs[i] // cell), int(ys[i] // cell)
            for gx in (cx - 2, cx - 1, cx, cx + 1, cx + 2):
                for gy in (cy - 2, cy - 1, cy, cy + 1, cy + 2):
                    for j in grid.get((gx, gy), ()):
                        d = abs(i - j)
                        if min(d, n - d) < gap:
                            continue
                        worst = min(worst, math.hypot(xs[i] - xs[j], ys[i] - ys[j]))
        if worst < 34.0:
            return None
        return min(worst, 60.0) - 45.0 + 1e-3

    def _build_width(self, rng):
        n, T = self.n, self.T
        base = T["hw"]
        ph = rng.uniform(0, 6.28)
        cyc = max(1, round(self.length / 880.0))                # whole waves around the loop: no step at the line
        hw = [base + 0.25 * math.sin(2 * math.pi * cyc * self.S[i] / self.length + ph) for i in range(n)]
        for i in range(n):                                       # a little wider in tight corners (cars cut them)
            hw[i] += min(0.6, 6.0 * abs(self.K[i]))
        self.narrows = []
        tries = 0
        want = rng.randint(2, 4)
        while len(self.narrows) < want and tries < 60:
            tries += 1
            ln = rng.uniform(40, 90)
            s0 = rng.uniform(150, self.length - 150 - ln)
            i0, i1 = int(s0 / DS), int((s0 + ln) / DS)
            if max(abs(k) for k in self.K[i0:i1 + 1]) > 1 / 60.0:
                continue
            if any(not (s0 + ln + 60 < a or s0 > b + 60) for a, b, _ in self.narrows):
                continue
            w = rng.uniform(2.45, 2.8)
            self.narrows.append((s0, s0 + ln, w))
        self.narrows.sort()
        for s0, s1, w in self.narrows:
            for i in range(n):
                s = self.S[i]
                f = min(sstep((s - (s0 - 15)) / 15.0), sstep((s1 + 15 - s) / 15.0))
                if f > 0:
                    hw[i] = hw[i] + (w - hw[i]) * f
        self.HW = hw

    def _build_surface(self, rng):
        n, T = self.n, self.T
        surf = [SURF_INDEX[T["road"]]] * n
        if self.theme == "mixed":                                # tarmac, then gravel from somewhere in the middle
            cut = rng.uniform(0.35, 0.65) * self.length
            for i in range(n):
                if self.S[i] > cut:
                    surf[i] = SURF_INDEX["gravel"]
        for name, share in T["patch"]:
            need = share * self.stage_length
            got = 0.0
            tries = 0
            while got < need and tries < 80:
                tries += 1
                s0 = rng.uniform(0, self.length)
                ln = rng.uniform(60, 260)
                for i in range(int(s0 / DS), int((s0 + ln) / DS)):
                    surf[i % n] = SURF_INDEX[name]
                got += ln
        self.SURF = surf

    def _build_elevation(self, rng):
        n, T = self.n, self.T
        A = T["hills"]
        L = self.length
        # whole numbers of waves around the loop, so the road meets itself at the line
        cyc = lambda lam: max(1, round(L / lam))
        waves = [(cyc(rng.uniform(1100, 1700)), A, rng.uniform(0, 6.28)), (cyc(rng.uniform(500, 800)), A * 0.45, rng.uniform(0, 6.28)),
                 (cyc(rng.uniform(220, 360)), A * 0.18, rng.uniform(0, 6.28)), (cyc(rng.uniform(110, 160)), A * 0.06, rng.uniform(0, 6.28))]
        z = [sum(a * math.sin(2 * math.pi * k * s / L + ph) for k, a, ph in waves) for s in self.S]
        gmax = max(abs(z[(i + 1) % n] - z[i]) / DS for i in range(n))
        if gmax > T["grade"]:
            z = [v * T["grade"] / gmax for v in z]
        # a level grid: flat from 90 m behind the line to 30 m past it, blending in over 70 m either side
        z0 = z[0]
        for i in range(n):
            d = (self.S[i] + L / 2) % L - L / 2                  # signed distance from the line
            out = max(0.0, -90.0 - d, d - 30.0)
            w = 1.0 - sstep(out / 70.0)
            z[i] = z[i] + (z0 - z[i]) * w
        self.jumps, self.crests, self.bumps = [], [], []
        feats = []                                               # (start, end) of every feature placed so far

        def calm(a, b, kmax, pad):
            i0, i1 = int(a / DS), int(b / DS)
            return max(abs(self.K[i % n]) for i in range(i0, i1 + 1)) < kmax \
                and not any(a - pad < fb and b + pad > fa for fa, fb in feats) \
                and not any(na - 30 < b and a < nb + 40 for na, nb, _ in self.narrows)

        def place(count, before, after, kmax, reach, pad=45.0):
            """before/after: the stretch that must be calm around s0; reach: how far past s0 the road changes
            (it must end before the level grid area)"""
            out = []
            for _ in range(count):
                for _t in range(120):
                    s0 = rng.uniform(200, L - 100 - reach)
                    if calm(s0 - before, s0 + after, kmax, pad):
                        feats.append((s0 - before, s0 + after))
                        out.append(s0)
                        break
            return out

        def jump(s0, H, D, Lr, Ll, back):
            """a ramp of Lr up to a lip H high, a landing Ll long down to D below the road, then back up over `back` m"""
            self.jumps.append({"s": round(s0, 1), "height": round(H, 2), "drop": round(D, 2), "ramp": round(Lr, 1), "land": round(Ll, 1)})
            for i in range(n):
                s = self.S[i]
                if s < s0 - Lr or s > s0 + Ll + back:
                    continue
                if s <= s0:
                    z[i] += H * ((s - (s0 - Lr)) / Lr) ** 1.6
                elif s <= s0 + Ll:
                    z[i] += H - (H + D) * sstep((s - s0) / Ll)
                elif D > 0:                                      # and the road climbs back (it's a loop)
                    z[i] -= D * (1.0 - sstep((s - s0 - Ll) / back))

        # big jumps first (they need the straightest road), then kicker series, crests, and bumpy sections
        for s0 in place(rng.randint(*T["jumps"]), 50, 50, 1 / 70.0, 160):
            H = rng.uniform(0.9, 2.1)                            # a kicker of ~9-12 degrees at the lip: big air at speed
            jump(s0, H, rng.uniform(0.7, 2.0), rng.uniform(max(13.0, 12.0 * H), 14.0 * H + 6.0), rng.uniform(30, 45), 110.0)
        for _ in range(rng.randint(*T.get("kickers", (0, 0)))):
            k = rng.randint(2, 3)
            gap = rng.uniform(30, 38)
            for s0 in place(1, 30, gap * (k - 1) + 30, 1 / 55.0, gap * (k - 1) + 40):
                for q in range(k):
                    jump(s0 + q * gap, rng.uniform(0.5, 0.9), 0.0, rng.uniform(9, 13), rng.uniform(16, 22), 0.0)
        for s0 in place(rng.randint(*T["crests"]), 30, 30, 1 / 35.0, 115, pad=20.0):    # blind crests may come in a bend
            H = rng.uniform(1.6, 3.4)
            sg = rng.uniform(15, 26)
            self.crests.append({"s": round(s0, 1), "height": round(H, 2), "radius": round(sg * sg / H, 1)})
            for i in range(n):
                d = (self.S[i] - s0) / sg
                if abs(d) < 4:
                    z[i] += H * math.exp(-0.5 * d * d)
        jumps_at = [(j["s"] - j["ramp"] - 15, j["s"] + j["land"] + 15) for j in self.jumps]
        bumps_at = []
        for _ in range(rng.randint(*T.get("bumps", (0, 0)))):     # bumps go anywhere but onto a jump (crests, bends, narrows: fine)
            ln = rng.uniform(60, 120)
            for _t in range(120):
                s0 = rng.uniform(200, L - 110 - ln)
                if not any(a < s0 + ln and s0 < b for a, b in jumps_at + bumps_at):
                    break
            else:
                continue
            bumps_at.append((s0 - 30, s0 + ln + 30))
            amp = rng.uniform(0.10, 0.22)
            wl = rng.uniform(8.0, 12.0)
            self.bumps.append({"s0": round(s0, 1), "s1": round(s0 + ln, 1), "amplitude": round(amp, 3), "wavelength": round(wl, 1)})
            for i in range(n):
                d = self.S[i] - s0
                if 0 <= d <= ln:
                    z[i] += amp * math.sin(2 * math.pi * d / wl) * min(sstep(d / 10.0), sstep((ln - d) / 10.0))
        self.jumps.sort(key=lambda j: j["s"])
        self.crests.sort(key=lambda c: c["s"])
        self.bumps.sort(key=lambda b: b["s0"])
        self.Z = z
        # superelevation (inside of a corner a little lower) and the terrain's cross slope either side
        self.SB = [max(-0.05, min(0.05, 3.0 * k)) for k in _csmooth(self.K, 6)]
        c1, c2 = rng.uniform(0, 6.28), rng.uniform(0, 6.28)
        cr = T["cross"]
        cross = [cr * (0.65 * math.sin(2 * math.pi * cyc(900.0) * s / L + c1) + 0.35 * math.sin(2 * math.pi * cyc(300.0) * s / L + c2)) for s in self.S]
        self.SL = [0.10 + c for c in cross]
        self.SR = [0.10 - c for c in cross]
        self.ROUGH = [SURFACES[SURF_NAMES[i]]["rough"] for i in self.SURF]
        self.ditch = T["ditch"]
        self.verge = SURF_INDEX[T["verge"]]

    def _build_grid(self):
        self.cell = 20.0
        g = {}
        for i in range(self.n):
            g.setdefault((int(self.X[i] // self.cell), int(self.Y[i] // self.cell)), []).append(i)
        self.rgrid = g

    def road_near(self, x, y, reach=1):
        """indices of road points in the grid cells around (x, y)"""
        cx, cy = int(x // self.cell), int(y // self.cell)
        out = []
        for gx in range(cx - reach, cx + reach + 1):
            for gy in range(cy - reach, cy + reach + 1):
                out.extend(self.rgrid.get((gx, gy), ()))
        return out

    # ------------------------------------------------------------ queries
    def project(self, x, y, hint=None, win=6):
        """nearest road -> (index, fraction, s, lat). hint: the index the car had last step."""
        n, X, Y = self.n, self.X, self.Y
        if hint is None:
            cand = self.road_near(x, y, 2) or range(n)
            bi = min(cand, key=lambda i: (X[i] - x) ** 2 + (Y[i] - y) ** 2)
        else:
            bi, best = hint, 1e18
            for q in range(hint - win, hint + win + 1):
                i = q % n
                d = (X[i] - x) ** 2 + (Y[i] - y) ** 2
                if d < best:
                    best, bi = d, i
            if best > 900.0:                       # far from where it was: search wider
                return self.project(x, y, None)
        a = bi
        b = (a + 1) % n
        tx, ty = X[b] - X[a], Y[b] - Y[a]
        L2 = tx * tx + ty * ty
        u = ((x - X[a]) * tx + (y - Y[a]) * ty) / L2
        if u < 0:
            a = (a - 1) % n
            b = (a + 1) % n
            tx, ty = X[b] - X[a], Y[b] - Y[a]
            L2 = tx * tx + ty * ty
            u = ((x - X[a]) * tx + (y - Y[a]) * ty) / L2
        u = 0.0 if u < 0 else 1.0 if u > 1 else u
        lat = (tx * (y - Y[a]) - ty * (x - X[a])) / math.sqrt(L2)
        return a, u, ((a + u) * DS) % self.length, lat

    def height(self, i, u, lat, x, y):
        """terrain height at road index i (+fraction u), lateral offset lat, world (x, y) -> (z, surface index)"""
        Z, HW = self.Z, self.HW
        j = (i + 1) % self.n
        zr = Z[i] + (Z[j] - Z[i]) * u
        hw = HW[i] + (HW[j] - HW[i]) * u
        sb = self.SB[i]
        a = lat if lat >= 0 else -lat
        ns = self.noise_seed
        if a <= hw:
            r = self.ROUGH[i]
            z = zr - CROWN * a - sb * lat
            if r > 0.005:
                z += r * vnoise(x * 0.42, y * 0.42, ns)
            return z, self.SURF[i]
        e = a - hw
        z = zr - CROWN * hw - sb * (hw if lat > 0 else -hw)
        D = self.ditch
        if e < DITCH_W:
            q = math.sin(e / DITCH_W * 1.5707963)
            return z - D * q * q, self.verge
        side = self.SL[i] if lat > 0 else self.SR[i]
        w = (e - DITCH_W) / 6.0
        w = 1.0 if w > 1 else w
        z += -D + side * (e - DITCH_W) + w * (0.9 * vnoise(x * 0.11, y * 0.11, ns + 7) + 0.25 * vnoise(x * 0.37, y * 0.37, ns + 11))
        return z, self.verge

    def ground_at(self, x, y, hint=None):
        """(z, surface name, index) at a world point, with a full projection (slower; tools and placement)"""
        i, u, s, lat = self.project(x, y, hint)
        z, sf = self.height(i, u, lat, x, y)
        return z, SURF_NAMES[sf], i

    def local(self, x, y, s0, lat0, cx, cy, tx, ty):
        """terrain near a reference point whose projection (s0, lat0) is known, using the road frame (tx, ty) there:
        -> (z, surface index, dz/ds, dz/dlat). Accurate within a few metres of the reference."""
        dx, dy = x - cx, y - cy
        s = s0 + dx * tx + dy * ty
        lat = lat0 - dx * ty + dy * tx
        f = (s / DS) % self.n
        i = int(f)
        u = f - i
        if i >= self.n:
            i, u = 0, 0.0
        z, sf = self.height(i, u, lat, x, y)
        z2, _ = self.height(i, u, lat + 0.25, x - ty * 0.25, y + tx * 0.25)
        dzds = (self.Z[(i + 1) % self.n] - self.Z[i]) / DS
        return z, sf, dzds, (z2 - z) / 0.25

    def pose_at(self, s, lat=0.0):
        """x, y, heading of the road at distance s (lat metres left of the centre); s wraps around the loop"""
        f = (s / DS) % self.n
        i = int(f) % self.n
        u = f - int(f)
        j = (i + 1) % self.n
        x = self.X[i] + (self.X[j] - self.X[i]) * u
        y = self.Y[i] + (self.Y[j] - self.Y[i]) * u
        tx, ty = self.TX[i], self.TY[i]
        return x - ty * lat, y + tx * lat, math.atan2(ty, tx)

    def trees_near(self, x, y):
        return self.tgrid.get((int(x // 6.0), int(y // 6.0)), ())

    # ------------------------------------------------------------ trees and rocks
    def _build_trees(self, rng):
        T = self.T
        n = self.n
        self.trees = []                       # (x, y, z, r, h, kind)
        tg = {}
        occ = {}

        def free(x, y, rad):
            cx, cy = int(x // 3), int(y // 3)
            for gx in (cx - 1, cx, cx + 1):
                for gy in (cy - 1, cy, cy + 1):
                    for (ox, oy, orr) in occ.get((gx, gy), ()):
                        if (ox - x) ** 2 + (oy - y) ** 2 < (orr + rad + 0.6) ** 2:
                            return False
            return True

        def road_clear(x, y, need):
            for i in self.road_near(x, y, 2):
                if (self.X[i] - x) ** 2 + (self.Y[i] - y) ** 2 < (self.HW[i] + need) ** 2:
                    return False
            return True

        dens = T["trees"]
        kinds = T["kinds"]
        bands = ((0.0, 7.0, dens[0]), (7.0, 20.0, dens[1]), (20.0, 46.0, dens[2]))
        narrow_at = [(a, b) for a, b, _ in self.narrows]
        for side in (1.0, -1.0):
            for e0, e1, d in bands:
                count = int(self.length * (e1 - e0) * d)
                for _ in range(count):
                    s = rng.uniform(0.0, self.length)
                    i = int(s / DS) % n
                    hw = self.HW[i]
                    tight = any(a - 5 < s < b + 5 for a, b in narrow_at)
                    clear = 0.35 if tight else (DITCH_W + 0.4)
                    lo = clear if e0 == 0.0 else e0
                    if tight and e0 == 0.0:
                        lo = clear
                    e = rng.uniform(lo, e1) if e0 > 0 or not tight else rng.uniform(lo, lo + 2.5)
                    lat = side * (hw + e)
                    x, y, _ = self.pose_at(s, lat)
                    kind = rng.choice(kinds)
                    if kind == 2:
                        r, h = rng.uniform(0.5, 1.2), rng.uniform(0.5, 1.4)
                    elif kind == 1:
                        r, h = rng.uniform(0.14, 0.24), rng.uniform(9, 17)
                    else:
                        r, h = rng.uniform(0.2, 0.42), rng.uniform(10, 24)
                    if not road_clear(x, y, max(0.3, clear - 0.1) + r):
                        continue
                    if not free(x, y, r if kind != 2 else r):
                        continue
                    occ.setdefault((int(x // 3), int(y // 3)), []).append((x, y, r))
                    z, _, _ = self.ground_at(x, y, i)
                    self.trees.append((x, y, z, r, h, kind))
        # tight gaps: posts of trees right at the road edge through the narrows, both sides
        for a, b, _ in self.narrows:
            s = a
            while s < b:
                for side in (1.0, -1.0):
                    i = int(s / DS) % n
                    lat = side * (self.HW[i] + rng.uniform(0.3, 0.9))
                    x, y, _ = self.pose_at(s, lat)
                    if free(x, y, 0.3) and road_clear(x, y, 0.45):
                        occ.setdefault((int(x // 3), int(y // 3)), []).append((x, y, 0.3))
                        z, _, _ = self.ground_at(x, y, i)
                        self.trees.append((x, y, z, rng.uniform(0.25, 0.38), rng.uniform(12, 22), 0 if self.theme != "mountain" else 2))
                s += rng.uniform(4.0, 9.0)
        for t in self.trees:
            x, y, r = t[0], t[1], t[3]
            for gx in range(int((x - r - 3) // 6.0), int((x + r + 3) // 6.0) + 1):
                for gy in range(int((y - r - 3) // 6.0), int((y + r + 3) // 6.0) + 1):
                    tg.setdefault((gx, gy), []).append(t)
        self.tgrid = tg

    def _tree_gaps(self):
        """per road point: metres from each road edge to the nearest tree / rock trunk (capped at 12)"""
        gl, gr = [12.0] * self.n, [12.0] * self.n
        for q in range(self.n):
            x, y = self.X[q], self.Y[q]
            tx, ty, hw = self.TX[q], self.TY[q], self.HW[q]
            cx, cy = int(x // 6.0), int(y // 6.0)
            near = [t for gx in range(cx - 2, cx + 3) for gy in range(cy - 2, cy + 3) for t in self.tgrid.get((gx, gy), ())]
            for t in near:
                dx, dy = t[0] - x, t[1] - y
                if abs(dx * tx + dy * ty) > 2.5:
                    continue
                lat = dy * tx - dx * ty
                gap = abs(lat) - hw - t[3]
                if lat > 0:
                    gl[q] = min(gl[q], max(gap, 0.0))
                else:
                    gr[q] = min(gr[q], max(gap, 0.0))
        self.GAP_L, self.GAP_R = gl, gr

    # ------------------------------------------------------------ pace notes
    def _pacenotes(self):
        n = self.n
        k = _csmooth(self.K, 3)
        notes = []
        i = int(self.start_s / DS)
        end = int(self.finish_s / DS)
        thr = 1.0 / 190.0
        while i < end:
            if abs(k[i]) < thr:
                i += 1
                continue
            sgn = 1 if k[i] > 0 else -1
            j = i
            while j < end and k[j] * sgn > thr * 0.6:
                j += 1
            seg = k[i:j]
            kmax = max(abs(v) for v in seg)
            R = 1.0 / kmax
            ang = abs(sum(seg) * DS)
            if math.degrees(ang) < 12:
                i = j
                continue
            sev = next((sv for sv, lo, hi in SEVERITY_R if R < hi), 6)
            mods = []
            ln = len(seg) * DS
            third = max(1, len(seg) // 3)
            r_in = 1.0 / max(1e-6, max(abs(v) for v in seg[:third]))
            r_out = 1.0 / max(1e-6, max(abs(v) for v in seg[-third:]))
            deg = math.degrees(ang)
            if sev == 1 and deg > 120:
                mods.append("hairpin")
            elif 75 < deg < 105 and R < 24:
                mods.append("square")
            elif deg > 100:
                mods.append("long")
            if r_out < 0.72 * r_in:
                mods.append("tightens")
            elif r_in < 0.72 * r_out:
                mods.append("opens")
            outs, ins = 99.0, 99.0
            for q in range(i, j, 2):
                x, y = self.X[q], self.Y[q]
                for t in self.trees_near(x, y):
                    if t[5] == 2 and t[4] < 0.6:
                        continue
                    lat = (t[1] - y) * self.TX[q] - (t[0] - x) * self.TY[q]
                    if abs(lat) > 12:
                        continue
                    gap = abs(lat) - self.HW[q] - t[3]
                    if lat * sgn < 0:
                        outs = min(outs, gap)
                    else:
                        ins = min(ins, gap)
            if outs < 1.6:
                mods.append("caution")
            if ins < 1.2:
                mods.append("don't cut")
            notes.append({"s": round(i * DS, 1), "s_end": round(j * DS, 1), "type": "corner",
                          "dir": "left" if sgn > 0 else "right", "severity": sev, "radius": round(R, 1),
                          "angle": round(deg), "length": round(ln), "mods": mods})
            i = j
        for jp in self.jumps:
            notes.append({"s": round(jp["s"] - jp["ramp"], 1), "s_end": round(jp["s"] + jp["land"], 1), "type": "jump",
                          "lip_s": jp["s"], "height": jp["height"], "drop": jp["drop"], "mods": ["big"] if jp["height"] + jp["drop"] > 2.2 else []})
        for c in self.crests:
            notes.append({"s": round(c["s"] - 20, 1), "s_end": round(c["s"] + 20, 1), "type": "crest", "top_s": c["s"],
                          "height": c["height"], "radius": c["radius"], "mods": []})
        for a, b, w in self.narrows:
            notes.append({"s": round(a, 1), "s_end": round(b, 1), "type": "narrows", "half_width": round(w, 2), "mods": []})
        for b in self.bumps:
            notes.append({"s": b["s0"], "s_end": b["s1"], "type": "bumps", "amplitude": b["amplitude"],
                          "wavelength": b["wavelength"], "mods": ["big"] if b["amplitude"] > 0.17 else []})
        prev = None
        last_s = -1e9
        for i in range(int(self.start_s / DS), int(self.finish_s / DS)):
            sf = SURF_NAMES[self.SURF[i]]
            if prev is not None and sf != prev:
                # only grip changes worth a call (gravel <-> dirt is not), and not more than one per 150 m
                if abs(SURFACES[sf]["mu"] - SURFACES[prev]["mu"]) > 0.15 and i * DS - last_s > 150:
                    notes.append({"s": round(i * DS, 1), "s_end": round(i * DS, 1), "type": "surface", "surface": sf, "mods": []})
                    last_s = i * DS
            prev = sf
        notes.sort(key=lambda nt: nt["s"])
        L = self.length
        for k, a in enumerate(notes):                            # around the loop: the last call links to the first
            b = notes[(k + 1) % len(notes)]
            gap = (b["s"] - a["s_end"]) % L if len(notes) > 1 else L
            a["link"] = "into" if gap < 25 else "and" if gap < 55 else int(round(gap / 10.0) * 10)
        for nt in notes:
            nt["text"] = note_text(nt)
        return notes

    # ------------------------------------------------------------ public data
    def public(self):
        """the stage as bots get it in init / state["track"] (also the Grand Prix keys a v2 bot reads)"""
        if self._public is None:
            r3 = lambda v: round(v, 3)
            self._public = {
                "id": "rally-%d" % self.seed, "name": self.name, "theme": self.theme, "seed": self.seed, "kind": "rally",
                "loop": True, "lap_length": self.length,
                "length": self.length, "start_s": self.start_s, "finish_s": self.finish_s, "stage_length": self.stage_length,
                "splits": self.splits, "ds": DS, "n": self.n,
                "s": self.S, "centerline": [[r3(x), r3(y)] for x, y in zip(self.X, self.Y)],
                "z": [r3(v) for v in self.Z], "heading": [round(math.atan2(ty, tx), 5) for tx, ty in zip(self.TX, self.TY)],
                "curvature": [round(v, 6) for v in self.K], "half_width": [r3(v) for v in self.HW],
                "width": [r3(2 * v) for v in self.HW],
                "surface": [SURF_NAMES[v] for v in self.SURF], "bank": [round(v, 4) for v in self.SB],
                "grade": [round((self.Z[(i + 1) % self.n] - self.Z[i - 1]) / (2 * DS), 4) for i in range(self.n)],
                "crown": CROWN, "ditch_width": DITCH_W, "ditch_depth": self.ditch, "verge": SURF_NAMES[self.verge],
                "trees": [[r3(t[0]), r3(t[1]), r3(t[2]), r3(t[3]), round(t[4], 1), TREE_KINDS[t[5]]] for t in self.trees],
                "jumps": self.jumps, "crests": self.crests, "bumps": self.bumps,
                "narrows": [{"s0": round(a, 1), "s1": round(b, 1), "half_width": round(w, 2)} for a, b, w in self.narrows],
                "pacenotes": self.pacenotes,
                "half_width_min": min(self.HW),
                "tree_gap_left": [round(v, 2) for v in self.GAP_L], "tree_gap_right": [round(v, 2) for v in self.GAP_R],
                "surfaces": SURFACES,
            }
        return self._public

    # cross-section offsets beyond the road edge for the viewer's terrain mesh
    RIB_E = (0.5, 1.0, 1.4, 2.2, 3.2, 4.6, 6.4, 8.8, 12.0, 16.0, 21.0, 27.0, 34.0, 43.0, 55.0)

    def viewer(self):
        """what the 3-D viewer needs: road, surfaces, the terrain either side (sampled from the physics' own
        ground function), trees. Heights are int16 in 2 cm units, base64."""
        if self._viewer is None:
            every = 2
            rows = list(range(0, self.n, every))
            lats_road = (-1.0, -0.5, 0.0, 0.5, 1.0)
            hs = array.array("h")
            for i in rows:
                hw = self.HW[i]
                cols = [-(hw + e) for e in reversed(self.RIB_E)] + [f * hw for f in lats_road] + [hw + e for e in self.RIB_E]
                for lat in cols:
                    x, y, _ = self.pose_at(i * DS, lat)
                    z, _ = self.height(i, 0.0, lat, x, y)
                    hs.append(max(-32000, min(32000, int(round(z * 50)))))
            pub = self.public()
            self._viewer = {
                "id": pub["id"], "name": self.name, "theme": self.theme, "seed": self.seed, "loop": True,
                "length": self.length, "start_s": self.start_s, "finish_s": self.finish_s, "splits": self.splits,
                "ds": DS, "n": self.n, "x": [round(v, 2) for v in self.X], "y": [round(v, 2) for v in self.Y],
                "z": [round(v, 2) for v in self.Z], "hw": [round(v, 2) for v in self.HW],
                "surface": self.SURF, "surface_names": SURF_NAMES,
                "rib_rows": rows, "rib_e": list(self.RIB_E), "rib_road": list(lats_road),
                "rib_h": base64.b64encode(hs.tobytes()).decode(),
                "trees": [[round(t[0], 2), round(t[1], 2), round(t[2], 2), round(t[3], 2), round(t[4], 1), t[5]] for t in self.trees],
                "jumps": self.jumps, "crests": self.crests, "bumps": self.bumps, "pacenotes": self.pacenotes,
                "verge": SURF_NAMES[self.verge], "ditch": self.ditch,
            }
        return self._viewer


def note_text(nt):
    t = nt["type"]
    if t == "corner":
        parts = [str(nt["severity"]) if "hairpin" not in nt["mods"] else "hairpin", nt["dir"]]
        parts += [m for m in nt["mods"] if m != "hairpin"]
        txt = " ".join(parts)
    elif t == "jump":
        txt = "big jump" if nt["mods"] else "jump"
    elif t == "crest":
        txt = "over crest"
    elif t == "narrows":
        txt = "narrows"
    elif t == "bumps":
        txt = "big bumps" if nt["mods"] else "bumps"
    elif t == "surface":
        txt = "onto " + nt["surface"]
    else:
        txt = "flying finish"
    link = nt.get("link")
    if link in ("into", "and"):
        txt += " " + link
    elif isinstance(link, int) and link >= 60:
        txt += ", " + str(link)
    return txt
