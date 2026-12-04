"""Race replays -> training rows for the win-probability models (markets/winprob.py).

Each recorded race (DATA_DIR/races/<race_id>/: meta.json, track.json, quali.json, results.json, replay/) is
replayed frame by frame; every `every` seconds the frame is turned into the same snapshot-shaped dict the live
server and the browser build, then into feature rows with markets.winprob, so training sees exactly what
the markets will see:
  * race model:  every race frame until the chequered flag, plus "pre-race" samples during qualifying and on
                 the grid (pre_race_snap: the field lined up in quali order), labelled with the race winner;
  * pole model:  every qualifying frame (each team's #1 car), labelled with the pole sitter.

    python3 ml/extract.py ~/Desktop/pitwall-backups/races-20261203/races ml/data.npz
"""
import gzip
import json
import os
import re
import sys

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from markets import winprob as W  # noqa: E402

QUALI_RE = re.compile(r"^QUALI (\S+): (\d+):(\d+\.\d+)")


def _json(path, default=None):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def events(rdir):
    out = []
    try:
        with open(os.path.join(rdir, "replay", "events.jsonl")) as f:
            for line in f:
                try:
                    out.append(json.loads(line))
                except ValueError:
                    pass
    except OSError:
        pass
    return out


def frames(rdir):
    """-> (head cars {id: {...}}, fields, frame) for every recorded frame, in order."""
    rp = os.path.join(rdir, "replay")
    chunks = sorted((int(f.split(".")[0]), f) for f in os.listdir(rp) if f.endswith(".jsonl.gz"))
    for _, f in chunks:
        try:
            with gzip.open(os.path.join(rp, f), "rt") as fh:
                head = None
                for line in fh:
                    d = json.loads(line)
                    if head is None:
                        head = d
                        idx = {k: i for i, k in enumerate(d["fields"])}
                        cars = {int(k): v for k, v in d["cars"].items()}
                        continue
                    yield cars, idx, d
        except (OSError, EOFError, ValueError):
            continue                                     # a truncated last chunk: keep what was read


def race_samples(rdir, ratings, every=10.0):
    """-> {"race": [(names, rows, label, info)], "pole": [...]} for one recorded race."""
    meta = _json(os.path.join(rdir, "meta.json"), {})
    track = _json(os.path.join(rdir, "track.json"), {})
    res = _json(os.path.join(rdir, "results.json"), {}) or {}
    qj = _json(os.path.join(rdir, "quali.json"), {}) or {}
    L = float(track.get("length") or (meta.get("length_km") or 5.0) * 1000)
    rows = res.get("rows") or []
    winner = None if res.get("abandoned") else next((r["car"] for r in rows if r.get("pos") == 1), None)
    grid = qj.get("grid") or []
    pole = (grid[0]["owner"] + "#1") if grid else None
    entries = [{"name": r["car"], "owner": r["owner"], "api": r.get("api")} for r in rows]
    race_info = {"laps_total": int(meta.get("laps") or res.get("laps") or 50), "type": meta.get("type") or res.get("type")}

    ev = events(rdir)
    q_start = next((e["w"] for e in ev if e.get("kind") == "quali" and e["text"].startswith("QUALIFYING")), None)
    flag_w = next((e["w"] for e in ev if e.get("kind") == "flag"), None)
    qtimes = []                                          # (wall time, car, lap time): valid quali improvements
    for e in ev:
        m = QUALI_RE.match(e.get("text", "")) if e.get("kind") == "quali" else None
        if m:
            qtimes.append((e["w"], m.group(1), int(m.group(2)) * 60 + float(m.group(3))))
    final_q = {k: float(v) for k, v in (qj.get("times") or {}).items() if v}

    out = {"race": [], "pole": []}
    last = {}
    laps0, stops0 = {}, {}
    phase_prev = None
    for cars, idx, fr in frames(rdir):
        ph, w = fr.get("ph"), fr.get("w")
        if ph != phase_prev:
            laps0, stops0 = {}, {}
            phase_prev = ph
        snapcars = []
        for row in fr["c"]:
            info = cars.get(int(row[idx["id"]]))
            if not info:
                continue
            nm = info["name"]
            laps, stops = int(row[idx["laps"]] or 0), int(row[idx["stops"]] or 0)
            if nm not in stops0 or stops != stops0[nm]:
                stops0[nm], laps0[nm] = stops, (laps if nm in stops0 else 0)
            snapcars.append({"name": nm, "owner": info["owner"], "num": info.get("num", 1),
                             "laps": laps, "s": row[idx["s"]], "st": row[idx["st"]], "tyre": row[idx["tyre"]],
                             "wear": row[idx["wear"]], "dmg": row[idx["dmg"]], "last": row[idx["last"]],
                             "best": row[idx["best"]], "stops": stops, "pitreq": row[idx["pitreq"]],
                             "bat": row[idx["bat"]], "pen": row[idx["pen"]], "age": laps - laps0[nm]})
        if ph not in ("quali", "grid", "race") or w is None:
            continue
        if w - last.get(ph, -1e9) < every:
            continue
        last[ph] = w
        wx = fr.get("wx")                                # recorded since Dec 2026 (older replays: dry)
        snap = {"cars": snapcars, "weather": {"rain": wx[0], "wetness": wx[1]} if wx else None, "now": w, "ratings": ratings,
                "race": dict(race_info, quali_ends_at=(q_start + 900.0) if q_start else None)}
        if ph == "quali":
            snap["quali"] = {}
            for tw, car, t in qtimes:
                if tw <= w and t < snap["quali"].get(car, 1e9):
                    snap["quali"][car] = t
            if pole:
                names, X = W.pole_features(snap)
                if pole in names:
                    out["pole"].append((names, X, pole, {"ph": "quali", "left": snap["race"]["quali_ends_at"] - w if q_start else 0}))
            if winner and entries:
                pre = W.pre_race_snap(entries, snap, L)
                names, X = W.race_features(pre, L)
                out["race"].append((names, X, winner, {"ph": "quali", "left": 1.0}))
        elif ph == "grid":
            if winner and entries:
                pre = W.pre_race_snap(entries, dict(snap, quali=final_q), L)
                names, X = W.race_features(pre, L)
                out["race"].append((names, X, winner, {"ph": "grid", "left": 1.0}))
        elif ph == "race" and winner:
            if flag_w is not None and w >= flag_w:
                continue
            snap["quali"] = final_q
            names, X = W.race_features(snap, L)
            if winner in names:
                left = X[0][W.RACE_FEATURES.index("laps_left_frac")]
                out["race"].append((names, X, winner, {"ph": "race", "left": left}))
    return out


