"""In-process bot worker for tests: runs a bot's drive() synchronously inside the test process,
with the same state the sandboxed runner would build (botview.build_state) and the same one-tick
control latency the server applies (controls are applied before the next world is sent)."""
import json
import threading


class InProcWorker:
    def __init__(self, path, server):
        self.lock = threading.Lock()
        self.latest = None
        self.error = None
        self.alive = True
        self.ms = 0.0
        self.log = []
        self.car_id = None
        g = {"__name__": "bot", "__file__": path}
        exec(compile(open(path).read(), path, "exec"), g)
        self.g = g
        S = server
        self.init = json.loads(json.dumps({"track": S.GEOM, "params": S.P,
                                           "tyres": {k: {"grip": v[0], "wear_rate": v[1]} for k, v in S.TYRES.items()}}))
        if callable(g.get("init")):
            g["init"](self.init["track"], self.init["params"])
        self.view = None

    def ready(self):
        return True

    def check_hang(self):
        pass

    def stop(self):
        pass

    def send(self, world):
        from botview import TrackView, build_state
        if self.view is None:
            self.view = TrackView(self.init["track"])
        st = build_state(self.view, json.loads(world) if isinstance(world, str) else world, self.car_id)
        if st is None:
            self.latest = {}
            return
        st["track"] = self.init["track"]; st["params"] = self.init["params"]; st["tyres"] = self.init["tyres"]
        try:
            self.latest = self.g["drive"](st) or {}
            self.error = None
        except Exception as e:   # same as the runner: an error means no controls this tick
            self.error = repr(e)
            self.latest = None
