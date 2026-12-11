"""The rally director and simulation: events of several stages, each a race of many laps around a closed loop of
forest road with the whole field on it at once; service between stages, timing, recovery, results, a championship.

An event: service -> stage 1 -> results -> service -> stage 2 -> ... -> event results -> the next event.
A stage: the field lines up on a two-wide grid behind the line, five lights, then `laps` laps flat out. When the
winner takes the flag, everyone else finishes as they next cross the line (a lapped car finishes a lap or more down);
then the stage closes. Stage time = race time + penalties (+ the winner's average lap for each lap down), so the
rally's overall order can still add stage times together.

The sim knows nothing about processes: a driver source (rally/bots.py, or anything with the same four methods)
gives it each car's latest controls; it hands back one world dict per control tick.
"""
import collections
import json
import math
import os
import random
import threading
import time

from rally import controls as ctl
from rally.car import RP, TYRES, TYRE_WEAR, RallyCar, validate_setup, SETUP_DEFAULT
from rally.stage import Stage, SURFACES, THEMES, event_name

CTRL_HZ = 20
PHYS_HZ = 240
SUB = PHYS_HZ // CTRL_HZ
DT = 1.0 / PHYS_HZ

POINTS = (25, 18, 15, 12, 10, 8, 6, 4, 2, 1)
POWER_POINTS = (5, 4, 3, 2, 1)
COLORS = ("#ff2d55", "#00c2ff", "#ffd60a", "#30d158", "#bf5af2", "#ff9f0a", "#64d2ff", "#ff6482", "#a2845e",
          "#5e5ce6", "#ffffff", "#66d4cf", "#ffcc00", "#ac8e68", "#ff453a", "#32ade6")
HOUSE = (("Apex", "#ff9f0a"), ("Blaze", "#ff453a"), ("Comet", "#64d2ff"), ("Nova", "#bf5af2"),
         ("Dune", "#ac8e68"), ("Frost", "#66d4cf"))


def rules_for(demo):
    return {
        "stages_per_event": 3,
        "laps": 25,                                      # laps of the loop per stage
        "stage_length_m": (1500, 2100) if demo else (1900, 2700),   # one lap
        "service_s": 20.0 if demo else 60.0,             # before stages 1 and 3: full repair + new tyres + setup
        "tyre_zone_s": 12.0 if demo else 30.0,           # before stage 2: new tyres + setup, no repairs
        "countdown_s": 10.0 if demo else 20.0,           # the field on the grid until lights out (lights: the last 5 s)
        "grid_row_m": 8.0,                               # two-wide grid, rows this far apart
        "grid_stagger_m": 4.0,                           # the right-hand car of each row sits this much further back
        "close_after_winner_s": 90.0 if demo else 150.0, # after the flag the rest finish as they cross the line
        "min_avg_speed": 7.0,                            # the stage closes if nobody finishes by laps*lap/this + 120 s
        "stage_results_s": 12.0 if demo else 25.0,
        "event_results_s": 25.0 if demo else 60.0,
        "rally2_extra_s": 60.0,                          # a DNF's stage time: the slowest finisher + this
        "recover_penalty_s": RP["recover_penalty_s"],
        "recover_max_speed": 3.0,
        "auto_recover_rolled_s": 4.0,
        "auto_recover_stuck_s": 12.0,
        "auto_recover_lost_m": 30.0,                     # this far outside the road edge
        "bot_error_retire_s": 30.0,
        "points": list(POINTS), "power_stage_points": list(POWER_POINTS),
        "ctrl_hz": CTRL_HZ, "phys_hz": PHYS_HZ,
    }


def wrap(a):
    return (a + math.pi) % (2 * math.pi) - math.pi


def fmt(t):
    if t is None:
        return "--"
    m, s = divmod(t, 60)
    return "%d:%06.3f" % (m, s) if m else "%.3f" % s


class Entry:
    def __init__(self, cid, owner, num, color, house=False):
        self.id, self.owner, self.num, self.color, self.house = cid, owner, num, color, house
        self.car = RallyCar(cid, owner, num, color)
        self.name = self.car.name
        self.api = 2
        self.status = "service"
        self.late = False
        self.results = []          # per stage of this event: {"time", "penalty", "status", "reason"}
        self.event_points = 0
        self.reset_stage()

    def reset_stage(self):
        self.start_order = 0
        self.start_at = None
        self.t_start = None
        self.t_finish = None
        self.penalty = 0.0
        self.splits = []
        self.progress = 0.0
        self.recoveries = 0
        self.stuck_t = 0.0
        self.rolled_t = 0.0
        self.err_t = 0.0
        self.reason = None
        self.parked = False
        self.coast_t = 0.0
        self.last_progress_t = 0.0
        self.collisions = 0
        self.warned = set()
        self.pos = None
        self.laps = 0               # laps completed
        self.lap_start = None
        self.lap_times = []
        self.down = 0               # laps down at the finish
        self.final_dist = None      # race distance when the flag fell for this car
        self.marks = {}             # progress bucket (10 m) -> time, for gaps
        self.gap_leader = None
        self.gap_ahead = None
        self.car_ahead = None
        self.car_behind = None
        self.gap_behind = None
        self.laps_behind = 0        # to the leader, live

    def dist(self):
        """race distance for the running order"""
        return self.final_dist if self.final_dist is not None else self.progress

    @property
    def on_stage(self):
        return self.status in ("staged", "running") or (self.status in ("finished", "dnf") and not self.parked)

    def stage_time(self, now):
        if self.t_start is None:
            return None
        end = self.t_finish if self.t_finish is not None else now
        return max(0.0, end - self.t_start) + self.penalty


