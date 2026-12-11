"""The race day, in Pacific time: 9 races, qualifying at 08:00, 09:30 ... 20:00; nothing runs overnight.

Each slot: qualifying (15 min) -> grid (3 min) -> 50-lap race -> results -> break until the next slot.
A slot's exact track is revealed when the break before it begins (REVEAL_BEFORE before its qualifying,
or at the start of the day for the first race); only the track *type* is in the morning schedule.
"""
import datetime as dt
import hashlib
import hmac
import os
from zoneinfo import ZoneInfo

TZ = ZoneInfo("America/Los_Angeles")
FIRST = (8, 0)
EVERY_MIN = 90
RACES_PER_DAY = 9
DAY_END = (22, 0)
REVEAL_BEFORE = 25 * 60          # seconds before qualifying the track is shown (the break before it)
TYPES = ("power", "technical", "flowing", "street", "mixed")
SECRET = os.environ.get("PITWALL_TRACK_SECRET", "dev-secret").encode()


def _local(date, hm):
    return dt.datetime(date.year, date.month, date.day, hm[0], hm[1], tzinfo=TZ)


def race_id(date, i):
    t = _local(date, FIRST) + dt.timedelta(minutes=EVERY_MIN * i)
    return "%s-%02d%02d" % (date.isoformat(), t.hour, t.minute)


def seed_for(rid):
    """Secret, so nobody can compute an upcoming track before it is revealed."""
    return int.from_bytes(hmac.new(SECRET, rid.encode(), hashlib.sha256).digest()[:8], "big")


def day(date):
    """The day's slots: [{race_id, quali_at, reveal_at, type, classic}] (epoch seconds)."""
    out = []
    order = list(TYPES)
    r = seed_for("types-" + date.isoformat())
    for i in range(len(order) - 1, 0, -1):    # seeded shuffle of track types for the day
        r, j = divmod(r, i + 1)
        order[i], order[j] = order[j], order[i]
    classic = seed_for("classic-" + date.isoformat()) % RACES_PER_DAY
    first = _local(date, FIRST)
    for i in range(RACES_PER_DAY):
        q = first + dt.timedelta(minutes=EVERY_MIN * i)
        rid = race_id(date, i)
        out.append({"race_id": rid, "index": i, "quali_at": q.timestamp(),
                    "reveal_at": (q.timestamp() - REVEAL_BEFORE) if i else (first.timestamp() - REVEAL_BEFORE),
                    "type": "classic" if i == classic else order[i % len(order)], "classic": i == classic})
    return out


def local_date(t):
    return dt.datetime.fromtimestamp(t, TZ).date()


def next_slot(now):
    """The next slot whose qualifying hasn't started yet (today or a later day)."""
    d = local_date(now)
    for k in range(3):
        for s in day(d + dt.timedelta(days=k)):
            if s["quali_at"] > now:
                return s
    return None


def is_overnight(now):
    """Between the end of the day's last race and the reveal before the first one."""
    d = local_date(now)
    first = day(d)[0]
    end = _local(d, DAY_END).timestamp()
    return now < first["reveal_at"] or now >= end


def season_id(rid):
    return rid[:7]           # monthly seasons: "2026-12"


class DemoSchedule:
    """Local preview: the same race day squeezed - a race every `every_s` seconds starting at `start`."""
    def __init__(self, start, every_s=900.0, n=24, reveal_before=60.0):
        types = ("classic",) + TYPES
        self.slots = []
        for i in range(n):
            q = start + i * every_s
            local = dt.datetime.fromtimestamp(q, TZ)
            self.slots.append({"race_id": local.strftime("%Y-%m-%d-%H%M"), "index": i, "quali_at": q,
                               "reveal_at": q - reveal_before if i else start - 30.0,
                               "type": types[i % len(types)], "classic": i % len(types) == 0})

    def next_slot(self, now):
        return next((s for s in self.slots if s["quali_at"] > now), None)

    def is_overnight(self, now):
        return now >= self.slots[-1]["quali_at"] + 3600

    def day(self, date=None):
        return self.slots


