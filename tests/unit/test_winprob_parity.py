"""The browser's model (static/js/winprob.js) must give the same odds as the server's (markets/winprob.py):
the price you see is the price you trade at. Runs the JS in node on random snapshots and compares."""
import json
import os
import random
import shutil
import subprocess

import pytest

from markets import winprob as W

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
MODEL = os.path.join(ROOT, "static", "models", "winprob.json")
NODE = shutil.which("node")


def _rand_model(d, hidden, rng):
    sizes = [d] + hidden + [1]
    return {"mu": [rng.uniform(-1, 1) for _ in range(d)], "sd": [rng.uniform(0.2, 2) for _ in range(d)],
            "layers": [[[[rng.gauss(0, 0.5) for _ in range(sizes[i])] for _ in range(sizes[i + 1])],
                        [rng.gauss(0, 0.1) for _ in range(sizes[i + 1])]] for i in range(len(sizes) - 1)]}


def _rand_snap(rng, n, phase):
    teams = ["t%d" % i for i in range((n + 2) // 3)]
    cars = []
    for i in range(n):
        tm, num = teams[i // 3], i % 3 + 1
        cars.append({"name": "%s#%d" % (tm, num), "owner": tm, "num": num, "laps": rng.randint(0, 40),
                     "s": round(rng.uniform(-50, 5000), 1), "st": rng.choice(["track"] * 6 + ["pit_in", "boxed", "pit_out", "retired"]),
                     "tyre": rng.choice(W.TYRES + ("mystery",)), "wear": round(rng.random(), 4), "dmg": round(rng.random() * 0.3, 3),
                     "last": rng.choice([None, round(rng.uniform(55, 70), 3)]), "best": rng.choice([None, round(rng.uniform(54, 60), 3)]),
                     "stops": rng.randint(0, 4), "pitreq": rng.random() < 0.1, "bat": rng.choice([None, round(rng.random(), 3)]),
                     "pen": rng.choice([0.0, 5.0, 10.0]), "age": rng.randint(0, 30)})
    quali = {c["name"]: round(rng.uniform(50, 60), 3) for c in cars if c["num"] == 1 and rng.random() < 0.7}
    now = 1.8e9 + rng.uniform(0, 1000)
    return {"cars": cars, "quali": quali, "now": now,
            "weather": rng.choice([None, {"rain": 0.3, "wetness": 0.2}]),
            "ratings": {t: round(rng.random(), 4) for t in teams if rng.random() < 0.8},
            "race": {"laps_total": 50, "type": rng.choice(W.TYPES + ("weird",)),
                     "quali_ends_at": now + rng.uniform(-100, 900) if phase == "quali" else None}}


@pytest.mark.skipif(NODE is None, reason="node is not installed")
def test_js_and_python_give_the_same_odds(tmp_path):
    rng = random.Random(5)
    shipped = json.load(open(MODEL)) if os.path.exists(MODEL) else None
    models = [{"race": _rand_model(len(W.RACE_FEATURES), [6, 4], rng), "pole": _rand_model(len(W.POLE_FEATURES), [5], rng)}]
    if shipped:
        models.append(shipped)
    cases = []
    for mi, models_ in enumerate(models):
        for k in range(25):
            n = rng.choice([3, 8, 22, 24])
            snap = _rand_snap(rng, n, "quali" if k % 3 == 0 else "race")
            L = round(rng.uniform(3000, 6000), 2)
            if k % 4 == 0:
                entries = [{"name": c["name"], "owner": c["owner"], "api": rng.choice([1, 2])} for c in snap["cars"]]
                snap = W.pre_race_snap(entries, snap, L)
                cases.append({"m": mi, "kind": "race", "pre": entries, "snap": dict(snap, cars=[]), "L": L,
                              "want": W.predict(models_, "race", snap, L)})
                continue
            for kind in ("race", "pole"):
                cases.append({"m": mi, "kind": kind, "snap": snap, "L": L, "want": W.predict(models_, kind, snap, L)})
            ents = [{"name": c["name"], "owner": c["owner"], "api": rng.choice([1, 2])} for c in snap["cars"]
                    if k % 2 or c["num"] == 1]
            for kind in ("race", "pole"):
                for phase in ("break", "quali", "grid", "race"):
                    cases.append({"m": mi, "market": [kind, phase, ents, snap["ratings"]], "snap": snap, "L": L,
                                  "want": W.market_probs(models_, kind, phase, snap, ents, snap["ratings"], L)})
    (tmp_path / "cases.json").write_text(json.dumps({"models": models, "cases": cases}))
    js = """
import { readFileSync } from "fs";
import { predict, preRaceSnap, marketProbs } from "./winprob.mjs";
const d = JSON.parse(readFileSync(process.argv[2], "utf8"));
const out = d.cases.map((c) => {
  if (c.market) { const [kind, phase, ents, rat] = c.market; return marketProbs(d.models[c.m], kind, phase, c.snap, ents, rat, c.L); }
  const snap = c.pre ? preRaceSnap(c.pre, c.snap, c.L) : c.snap;
  return predict(d.models[c.m], c.kind, snap, c.L);
});
console.log(JSON.stringify(out));
"""
    shutil.copy(os.path.join(ROOT, "static", "js", "winprob.js"), tmp_path / "winprob.mjs")   # node: an ES module
    (tmp_path / "run.mjs").write_text(js)
    res = subprocess.run([NODE, str(tmp_path / "run.mjs"), str(tmp_path / "cases.json")], capture_output=True, text=True, timeout=60)
    assert res.returncode == 0, res.stderr
    got = json.loads(res.stdout)
    assert len(got) == len(cases)
    for c, g in zip(cases, got):
        assert set(g) == set(c["want"]), (c["kind"], sorted(g), sorted(c["want"]))
        for car, p in c["want"].items():
            assert g[car] == pytest.approx(p, abs=1e-9), (c["kind"], car)
