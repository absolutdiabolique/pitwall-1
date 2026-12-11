"""Driver sources for the rally sim: one bot process per team (as in the Grand Prix), or in-process for the
house cars and local testing. A driver source has prepare(sim, setup_ctx), push(sim, world), get(cid),
error(cid), setup(cid), note(cid, line), logs(owner) and status(owner)."""
import collections
import json
import os
import queue
import subprocess
import sys
import threading
import time
import traceback

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def tyre_table():
    from rally.car import TYRES
    return {k: dict(v) for k, v in TYRES.items()}


def params():
    from rally.car import RP
    return dict(RP)


class Team:
    """one team's cars and the latest from its bot"""
    def __init__(self, owner, path, house=False):
        self.owner, self.path, self.house = owner, path, house
        self.lock = threading.Lock()
        self.cars = []
        self.latest = {}
        self.errors = {}
        self.logs = collections.deque(maxlen=60)
        self.setups = {}
        self.ms = {}
        self.api = 2
        self.started = None
        self.fatal = None

    def note(self, line):
        with self.lock:
            self.logs.append(line[:500])


class InProc:
    """runs a team's script inside this process (trusted code only: the house cars, tests, rally.local)"""
    def __init__(self, team):
        self.team = team
        self.spaces = None

    def start(self, sim, setup_ctx, mem):
        from rally.runner import RallySpaces
        t = self.team
        cars = [{"car_id": cid, "name": sim.entries[cid].name} for cid in t.cars if cid in sim.entries]
        try:
            with open(t.path, encoding="utf-8") as f:
                src = f.read()
            self.spaces = RallySpaces(src, t.path, cars, sim.stage.public(), params(), tyre_table(), mem.get("mem"), mem.get("team"))
            t.fatal = None
            if setup_ctx:
                for cid, lv in self.spaces.run_setup(setup_ctx).items():
                    t.setups[int(cid)] = lv
        except Exception:
            self.spaces = None
            t.fatal = traceback.format_exc(limit=4)
            t.note("[fatal] " + t.fatal)

    def push(self, world):
        if not self.spaces:
            return
        res = self.spaces.tick(world)
        t = self.team
        with t.lock:
            for cid, r in res.items():
                cid = int(cid)
                if r.get("log"):
                    t.logs.extend(("#%d " % cid + ln)[:500] for ln in r["log"].rstrip("\n").split("\n"))
                if "error" in r:
                    if t.errors.get(cid) != r["error"]:
                        t.logs.append("[error] " + r["error"][-800:])
                    t.errors[cid], t.latest[cid] = r["error"], None
                else:
                    t.errors.pop(cid, None)
                    t.latest[cid] = r.get("controls") or {}
                    t.ms[cid] = r.get("ms", 0.0)

    def stop(self):
        self.spaces = None

    def alive(self):
        return self.spaces is not None


