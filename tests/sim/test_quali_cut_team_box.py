"""Only the top RACE_TEAMS teams in qualifying race (the rest sit out, their bots stopped), and each team has
one pit box: a car whose teammate is in it waits short of it, then gets its stop once the box is free."""
import tempfile

import server as S
from race import director as D
from tests.sim.race_tools import bot
from race.director import Director


class FakeHost:
    def __init__(self, owner):
        self.owner, self.workers, self.alive, self.dirty, self.kills = owner, {1: object()}, True, False, 0

    def kill(self):
        self.alive, self.kills = False, self.kills + 1


class W:
    def __init__(self, api):
        self.api = api


def fresh(api=1):
    S.set_world()
    S.SIM.__init__()
    S.EVENTS.clear()
    S.SIM.cars = {}
    return api


def team_cars(n_teams, api=1):
    cid = 1
    for t in range(n_teams):
        for num in (1, 2):
            c = S.Car(cid, "t%02d" % t, num, bot("template"), t, "#fff")   # one box per team: both cars use slot t
            c.worker = W(api)
            S.SIM.cars[c.name] = c
            cid += 1


def test_only_the_top_teams_race_and_the_rest_sit_out():
    fresh()
    team_cars(13)
    d = Director(S, tempfile.mkdtemp(), laps_total=3, grid_s=10.0)
    S.SIM.director = d
    d.slot = {"race_id": "2026-12-01-0800", "type": "sprint"}
    d.quali = {"t%02d#1" % t: 80.0 + t for t in range(13)}       # t00 fastest ... t12 slowest
    d.quali.pop("t03#1")                                            # no time: starts at the back of the racers
    hosts = {o: FakeHost(o) for o in ("t03", "t05", "t11")}
    for o, h in hosts.items():
        S.HOSTS[(o, "/x.py")] = h
    try:
        d.form_grid()
    finally:
        for o in hosts:
            S.HOSTS.pop((o, "/x.py"), None)
    racing = {c.owner for c in S.SIM.cars.values()}
    assert len(S.SIM.cars) == 2 * D.RACE_TEAMS == 22
    assert racing == {"t%02d" % t for t in range(12) if t != 3}               # t03 (no time) and t12 are out
    assert set(d.garage) == {"t03#1", "t03#2", "t12#1", "t12#2"}
    q = d.store.load_race("2026-12-01-0800", "quali")
    assert q["dnq"] == ["t12", "t03"] and len(q["grid"]) == 22
    assert not hosts["t03"].alive and hosts["t03"].kills == 1                 # nothing to drive: bot stopped
    assert hosts["t05"].alive and hosts["t11"].alive
    assert any("did not qualify" in e["text"] for e in S.EVENTS)


def run_stop(api, release="auto"):
    fresh()
    team_cars(1, api)
    S.SIM.rules, S.SIM.phase = "race", "race"
    S.SIM.start_at = 0.0
    a, b = S.SIM.cars["t00#1"], S.SIM.cars["t00#2"]
    bu = S.track.box_u(0)
    a.status, a.pit_u, a.pit_v, a.box_timer, a.service_left = "boxed", bu, 0.0, 15.0, 15.0   # being serviced
    a.release = release
    b.status, b.pit_u, b.pit_v = "pit_in", bu - 80.0, 15.0
    b.throttle, b.brake = 0.3, 0.0
    dt = 1.0 / S.PHYS_HZ
    waited = False
    for i in range(int(60 / dt)):
        if api == 2:       # a simple v2 driver: creep to the box mark
            err = b.pit_u - bu if b.status == "pit_in" else 0.0
            b.throttle, b.brake = (0.4, 0.0) if err < -3 else (0.0, 1.0)
            if b.status == "boxed":
                b.release = "auto"
        for c in (a, b):
            if c.status in ("pit_in", "boxed", "pit_out"):
                c.step_pit(dt)
        if a.status == "boxed" and b.status == "pit_in" and b.pit_v < 0.1 and b.pit_u > bu - 40:
            waited = True
            assert b.pit_u <= bu - S.BOX_QUEUE_M + 0.5, b.pit_u      # held short of the occupied box
        if b.status == "boxed":
            break
    return a, b, waited


def test_v1_teammate_waits_for_the_box():
    a, b, waited = run_stop(1)
    assert waited and a.status in ("pit_out", "track") and b.status == "boxed" and b.pit_stops == 1
    assert any("waits" in e["text"] for e in S.EVENTS)


def test_v2_teammate_waits_for_the_box():
    a, b, waited = run_stop(2)
    assert waited and a.status in ("pit_out", "track") and b.status == "boxed" and b.pit_stops == 1


def test_signup_cap_is_one_box_per_team():
    assert S.track.max_boxes == 42


def test_a_car_that_never_leaves_the_box_cannot_block_its_teammate():
    """A bot that holds release off (or dies in the box) is sent out by the crew once its service is done: the
    teammate queued for the shared box gets its stop, and the lane behind it moves again."""
    a, b, waited = run_stop(2, release=False)
    assert waited and a.status in ("pit_out", "track") and b.status == "boxed" and b.pit_stops == 1
    assert any("crew sends it out" in e["text"] for e in S.EVENTS)
