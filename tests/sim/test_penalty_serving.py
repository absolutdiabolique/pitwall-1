"""Time penalties are served in the pit box at the car's next stop (race only); unserved ones go on race time."""
import server as S
from tests.sim.race_tools import grid, run_until


def test_penalty_is_served_stationary_before_the_crew_works():
    (car,) = grid(S, [("v2_pitter", "p")], rules="race")
    assert run_until(S, lambda: car.status == "track", 60)
    S.SIM.phase = "race"
    car.penalty = 5.0
    assert run_until(S, lambda: car.status == "boxed", 400)
    assert car.pen_left == 5.0 and not car.serviced
    svc = car.service_left
    run_until(S, lambda: False, S.SIM.t + 3.0)
    assert car.status == "boxed" and car.service_left == svc and 1.5 < car.pen_left < 2.5   # crew waits
    assert 1.5 < car.penalty < 2.5                                    # owed time counts down as it's served
    me = S.SIM.v2_extras([car])["cars"][str(car.id)]
    assert me["pit"]["penalty_left_s"] == car.pen_left and me["penalty_s"] == car.penalty
    assert run_until(S, lambda: car.status == "track", S.SIM.t + 60)
    assert car.penalty == 0.0 and car.pen_served == 5.0 and car.serviced
    assert any(e["kind"] == "penalty" and "serving a 5 s penalty" in e["text"] for e in S.EVENTS)


def test_no_serving_outside_a_race():
    (car,) = grid(S, [("v2_pitter", "q")], rules="practice")
    assert run_until(S, lambda: car.status == "track", 60)
    car.penalty = 5.0
    assert run_until(S, lambda: car.status == "boxed", 400)
    assert car.pen_left == 0.0 and car.penalty == 5.0
