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
