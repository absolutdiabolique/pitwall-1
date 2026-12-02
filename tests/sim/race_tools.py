"""Helpers to run in-process races through the real Sim.step."""
import os

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def bot(name):
    for d in ("examples", os.path.join("tests", "bots")):
        p = os.path.join(ROOT, d, name + ".py")
        if os.path.exists(p):
            return p
    raise FileNotFoundError(name)


def grid(S, entries, rules="practice", setup=None):
    """entries: [(bot name, owner)] -> cars boxed in slots 0.., leaving 1 s apart."""
    from tests.support.inproc import InProcWorker
    from race import setup as SETUP
    S.set_world()            # the Classic (another test may have left a generated track loaded)
    S.SIM.__init__()
    S.SIM.rules = rules
    S.EVENTS.clear()
    S.SIM.cars = {}
    cars = []
    for k, (b, owner) in enumerate(entries):
        car = S.Car(1 + k, owner, 1, bot(b), k, "#fff")
        car.worker = InProcWorker(bot(b), S, car_id=car.id, name=car.name)
        if car.api == 2:
            lv, err = SETUP.validate(setup or SETUP.NEUTRAL)
            assert err is None, err
            car.apply_setup(lv)
        car.box_timer = 1.0 + 1.0 * k
        S.SIM.cars[car.name] = car
        cars.append(car)
    return cars


def run_until(S, cond, max_t):
    dt = 1.0 / S.PHYS_HZ
    while S.SIM.t < max_t:
        S.SIM.step(dt)
        if cond():
            return True
    return False
