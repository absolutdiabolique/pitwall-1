"""PITWALL Rally: stages, the car, the director, controls and the bot process."""
import json
import math
import os
import subprocess
import sys

import pytest

from rally import controls
from rally.bots import Drivers
from rally.car import RP, RallyCar, validate_setup
from rally.sim import RallySim
from rally.stage import Stage, THEMES

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
TEMPLATE = os.path.join(ROOT, "examples", "rally_template.py")


def test_stage_is_deterministic_and_complete():
    a, b = Stage(1234, length=1800), Stage(1234, length=1800)
    assert a.public()["centerline"] == b.public()["centerline"]
    assert a.public()["trees"] == b.public()["trees"]
    p = a.public()
    n = p["n"]
    for k in ("z", "heading", "curvature", "half_width", "surface", "bank", "grade", "tree_gap_left", "tree_gap_right"):
        assert len(p[k]) == n, k
    assert p["loop"] and p["start_s"] == 0 and p["finish_s"] == p["length"] == p["lap_length"] == n * p["ds"]
    assert 0 < p["splits"][0] < p["splits"][1] < p["length"]
    assert abs(p["length"] - 1800) < 120
    assert p["pacenotes"] and all("text" in nt for nt in p["pacenotes"])
    json.dumps(a.viewer())


@pytest.mark.parametrize("theme", sorted(THEMES))
def test_every_theme_builds(theme):
    st = Stage(7, theme=theme, length=1200)
    assert st.theme == theme
    assert min(st.HW) > 2.0
    road = {st.public()["surface"][i] for i in range(st.n)}
    assert road <= {"tarmac", "gravel", "dirt", "snow", "mud"}


def test_loop_closes_smoothly():
    for seed in range(1, 9):
        st = Stage(seed * 977, length=1700)
        n = st.n
        # neighbours across the line are DS apart, like everywhere else, and nothing jumps there
        assert abs(math.hypot(st.X[0] - st.X[-1], st.Y[0] - st.Y[-1]) - 2.0) < 0.05
        assert abs(st.Z[0] - st.Z[-1]) < 0.05 and abs(st.HW[0] - st.HW[-1]) < 0.05
        assert max(abs(k) for k in st.K) < 1 / 9.0
        # projecting across the line wraps s
        x, y, _ = st.pose_at(-3.0)
        i, u, s, lat = st.project(x, y)
        assert abs(s - (st.length - 3.0)) < 0.2 and abs(lat) < 0.05
        # the grid is level
        assert max(st.Z[i % n] for i in range(-40, 15)) - min(st.Z[i % n] for i in range(-40, 15)) < 0.3


def test_car_settles_on_its_springs_and_stays_put():
    st = Stage(99, theme="mountain", length=1200)
    c = RallyCar(1, "t", 1)
    c.place(st, st.start_s)
    for _ in range(240 * 3):
        c.brake = 1.0
        c.step(1 / 240, st)
    assert c.speed < 0.2
    assert all(w["contact"] for w in c.wheel)
    assert 0.3 < c.pz - c.z_ground < 0.8
    assert c.damage == 0.0


def test_car_accelerates_and_flies_off_a_drop():
    st = Stage(99, theme="mountain", length=1200)
    c = RallyCar(1, "t", 1)
    c.place(st, st.start_s, 0.0, 30.0)
    c.pz += 1.5                 # dropped from 1.5 m at 30 m/s
    flew = False
    for _ in range(240 * 2):
        c.step(1 / 240, st)
        flew = flew or c.airborne
    assert flew and not c.airborne
    assert c.max_air > 0.3


def test_setup_validation():
    ok, err = validate_setup({"springs": 3, "tyre": "snow"})
    assert err is None and ok["springs"] == 3 and ok["tyre"] == "snow"
    assert validate_setup({"springs": 11})[0] is None
    assert validate_setup({"tyre": "soft"})[0] is None


