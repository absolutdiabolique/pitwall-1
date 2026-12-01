"""Timing points every 50 m: real time gaps between cars, the way a timing system measures them.

Two kinds of gap:
  * physical: to the car directly ahead on the road (lapped or not), from the last timing point both passed.
    Used for DRS ("within 1 s of the car ahead") and the v2 `gap_ahead` / `gap_behind` sensors.
  * race: to the car ahead in the classification (and to the leader), lap-aware.
Purely passive: reads positions after each physics step, never changes the simulation.
"""
import math

SPACING = 50.0


class Timing:
    def __init__(self, length):
        self.L = float(length)
        self.np = max(1, int(self.L // SPACING))
        self.last = {}      # car id -> list[np] of the most recent sim time it passed each point (-inf if never)
        self.absk = {}      # car id -> absolute point index (laps*np + i) last passed
        self.hist = {}      # car id -> {absolute point index: time}, last ~2 laps (race gaps)

    def progress(self, c):
        """Same as Sim.rank(): laps done + metres into the lap (negative just before the line)."""
        s = c.s - self.L if c.s > self.L / 2 and not c.cp[0] else c.s
        return c.laps * self.L + s

    def _k(self, c):   # absolute timing-point index: points are L/np apart (about 50 m), np per lap
        return int(math.floor(self.progress(c) * self.np / self.L))

    def update(self, cars, t):
        for c in cars:
            if c.status != "track" and c.status != "pit_in" and c.status != "pit_out":
                continue
            k = self._k(c)
            prev = self.absk.get(c.id)
            if prev is None:
                self.absk[c.id] = k
                self.last.setdefault(c.id, [-math.inf] * self.np)
                self.hist.setdefault(c.id, {})
                continue
            if k <= prev:
                continue
            lp, h = self.last[c.id], self.hist[c.id]
            for kk in range(prev + 1, min(k, prev + self.np) + 1):   # every point crossed this step
                lp[kk % self.np] = t
                h[kk] = t
            self.absk[c.id] = k
            if len(h) > 3 * self.np:
                for kk in [kk for kk in h if kk < k - 2 * self.np]:
                    del h[kk]

    def forget(self, cid):
        self.last.pop(cid, None)
        self.absk.pop(cid, None)
        self.hist.pop(cid, None)

    def physical_gap(self, behind, ahead):
        """Seconds `behind` is behind `ahead` on the road, at the last point `behind` passed (None if unknown)."""
        kb = self.absk.get(behind.id)
        la = self.last.get(ahead.id)
        lb = self.last.get(behind.id)
        if kb is None or la is None or lb is None:
            return None
        i = kb % self.np
        ta, tb = la[i], lb[i]
        if ta == -math.inf or tb == -math.inf or ta > tb:
            return None
        return tb - ta

    def race_gap(self, behind, ahead):
        """Lap-aware gap in the classification: time `ahead` passed the point `behind` passed last."""
        kb = self.absk.get(behind.id)
        if kb is None:
            return None
        ta = self.hist.get(ahead.id, {}).get(kb)
        tb = self.hist.get(behind.id, {}).get(kb)
        if ta is None or tb is None:
            return None
        return tb - ta

    def neighbours(self, cars):
        """For every car on track: the car physically ahead/behind on the road and the time gaps to them."""
        live = [c for c in cars if c.status == "track"]
        out = {}
        if len(live) < 2:
            for c in live:
                out[c.id] = (None, None, None, None)
            return out
        order = sorted(live, key=lambda c: c.s)
        n = len(order)
        for i, c in enumerate(order):
            a = order[(i + 1) % n]   # next car further round the lap = physically ahead
            b = order[(i - 1) % n]
            out[c.id] = (a, self.physical_gap(c, a), b, self.physical_gap(b, c))
        return out
