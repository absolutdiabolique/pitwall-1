"""The live page's sound logic (static/js/sound/model.js), run in node: the gearbox shifts like an 8-speed F1 car
without hunting between gears, Doppler bends pitch the right way, the car on screen always gets an engine voice,
the music follows the session, and the start-light beeps match the lights panel."""
import json
import os
import shutil
import subprocess

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
NODE = shutil.which("node")

JS = r"""
import { gearbox, doppler, pickVoices, musicLevel, lightsLit, GEAR_TOP, RPM_MAX, RPM_IDLE } from "./model.mjs";
const out = {};
// accelerate 0 -> 95 m/s, then brake back down, carrying the held gear like the engine voice does
let g = 0, up = [], down = [], rpms = [];
for (let v = 0; v <= 95; v += 0.5) { const r = gearbox(v, g); if (r.gear !== g) up.push([v, g, r.gear]); g = r.gear; rpms.push(r.rpm); }
for (let v = 95; v >= 0; v -= 0.5) { const r = gearbox(v, g); if (r.gear !== g) down.push([v, g, r.gear]); g = r.gear; rpms.push(r.rpm); }
out.up = up; out.down = down; out.minRpm = Math.min(...rpms); out.maxRpm = Math.max(...rpms);
out.topGear = gearbox(90, 7); out.idle = gearbox(0, 0);
// wobbling around a shift point must not flap the gear every frame
g = 2; let flips = 0;
for (let i = 0; i < 40; i++) { const r = gearbox(42 + (i % 2 ? 0.4 : -0.4), g); if (r.gear !== g) flips++; g = r.gear; }
out.flips = flips;
out.dop = { closing: doppler(-60), still: doppler(0), leaving: doppler(60), wild: doppler(-1000) };
const cars = [
  { id: 1, x: 0, y: 0, thr: 1 }, { id: 2, x: 5, y: 0, thr: 1 }, { id: 3, x: 400, y: 0, thr: 1 },
  { id: 4, x: 3000, y: 0, thr: 1 }, { id: 5, x: 2, y: 2, st: "retired" }, { id: 6, x: 30, y: 0, thr: 0 },
];
out.pick = pickVoices(cars, 0, 0, 10, 4, 3);
out.pickNoSel = pickVoices(cars, 0, 0, 10, null, 6);
const now = 1000;
out.levels = {
  none: musicLevel(null, now),
  brk: musicLevel({ race: { phase: "break" } }, now),
  quali: musicLevel({ race: { phase: "quali" } }, now),
  grid: musicLevel({ race: { phase: "grid" } }, now),
  countdown: musicLevel({ race: { phase: "race", lights_out_at: now + 4 } }, now),
  race: musicLevel({ race: { phase: "race", lights_out_at: now - 60, lap: 10, laps_total: 50 } }, now),
  sc: musicLevel({ race: { phase: "race", lap: 10, laps_total: 50 }, sc: { on: true } }, now),
  last: musicLevel({ race: { phase: "race", lap: 48, laps_total: 50 } }, now),
  flag: musicLevel({ race: { phase: "race", lap: 50, laps_total: 50, flag: true } }, now),
  results: musicLevel({ race: { phase: "results" } }, now),
  v1: musicLevel({ phase: "race", cars: [] }, now),
};
out.lights = [6, 5.01, 5, 4.5, 3.2, 1.01, 0.5, 0, -1].map(lightsLit);
out.GEAR_TOP = GEAR_TOP; out.RPM_MAX = RPM_MAX; out.RPM_IDLE = RPM_IDLE;
console.log(JSON.stringify(out));
"""


@pytest.fixture(scope="module")
def res(tmp_path_factory):
    if NODE is None:
        pytest.skip("node is not installed")
    tmp = tmp_path_factory.mktemp("sound")
    shutil.copy(os.path.join(ROOT, "static", "js", "sound", "model.js"), tmp / "model.mjs")
    (tmp / "run.mjs").write_text(JS)
    r = subprocess.run([NODE, str(tmp / "run.mjs")], capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout)


def test_the_gearbox_runs_up_and_down_all_eight_gears(res):
    assert [g for _, _, g in res["up"]] == list(range(1, 8))
    assert [g for _, _, g in res["down"]] == list(range(6, -1, -1))
    assert res["topGear"]["gear"] == 7 and 10000 < res["topGear"]["rpm"] < res["RPM_MAX"]
    assert res["idle"] == {"gear": 0, "rpm": res["RPM_IDLE"]}
    assert res["RPM_IDLE"] <= res["minRpm"] and res["maxRpm"] <= res["RPM_MAX"]


def test_each_upshift_lands_in_the_power_band(res):
    tops = res["GEAR_TOP"]
    for v, g0, g1 in res["up"]:
        after = res["RPM_MAX"] * v / tops[g1]
        assert 7500 < after < 11000, (v, g0, g1, after)


def test_the_gearbox_does_not_hunt_around_a_shift_point(res):
    assert res["flips"] <= 1


def test_doppler_raises_an_approaching_car_and_lowers_a_leaving_one(res):
    d = res["dop"]
    assert d["closing"] > d["still"] == 1 > d["leaving"]
    assert d["wild"] <= 1.38   # clamped: a camera cut is never a sonic boom


def test_the_car_on_screen_always_gets_a_voice_then_the_loudest(res):
    assert res["pick"][0] == 4              # on screen, though 3 km away
    assert res["pick"][1:] == [1, 2]       # then the two nearest on the throttle
    assert 5 not in res["pickNoSel"]       # retired cars are silent
    assert 4 not in res["pickNoSel"]       # too far to hear


def test_the_music_follows_the_session(res):
    assert res["levels"] == {"none": 0, "brk": 0, "quali": 1, "grid": 2, "countdown": 2, "race": 3, "sc": 2,
                             "last": 4, "flag": 5, "results": 0, "v1": 3}


def test_start_light_beeps_match_the_lights_panel(res):
    assert res["lights"] == [0, 0, 1, 1, 2, 4, 5, 0, 0]
