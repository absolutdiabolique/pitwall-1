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


def run_day(teams, laps=3, quali_s=240.0, until=("results",), max_sim=3600.0, **director_kw):
    S.set_world()
    S.SIM.__init__()
    S.EVENTS.clear()
    S.EV_LOG.clear()          # every event (EVENTS only keeps the last 200)
    start = dt.datetime(2026, 12, 1, 7, 30, tzinfo=SC.TZ).timestamp()
    clock = FakeClock(start)
    S.SIM.clock = clock
    S.SIM.rng.seed(7)
    tmp = tempfile.mkdtemp()
    d = Director(S, tmp, laps_total=laps, quali_s=quali_s, grid_s=10.0, results_s=30.0, **director_kw)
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
    grid_ev = next(e["text"] for e in S.EVENTS if e["kind"] == "grid")   # the announcement shows the quali times
    pole = q["grid"][0]["car"].split("#")[0] + "#1"
    assert "P1 " in grid_ev and ("no time" not in grid_ev.split(",")[0] or pole not in q["times"]), grid_ev
    # results + points
    res = d.store.load_race("2026-12-01-0800", "results")
    rows = res["rows"]
    assert len(rows) == 9 and [r["pos"] for r in rows] == list(range(1, 10))
    from race.standings import POINTS
    want = sum(POINTS[i] for i, r in enumerate(rows) if i < 10 and r["classified"]) + any(r["fastest_lap"] for r in rows)
    assert sum(r["points"] for r in rows) == want and rows[0]["points"] >= 25
    assert rows[0]["laps"] == 3 and rows[0]["time"] is not None
    season = d.store.season("2026-12")
    assert sum(t["points"] for t in season["constructors"]) == sum(r["points"] for r in rows)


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


def run_race(teams, laps, **kw):
    return run_day(teams, laps=laps, quali_s=120.0, max_sim=4000, **kw)


def test_no_safety_car_in_v2():
    d, seen, _ = run_race([("stopper", "stop"), ("template", "a"), ("v2_template", "b")], laps=5, rain_chance=0.0)
    texts = [e["text"] for e in S.EV_LOG]
    assert not any(t.startswith("SAFETY CAR") for t in texts)          # a stopped car is just towed
    res = d.store.load_race("2026-12-01-0800", "results")
    assert res and max(r["laps"] for r in res["rows"]) == 5


def test_rain_race_v2_switches_to_inters_and_v1_crew_fits_them():
    d, seen, _ = run_race([("v2_template", "wet2"), ("template", "wet1")], laps=6,
                          weather_cells=[(60.0, 4000.0, 0.9)])
    texts = [e["text"] for e in S.EV_LOG]
    assert any(t.startswith("wet2") and ("tyres inter" in t or "tyres wet" in t) for t in texts), [t for t in texts if "pit" in t]
    legacy = [t for t in texts if t.startswith("wet1") and "pit stop" in t]
    assert all(("→ inter" in t or "→ wet" in t) for t in legacy), legacy     # v1 crew fits rain tyres itself
    res = d.store.load_race("2026-12-01-0800", "results")
    assert res["rows"] and res["rows"][0]["laps"] == 6


def test_restart_mid_race_resumes_or_abandons():
    d, seen, tmp = run_day([("template", "a"), ("v2_template", "b")], laps=6, quali_s=120.0, until=("race",))
    # run a little race, then "restart"
    dt_ = 1.0 / S.PHYS_HZ
    for _ in range(int(90 / dt_)):
        S.SIM.step(dt_)
        S.SIM.clock.t += dt_
        d.update()
    d.save()
    st = S.load_json(os.path.join(tmp, "director.json"), {})
    assert st["phase"] == "race" and st["race_elapsed"] > 60
    # quick restart: carries on
    d2 = Director(S, tmp, laps_total=6)
    S.SIM.director = d2
    S.SIM.clock.t += 120
    d2.restore(st)
    assert d2.phase == "race" and S.SIM.phase == "race"
    # long outage: abandoned (too little run -> void)
    d3 = Director(S, tmp, laps_total=6)
    S.SIM.clock.t += 3600
    d3.restore(st)
    assert d3.phase in ("break", "overnight")
    res = d3.store.load_race("2026-12-01-0800", "results")
    assert res.get("void") or res.get("abandoned")


def test_garage_cars_are_not_recreated_during_quali():
    d, seen, _ = run_day([("template", "g")], until=("quali",))
    from tests.sim.race_tools import bot
    added = S.SIM.add_team("g", bot("template"))      # what scan_bots does every half second
    assert added == [] and sorted(c.num for c in S.SIM.cars.values()) == [1]