class RallySim:
    def __init__(self, data_dir=None, demo=False, seed=None, cars_per_team=1, field=6, save=True):
        self.lock = threading.RLock()
        self.data_dir = data_dir
        self.demo = demo
        self.rules = rules_for(demo)
        self.rng = random.Random(seed if seed is not None else time.time_ns())
        self.cars_per_team = cars_per_team
        self.field = field
        self.save = save and data_dir is not None
        self.clock = 0.0
        self.tick_n = 0
        self.entries = {}          # car id -> Entry
        self.teams = {}            # owner -> {"house": bool, "cars": [ids]}
        self.next_id = 1
        self.events = collections.deque(maxlen=300)
        self.drivers = None        # set by the server (rally/bots.py)
        self.history = self._load("history.json", {"events": []})
        self.event = None
        self.stage = None
        self.stage_no = 0
        self.phase = "idle"
        self.phase_t0 = 0.0
        self.phase_len = 0.0
        self.stage_cache = {}
        self.last_stage_results = []
        self._world = None
        self._snap = None
        self._snap_t = -1.0
        self.flag_t = None          # when the winner took the chequered flag
        self.fastest = None         # (time, car id, lap) this stage
        self.final = []
        self.log_seq = 0            # how many events were ever logged (the telemetry recorder follows it)
        self.recorder = None        # rally/telemetry.Recorder: every stage written to a replay file

    # ------------------------------------------------------------------ persistence
    def _load(self, name, default):
        if not self.data_dir:
            return default
        try:
            with open(os.path.join(self.data_dir, name), encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return default

    def _save(self, name, obj):
        if not self.save:
            return
        try:
            os.makedirs(self.data_dir, exist_ok=True)
            p = os.path.join(self.data_dir, name)
            with open(p + ".tmp", "w", encoding="utf-8") as f:
                json.dump(obj, f, separators=(",", ":"))
            os.replace(p + ".tmp", p)
        except OSError:
            pass

    def log(self, kind, text, **extra):
        e = {"t": round(self.clock, 2), "wall": time.time(), "kind": kind, "text": text}
        e.update(extra)
        self.events.append(e)
        self.log_seq += 1

    # ------------------------------------------------------------------ teams
    def add_team(self, owner, house=False):
        with self.lock:
            if owner in self.teams:
                return
            used = {e.color for e in self.entries.values()}
            hc = dict(HOUSE).get(owner) if house else None
            ids = []
            for k in range(self.cars_per_team if not house else 1):
                color = hc or next((c for c in COLORS if c not in used), "#%06x" % self.rng.randrange(1 << 24))
                used.add(color)
                e = Entry(self.next_id, owner, k + 1, color, house)
                self.next_id += 1
                e.status = "waiting_next" if self.phase == "stage" else "service"   # stages it misses: begin_stage
                self.entries[e.id] = e
                ids.append(e.id)
            self.teams[owner] = {"house": house, "cars": ids}
            self.log("join", "%s joined the rally%s" % (owner, " (house car)" if house else ""), owner=owner)

    def remove_team(self, owner, why="withdrawn"):
        with self.lock:
            t = self.teams.pop(owner, None)
            if not t:
                return
            for cid in t["cars"]:
                e = self.entries.pop(cid, None)
                if e and e.status in ("staged", "running"):
                    self.log("retire", "%s %s" % (e.name, why), car=cid)
            self.log("leave", "%s left the rally (%s)" % (owner, why), owner=owner)

    def sync_house(self, user_teams):
        """keep the field at `field` cars with house bots"""
        with self.lock:
            house = [o for o, t in self.teams.items() if t["house"]]
            want = max(0, self.field - user_teams * self.cars_per_team)
            if self.phase != "stage":                  # never pull a house car off a live stage
                for o in house[want:]:
                    self.remove_team(o, "made room")
            for name, _ in HOUSE:
                if len([o for o, t in self.teams.items() if t["house"]]) >= want:
                    break
                if name not in self.teams:
                    self.add_team(name, house=True)

    # ------------------------------------------------------------------ the event
    def new_event(self):
        r = self.rng
        seed = r.randrange(1, 10 ** 9)
        lo, hi = self.rules["stage_length_m"]
        themes = sorted(THEMES)
        main = r.choice(themes)
        stages = []
        for k in range(self.rules["stages_per_event"]):
            th = main if k != 1 or r.random() < 0.5 else r.choice(themes)
            stages.append({"seed": seed + 101 * (k + 1), "theme": th, "length": round(r.uniform(lo, hi))})
        self.event = {"id": "%d-%d" % (int(time.time()), seed % 100000), "seed": seed, "name": event_name(seed),
                      "stages": stages, "started": time.time()}
        self.stage_no = 0
        for e in self.entries.values():
            e.results, e.late, e.event_points = [], False, 0
            e.car.damage = 0.0
        self.log("event", "%s: %d stages" % (self.event["name"], len(stages)))
        self.begin_service()

    def load_stage(self, k):
        sp = self.event["stages"][k]
        key = (sp["seed"], sp["theme"], sp["length"])
        st = self.stage_cache.get(key)
        if st is None:
            st = Stage(sp["seed"], sp["theme"], sp["length"])
            self.stage_cache = {key: st}
        sp["name"], sp["id"] = st.name, "rally-%d" % st.seed
        return st

    def begin_service(self):
        k = self.stage_no
        self.stage = self.load_stage(k)
        full = k != 1
        self.phase = "service" if full else "tyre_zone"
        self.phase_t0 = self.clock
        self.phase_len = self.rules["service_s"] if full else self.rules["tyre_zone_s"]
        for e in self.entries.values():
            e.status = "service"
            e.reset_stage()
            if full:
                e.car.damage = 0.0
            e.car.wear = 0.0
        self.log("service", "%s before SS%d %s (%s, %.1f km)" % ("Service" if full else "Tyre fitting", k + 1, self.stage.name,
                                                               self.stage.theme, self.stage.stage_length / 1000))
        if self.drivers:
            self.drivers.prepare(self, self.setup_ctx())

    def setup_ctx(self):
        st = self.stage
        surf = collections.Counter(st.public()["surface"])
        tot = sum(surf.values()) or 1
        return {"phase": self.phase, "event": self.event["name"], "stage_no": self.stage_no + 1,
                "stages_total": len(self.event["stages"]), "stage_name": st.name, "theme": st.theme,
                "stage_length": st.stage_length, "lap_length": st.length, "laps": self.rules["laps"],
                "race_distance": st.length * self.rules["laps"], "surfaces": {k: round(v / tot, 3) for k, v in surf.items()},
                "jumps": len(st.jumps), "crests": len(st.crests), "half_width_min": min(st.HW),
                "repairs": self.phase == "service", "setup_keys": list(SETUP_DEFAULT), "tyres": list(TYRES),
                "damage": {str(e.id): round(e.car.damage, 3) for e in self.entries.values()}}

    def begin_stage(self):
        self.phase = "stage"
        self.phase_t0 = self.clock
        self.flag_t = None
        self.fastest = None
        self._lights_out = False
        self._order = None
        st = self.stage
        R = self.rules
        es = [e for e in self.entries.values() if e.status in ("service", "waiting_next")]
        for e in es:
            if len(e.results) < self.stage_no:          # joined after the rally started: not classified
                e.late = True
                e.results += [{"time": None, "penalty": 0.0, "status": "not started", "reason": "joined late"}
                              for _ in range(self.stage_no - len(e.results))]
        # grid: stage 1 by championship (leader on pole), later by the event's overall order
        if self.stage_no == 0:
            champ = {d["name"]: d["points"] for d in self.championship()["drivers"]}
            es.sort(key=lambda e: (-champ.get(e.name, 0), e.id))
        else:
            ov = {d["id"]: d["pos"] for d in self.overall()}
            es.sort(key=lambda e: (ov.get(e.id, 999), e.id))
        t0 = self.clock + R["countdown_s"]
        for k, e in enumerate(es):
            e.reset_stage()
            e.start_order = k + 1
            e.start_at = t0
            e.lap_start = t0
            e.status = "staged"
            row, col = divmod(k, 2)
            s0 = -(6.0 + row * R["grid_row_m"] + col * R["grid_stagger_m"])
            hw = st.HW[int((s0 % st.length) / 2.0) % st.n]
            lat = (1 if col == 0 else -1) * max(0.0, min(1.55, hw - 1.25))
            e.progress = s0
            dmg, wear = e.car.damage, e.car.wear
            e.car.tyre = e.car.next_tyre
            e.car.reset_state()
            e.car.damage, e.car.wear = dmg, wear
            e.car.place(st, s0, lat, 0.0)
        race = st.length * R["laps"]
        self.phase_len = R["countdown_s"] + race / R["min_avg_speed"] + 120 + R["close_after_winner_s"]
        if self.recorder:
            self.recorder.start(self)
        self.log("stage", "SS%d %s: %d cars on the grid, %d laps of %.2f km" % (self.stage_no + 1, st.name, len(es),
                                                                             R["laps"], st.length / 1000))

    def end_stage(self):
        st_res = self.stage_results()
        laps = self.rules["laps"]
        wins = [e for e in self.entries.values() if e.status == "finished" and e.down == 0]
        win = min(wins, key=lambda e: e.t_finish) if wins else None
        avg = (win.t_finish - win.t_start) / laps if win else self.stage.length / self.rules["min_avg_speed"]
        times = {}
        for e in self.entries.values():
            if e.status == "finished":
                times[e.id] = e.stage_time(self.clock) + e.down * avg     # each lap down costs the winner's average lap
        slow = max(times.values()) if times else self.stage.length * laps / self.rules["min_avg_speed"]
        for e in self.entries.values():
            if e.start_order == 0:
                continue
            if e.status == "finished":
                e.results.append({"time": round(times[e.id], 3), "penalty": e.penalty, "status": "finished", "reason": None,
                                  "laps_down": e.down, "best_lap": min(e.lap_times) if e.lap_times else None})
            else:
                e.results.append({"time": round(slow + self.rules["rally2_extra_s"], 3), "penalty": e.penalty,
                                  "status": "dnf", "reason": e.reason or "did not finish"})
            e.status = "service"
        self.last_stage_results = st_res
        if self.recorder:
            self.recorder.finish(self, st_res)
        if st_res:
            w = st_res[0]
            self.log("result", "SS%d to %s in %s" % (self.stage_no + 1, w["name"], fmt(w["time"])) if w["status"] == "finished"
                     else "SS%d: nobody finished" % (self.stage_no + 1))
        self.phase = "stage_results"
        self.phase_t0 = self.clock
        self.phase_len = self.rules["stage_results_s"]

    def end_event(self):
        ov = self.overall()
        last = len(self.event["stages"]) - 1
        ps = sorted([e for e in self.entries.values() if len(e.results) > last and e.results[last]["status"] == "finished"],
                    key=lambda e: e.results[last]["time"])
        for d in ov:
            e = self.entries.get(d["id"])
            pts = POINTS[d["pos"] - 1] if d["classified"] and d["pos"] <= len(POINTS) else 0
            d["points"] = pts
            if e:
                e.event_points = pts
        for k, e in enumerate(ps[:len(POWER_POINTS)]):
            for d in ov:
                if d["id"] == e.id and not e.late:
                    d["power_points"] = POWER_POINTS[k]
                    d["points"] += POWER_POINTS[k]
        rec = {"id": self.event["id"], "name": self.event["name"], "finished": time.time(),
               "stages": [{"name": s.get("name"), "theme": s["theme"], "length": s["length"]} for s in self.event["stages"]],
               "overall": [{k: d.get(k) for k in ("pos", "name", "owner", "time", "classified", "points", "power_points",
                                                    "stage_times")} for d in ov]}
        self.history["events"] = (self.history.get("events", []) + [rec])[-100:]
        self._save("history.json", self.history)
        if ov:
            self.log("winner", "%s wins %s by %s" % (ov[0]["name"], self.event["name"],
                                                    fmt(ov[1]["time"] - ov[0]["time"]) if len(ov) > 1 and ov[1]["time"] else "a mile"))
        self.phase = "event_results"
        self.phase_t0 = self.clock
        self.phase_len = self.rules["event_results_s"]
        self.final = ov

    # ------------------------------------------------------------------ tables
    def stage_results(self):
        rows = []
        for e in self.entries.values():
            if e.start_order == 0:
                continue
            rows.append({"id": e.id, "name": e.name, "owner": e.owner, "color": e.color, "status": e.status,
                         "start_order": e.start_order, "grid": e.start_order,
                         "time": e.stage_time(self.clock) if e.status == "finished" else None,
                         "penalty": e.penalty, "reason": e.reason, "splits": [], "progress": e.progress,
                         "laps": e.laps, "laps_down": e.down if e.status == "finished" else e.laps_behind,
                         "best_lap": min(e.lap_times) if e.lap_times else None,
                         "last_lap": e.lap_times[-1] if e.lap_times else None,
                         "gap": e.gap_leader, "pos": e.pos})
        rows.sort(key=lambda r: (r["pos"] or 999))
        lead = rows[0] if rows else None
        for k, r in enumerate(rows):
            r["pos"] = k + 1
            same = lead and r["time"] is not None and lead["time"] is not None and not r["laps_down"]
            r["diff"] = (r["time"] - lead["time"]) if same else None
        return rows

    def overall(self):
        rows = []
        for e in self.entries.values():
            if not e.results:
                continue
            tot = sum(r["time"] or 0.0 for r in e.results)
            rows.append({"id": e.id, "name": e.name, "owner": e.owner, "color": e.color, "time": round(tot, 3),
                         "classified": not e.late, "stages": len(e.results),
                         "dnfs": sum(1 for r in e.results if r["status"] != "finished"),
                         "stage_times": [r["time"] for r in e.results], "penalty": sum(r["penalty"] for r in e.results)})
        rows.sort(key=lambda r: (not r["classified"], -r["stages"], r["time"]))
        lead = rows[0]["time"] if rows else 0.0
        for k, r in enumerate(rows):
            r["pos"] = k + 1
            r["diff"] = r["time"] - lead
        return rows

    def championship(self):
        drv, team = collections.Counter(), collections.Counter()
        wins = collections.Counter()
        for ev in self.history.get("events", []):
            for d in ev.get("overall", []):
                drv[d["name"]] += d.get("points") or 0
                team[d["owner"]] += d.get("points") or 0
                if d.get("pos") == 1:
                    wins[d["name"]] += 1
        return {"drivers": [{"name": n, "points": p, "wins": wins[n]} for n, p in drv.most_common()],
                "teams": [{"owner": n, "points": p} for n, p in team.most_common()],
                "events": len(self.history.get("events", []))}

    # ------------------------------------------------------------------ one control tick
    def tick(self):
        with self.lock:
            self.tick_n += 1
            if self.event is None:
                self.new_event()
            left = self.phase_t0 + self.phase_len - self.clock
            if self.phase in ("service", "tyre_zone"):
                if left <= 0:
                    self.apply_setups()
                    self.begin_stage()
            elif self.phase == "stage":
                self.run_stage()
                closing = self.flag_t is not None and self.clock - self.flag_t > self.rules["close_after_winner_s"]
                if all(e.status not in ("waiting", "staged", "running") for e in self.entries.values()) or left <= 0 or closing:
                    for e in self.entries.values():
                        if e.status == "running" and self.flag_t is not None:
                            self.finish(e, self.clock, crossed=False)      # classified where it is, laps down
                        elif e.status in ("waiting", "staged", "running"):
                            self.dnf(e, "stage closed")
                    self.end_stage()
            elif self.phase == "stage_results":
                if left <= 0:
                    self.stage_no += 1
                    if self.stage_no >= len(self.event["stages"]):
                        self.end_event()
                    else:
                        self.begin_service()
            elif self.phase == "event_results":
                if left <= 0:
                    self.new_event()
            self.clock += 1.0 / CTRL_HZ
            world = self.world()
            self._world = world
        if self.drivers and world is not None:
            self.drivers.push(self, world)
        return world

    def apply_setups(self):
        if not self.drivers:
            return
        for e in self.entries.values():
            lv = self.drivers.setup(e.id)
            if not lv:
                continue
            ok, err = validate_setup(lv)
            if ok:
                if "tyre" in ok:
                    e.car.next_tyre = ok.pop("tyre")
                e.car.apply_setup(ok)
                self.drivers.note(e.id, "[setup] using %s, %s tyres" % (ok, e.car.next_tyre))
            else:
                self.drivers.note(e.id, "[setup] " + err)

    def run_stage(self):
        st = self.stage
        now = self.clock
        R = self.rules
        for e in list(self.entries.values()):
            c = e.car
            if e.status in ("staged", "running", "finished") and not e.parked:
                self.controls(e, now)
            if e.status == "staged":
                c.brake, c.handbrake = 1.0, 1.0
                if now >= e.start_at:
                    e.status = "running"
                    e.t_start = e.start_at
                    e.last_progress_t = now
            if e.status in ("finished", "dnf") and not e.parked:   # off the racing line: a ghost that stops and goes
                c.throttle, c.brake, c.handbrake = 0.0, 1.0, 0.0
                e.coast_t += 1.0 / CTRL_HZ
                if (c.speed < 0.5 and e.coast_t > 1.0) or e.coast_t > 6.0 or abs(c.lat) > st.HW[c.idx] + 6.0:
                    e.parked = True
        if any(e.status == "running" for e in self.entries.values()) and all(
                e.status != "staged" for e in self.entries.values()) and not getattr(self, "_lights_out", False):
            self._lights_out = True
            self.log("start", "Lights out! SS%d is under way" % (self.stage_no + 1))
        moving = [e for e in self.entries.values() if e.on_stage]
        for _ in range(SUB):
            for e in moving:
                if e.status == "staged":
                    e.car.vx = e.car.vy = 0.0
                e.car.step(DT, st)
            if len(moving) > 1:
                self.collide(moving)
        for e in moving:
            self.rules_after(e, now + 1.0 / CTRL_HZ)
        if moving:
            self.stage_positions()
        if self.recorder:
            self.recorder.tick(self)

    def controls(self, e, now):
        c = e.car
        res = self.drivers.get(e.id) if self.drivers else None
        err = self.drivers.error(e.id) if self.drivers else "no driver"
        if res is None:
            c.throttle, c.brake, c.handbrake, c.steer_cmd = 0.0, 0.5, 0.0, 0.0
            if e.status == "running" and err:
                e.err_t += 1.0 / CTRL_HZ
                if e.err_t > self.rules["bot_error_retire_s"]:
                    self.dnf(e, "bot error")
            return
        e.err_t = 0.0
        v, warns = ctl.parse(res)
        new = [w for w in warns if w not in e.warned]
        if new and self.drivers:
            e.warned.update(new)
            for w in new:
                self.drivers.note(e.id, "[controls] " + w)
        thr = v.get("throttle", 0.0)
        c.throttle = thr
        c.brake = v.get("brake", 0.0)
        c.steer_cmd = v.get("steer", 0.0)
        c.handbrake = v.get("handbrake", 0.0)
        if "gear" in v:
            c.gear_cmd = v["gear"]
        if "tyre" in v:
            c.next_tyre = v["tyre"]
        if thr < 0 and c.v_long > 1.5:                       # throttle < 0 while rolling forward brakes
            c.throttle, c.brake = 0.0, max(c.brake, -thr)
        if v.get("recover") and e.status == "running":
            self.recover(e, "asked for the marshals")

    def recover(self, e, why, force=False):
        c = e.car
        if not force and c.speed > self.rules["recover_max_speed"]:
            return
        st = self.stage
        s = e.progress % st.length
        dmg, wear, tyre, hits = c.damage, c.wear, c.tyre, c.hits
        c.reset_state()
        c.damage, c.wear, c.tyre, c.hits = dmg, wear, tyre, hits
        c.place(st, s, 0.0, 0.0)
        e.penalty += self.rules["recover_penalty_s"]
        e.recoveries += 1
        e.stuck_t = e.rolled_t = 0.0
        e.last_progress_t = self.clock
        self.log("recover", "%s recovered to the road (%s) +%ds" % (e.name, why, self.rules["recover_penalty_s"]), car=e.id)

    def dnf(self, e, why):
        e.status = "dnf"
        e.reason = why
        e.final_dist = None
        e.coast_t = 0.0
        self.log("dnf", "%s is out: %s" % (e.name, why), car=e.id)

    def finish(self, e, now, crossed=True):
        laps = self.rules["laps"]
        e.t_finish = now
        e.status = "finished"
        e.coast_t = 0.0
        e.final_dist = e.laps * self.stage.length if crossed else e.progress
        e.down = max(0, laps - e.laps) if crossed else max(1, laps - e.laps)
        if self.flag_t is None:
            self.flag_t = now
            self.log("flag", "%s wins SS%d: chequered flag (%s)" % (e.name, self.stage_no + 1, fmt(e.stage_time(now))), car=e.id)
        else:
            self.log("finish", "%s finished SS%d %s" % (e.name, self.stage_no + 1,
                     ("%d lap%s down" % (e.down, "s" if e.down > 1 else "")) if e.down else "+" + fmt(now - self.flag_t)), car=e.id)

    def rules_after(self, e, now):
        st = self.stage
        c = e.car
        R = self.rules
        dtc = 1.0 / CTRL_HZ
        if e.status != "running":
            return
        # progress: follows the car along the loop, but never jumps across a cut
        hw = st.HW[c.idx]
        L = st.length
        d = (c.s - e.progress + L / 2) % L - L / 2                    # where the car is relative to its progress
        if abs(c.lat) < hw + 8.0 and -20.0 < d < 40.0 and d > 0.5:
            old = e.progress
            e.progress += d
            e.last_progress_t = now
            for b in range(max(0, int(old // 10) + 1), int(e.progress // 10) + 1):
                e.marks[b] = now
            done = int(e.progress // L) if e.progress > 0 else 0
            if done > e.laps:
                e.laps = done
                lt = now - e.lap_start
                e.lap_times.append(round(lt, 3))
                e.lap_start = now
                if self.fastest is None or lt < self.fastest[0]:
                    first = self.fastest is None
                    self.fastest = (lt, e.id, done)
                    if not first:
                        self.log("fastest", "Fastest lap: %s, %s on lap %d" % (e.name, fmt(lt), done), car=e.id)
                if e.laps >= R["laps"] or self.flag_t is not None:
                    self.finish(e, now)
                    return
        if c.damage >= 1.0:
            self.dnf(e, "terminal damage (%s)" % (c.last_hit or "impact"))
            return
        up = c.R[8]
        e.rolled_t = e.rolled_t + dtc if up < 0.3 else 0.0
        e.stuck_t = e.stuck_t + dtc if c.speed < 1.0 else 0.0
        if e.rolled_t > R["auto_recover_rolled_s"]:
            self.recover(e, "on its roof", force=True)
        elif abs(c.lat) > hw + R["auto_recover_lost_m"]:
            self.recover(e, "lost in the woods", force=True)
        elif now - e.last_progress_t > 25.0 and e.progress > st.start_s + 5:
            self.recover(e, "no progress", force=True)
        elif e.stuck_t > R["auto_recover_stuck_s"] and e.progress > st.start_s + 5 and abs(c.lat) > hw - 0.5:
            self.recover(e, "stuck", force=True)

    def collide(self, es):
        """car-car: three discs per car in plan view; equal masses, a little bounce, damage on big hits"""
        pts = []
        for e in es:
            if e.status not in ("running",) or e.parked:
                continue
            c = e.car
            fx, fy = c.R[0], c.R[3]
            n = math.hypot(fx, fy) or 1.0
            fx, fy = fx / n, fy / n
            pts.append((e, [(c.px + fx * b, c.py + fy * b) for b in (1.35, 0.0, -1.35)]))
        r = 0.95
        for i in range(len(pts)):
            ea, pa = pts[i]
            for j in range(i + 1, len(pts)):
                eb, pb = pts[j]
                a, b = ea.car, eb.car
                if (a.px - b.px) ** 2 + (a.py - b.py) ** 2 > 36 or abs(a.pz - b.pz) > 1.6:
                    continue
                best = None
                for qa in pa:
                    for qb in pb:
                        dx, dy = qa[0] - qb[0], qa[1] - qb[1]
                        d2 = dx * dx + dy * dy
                        if d2 < (2 * r) ** 2 and (best is None or d2 < best[0]):
                            best = (d2, dx, dy)
                if not best:
                    continue
                d = math.sqrt(best[0]) + 1e-6
                nx, ny = best[1] / d, best[2] / d
                pen = 2 * r - d
                a.px += nx * pen / 2
                a.py += ny * pen / 2
                b.px -= nx * pen / 2
                b.py -= ny * pen / 2
                vn = (a.vx - b.vx) * nx + (a.vy - b.vy) * ny
                if vn >= 0:
                    continue
                J = -1.3 * vn / 2
                a.vx += J * nx
                a.vy += J * ny
                b.vx -= J * nx
                b.vy -= J * ny
                if -vn > 3.0:
                    dmg = 0.008 * (-vn - 3.0) ** 1.5
                    a.damage += dmg
                    b.damage += dmg
                    a.last_hit = b.last_hit = "car"
                    ea.collisions += 1
                    eb.collisions += 1
                    self.log("contact", "%s and %s touched (%.0f km/h)" % (ea.name, eb.name, -vn * 3.6), cars=[ea.id, eb.id])

    def stage_positions(self):
        run = [e for e in self.entries.values() if e.start_order]
        L = self.stage.length

        def key(e):
            if e.status == "dnf":
                return (1, -e.progress, 0.0)
            if e.status == "finished":
                return (0, -e.final_dist, e.t_finish)
            return (0, -e.progress, 1e18)
        run.sort(key=key)
        now = self.clock
        lead = run[0] if run else None
        prev = None
        for k, e in enumerate(run):
            e.pos = k + 1
            e.car_ahead = prev.id if prev else None
            e.gap_leader = e.gap_ahead = None
            e.laps_behind = 0
            if e.status not in ("dnf",) and lead is not None:
                e.gap_leader = 0.0 if e is lead else self._gap(lead, e, now)
                e.laps_behind = max(0, int((lead.dist() - e.dist()) // L)) if e is not lead else 0
                if prev is not None:
                    e.gap_ahead = self._gap(prev, e, now)
            e.car_behind = None
            e.gap_behind = None
            if prev is not None:
                prev.car_behind = e.id
                prev.gap_behind = e.gap_ahead
            prev = e
        self._passes(run, now)

    def _passes(self, run, now):
        """log an overtake when a running car moves ahead of one it was behind (on the road, not by laps)"""
        order = [e.id for e in run if e.status == "running"]
        before = getattr(self, "_order", None)
        self._order = order
        seen = getattr(self, "_pass_t", None)
        if seen is None:
            seen = self._pass_t = {}
        if not before or not getattr(self, "_lights_out", False):
            return
        t0 = min((e.t_start for e in run if e.t_start is not None), default=now)
        if now - t0 < 6.0:                                   # the run to the first corner: too many to call
            return
        rank = {cid: k for k, cid in enumerate(before)}
        for k in range(len(order) - 1):
            a, b = order[k], order[k + 1]
            if a in rank and b in rank and rank[a] > rank[b]:
                ea, eb = self.entries.get(a), self.entries.get(b)
                if not ea or not eb or abs(ea.progress - eb.progress) > 30.0:
                    continue                                # a lapping or a recovery, not a pass
                key = (min(a, b), max(a, b))
                if now - seen.get(key, -99.0) < 8.0:
                    continue
                seen[key] = now
                self.log("pass", "%s passes %s for P%d" % (ea.name, eb.name, ea.pos), car=a)

    @staticmethod
    def _gap(a, b, now):
        """seconds car b is behind car a (a ahead on the road): when a passed the point b is at now"""
        if b.status == "finished" and a.status == "finished":
            return round(b.t_finish - a.t_finish, 3)
        t = a.marks.get(int(b.dist() // 10))
        if t is None:
            return None
        end = b.t_finish if b.status == "finished" else now
        return round(max(0.0, end - t), 3)

    # ------------------------------------------------------------------ what bots get
    def car_record(self, e):
        c = e.car
        st = self.stage
        now = self.clock
        i = c.idx if c.idx is not None else 0
        th = math.atan2(st.TY[i], st.TX[i])
        h = c.heading
        sp = c.speed
        course = math.atan2(c.vy, c.vx) if math.hypot(c.vx, c.vy) > 1.0 else h
        yaw, pitch, roll = c.euler()
        R = c.R
        wbx, wby, wbz = c.w
        wz = R[6] * wbx + R[7] * wby + R[8] * wbz
        fx, fy = math.cos(h), math.sin(h)
        L, W = RP["length"] / 2, RP["width"] / 2
        corners = [[c.px + fx * a - fy * b, c.py + fy * a + fx * b] for a, b in ((L, W), (L, -W), (-L, -W), (-L, W))]
        stime = e.stage_time(now)
        prog = e.progress
        last_stage = next((r["time"] for r in reversed(e.results) if r["status"] == "finished"), None)
        best_stage = min((r["time"] for r in e.results if r["status"] == "finished"), default=None)
        surf = c.surface if c.surface != "air" else st.public()["surface"][i]
        mu = SURFACES.get(surf, SURFACES["gravel"])["mu"]
        travel = c.fx["travel"]
        wheels = []
        for k, wd in enumerate(c.wheel):
            wheels.append({"name": RallyCar.WHEELS[k], "contact": wd["contact"], "compression": round(c.comp[k], 4),
                           "travel_used": round(min(1.0, c.comp[k] / travel), 3), "load": round(wd["load"], 1),
                           "surface": wd["surface"], "slip_angle_deg": round(math.degrees(wd["slip_angle"]), 2),
                           "spinning": wd["spin"], "locked": wd["locked"], "slip_speed": round(wd["slip_speed"], 2)})
        return {
            # ---- Grand Prix API v2 fields (same names and meaning)
            "id": e.id, "name": e.name, "owner": e.owner, "car_number": e.num, "color": e.color,
            "x": c.px, "y": c.py, "heading": h, "vx": c.vx, "vy": c.vy, "speed": sp, "yaw_rate": wz,
            "s": c.s, "lateral_offset": c.lat, "laps": e.laps, "dist": prog,
            "status": e.status, "in_pit": e.status in ("service", "waiting", "waiting_next"),
            "ghost": e.status != "running", "sliding": c.sliding, "tyre": c.tyre, "tyre_wear": c.wear,
            "damage": c.damage, "drs": 0,
            "hitbox": {"length": RP["length"], "width": RP["width"], "height": RP["height"], "corners": corners},
            "v_long": c.v_long, "v_lat": c.v_lat, "accel_long": c.a_long, "accel_lat": c.a_lat,
            "throttle": c.throttle, "brake": c.brake, "steer": c.steer / c.max_steer if c.max_steer else 0.0,
            "slip_angle_deg": c.slip, "surface": c.surface, "on_track": abs(c.lat) <= st.HW[i],
            "track_heading": th, "heading_error": wrap(h - th),
            "lap_progress": (prog % st.length) / st.length,
            "lap_time": (now - e.lap_start) if e.status == "running" and e.lap_start is not None else None,
            "last_lap": e.lap_times[-1] if e.lap_times else None, "best_lap": min(e.lap_times) if e.lap_times else None,
            "grip_now": mu * c.grip_factor(surf), "tyre_grip_factor": c.grip_factor(surf),
            "next_tyre": c.next_tyre, "pit_stops": 0, "collisions": e.collisions + c.hits, "pit_requested": False,
            "distance_to_pit_entry": None, "position": e.pos,
            "slot": e.start_order, "tyre_age_laps": e.laps, "car_ahead": e.car_ahead, "gap_ahead": e.gap_ahead,
            "car_behind": e.car_behind, "gap_behind": e.gap_behind, "race_gap": e.gap_leader, "leader_gap": e.gap_leader,
            "laps_behind_leader": e.laps_behind, "battery": 0.0,
            "ers": {"soc": 0.0, "capacity_mj": 0.0, "deployed_lap_mj": 0.0, "deploy_left_mj": 0.0, "power_kw": 0.0},
            "setup": dict(c.setup), "mass": RP["mass"], "penalty_s": e.penalty, "penalty_served_s": 0.0,
            "track_limits": 0, "off_track": abs(c.lat) > st.HW[i], "drs_zone": False, "drs_available": False,
            # ---- rally: the third dimension
            "z": c.pz, "vz": c.vz, "pitch": pitch, "roll": roll, "yaw": yaw,
            "roll_rate": wbx, "pitch_rate": wby, "angular_velocity": [wbx, wby, wbz],
            "orientation": {"quat": list(c.quat()), "forward": [R[0], R[3], R[6]], "left": [R[1], R[4], R[7]],
                            "up": [R[2], R[5], R[8]]},
            "course": course, "course_error": wrap(course - th),
            "airborne": c.airborne, "air_time": c.air_t, "last_air_time": c.last_air, "max_air_time": c.max_air,
            "height_above_ground": c.pz - c.z_ground, "ride_height": c.ride, "ground_z": c.z_ground,
            "ground_normal": list(c.normal) if isinstance(c.normal, (list, tuple)) else [0.0, 0.0, 1.0],
            "landing_g": c.landing, "upside_down": R[8] < 0.0,
            "wheels": wheels,
            "handbrake": c.handbrake, "gear": c.gear, "gear_mode": "auto" if c.gear_cmd is None else "manual",
            "rpm": c.rpm, "redline": RP["redline"], "max_steer": c.max_steer, "steer_angle": c.steer,
            # ---- rally: the stage
            "stage_time": stime, "start_in": (e.start_at - now) if e.start_at is not None and e.status in ("waiting", "staged") else None,
            "start_order": e.start_order, "grid_slot": e.start_order, "splits": [], "split_points": list(st.splits),
            "laps_total": self.rules["laps"], "laps_done": e.laps, "lap_times": list(e.lap_times),
            "laps_down": e.down if e.status == "finished" else e.laps_behind,
            "progress": prog, "distance_to_finish": st.length * self.rules["laps"] - prog, "stage_length": st.length,
            "lap_length": st.length, "race_distance": st.length * self.rules["laps"],
            "half_width": st.HW[i], "distance_to_edge_left": st.HW[i] - c.lat, "distance_to_edge_right": st.HW[i] + c.lat,
            "recoveries": e.recoveries, "last_hit": c.last_hit, "last_hit_speed": c.last_hit_v,
            "stuck_time": e.stuck_t, "stage_position": e.pos,
            "overall_time": sum(r["time"] or 0.0 for r in e.results), "stage_results": [dict(r) for r in e.results],
            "dnf_reason": e.reason,
            "_idx": i,
        }

    def world(self):
        if self.stage is None:
            return None
        es = [e for e in self.entries.values() if e.status not in ("waiting_next",)]
        if self.phase != "stage":
            return None
        st = self.stage
        return {"type": "tick", "tick": self.tick_n, "t": self.clock, "dt": 1.0 / CTRL_HZ,
                "cars": [self.car_record(e) for e in es],
                "x2": {"session": self.session(), "stage": self.stage_info(), "rules": self.rules}}

    def session(self):
        left = max(0.0, self.phase_t0 + self.phase_len - self.clock)
        return {"type": self.phase, "series": "rally", "event": self.event["name"] if self.event else None,
                "event_id": self.event["id"] if self.event else None, "stage_no": self.stage_no + 1,
                "stages_total": len(self.event["stages"]) if self.event else 0, "time_left": left, "t": self.clock,
                "flag": self.flag(), "lights": self.lights(), "lap": self.lead_lap(), "laps_total": self.rules["laps"]}

    def lead_lap(self):
        es = [e for e in self.entries.values() if e.start_order and e.status in ("running", "finished", "staged")]
        if not es or self.phase != "stage":
            return 0
        return min(self.rules["laps"], max(e.laps for e in es) + 1)

    def flag(self):
        return "chequered" if self.flag_t is not None else "green"

    def lights(self):
        """start lights lit (0-5) while the field waits on the grid; 0 once they go out"""
        if self.phase != "stage":
            return 0
        t0 = next((e.start_at for e in self.entries.values() if e.start_at is not None), None)
        if t0 is None or self.clock >= t0:
            return 0
        return max(0, min(5, 5 - int(math.ceil(t0 - self.clock)) + 1))

    def stage_info(self):
        st = self.stage
        return {"id": "rally-%d" % st.seed, "name": st.name, "theme": st.theme, "length": st.length,
                "stage_length": st.stage_length, "start_s": st.start_s, "finish_s": st.finish_s, "splits": st.splits,
                "jumps": len(st.jumps), "crests": len(st.crests), "loop": True, "lap_length": st.length,
                "laps": self.rules["laps"], "lap": self.lead_lap(), "flag": self.flag(), "lights": self.lights(),
                "fastest": {"time": self.fastest[0], "car": self.fastest[1], "lap": self.fastest[2]} if self.fastest else None}

    # ------------------------------------------------------------------ what viewers get
    def snapshot(self):
        with self.lock:
            if self._snap is not None and self._snap_t == self.clock:
                return self._snap
            now = self.clock
            st = self.stage
            cars = []
            for e in self.entries.values():
                c = e.car
                show = e.on_stage or (e.status == "dnf" and e.start_order and self.phase == "stage")
                d = {"id": e.id, "name": e.name, "owner": e.owner, "num": e.num, "color": e.color, "status": e.status,
                     "house": e.house, "late": e.late, "order": e.start_order, "pos": e.pos,
                     "time": e.stage_time(now), "pen": e.penalty, "splits": e.splits, "reason": e.reason,
                     "dmg": round(c.damage, 3), "tyre": c.tyre, "rec": e.recoveries,
                     "lap": min(self.rules["laps"], e.laps + 1), "laps": e.laps,
                     "last": e.lap_times[-1] if e.lap_times else None, "best": min(e.lap_times) if e.lap_times else None,
                     "gap": e.gap_leader, "int": e.gap_ahead, "down": e.down if e.status == "finished" else e.laps_behind,
                     "start_in": round(e.start_at - now, 2) if e.start_at is not None and e.status in ("waiting", "staged") else None}
                if show and st is not None:
                    yaw, pitch, roll = c.euler()
                    d.update({"x": round(c.px, 3), "y": round(c.py, 3), "z": round(c.pz, 3),
                              "q": [round(v, 5) for v in c.quat()], "c": [round(v, 3) for v in c.comp],
                              "st": round(c.steer, 3), "v": round(c.speed, 2), "g": c.gear, "rpm": int(c.rpm),
                              "thr": round(c.throttle, 2), "brk": round(c.brake, 2), "hb": round(c.handbrake, 2),
                              "air": c.airborne, "surf": c.surface, "sl": c.sliding, "slip": round(c.slip, 1),
                              "p": round(e.progress, 1), "s": round(c.s, 1), "lat": round(c.lat, 2),
                              "ride": round(c.ride, 3), "pitch": round(pitch, 3), "roll": round(roll, 3),
                              "spin": [w["spin"] or w["locked"] for w in c.wheel],
                              "wc": [w["contact"] for w in c.wheel], "parked": e.parked})
                cars.append(d)
            snap = {"t": round(now, 2), "wall": time.time(), "phase": self.phase,
                    "phase_left": round(max(0.0, self.phase_t0 + self.phase_len - now), 1),
                    "event": {"id": self.event["id"], "name": self.event["name"], "stage_no": self.stage_no + 1,
                              "stages": [{"name": s.get("name"), "theme": s["theme"], "length": s["length"]}
                                         for s in self.event["stages"]]} if self.event else None,
                    "stage": self.stage_info() if st else None, "cars": cars,
                    "events": list(self.events)[-25:]}
            self._snap, self._snap_t = snap, now
            return snap

    def standings(self):
        with self.lock:
            return {"phase": self.phase, "event": self.event["name"] if self.event else None,
                    "stage_no": self.stage_no + 1, "stage": self.stage_results() if self.phase == "stage" else self.last_stage_results,
                    "overall": self.overall(), "championship": self.championship()}