class LaunchSchedule:
    """The v2 launch: a race at `launch_at` (Classic track), then - until `nonstop_until` - a race every 90 minutes
    around the clock (no overnight stop); after that the normal day. Normal slots overlapping these are dropped."""
    def __init__(self, launch_at, nonstop_until=None):
        self.launch_at = launch_at
        self.until = nonstop_until or launch_at
        self.extra = []
        q, i = launch_at, 0
        types = TYPES
        while q < self.until or i == 0:
            local = dt.datetime.fromtimestamp(q, TZ)
            rid = local.strftime("%Y-%m-%d-%H%M")
            self.extra.append({"race_id": rid, "index": -1 - i, "quali_at": q, "reveal_at": q - REVEAL_BEFORE,
                               "type": "classic" if i == 0 else types[seed_for("types-" + rid) % len(types)],
                               "classic": i == 0})
            q += EVERY_MIN * 60
            i += 1
        self.slot = self.extra[0]
        self.by_date = {}                    # a long non-stop run is hundreds of slots: look them up by day
        for s in self.extra:
            self.by_date.setdefault(local_date(s["quali_at"]), []).append(s)

    def day(self, date=None):
        d = date or local_date(self.launch_at)
        last = self.extra[-1]["quali_at"]
        out = [s for s in day(d) if s["quali_at"] >= last + EVERY_MIN * 60 or s["quali_at"] <= self.launch_at - EVERY_MIN * 60]
        out += self.by_date.get(d, [])
        return sorted(out, key=lambda s: s["quali_at"])

    @property
    def slots(self):
        return self.day(local_date(self.launch_at))

    def next_slot(self, now):
        d0 = local_date(now)
        for k in range(3):
            for s in self.day(d0 + dt.timedelta(days=k)):
                if s["quali_at"] > now:
                    return s
        return None

    def is_overnight(self, now):
        if self.launch_at - 3 * 3600 < now < self.extra[-1]["quali_at"] + 3 * 3600:
            return False                     # non-stop: no overnight break
        return is_overnight(now)


class ShiftedSchedule:
    """Race control delay: every slot whose (unshifted) qualifying is at or after `from_t` moves `shift_s` later.
    Race ids stay the same, so each slot keeps its track. Set with PITWALL_SHIFT_FROM + PITWALL_SHIFT_MIN."""
    def __init__(self, base, from_t, shift_s):
        self.base, self.from_t, self.shift_s = base, from_t, shift_s

    def _move(self, s):
        if s["quali_at"] < self.from_t:
            return s
        return dict(s, quali_at=s["quali_at"] + self.shift_s, reveal_at=s["reveal_at"] + self.shift_s, shifted=True)

    def shifted(self, slot):
        """`slot` (e.g. restored from director.json) with this delay applied, unless it already has it."""
        return slot if slot.get("shifted") else self._move(slot)

    def day(self, date=None):
        return sorted((self._move(s) for s in self.base.day(date)), key=lambda s: s["quali_at"])

    def next_slot(self, now):
        d0 = local_date(now)
        for k in range(3):
            for s in self.day(d0 + dt.timedelta(days=k)):
                if s["quali_at"] > now:
                    return s
        return None

    def is_overnight(self, now):
        return self.base.is_overnight(now if now < self.from_t else now - self.shift_s)