def test_restart_after_the_flag_still_classifies():
    """Server restarts after the chequered flag, before every car is home: results come from the checkpoint."""
    d, seen, tmp = run_day([("template", "a"), ("v2_template", "b")], laps=3, quali_s=120.0, until=("race",))
    dt_ = 1.0 / S.PHYS_HZ
    for _ in range(int(600 / dt_)):
        S.SIM.step(dt_)
        S.SIM.clock.t += dt_
        d.update()
        if d.flag_t is not None:
            break
    assert d.flag_t is not None and d.phase == "race"
    d.save()
    st = S.load_json(os.path.join(tmp, "director.json"), {})
    with S.SIM.lock:
        S.SIM.cars.clear()                        # a fresh process: no cars yet
    d2 = Director(S, tmp, laps_total=3)
    S.SIM.director = d2
    S.SIM.clock.t += 60
    d2.restore(st)
    assert d2.phase in ("break", "overnight")
    res = d2.store.load_race("2026-12-01-0800", "results")
    assert res["rows"] and len(res["rows"]) == len(st["order"]) and res["rows"][0]["points"] >= 25
    assert res["rows"][0]["car"] in st["finish"]


def test_next_track_is_announced_on_time_even_mid_race():
    """reveal_at falls during the race before: the track is published then, and loaded on track at the break."""
    d, seen, tmp = run_day([("template", "a")], laps=3, quali_s=120.0, until=("race",))
    world = S.WORLD
    nxt = d.schedule.next_slot(S.SIM.clock())
    assert nxt and nxt["race_id"] != d.slot["race_id"]
    S.SIM.clock.t = nxt["reveal_at"] + 1
    d.update()
    assert d.announced == nxt["race_id"] and d.phase == "race" and S.WORLD is world      # still racing on the old track
    meta = d.store.load_race(nxt["race_id"], "meta")
    assert meta["name"] and meta["length_km"] > 3 and len(meta["outline"]) > 50
    assert d.store.load_race(nxt["race_id"], "track")["centerline"]
    assert d.snapshot()["next"]["name"] == meta["name"]
    ann = lambda: len([e for e in S.EV_LOG if "revealed" in str(e) and nxt["race_id"] in str(e)])
    d.update()
    assert ann() == 1                                                                         # announced once


def test_restart_mid_race_lets_the_racing_teams_back_and_empty_checkpoint_abandons():
    d, seen, tmp = run_day([("template", "a"), ("v2_template", "b")], laps=6, quali_s=120.0, until=("race",))
    dt_ = 1.0 / S.PHYS_HZ
    for _ in range(int(60 / dt_)):
        S.SIM.step(dt_)
        S.SIM.clock.t += dt_
        d.update()
    d.save()
    st = S.load_json(os.path.join(tmp, "director.json"), {})
    d2 = Director(S, tmp, laps_total=6)
    S.SIM.director = d2
    S.SIM.clock.t += 30
    d2.restore(st)
    assert d2.phase == "race" and d2.can_join("a") and d2.can_join("b") and not d2.can_join("newcomer")
    d3 = Director(S, tmp, laps_total=6)                       # a checkpoint saved with no cars: can't carry on
    S.SIM.director = d3
    d3.restore(dict(st, order=[]))
    assert d3.phase in ("break", "overnight")


def test_restart_during_quali_lets_the_teams_back_in():
    """A fresh process restarted mid-qualifying: teams load in a short break, then qualifying runs with them."""
    d, seen, tmp = run_day([("template", "a"), ("v2_template", "b")], quali_s=120.0, until=("quali",))
    d.save()
    st = S.load_json(os.path.join(tmp, "director.json"), {})
    paths = {c.owner: c.path for c in list(S.SIM.cars.values()) + list(d.garage.values())}
    with S.SIM.lock:
        S.SIM.cars.clear()                        # a fresh process: no cars yet
    d2 = Director(S, tmp, laps_total=6, quali_s=120.0)
    S.SIM.director = d2
    S.SIM.clock.t += 30
    d2.restore(st)
    os.makedirs(os.path.dirname(S.SLOTS_FILE), exist_ok=True)
    for owner, path in paths.items():             # what scan_bots does right after start-up
        S.SIM.add_team(owner, path)
    assert {c.owner for c in S.SIM.cars.values()} == set(paths) and not d2.pending
    S.SIM.clock.t += 16
    d2.update()
    assert d2.phase == "quali" and {c.owner for c in S.SIM.cars.values()} == set(paths)


