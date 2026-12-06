"""Track limits in a race: all four wheels past the white line = +5 s, once per excursion."""
import math

import server as S
from tests.sim.race_tools import grid, run_until


def _car_on_track(rules="race"):
    cars = grid(S, [("template", "a")], rules=rules)
    car = cars[0]
    assert run_until(S, lambda: car.status == "track" and car.speed > 10, 60)
    S.SIM.phase = "race"
    return car


def _place(car, lat, yaw=0.0):
    """Put the car at this lateral offset on the current track point, yawed relative to the track."""
    x, y, hd = S.track.point_at(car.s, lat)
    car.x, car.y, car.h = x, y, hd + yaw
    car.idx, car.s, car.lat = S.track.project(x, y, car.idx, 25)


def _tick(car, n=1):
    for _ in range(n):
        S.SIM.track_limits([car], 1.0 / S.PHYS_HZ)


def test_wheel_positions_follow_heading():
    car = _car_on_track()
    _place(car, 0.0)
    w = sorted(car.wheels_lat())
    assert math.isclose(w[0], -S.TL_WHEEL_Y, abs_tol=0.05) and math.isclose(w[-1], S.TL_WHEEL_Y, abs_tol=0.05)
    _place(car, 0.0, yaw=math.pi / 2)    # sideways: the axles now sit across the track
    w = sorted(car.wheels_lat())
    assert math.isclose(w[0], -S.TL_WHEEL_X, abs_tol=0.1) and math.isclose(w[-1], S.TL_WHEEL_X, abs_tol=0.1)


def test_kerb_with_two_wheels_is_fine_four_wheels_off_is_five_seconds():
    car = _car_on_track()
    _place(car, 8.0)                     # inner wheels still on the asphalt side of the line
    _tick(car, 5)
    assert not car.off_track and car.penalty == 0.0
    _place(car, -9.2)
    _tick(car)
    assert car.off_track and car.track_limits == 1 and car.penalty == 5.0
    assert any(e.get("kind") == "penalty" and "track limits" in e.get("text", "") for e in S.EVENTS)


def test_one_penalty_per_excursion():
    car = _car_on_track()
    _place(car, 9.5)
    _tick(car, 100)                      # 5 s sitting on the grass: still one penalty
    assert car.track_limits == 1 and car.penalty == 5.0
    _place(car, 6.0)
    _tick(car, int(0.5 * S.PHYS_HZ))     # back for half a second only
    _place(car, 9.5)
    _tick(car)
    assert car.track_limits == 1
    _place(car, 6.0)
    _tick(car, int(1.2 * S.PHYS_HZ))     # properly back on track
    _place(car, 9.5)
    _tick(car)
    assert car.track_limits == 2 and car.penalty == 10.0


def test_no_penalty_outside_a_race():
    car = _car_on_track(rules="practice")
    S.SIM.phase = "race"
    _place(car, 9.5)
    _tick(car)
    assert car.off_track and car.penalty == 0.0 and car.track_limits == 0


def test_bot_state_shows_track_limits():
    car = _car_on_track()
    _place(car, 9.5)
    _tick(car)
    x2 = S.SIM.v2_extras([car])
    me = x2["cars"][str(car.id)] if "cars" in x2 else x2[str(car.id)]
    assert me["track_limits"] == 1 and me["off_track"] is True and me["penalty_s"] == 5.0
    assert S.V2["track_limits_penalty_s"] == 5.0          # v2 bots see the number in state["rules"]