def test_controls_are_strict():
    v, w = controls.parse({"throttle": 2, "steer": "left", "handbrake": True, "gear": 3, "drs": 1, "warp": 1})
    assert v["throttle"] == 1.0 and "steer" not in v and v["handbrake"] == 1.0 and v["gear"] == 3
    assert any("steer" in x for x in w) and any("warp" in x for x in w)
    assert not any("drs" in x for x in w)


def run_event(scripts, stages=1, length=1100, seed=5, laps=2):
    sim = RallySim(None, demo=True, seed=seed, field=0, save=False)
    sim.rules.update(stages_per_event=stages, laps=laps, countdown_s=1.0, service_s=0.1, tyre_zone_s=0.1,
                     stage_results_s=0.1)
    drv = Drivers()
    sim.drivers = drv
    for k, path in enumerate(scripts):
        sim.add_team("t%d" % k)
        drv.set_team(sim, "t%d" % k, path, house=True)
    sim.new_event()
    for sp in sim.event["stages"]:
        sp["length"], sp["theme"] = length, "mountain"
    sim.begin_service()
    for _ in range(20 * 600):
        sim.tick()
        if sim.phase == "event_results":
            break
    return sim, drv


def test_template_races_laps_and_scores():
    sim, drv = run_event([TEMPLATE, TEMPLATE, TEMPLATE])
    assert sim.phase == "event_results"
    res = sim.final
    assert len(res) == 3
    finished = [e for e in sim.entries.values() if e.results and e.results[0]["status"] == "finished"]
    assert finished, [e.results for e in sim.entries.values()]
    win = min(finished, key=lambda e: e.t_finish)
    assert win.laps == 2 and len(win.lap_times) == 2 and win.down == 0
    assert res[0]["points"] >= 25
    assert sim.championship()["drivers"]
    kinds = {ev["kind"] for ev in sim.events}
    assert "flag" in kinds and "start" in kinds


def test_grid_lights_and_gaps():
    sim = RallySim(None, demo=True, seed=8, field=0, save=False)
    sim.rules.update(countdown_s=6.0, service_s=0.1, tyre_zone_s=0.1, laps=3)
    drv = Drivers()
    sim.drivers = drv
    for k in range(4):
        sim.add_team("g%d" % k)
        drv.set_team(sim, "g%d" % k, TEMPLATE, house=True)
    sim.new_event()
    for sp in sim.event["stages"]:
        sp["length"], sp["theme"] = 1100, "mountain"
    sim.begin_service()
    lit = set()
    while sim.phase != "stage":
        sim.tick()
    es = sorted(sim.entries.values(), key=lambda e: e.start_order)
    assert all(e.status == "staged" and e.progress < 0 for e in es)       # everyone behind the line, together
    assert len({round(e.start_at, 3) for e in es}) == 1
    assert es[0].progress > es[-1].progress                               # pole at the front
    for _ in range(20 * 8):
        sim.tick()
        lit.add(sim.lights())
    assert {1, 5, 0} <= lit
    for _ in range(20 * 60):
        sim.tick()
    run = [e for e in sim.entries.values() if e.status == "running"]
    assert len(run) >= 2
    order = sorted(run, key=lambda e: e.pos)
    assert all(a.progress >= b.progress for a, b in zip(order, order[1:]))
    assert order[0].gap_leader == 0.0 and order[1].gap_leader is not None and order[1].gap_leader > 0


