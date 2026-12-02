"""Can bots actually drive a generated track? Runs the reference bots headless on it (in this process, so
call it from a separate process when the live server is running - see pregen.py)."""
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def drive(t, bot="examples/template.py", laps=2, max_t=None):
    """-> {"laps", "best", "wall_hits", "grass_s", "tows", "ok"} for one bot alone on track `t`."""
    import server as S
    from runner_core import BotSpaces
    import json

    class W:   # minimal in-process worker
        def __init__(self, path, cid):
            self.lock = __import__("threading").Lock()
            self.latest, self.error, self.alive, self.ms, self.log, self.car_id = None, None, True, 0.0, [], cid
            tyres = {k: {"grip": v[0], "wear_rate": v[1]} for k, v in S.TYRES.items()}
            init = json.loads(json.dumps({"track": S.GEOM, "params": S.P, "tyres": tyres}))
            self.bots = BotSpaces(open(path).read(), path, [{"car_id": cid, "name": "t"}], init["track"], init["params"], init["tyres"])
            self.api = self.bots.api

        def ready(self):
            return True

        def check_hang(self):
            pass

        def stop(self):
            pass

        def send(self, world):
            r = self.bots.tick(json.loads(world)).get(str(self.car_id), {})
            self.error = r.get("error")
            self.latest = None if self.error else r.get("controls") or {}

    old = S.WORLD
    S.set_world(t)
    try:
        S.SIM.__init__()
        S.SIM.cars = {}
        S.EVENTS.clear()
        path = os.path.join(ROOT, bot)
        car = S.Car(1, "drv", 1, path, 0, "#fff")
        car.worker = W(path, car.id)
        if car.api == 2:
            from race import setup as SETUP
            car.apply_setup(SETUP.NEUTRAL)
        car.box_timer = 0.5
        S.SIM.cars[car.name] = car
        dt = 1.0 / S.PHYS_HZ
        wall = grass = 0.0
        max_t = max_t or 100.0 * (laps + 1)
        while S.SIM.t < max_t and car.laps < laps:
            before = car.collisions
            S.SIM.step(dt)
            if car.collisions > before:
                wall += 1
            if car.status == "track" and car.surface == "grass":
                grass += dt
        tows = sum(1 for e in S.EVENTS if e["kind"] == "tow")
        res = {"laps": car.laps, "best": car.best_lap, "wall_hits": int(wall), "grass_s": round(grass, 1), "tows": tows}
        res["ok"] = car.laps >= laps and tows == 0 and wall <= 2 and grass < 4.0 * laps
        return res
    finally:
        S.set_world(old)