class BackToBack:
    """No breaks: each session starts as soon as the one before it is over (results, then the next qualifying
    `gap_s` later). The day's slots and track types come from `base`; their times become estimates, worked out
    from where the director is now. Every slot is raced in order, even if that runs ahead of the base times.
    Each slot keeps its base time as "nominal". PITWALL_BREAKS=1 turns this off.

    Estimates are live: a race's length comes from the race pace (seconds per km of race distance, learned from
    the last races' winners), the track's length once it is revealed, and, while a race runs, the leader's own
    pace and the laps left (with the time cap). So the estimate tightens as the race goes on."""
    RACE_EST_S = 55 * 60             # a 50-lap race, before anything is known
    DEFAULT_KM = 4.4                 # an unrevealed track
    QUALI_RUNOFF_EST = 75.0          # after quali's flag, laps already started finish
    LIVE_WEIGHT_LAPS = 5.0           # the leader's own pace takes over from the learned pace over this many laps

    def __init__(self, base, director, gap_s=60.0):
        self.base, self.d, self.gap_s = base, director, gap_s
        self._pace = None            # (time it was worked out, s per km)

    # ---------------- how long things take ----------------
    def pace(self):
        """Seconds per km of race distance for the winner: learned from the last races, else the 55-minute guess."""
        d = self.d
        p = getattr(d, "pace_s_km", None)
        if p:
            return p
        if self._pace is None:
            self._pace = self._pace_from_results() or self.RACE_EST_S / (50 * self.DEFAULT_KM)
        return self._pace

    def _pace_from_results(self):
        st = getattr(self.d, "store", None)
        if st is None:
            return None
        xs = []
        try:
            for rid in st.race_ids(12):
                r = st.load_race(rid, "results") or {}
                rows = r.get("rows") or []
                if not rows or r.get("void") or r.get("abandoned") or not r.get("length_km"):
                    continue
                w = rows[0]
                if w.get("time") and w.get("laps"):
                    xs.append(w["time"] / (w["laps"] * r["length_km"]))
        except Exception:
            return None
        xs.sort()
        return xs[len(xs) // 2] if xs else None

    def km_for(self, rid):
        st = getattr(self.d, "store", None)
        meta = st.load_race(rid, "meta") if st is not None and rid else None
        return (meta or {}).get("length_km") or self.DEFAULT_KM

    def lap_est(self, km):
        return self.pace() * km

    def race_est(self, km):
        """Lights out to the chequered flag, then the backmarkers' last lap."""
        from race.director import MAX_RACE_S, RACE_RUNOFF_S
        lap = self.lap_est(km)
        flag = min(self.d.laps_total * lap, MAX_RACE_S + lap)
        return flag + min(RACE_RUNOFF_S, 0.7 * lap)

    def cycle(self, km):
        d = self.d
        return d.quali_s + self.QUALI_RUNOFF_EST + d.grid_s + 5.0 + self.race_est(km) + d.results_s + self.gap_s

    def _cycle(self):
        return self.cycle(self.DEFAULT_KM)

    def race_left(self, now):
        """The race on track now: seconds until its results show."""
        from race.director import MAX_RACE_S, RACE_RUNOFF_S
        d = self.d
        S = d.S
        sim = S.SIM
        km = (getattr(d, "meta", None) or {}).get("length_km") or (S.L / 1000.0 if getattr(S, "L", 0) else self.DEFAULT_KM)
        prior = self.lap_est(km)
        cars = [c for c in list(sim.cars.values()) if c.status == "track" or c.name in d.finish]
        try:
            prog = {c.name: sim.timing.progress(c) / S.L for c in cars}
        except Exception:
            prog = {c.name: float(c.laps) for c in cars}
        if d.flag_t is not None:                     # the flag is out: everyone else finishes their lap
            since = max(0.0, sim.t - d.flag_t)
            left = 0.0
            for c in cars:
                if c.name in d.finish or c.status != "track":
                    continue
                p = prog.get(c.name, 0.0)
                left = max(left, (1.0 - (p - int(p))) * prior * 1.05)
            return max(0.0, min(left, RACE_RUNOFF_S - since)) + 2.0
        lead = max(prog.values(), default=0.0)
        el = max(0.0, now - (d.t_phase or now))      # since lights out, wall clock
        live = el / lead if lead > 0.5 else prior
        w = min(1.0, lead / min(self.LIVE_WEIGHT_LAPS, 0.3 * d.laps_total))
        lap = w * live + (1.0 - w) * prior
        to_flag = max(0.0, d.laps_total - lead) * lap
        if el + to_flag > MAX_RACE_S:               # time cap: the flag at the end of the leader's lap after it
            at_cap = lead + max(0.0, MAX_RACE_S - el) / lap
            to_flag = max(0.0, (int(at_cap) + 1 - lead) * lap)
        return to_flag + min(RACE_RUNOFF_S, 0.7 * lap)

    def _anchor(self, now):
        """(nominal time of the slot the director is on or last ran, when the next one can start its qualifying)."""
        d = self.d
        sl = d.slot
        end = now
        if sl:
            nom = sl.get("nominal", sl["quali_at"])
            km = self.km_for(sl["race_id"])
            if d.phase == "quali":
                end = d.t_phase + d.quali_s + self.QUALI_RUNOFF_EST + d.grid_s + 5.0 + self.race_est(km) + d.results_s
            elif d.phase == "grid":
                end = (d.S.SIM.start_at or now) + self.race_est(km) + d.results_s
            elif d.phase == "race":
                end = now + self.race_left(now) + d.results_s
            elif d.phase == "results":
                end = d.t_phase + d.results_s
            else:                                   # break: this slot's qualifying is coming up
                end = max(sl["quali_at"], now) + self.cycle(km) - self.gap_s
            return nom, max(end, now) + self.gap_s
        if d.phase == "results":
            end = d.t_phase + d.results_s
        elif d.phase == "break" and now - d.t_phase < 600:   # just after the results: a fixed time, not a moving one
            end = d.t_phase
        else:                                                # a restart or a fresh start: give the bots a minute
            end = now
        return getattr(d, "last_nominal", None), max(now, end + self.gap_s)

    def _upcoming(self, now, upto, n=None):
        """Base slots after the anchor, with estimated times, until one's nominal date passes `upto` (or `n` of them)."""
        nom, t = self._anchor(now)
        start = local_date(nom if nom else now)
        out = []
        d = self.d
        for k in range(6):
            for s in self.base.day(start + dt.timedelta(days=k)):
                if nom is not None and s["quali_at"] <= nom:
                    continue
                if nom is None and s["quali_at"] + self._cycle() < now and not out:
                    continue                        # fresh start: skip slots long gone
                km = self.km_for(s["race_id"])
                lights = t + d.quali_s + self.QUALI_RUNOFF_EST + d.grid_s + 5.0
                race_end = lights + self.race_est(km)
                prev_lights = out[-1]["start_at"] if out else t - self._cycle() + d.quali_s + d.grid_s
                out.append(dict(s, nominal=s["quali_at"], quali_at=t, reveal_at=min(prev_lights, t - 60.0),
                                start_at=lights, end_at=race_end + d.results_s, est=True))
                t = race_end + d.results_s + self.gap_s
                if n and len(out) >= n:
                    return out
            if n is None and start + dt.timedelta(days=k) >= upto:
                break
        return out

    def timeline(self, now, back=4, ahead=8):
        """What the schedule page shows: the last few races run, the one on now, the next few with live estimates.
        state: done | live | next | later; est: the times are estimates."""
        d = self.d
        cur = d.slot
        rows = []
        recent = [h for h in (getattr(d, "recent", None) or []) if not cur or h["race_id"] != cur["race_id"]]
        for h in recent[-back:]:
            rows.append(dict(h, state="done", est=False))
        if cur:
            row = dict(cur)
            if d.phase in ("quali", "grid", "race", "results"):
                _, nxt_q = self._anchor(now)
                h = next((x for x in getattr(d, "recent", None) or [] if x["race_id"] == cur["race_id"]), {})
                row.update(state="live", phase=d.phase, quali_at=h.get("quali_at", cur["quali_at"]),
                           end_at=nxt_q - self.gap_s, est=d.phase != "results")
                if d.phase == "grid":
                    row["start_at"] = d.S.SIM.start_at
                elif d.phase in ("race", "results"):
                    row["start_at"] = h.get("start_at") or d.t_phase
                else:
                    row["start_at"] = d.t_phase + d.quali_s + self.QUALI_RUNOFF_EST + d.grid_s + 5.0
            else:                                   # revealed, qualifying coming up
                km = self.km_for(cur["race_id"])
                q = max(cur["quali_at"], now)
                row.update(state="next", start_at=q + d.quali_s + self.QUALI_RUNOFF_EST + d.grid_s + 5.0,
                           est=False)                # revealed: qualifying starts at this time
                row["end_at"] = row["start_at"] + self.race_est(km) + d.results_s
            rows.append(row)
        for s in self._upcoming(now, None, n=ahead):
            rows.append(dict(s, state="later"))
        nx = next((r for r in rows if r["state"] in ("next", "later")), None)
        if nx is not None:
            nx["state"] = "next"
        return rows

    def day(self, date=None):
        now = self.d.S.SIM.clock()
        date = date or local_date(now)
        up = {s["race_id"]: s for s in self._upcoming(now, date)}
        cur = self.d.slot
        rows = []
        for s in self.base.day(date):
            if cur and s["race_id"] == cur["race_id"]:
                rows.append(cur)
            else:
                rows.append(up.get(s["race_id"], s))
        return sorted(rows, key=lambda s: s["quali_at"])

    def next_slot(self, now):
        cur = self.d.slot
        if cur and cur["quali_at"] > now:
            return cur
        up = self._upcoming(now, None, n=1)
        return up[0] if up else None

    def is_overnight(self, now):
        return self.base.is_overnight(now)