def test_bot_state_has_every_v2_field(tmp_path):
    from rally.botview import build_state_v2
    sim = RallySim(None, demo=True, seed=3, field=0, save=False)
    sim.rules.update(countdown_s=1.0, service_s=0.1, tyre_zone_s=0.1)
    drv = Drivers()
    sim.drivers = drv
    sim.add_team("t0")
    drv.set_team(sim, "t0", TEMPLATE, house=True)
    sim.new_event()
    w = None
    for _ in range(200):
        w = sim.tick() or w
    sp = drv.hosts["t0"].spaces
    st = build_state_v2(sp.view, w, w["cars"][0]["id"], {}, {})
    me = st["me"]
    v2 = ("id name owner car_number x y heading vx vy speed yaw_rate s lateral_offset laps dist status in_pit ghost sliding tyre "
          "tyre_wear damage drs hitbox v_long v_lat accel_long accel_lat throttle brake steer slip_angle_deg surface on_track "
          "track_heading heading_error lap_progress lap_time last_lap best_lap grip_now tyre_grip_factor next_tyre pit_stops "
          "collisions pit_requested distance_to_pit_entry position slot race_gap leader_gap battery ers setup mass penalty_s").split()
    missing = [k for k in v2 if k not in me]
    assert not missing, missing
    for k in ("z", "vz", "pitch", "roll", "airborne", "wheels", "gear", "rpm", "stage_time", "course", "orientation"):
        assert k in me, k
    assert len(me["wheels"]) == 4 and len(st["ahead"]) == 41
    assert len(list(st["lidar"])) == 36
    for k in ("session", "stage", "rules", "pacenotes", "cars", "mem", "team", "weather", "pit_lane"):
        assert k in st, k


def test_runner_process_protocol():
    sim = RallySim(None, demo=True, seed=1, field=0, save=False)
    sim.add_team("p")
    sim.event = {"id": "x", "name": "x", "stages": [{"seed": 11, "theme": "forest", "length": 800}]}
    sim.stage = sim.load_stage(0)
    sim.begin_stage()
    from rally.bots import params, tyre_table
    p = subprocess.Popen([sys.executable, "-u", os.path.join(ROOT, "rally", "runner.py"), TEMPLATE], cwd=ROOT,
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        init = {"type": "init", "track": sim.stage.public(), "params": params(), "tyres": tyre_table(),
                "cars": [{"car_id": 1, "name": "p#1"}], "mem": {}, "team": {},
                "setup_ctx": sim.setup_ctx()}
        p.stdin.write(json.dumps(init) + "\n")
        p.stdin.flush()
        ready = json.loads(p.stdout.readline())
        assert ready["type"] == "ready" and ready["api"] == 2
        setup = json.loads(p.stdout.readline())
        assert setup["type"] == "setup" and "1" in setup["cars"]
        for _ in range(int(sim.rules["countdown_s"] * 20) + 10):
            sim.tick()
        w = sim.world()
        p.stdin.write(json.dumps(w) + "\n")
        p.stdin.flush()
        r = json.loads(p.stdout.readline())
        assert "controls" in r["r"]["1"], r
    finally:
        p.kill()


def test_telemetry_replay_file(tmp_path):
    from rally import telemetry
    from rally.sim import CTRL_HZ
    sim = RallySim(None, demo=True, seed=5, field=0, save=False)
    sim.rules.update(stages_per_event=1, laps=1, countdown_s=2.0, service_s=0.1, tyre_zone_s=0.1, stage_results_s=0.1)
    sim.recorder = telemetry.Recorder(str(tmp_path), hz=10, ctrl_hz=CTRL_HZ)
    drv = Drivers()
    sim.drivers = drv
    for k in range(2):
        sim.add_team("r%d" % k)
        drv.set_team(sim, "r%d" % k, TEMPLATE, house=True)
    sim.new_event()
    for sp in sim.event["stages"]:
        sp["length"], sp["theme"] = 1000, "forest"
    sim.begin_service()
    while sim.phase in ("service", "tyre_zone", "stage"):
        sim.tick()
    files = telemetry.listing(str(tmp_path))
    assert len(files) == 1 and files[0]["bytes"] > 1000
    head, frames, events, foot = telemetry.read(os.path.join(str(tmp_path), files[0]["name"]))
    assert head["format"] == telemetry.FORMAT and head["hz"] == 10 and len(head["cars"]) == 2
    assert head["viewer"]["loop"] and head["fields"][:4] == ["id", "x", "y", "z"]
    assert len(frames) > 100 and abs((frames[1][0] - frames[0][0]) - 0.1) < 1e-6
    row = next(iter(frames[-50][1].values()))
    assert set(head["fields"]) == set(row) and math.isfinite(row["x"])
    kinds = {e["event_kind"] for e in events}
    assert {"stage", "start"} <= kinds
    assert foot is not None and foot["frames"] == len(frames) and foot["results"]
