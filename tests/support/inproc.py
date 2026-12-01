"""In-process bot worker for tests: runs a bot through runner_core (the same code the sandboxed runner uses),
synchronously inside the test process, with the server's one-tick control latency (controls are applied
before the next world is sent)."""
import json
import threading

from runner_core import BotSpaces


class InProcWorker:
    def __init__(self, path, server, car_id=None, name=None, mem=None, team=None):
        self.lock = threading.Lock()
        self.latest = None
        self.error = None
        self.alive = True
        self.ms = 0.0
        self.log = []
        self.path = path
        self.S = server
        self.name = name
        self.mem0, self.team0 = mem, team
        self.bots = None
        self._car_id = None
        self.memory = None       # last mem report, like BotHost.memory
        self.ticks = 0
        if car_id is not None:
            self.car_id = car_id

    @property
    def car_id(self):
        return self._car_id

    @car_id.setter
    def car_id(self, cid):
        self._car_id = cid
        S = self.S
        tyres = {k: {"grip": v[0], "wear_rate": v[1]} for k, v in S.TYRES.items()}
        init = json.loads(json.dumps({"track": S.GEOM, "params": S.P, "tyres": tyres}))
        self.bots = BotSpaces(open(self.path).read(), self.path, [{"car_id": cid, "name": self.name}],
                              init["track"], init["params"], init["tyres"], mem=self.mem0, team=self.team0)

    @property
    def api(self):
        return self.bots.api if self.bots else 1

    def run_setup(self, ctx):
        self.car_id = self._car_id       # a new track = a fresh bot process (fresh globals, new geometry), like BotHost
        r = self.bots.run_setup(ctx).get(str(self.car_id))
        self.setup_reply = r if isinstance(r, dict) and "error" not in r else None
        return r

    def ready(self):
        return True

    def check_hang(self):
        pass

    def stop(self):
        pass

    def send(self, world):
        w = json.loads(world) if isinstance(world, str) else world
        r = self.bots.tick(w).get(str(self.car_id), {"controls": {}})
        with self.lock:
            if r.get("log"):
                self.log = (self.log + r["log"].rstrip("\n").split("\n"))[-12:]
            if "error" in r:
                self.error, self.latest = r["error"], None
            else:
                self.error, self.latest = None, r.get("controls") or {}
        self.ticks += 1
        if self.ticks % 40 == 0:
            rep = self.bots.mem_report()
            if rep:
                self.memory = rep