class Proc:
    """a sandboxed bot process (the Grand Prix's bot_command / popen_bot rules)"""
    def __init__(self, team, popen):
        self.team = team
        self.popen = popen
        self.proc = None
        self.gen = 0
        self.busy_since = None
        self.alive_flag = False
        self.restart_at = None
        self.backoff = 0.0
        self.mem = None

    def start(self, sim, setup_ctx, mem, code=None):
        self.stop()
        self.gen += 1
        gen = self.gen
        t = self.team
        cars = [{"car_id": cid, "name": sim.entries[cid].name} for cid in t.cars if cid in sim.entries]
        if not cars:
            return
        self.mem = mem
        init = {"type": "init", "track": sim.stage.public(), "params": params(), "tyres": tyre_table(), "cars": cars,
                "car_id": cars[0]["car_id"], "name": cars[0]["name"],
                "mem": {str(c["car_id"]): (mem.get("mem") or {}).get(c["name"], {}) for c in cars},
                "team": mem.get("team") or {}}
        if setup_ctx:
            init["setup_ctx"] = setup_ctx
        if code is not None:
            init["code"] = code
        try:
            self.proc = self.popen(t.path)
            self.proc.stdin.write(json.dumps(init, separators=(",", ":")) + "\n")
            self.proc.stdin.flush()
        except Exception as e:
            t.note("[error] failed to start: %s" % e)
            self.proc = None
            return
        self.alive_flag = True
        self.busy_since = None
        t.started = time.time()
        threading.Thread(target=self._reader, args=(self.proc.stdout, gen), daemon=True).start()
        threading.Thread(target=self._stderr, args=(self.proc.stderr, gen), daemon=True).start()

    def _reader(self, lines, gen):
        t = self.team
        for line in lines:
            if gen != self.gen:
                return
            try:
                msg = json.loads(line)
            except Exception:
                continue
            ty = msg.get("type")
            if ty == "fatal":
                t.fatal = msg.get("error", "fatal error")
                t.note("[fatal] " + t.fatal)
                continue
            if ty == "ready":
                if msg.get("log"):
                    t.note(msg["log"][-500:])
                continue
            if ty == "setup":
                for cid, lv in (msg.get("cars") or {}).items():
                    if str(cid).isdigit():
                        t.setups[int(cid)] = lv
                continue
            if ty == "mem":
                if self.mem is not None:
                    names = getattr(t, "names", {})
                    for cid, m in (msg.get("mem") or {}).items():
                        nm = names.get(int(cid)) if str(cid).isdigit() else None
                        if nm and isinstance(m, dict):
                            self.mem.setdefault("mem", {})[nm] = m
                    if isinstance(msg.get("team"), dict):
                        self.mem["team"] = msg["team"]
                    t.mem_dirty = True
                for k, err in (msg.get("errors") or {}).items():
                    t.note("[memory] " + err)
                continue
            self.busy_since = None
            self.backoff = 0.0
            with t.lock:
                for cid, r in (msg.get("r") or {}).items():
                    if not str(cid).isdigit():
                        continue
                    cid = int(cid)
                    if r.get("log"):
                        t.logs.extend(("#%d " % cid + ln)[:500] for ln in r["log"].rstrip("\n").split("\n"))
                    if "error" in r:
                        if t.errors.get(cid) != r["error"]:
                            t.logs.append("[error] " + r["error"][-800:])
                        t.errors[cid], t.latest[cid] = r["error"], None
                    else:
                        t.errors.pop(cid, None)
                        t.latest[cid] = r.get("controls") or {}
                        t.ms[cid] = r.get("ms", 0.0)
        if gen == self.gen:
            self.alive_flag = False
            self.backoff = min(30.0, self.backoff * 2 or 1.0)
            self.restart_at = time.time() + self.backoff
            t.note("[error] bot process exited (restarting in %.0f s)" % self.backoff)

    def _stderr(self, lines, gen):
        for line in lines:
            if gen != self.gen:
                return
            self.team.note("[stderr] " + line.rstrip())

    def push(self, line):
        if not self.alive_flag or self.proc is None:
            return
        if self.busy_since is not None:
            if time.time() - self.busy_since > 3.0:
                self.team.note("[error] drive() took > 3 s, restarting the bot")
                self.alive_flag = False
                self.restart_at = time.time()
                self.stop()
            return                               # still thinking about the last tick: skip this one
        try:
            self.busy_since = time.time()
            self.proc.stdin.write(line)
            self.proc.stdin.flush()
        except Exception as e:
            self.alive_flag = False
            self.restart_at = time.time() + 1
            self.team.note("[error] pipe broken: %s" % e)

    def stop(self):
        self.gen += 1
        self.alive_flag = False
        p, self.proc = self.proc, None
        if p:
            try:
                p.kill()
                p.wait(timeout=2)
            except Exception:
                pass

    def alive(self):
        return self.alive_flag


