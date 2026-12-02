"""Golden v1 scenarios: the exact trajectories today's sim produces for the example bots.
Every refactor must reproduce these bit for bit (practice rules, Classic track)."""
import hashlib
import json
import os

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
EX = os.path.join(ROOT, "examples")
BOTS = ["template", "apex", "blaze", "comet", "nova"]
SCENARIOS = {**{"solo_" + b: ([b], 200.0) for b in BOTS}, "mix5": (BOTS, 240.0), "pit_once": (["@pit_once"], 260.0)}


def run(name):
    import server as S
    from tests.support.inproc import InProcWorker
    bots, T = SCENARIOS[name]
    S.set_world()            # always the Classic
    S.SIM.__init__()
    S.EVENTS.clear()
    S.SIM.cars = {}
    for k, b in enumerate(bots):
        path = os.path.join(ROOT, "tests", "bots", b[1:] + ".py") if b.startswith("@") else os.path.join(EX, b + ".py")
        car = S.Car(1 + k, b.lstrip("@"), 1, path, k, "#fff")
        car.worker = InProcWorker(path, S)
        car.worker.car_id = car.id
        car.box_timer = 1.0 + 0.5 * k
        S.SIM.cars[car.name] = car
    dt = 1.0 / S.PHYS_HZ
    h = hashlib.sha256()
    samples = 0
    step = 0
    while S.SIM.t < T:
        S.SIM.step(dt)
        step += 1
        if step % 120 == 0:
            row = [[c.name, repr(c.x), repr(c.y), repr(c.h), repr(c.speed), c.status, c.laps, repr(c.wear), repr(c.damage),
                    repr(c.throttle), repr(c.brake), repr(c.steer)] for c in S.SIM.cars.values()]
            h.update(json.dumps(row).encode())
            samples += 1
    cars = {c.name: {"laps": c.laps, "best": c.best_lap, "last": c.last_lap, "collisions": c.collisions,
                     "stops": c.pit_stops, "final": [repr(c.x), repr(c.y), repr(c.speed)]} for c in S.SIM.cars.values()}
    return {"scenario": name, "sim_t": repr(S.SIM.t), "samples": samples, "trajectory_sha256": h.hexdigest(),
            "geom_sha256": hashlib.sha256(json.dumps(S.GEOM, sort_keys=True).encode()).hexdigest(), "cars": cars}


def path_for(name):
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", name + ".json")
