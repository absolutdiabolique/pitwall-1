"""A whole race on a fake clock: break -> 15-min-style quali (#1 cars only) -> grid -> lights -> race -> flag
-> results/points/standings -> break. Short version (3 laps) runs in the normal suite."""
import datetime as dt
import os
import tempfile

import pytest

import server as S
from race import schedule as SC
from race.director import Director
from tests.sim.race_tools import bot


class FakeClock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t


def build_teams(teams):
    """teams: [(bot, owner)] -> 3 cars each, in their own boxes."""
    from tests.support.inproc import InProcWorker
    S.SIM.cars = {}
    cid, slot = 1, 0
    for b, owner in teams:
        for num in (1, 2, 3):
            car = S.Car(cid, owner, num, bot(b), slot, "#fff")
            car.worker = InProcWorker(bot(b), S, car_id=car.id, name=car.name)
            S.SIM.cars[car.name] = car
            cid += 1
            slot += 1


def run_day(teams, laps=3, quali_s=240.0, until=("results",), max_sim=3600.0):
    S.SIM.__init__()
    S.EVENTS.clear()
    start = dt.datetime(2026, 12, 1, 7, 30, tzinfo=SC.TZ).timestamp()
    clock = FakeClock(start)
    S.SIM.clock = clock
    S.SIM.rng.seed(7)
    tmp = tempfile.mkdtemp()
    d = Director(S, tmp, laps_total=laps, quali_s=quali_s, grid_s=10.0, results_s=30.0)
    S.SIM.director = d
    build_teams(teams)
    dt_ = 1.0 / S.PHYS_HZ
    seen = []
    sim_t = 0.0
    while sim_t < max_sim:
        d.update()
        if not seen or seen[-1] != d.phase:
            seen.append(d.phase)
        if d.phase in until and len(seen) > 2:
            break
        if d.idle():
            clock.t = max(clock.t + 0.05, d.next_event_at())
            continue
        S.SIM.step(dt_)
        clock.t += dt_
        sim_t += dt_
    return d, seen, tmp


def test_short_race_day_end_to_end():
    d, seen, tmp = run_day([("v2_template", "fast"), ("template", "slow"), ("v2_template", "mid")])
    assert seen[:6] == ["overnight", "break", "quali", "grid", "race", "results"], seen
    # qualifying: only #1 cars set times; grid in team blocks
    q = d.store.load_race("2026-12-01-0800", "quali")
    assert set(q["times"]) <= {"fast#1", "slow#1", "mid#1"} and len(q["times"]) >= 2
    owners = [g["owner"] for g in q["grid"]]
    assert [owners[i] for i in (0, 3, 6)] == [owners[i] for i in (1, 4, 7)] == [owners[i] for i in (2, 5, 8)]
    # results + points
    res = d.store.load_race("2026-12-01-0800", "results")
    rows = res["rows"]
    assert len(rows) == 9 and [r["pos"] for r in rows] == list(range(1, 10))
    from race.standings import POINTS
    assert sum(r["points"] for r in rows) == sum(POINTS[:9]) + (1 if any(r["fastest_lap"] for r in rows) else 0)
    assert rows[0]["laps"] == 3 and rows[0]["time"] is not None
    season = d.store.season("2026-12")
    assert sum(t["points"] for t in season["constructors"]) == sum(r["points"] for r in rows)
    # v2 cars (battery) beat the v1 team
    pos = {r["car"]: r["pos"] for r in rows}
    assert sum(pos["slow#%d" % i] for i in (1, 2, 3)) > sum(pos["fast#%d" % i] for i in (1, 2, 3))


def test_uploads_and_joins_locked_during_sessions():
    d, seen, _ = run_day([("template", "a")], until=("race",))
    assert d.phase == "race" and not d.uploads_open() and not d.can_join()
    added = S.SIM.add_team("newbie", bot("template"))
    assert added == [] and "newbie" in d.pending


def test_day_continues_to_the_next_race():
    d, seen, _ = run_day([("template", "a"), ("v2_template", "b")], laps=2, quali_s=120.0, until=("never",), max_sim=900)
    # race 1 -> results -> break (race 2 revealed) -> quali of race 2
    assert seen[:7] == ["overnight", "break", "quali", "grid", "race", "results", "break"], seen
    assert seen.count("results") >= 2 and d.store.load_race("2026-12-01-0930", "results")["rows"]