class Drivers:
    """every team's bot, for one RallySim"""
    def __init__(self, popen=None, mem_dir=None):
        self.popen = popen
        self.mem_dir = mem_dir
        self.teams = {}          # owner -> Team
        self.hosts = {}          # owner -> InProc | Proc
        self.mem = {}
        self.by_car = {}
        self.ctx = None
        self.lock = threading.RLock()

    # -- the team list (the server calls these)
    def set_team(self, sim, owner, path, house=False):
        with self.lock:
            t = self.teams.get(owner)
            if t is None:
                t = self.teams[owner] = Team(owner, path, house)
            t.path = path
            t.cars = list(sim.teams.get(owner, {}).get("cars", []))
            t.names = {cid: sim.entries[cid].name for cid in t.cars if cid in sim.entries}
            for cid in t.cars:
                self.by_car[cid] = t

    def restart(self, sim, owner):
        """a new script: start it now (mid-stage too: the car coasts for a moment)"""
        with self.lock:
            t = self.teams.get(owner)
            if not t or sim.stage is None:
                return
            self._start(sim, t, self.ctx if sim.phase in ("service", "tyre_zone") else None)

    def drop(self, owner):
        with self.lock:
            t = self.teams.pop(owner, None)
            h = self.hosts.pop(owner, None)
            if h:
                h.stop()
            if t:
                for cid in t.cars:
                    self.by_car.pop(cid, None)
                self._save_mem(owner)

    def _mem(self, owner):
        if owner not in self.mem:
            m = {"mem": {}, "team": {}}
            if self.mem_dir:
                try:
                    with open(os.path.join(self.mem_dir, owner + ".json"), encoding="utf-8") as f:
                        m = json.load(f)
                except Exception:
                    pass
            self.mem[owner] = m
        return self.mem[owner]

    def _save_mem(self, owner):
        t = self.teams.get(owner)
        if not self.mem_dir or owner not in self.mem:
            return
        try:
            os.makedirs(self.mem_dir, exist_ok=True)
            p = os.path.join(self.mem_dir, owner + ".json")
            with open(p + ".tmp", "w", encoding="utf-8") as f:
                json.dump(self.mem[owner], f)
            os.replace(p + ".tmp", p)
        except OSError:
            pass

    def _start(self, sim, t, ctx):
        h = self.hosts.get(t.owner)
        if h is None:
            h = self.hosts[t.owner] = InProc(t) if (t.house or self.popen is None) else Proc(t, self.popen)
        t.setups = {}
        t.latest, t.errors = {}, {}
        t.fatal = None
        mem = self._mem(t.owner)
        if isinstance(h, Proc):
            code = None
            if getattr(self, "send_code", False):
                try:
                    with open(t.path, encoding="utf-8") as f:
                        code = f.read()
                except OSError as e:
                    code = "raise RuntimeError(%r)" % ("could not read script: %s" % e)
            h.start(sim, ctx, mem, code)
        else:
            h.start(sim, ctx, mem)

    # -- the sim calls these
    def prepare(self, sim, ctx):
        with self.lock:
            self.ctx = ctx
            for owner, t in list(self.teams.items()):
                t.cars = list(sim.teams.get(owner, {}).get("cars", []))
                t.names = {cid: sim.entries[cid].name for cid in t.cars if cid in sim.entries}
                for cid in t.cars:
                    self.by_car[cid] = t
                self._start(sim, t, ctx)
                if getattr(t, "mem_dirty", False):
                    t.mem_dirty = False
                    self._save_mem(owner)

    def push(self, sim, world):
        line = None
        with self.lock:
            hosts = list(self.hosts.items())
        for owner, h in hosts:
            t = self.teams.get(owner)
            if not t or not any(c["id"] in t.cars for c in world["cars"]):
                continue
            if isinstance(h, InProc):
                h.push(world)
            else:
                if not h.alive() and h.restart_at is not None and time.time() >= h.restart_at:
                    h.restart_at = None
                    self._start(sim, t, None)
                if line is None:
                    line = json.dumps(world, separators=(",", ":")) + "\n"
                h.push(line)

    def get(self, cid):
        t = self.by_car.get(cid)
        if not t:
            return None
        with t.lock:
            return t.latest.get(cid)

    def error(self, cid):
        t = self.by_car.get(cid)
        if not t:
            return "no bot"
        return t.errors.get(cid) or t.fatal or (None if t.latest.get(cid) is not None else "waiting for the bot")

    def setup(self, cid):
        t = self.by_car.get(cid)
        lv = t.setups.get(cid) if t else None
        if isinstance(lv, dict) and "error" in lv:
            t.note("[setup] " + str(lv["error"])[-400:])
            return None
        return lv

    def note(self, cid, line):
        t = self.by_car.get(cid)
        if t:
            t.note(line)

    def status(self, owner):
        t = self.teams.get(owner)
        if not t:
            return None
        h = self.hosts.get(owner)
        return {"running": bool(h and h.alive()), "fatal": t.fatal, "errors": {str(k): v[-800:] for k, v in t.errors.items()},
                "log": list(t.logs)[-60:], "ms": {str(k): round(v, 2) for k, v in t.ms.items()}, "cars": t.cars}