def pack(samples):
    """[(names, rows, label, info)] -> X (N x d), group offsets, label index per group, info."""
    X, off, lab, info = [], [0], [], []
    for names, rows, label, inf in samples:
        X.extend(rows)
        lab.append(off[-1] + names.index(label))
        off.append(off[-1] + len(rows))
        info.append(inf)
    return np.asarray(X, dtype=np.float64), np.asarray(off), np.asarray(lab), info


def main(root, out_path, every=10.0):
    races = sorted(d for d in os.listdir(root) if os.path.isdir(os.path.join(root, d)))
    allres = {r: _json(os.path.join(root, r, "results.json")) for r in races}
    jobs = [(os.path.join(root, r), W.team_form([allres[p] for p in races[:i]]), every)   # form going in (no peeking)
            for i, r in enumerate(races)]
    from multiprocessing import Pool
    with Pool(min(8, os.cpu_count() or 2)) as pool:
        outs = pool.starmap(race_samples, jobs)
    data = {"race": [], "pole": []}
    for r, s in zip(races, outs):
        for k in data:
            data[k].extend((n, x, lab, dict(inf, race=r)) for n, x, lab, inf in s[k])
        print(f"{r}: {len(s['race'])} race samples, {len(s['pole'])} pole samples", flush=True)
    arrays = {}
    for k in ("race", "pole"):
        X, off, lab, info = pack(data[k])
        arrays.update({f"{k}_X": X, f"{k}_off": off, f"{k}_lab": lab,
                       f"{k}_race": np.asarray([i["race"] for i in info]),
                       f"{k}_ph": np.asarray([i["ph"] for i in info]),
                       f"{k}_left": np.asarray([float(i["left"] or 0) for i in info])})
    np.savez_compressed(out_path, **arrays)
    print("wrote", out_path, {k: v.shape for k, v in arrays.items() if k.endswith("_X")})


if __name__ == "__main__":
    main(os.path.expanduser(sys.argv[1]), sys.argv[2] if len(sys.argv) > 2 else "ml/data.npz",
         float(sys.argv[3]) if len(sys.argv) > 3 else 10.0)
