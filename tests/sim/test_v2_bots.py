"""API v2 end to end in the real sim: sensors, battery, self-parking pit stops, the v1 handicap."""
import pytest

import server as S
from tests.sim.race_tools import grid, run_until


def test_v2_template_drives_clean_laps_with_battery():
    (car,) = grid(S, [("v2_template", "v2")])
    assert car.api == 2 and car.ers_cap > 0
    soc_min, dep_max = car.ers_cap, 0.0

    def watch():
        nonlocal soc_min, dep_max
        soc_min, dep_max = min(soc_min, car.soc), max(dep_max, car.deploy_lap)
        return car.laps >= 3
    assert run_until(S, watch, 260)
    assert 0.0 <= soc_min and car.soc <= car.ers_cap
    assert dep_max <= S.V2["ers_deploy_per_lap_mj"] * 1e6 + 1.0
    assert dep_max > 1.0e6, "the template never deployed the battery"
    assert car.collisions == 0 and car.best_lap < 71.0


def test_v2_is_faster_than_v1_over_laps():
    (v1,) = grid(S, [("template", "a")])
    run_until(S, lambda: v1.laps >= 3, 300)
    (v2,) = grid(S, [("v2_template", "b")])
    run_until(S, lambda: v2.laps >= 3, 300)
    assert v2.best_lap < v1.best_lap - 0.3, (v1.best_lap, v2.best_lap)


def test_v2_bot_parks_in_its_box_and_gets_service():
    (car,) = grid(S, [("v2_pitter", "p")])
    assert run_until(S, lambda: car.pit_stops >= 1 and car.status == "track", 400)
    assert abs(car.park_err) < 1.0, car.park_err
    assert car.compound == "hard" and car.laps - car.tyre_laps0 <= 1   # the lane crosses the line after the box
    assert car.penalty == 0.0


def test_v2_state_has_sensors():
    (a, b) = grid(S, [("v2_probe", "x"), ("template", "y")])
    run_until(S, lambda: a.laps >= 1 and b.laps >= 1, 200)
    st = a.worker.bots.spaces[a.id]["LAST"]
    me = st["me"]
    for k in ("ers", "slot", "tyre_age_laps", "gap_ahead", "gap_behind", "car_ahead", "setup", "mass", "battery"):
        assert k in me, k
    assert st["api"] == 2 and "session" in st and "rules" in st and isinstance(st["mem"], dict)
    other = st["cars"][0]
    assert "battery" in other and "tyre_age_laps" in other
    assert me["gap_ahead"] is None or me["gap_ahead"] >= 0


def test_v1_legacy_pit_is_painfully_slow_in_races():
    def stop_time(rules):
        (car,) = grid(S, [("pit_once", "z")], rules=rules)
        t0 = {}

        def cond():
            if car.status == "pit_in" and "in" not in t0:
                t0["in"] = S.SIM.t
            if "in" in t0 and car.status == "track":
                t0["out"] = S.SIM.t
                return True
        assert run_until(S, cond, 500)
        return t0["out"] - t0["in"]
    practice, race = stop_time("practice"), stop_time("race")
    assert race > practice + 20.0, (practice, race)


def test_pit_speeding_is_penalised_and_careful_bots_are_not():
    (fast,) = grid(S, [("v2_speeder", "s")])
    assert run_until(S, lambda: fast.status == "track", 60)     # leaving the box at the start, flat out
    assert fast.penalty == S.V2["pit_speeding_penalty_s"] + S.V2["pit_speeding_bad_penalty_s"]
    assert any(e["kind"] == "penalty" and "speeding" in e["text"] for e in S.EVENTS)
    (careful,) = grid(S, [("v2_pitter", "c")])
    assert run_until(S, lambda: careful.pit_stops >= 1 and careful.status == "track", 400)
    assert careful.penalty == 0.0, [e["text"] for e in S.EVENTS if e["kind"] == "penalty"]


def test_a_car_stopped_in_the_pit_lane_cannot_block_it():
    """A bot that parks itself in the fast lane gets pushed by the marshals; the cars queued behind get out."""
    blocker, a, b = grid(S, [("v2_lane_blocker", "x"), ("v2_template", "y"), ("v2_template", "z")])
    blocker.box_timer = 0.0
    assert run_until(S, lambda: all(c.status == "track" for c in (blocker, a, b)), 90), \
        [(c.name, c.status, round(c.pit_u, 1), round(c.pit_v, 1)) for c in (blocker, a, b)]
    assert any("marshals push" in e["text"] and e.get("car") == blocker.id for e in S.EVENTS)
    assert run_until(S, lambda: a.laps >= 2 and b.laps >= 2, 300)
