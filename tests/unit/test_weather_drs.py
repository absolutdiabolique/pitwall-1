import pytest

import server as S
from race import weather as WX


def test_wetness_builds_and_dries():
    w = WX.Weather(1, cells=[(0, 300, 1.0)])
    for _ in range(int(300 / 0.05)):             # 2-minute ramp, then 3 minutes of full rain
        w.step(0.05, 0.6)
    assert 0.45 < w.w < 0.65                     # -> about half wet
    t0 = w.t
    while w.w > 0.2:
        w.step(0.05, 0.6)
    assert 10 * 60 < w.t - t0 < 25 * 60        # dries over many laps, not seconds


def test_compound_crossovers():
    def best(w):
        return max(WX.GRIP, key=lambda k: WX.grip_at(k, w))
    assert best(0.0) == "soft" and best(0.15) == "soft"
    assert best(0.3) == "inter" and best(0.7) == "inter"
    assert best(0.85) == "wet"


def test_forecast_is_the_same_for_everyone_and_sees_rain_coming():
    a, b = WX.Weather(5, cells=[(600, 900, 0.8)]), WX.Weather(5, cells=[(600, 900, 0.8)])
    assert a.forecast() == b.forecast()
    fc = a.forecast()
    assert fc[0]["rain_p"] < 0.5 and max(f["rain_p"] for f in fc[10:14]) > 0.5


def test_drs_gate():
    S.SIM.__init__()
    S.SIM.cars = {}
    S.SIM.rules, S.SIM.phase = "race", "race"
    from tests.sim.race_tools import bot
    car = S.Car(1, "d", 1, bot("template"), 0, "#fff")
    other = S.Car(2, "e", 1, bot("template"), 1, "#fff")
    car.status = "track"
    car.idx = next(i for i, m in enumerate(S.DRS_MASK) if m)
    car.brake = 0.0
    ok = lambda gap, laps=5: S.SIM.drs_ok(car, {car.id: (other, gap, None, None)}, laps)
    assert ok(0.99) and not ok(1.01)
    assert not ok(0.5, laps=1) and ok(0.5, laps=2)          # from lap 3
    S.SIM.sc_on = True
    assert not ok(0.5)
    S.SIM.sc_on = False
    S.SIM.weather = WX.Weather(1, cells=[])
    S.SIM.weather.w = 0.4
    assert not ok(0.5)
    S.SIM.weather = None
    car.brake = 0.3
    assert not ok(0.5)
    car.brake = 0.0
    car.idx = next(i for i, m in enumerate(S.DRS_MASK) if not m)
    assert not ok(0.5)
    S.SIM.phase = "quali"
    car.idx = next(i for i, m in enumerate(S.DRS_MASK) if m)
    assert ok(5.0)                                           # quali: free on DRS straights
