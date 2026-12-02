"""Weather for one race: a seeded rain script, track wetness that builds and dries, wet grip per compound.

  rain r(t) in 0..1: up to two rain cells (start, length, peak) with 2-minute ramps, seeded per race.
  wetness w: dw/dt = 0.004 r (1 - w) - 0.0016 (1 - r) w (0.4 + 0.6 traffic)     (traffic = cars on track / 33)
             -> about 3 min of full rain to reach w 0.5; about 15 laps to dry from 0.8 to 0.2.
  grip multiplier by compound vs w (piecewise linear), crossovers: slicks -> inters at w~0.22, inters -> wets
  at w~0.78. Inters/wets overheat and wear fast on a dry track.
  forecast: one entry a minute for 20 minutes, noisier further ahead, the same for every bot.
"""
import math
import random

W_PTS = (0.0, 0.2, 0.4, 0.6, 0.8, 1.0)
GRIP = {
    "soft":   (1.06, 0.88, 0.72, 0.60, 0.52, 0.46),
    "medium": (1.00, 0.83, 0.68, 0.57, 0.49, 0.44),
    "hard":   (0.955, 0.79, 0.65, 0.54, 0.47, 0.42),
    "inter":  (0.86, 0.85, 0.82, 0.77, 0.71, 0.64),
    "wet":    (0.76, 0.76, 0.75, 0.74, 0.72, 0.70),
}
WET_TYRES = {"inter": (0.86, 1.6), "wet": (0.76, 1.3)}   # (dry grip, wear rate) like server.TYRES
RAMP = 120.0


def grip_at(compound, w):
    """Absolute grip factor (same scale as TYRES grip) for a compound at wetness w."""
    row = GRIP.get(compound, GRIP["medium"])
    w = 0.0 if w < 0 else 1.0 if w > 1 else w
    i = min(len(W_PTS) - 2, int(w / 0.2))
    u = (w - W_PTS[i]) / 0.2
    return row[i] + (row[i + 1] - row[i]) * u


def wet_wear(compound, w):
    """Extra wear multiplier for wet-weather tyres on a drying track."""
    if compound == "inter":
        return 1.0 + 3.0 * max(0.0, 0.2 - w) / 0.2
    if compound == "wet":
        return 1.0 + 4.0 * max(0.0, 0.35 - w) / 0.35
    return 1.0


def surface_wet(surface, base, w):
    if surface == "kerb":
        return base - 0.12 * w
    if surface == "grass":
        return base - 0.15 * w
    return base


class Weather:
    def __init__(self, seed, length_s=95 * 60.0, chance=0.35, cells=None):
        """cells: explicit [(start_s, duration_s, peak)] (tests); otherwise seeded: rain with `chance`."""
        rng = random.Random(seed)
        if cells is None:
            cells = []
            if rng.random() < chance:
                for _ in range(1 + (rng.random() < 0.35)):
                    cells.append((rng.uniform(0, 0.55 * length_s), rng.uniform(6, 25) * 60.0, rng.uniform(0.3, 1.0)))
        self.cells = sorted(cells)
        self.seed = seed
        self.t = 0.0
        self.w = 0.0

    def rain(self, t):
        r = 0.0
        for start, dur, peak in self.cells:
            if start <= t <= start + dur:
                up = min(1.0, (t - start) / RAMP)
                down = min(1.0, (start + dur - t) / RAMP)
                r = max(r, peak * min(up, down))
        return r

    def step(self, dt, traffic):
        r = self.rain(self.t)
        self.w += (0.004 * r * (1 - self.w) - 0.0016 * (1 - r) * self.w * (0.4 + 0.6 * traffic)) * dt
        self.w = 0.0 if self.w < 1e-6 else 1.0 if self.w > 1 else self.w
        self.t += dt

    def forecast(self):
        out = []
        for m in range(1, 21):
            t = self.t + 60.0 * m
            truth = self.rain(t)
            rng = random.Random(hash((self.seed, int(t // 60))) & 0xFFFFFFFF)
            sigma = 0.05 + 0.25 * (m / 20.0)
            est = min(1.0, max(0.0, truth + rng.gauss(0, sigma)))
            p = min(1.0, max(0.0, (1.0 if truth > 0.05 else 0.0) * (1 - sigma) + sigma * rng.random()))
            out.append({"in_s": 60 * m, "rain_p": round(p, 2), "intensity": round(est, 2)})
        return out

    def public(self):
        return {"rain": self.rain(self.t), "wetness": self.w,
                "grip": {k: grip_at(k, self.w) for k in GRIP}}

    def legacy_tyre(self, wanted):
        """v1 bots can't choose wet tyres: the legacy crew fits what the track needs."""
        if self.w > 0.75:
            return "wet"
        if self.w > 0.3:
            return "inter"
        return wanted
