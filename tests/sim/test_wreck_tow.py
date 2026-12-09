"""100% damage no longer retires a car: it is towed to its box, rebuilt, and (in a race) held there 30 s extra."""
import server as S
from tests.sim.race_tools import grid, run_until


def _wreck(rules):
    cars = grid(S, [("template", "a")], rules=rules)
    car = cars[0]
    assert run_until(S, lambda: car.status == "track" and car.speed > 20, 60)
    car.damage = 1.0
    S.SIM.step(1.0 / S.PHYS_HZ)
    return car


def test_wrecked_car_is_towed_repaired_and_penalised_in_a_race():
    car = _wreck("race")
    assert car.status == "boxed" and car.damage == 0.0
    assert car.penalty == S.WRECK_PENALTY_S == 30.0
    assert any(e.get("kind") == "penalty" and "wrecked" in e.get("text", "") for e in S.EVENTS)
    assert car.pen_left == 30.0                                        # served right there in the box
    assert run_until(S, lambda: car.status == "track", S.SIM.t + 150)  # rejoins and keeps racing
    assert car.penalty == 0.0 and car.pen_served == 30.0


def test_wrecked_car_is_towed_without_penalty_outside_a_race():
    car = _wreck("practice")
    assert car.status == "boxed" and car.damage == 0.0 and car.penalty == 0.0
