"""Telemetry recorder: every stage is written to a replay file you can rebuild the race from.

One gzipped JSON-lines file per stage, <dir>/<event id>_ss<n>.jsonl.gz:

    {"type": "header", "format": "pitwall-rally-replay", "version": 1, "hz": 10, "fields": [...], "cars": [...],
     "event": {...}, "stage": {...}, "rules": {...}, "viewer": {...the same stage geometry /api/stage serves...}}
    {"type": "f", "t": 12.3, "c": [[...one row per car on the stage, in "fields" order...], ...]}
    {"type": "event", "t": 12.3, "kind": "pass", "text": "...", "car": 3}
    ...
    {"type": "footer", "t": ..., "results": [...stage results...], "fastest": {...}, "frames": N}

Rows hold only cars with a body on the stage. Rotations are quaternions (w, x, y, z), world z up, x/y the
stage's plan coordinates. A file that ends without a footer is a stage the server stopped in the middle of.
"""
import gzip
import json
import os
import re
import time

from .stage import SURF_INDEX

FORMAT = "pitwall-rally-replay"
VERSION = 1
KEEP = int(os.environ.get("RALLY_REPLAYS_KEEP", "30"))   # replay files kept on disk; the oldest go first

FIELDS = ("id", "x", "y", "z", "qw", "qx", "qy", "qz", "comp_fl", "comp_fr", "comp_rl", "comp_rr", "steer",
          "speed", "gear", "rpm", "throttle", "brake", "handbrake", "airborne", "sliding", "surface",
          "s", "lat", "progress", "lap", "pos", "status", "damage", "penalty", "gap_leader", "tyre_wear")
STATUS = {"waiting": 0, "staged": 1, "running": 2, "finished": 3, "dnf": 4}


def _r(v, k=3):
    return None if v is None else round(v, k)


class Recorder:
    def __init__(self, folder, hz=10, ctrl_hz=20):
        self.folder = folder
        self.every = max(1, int(round(ctrl_hz / float(hz))))
        self.hz = ctrl_hz / self.every
        self.f = None
        self.path = None
        self.n = 0
        self.frames = 0
        self.seen = 0

    # ------------------------------------------------------------------ stage lifecycle
    def start(self, sim):
        self.close()
        if not self.folder:
            return
        st = sim.stage
        ev = sim.event or {}
        try:
            os.makedirs(self.folder, exist_ok=True)
            name = "%s_ss%d.jsonl.gz" % (re.sub(r"[^A-Za-z0-9_-]", "_", str(ev.get("id", int(time.time())))), sim.stage_no + 1)
            self.path = os.path.join(self.folder, name)
            self.f = gzip.open(self.path, "wt", encoding="utf-8", compresslevel=6)
        except OSError:
            self.f = None
            return
        self.n = self.frames = 0
        self.seen = sim.log_seq
        cars = [{"id": e.id, "name": e.name, "owner": e.owner, "num": e.num, "color": e.color, "house": e.house,
                 "grid": e.start_order, "tyre": e.car.tyre, "setup": e.car.setup}
                for e in sim.entries.values() if e.start_order]
        head = {"type": "header", "format": FORMAT, "version": VERSION, "hz": self.hz, "fields": list(FIELDS),
                "status_codes": STATUS, "surfaces": None, "wall": time.time(), "cars": cars,
                "event": {"id": ev.get("id"), "name": ev.get("name"), "stage_no": sim.stage_no + 1,
                          "stages": [{"name": s.get("name"), "theme": s["theme"], "length": s["length"]} for s in ev.get("stages", [])]},
                "stage": {"seed": st.seed, "name": st.name, "theme": st.theme, "lap_length": st.length,
                          "laps": sim.rules["laps"], "jumps": st.jumps, "crests": st.crests},
                "rules": sim.rules, "viewer": st.viewer()}
        head["surfaces"] = head["viewer"].get("surface_names")
        self._write(head)
        self._prune()

    def tick(self, sim):
        """call once per control tick while the stage runs"""
        if self.f is None:
            return
        self._events(sim)
        self.n += 1
        if (self.n - 1) % self.every:
            return
        rows = []
        surf = SURF_INDEX
        for e in sim.entries.values():
            if not e.on_stage:
                continue
            c = e.car
            q = c.quat()
            rows.append([e.id, _r(c.px), _r(c.py), _r(c.pz), _r(q[0], 5), _r(q[1], 5), _r(q[2], 5), _r(q[3], 5),
                         *[_r(v) for v in c.comp], _r(c.steer), _r(c.speed, 2), c.gear, int(c.rpm), _r(c.throttle, 2),
                         _r(c.brake, 2), _r(c.handbrake, 2), int(bool(c.airborne)), int(bool(c.sliding)),
                         surf.get(c.surface, -1), _r(c.s, 2), _r(c.lat, 2), _r(e.progress, 2), e.laps, e.pos,
                         STATUS.get(e.status, -1), _r(c.damage), _r(e.penalty, 1), _r(e.gap_leader, 2),
                         _r(getattr(c, "wear", None))])
        self._write({"type": "f", "t": round(sim.clock, 2), "c": rows})
        self.frames += 1

    def finish(self, sim, results):
        if self.f is None:
            return
        self._events(sim)
        self._write({"type": "footer", "t": round(sim.clock, 2), "frames": self.frames, "results": results,
                     "fastest": {"time": round(sim.fastest[0], 3), "car": sim.fastest[1], "lap": sim.fastest[2]} if sim.fastest else None})
        self.close()

    def close(self):
        if self.f is not None:
            try:
                self.f.close()
            except OSError:
                pass
        self.f = None

    # ------------------------------------------------------------------ helpers
    def _events(self, sim):
        if sim.log_seq == self.seen:
            return
        new = sim.log_seq - self.seen
        for e in list(sim.events)[-new:] if new <= len(sim.events) else list(sim.events):
            d = {k: v for k, v in e.items() if k != "wall"}
            d["type"] = "event"
            d["event_kind"] = d.pop("kind")
            self._write(d)
        self.seen = sim.log_seq

    def _write(self, obj):
        try:
            self.f.write(json.dumps(obj, separators=(",", ":")) + "\n")
        except (OSError, ValueError, AttributeError):
            self.close()

    def _prune(self):
        try:
            files = sorted((os.path.getmtime(os.path.join(self.folder, n)), n) for n in os.listdir(self.folder) if n.endswith(".jsonl.gz"))
            for _, n in files[:-KEEP]:
                os.remove(os.path.join(self.folder, n))
        except OSError:
            pass


def listing(folder):
    """the replay files on disk, newest first: name, size, modified"""
    out = []
    try:
        for n in os.listdir(folder):
            if n.endswith(".jsonl.gz"):
                p = os.path.join(folder, n)
                out.append({"name": n, "bytes": os.path.getsize(p), "modified": os.path.getmtime(p)})
    except OSError:
        pass
    out.sort(key=lambda r: -r["modified"])
    return out


def read(path):
    """load a replay file -> (header, frames, events, footer). frames: list of (t, {car id: row dict})"""
    head, frames, events, foot = None, [], [], None
    with gzip.open(path, "rt", encoding="utf-8") as f:
        for line in f:
            try:
                d = json.loads(line)
            except ValueError:
                break                                    # a cut-off last line
            k = d.get("type")
            if k == "header":
                head = d
            elif k == "f":
                fl = head["fields"]
                frames.append((d["t"], {r[0]: dict(zip(fl, r)) for r in d["c"]}))
            elif k == "event":
                events.append(d)
            elif k == "footer":
                foot = d
    return head, frames, events, foot