def test_race_gaps_work_from_the_first_lap_after_qualifying():
    """Qualifying laps must not leave stale timing behind: intervals (and DRS / gap sensors) work from lap 1."""
    d, seen, _ = run_day([("v2_template", "a"), ("template", "b"), ("v2_template", "c")], laps=4, quali_s=240.0, until=("race",))
    dt_ = 1.0 / S.PHYS_HZ
    for _ in range(int(75 / dt_)):
        S.SIM.step(dt_)
        S.SIM.clock.t += dt_
        d.update()
    snap = S.SIM.snapshot()
    ranked = sorted((c for c in snap["cars"] if c["st"] == "track" and c["pos"]), key=lambda c: c["pos"])
    gaps = [c["int"] for c in ranked[1:]]
    assert sum(g is not None for g in gaps) >= len(gaps) - 1, gaps
    assert all(g is None or 0 <= g < 60 for g in gaps), gaps


def test_race_control_can_start_qualifying_early():
    """POST /api/admin/quali in a break: the next slot's qualifying starts a minute later, not at its scheduled time,
    and the race weekend carries on from there as usual."""
    S.set_world()
    S.SIM.__init__()
    S.EVENTS.clear()
    S.EV_LOG.clear()
    start = dt.datetime(2026, 12, 1, 7, 0, tzinfo=SC.TZ).timestamp()
    clock = FakeClock(start)
    S.SIM.clock = clock
    S.SIM.rng.seed(7)
    d = Director(S, tempfile.mkdtemp(), laps_total=2, quali_s=60.0, grid_s=10.0, results_s=30.0)
    S.SIM.director = d
    build_teams([("template", "a"), ("v2_template", "b")])
    d.update()
    assert d.phase in ("overnight", "break")
    sched = next(s for s in SC.day(dt.date(2026, 12, 1)) if s["race_id"] == "2026-12-01-0800")
    d.quali_now = True
    d.update()
    assert d.phase == "break" and d.revealed == "2026-12-01-0800" and d.slot["quali_at"] == start + 60
    seen, dt_ = [d.phase], 1.0 / S.PHYS_HZ
    while clock.t < start + 1800 and "results" not in seen:
        d.update()
        if seen[-1] != d.phase:
            seen.append(d.phase)
        if d.idle():
            clock.t = max(clock.t + 0.05, d.next_event_at())
            continue
        S.SIM.step(dt_)
        clock.t += dt_
    assert seen[:5] == ["break", "quali", "grid", "race", "results"], seen
    assert clock.t < sched["quali_at"]          # all done before its scheduled qualifying would even have started
    assert d.store.load_race("2026-12-01-0800", "results")["rows"]


def test_restart_mid_race_keeps_the_next_quali_estimate():
    """A quick restart mid-race: the back-to-back schedule still puts the next qualifying after this race, not
    a few minutes from now (t_phase came back as 0, so the race looked long over)."""
    from race import schedule as SC
    d, seen, tmp = run_day([("template", "a")], laps=50, quali_s=120.0, until=("race",))
    dt_ = 1.0 / S.PHYS_HZ
    for _ in range(int(60 / dt_)):
        S.SIM.step(dt_)
        S.SIM.clock.t += dt_
        d.update()
    d.save()
    st = S.load_json(os.path.join(tmp, "director.json"), {})
    d2 = Director(S, tmp, laps_total=50)
    d2.schedule = SC.BackToBack(SC, d2)
    S.SIM.director = d2
    S.SIM.clock.t += 20
    d2.restore(st)
    now = S.SIM.clock()
    assert d2.phase == "race"
    assert abs(d2.t_phase - st["t_phase"]) < 1e-6
    nxt = d2.schedule.next_slot(now)
    assert nxt["quali_at"] > now + SC.BackToBack.RACE_EST_S - 300, (nxt["quali_at"] - now)


def test_kick_in_qualifying_takes_the_garage_cars_too():
    """Removing a player mid-qualifying: their #2 car waiting in the garage goes too (it used to come back at the grid)."""
    d, seen, tmp = run_day([("template", "a"), ("template", "b")], laps=3, quali_s=120.0, until=("quali",))
    owner = next(iter(S.SIM.cars.values())).owner
    S.ACCOUNTS[owner] = {}
    old = (S.ACCOUNTS_FILE, S.SESSIONS_FILE, S.SLOTS_FILE)
    S.ACCOUNTS_FILE, S.SESSIONS_FILE, S.SLOTS_FILE = (os.path.join(tmp, f) for f in ("a.json", "s.json", "sl.json"))
    try:
        S.kick_player(owner)
    finally:
        S.ACCOUNTS_FILE, S.SESSIONS_FILE, S.SLOTS_FILE = old
    assert not [c for c in list(S.SIM.cars.values()) + list(d.garage.values()) if c.owner == owner]
