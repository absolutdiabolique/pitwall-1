"""Classification, points and championship tables (pure functions over results dicts).

Points: 25 18 15 12 10 8 6 4 2 1 for the top ten classified cars, +1 for the fastest lap if that car finished
in the top ten. Constructors score the sum of all a player's cars. Ties: most wins, then podiums, then the
best finishing positions in order (countback).
"""
POINTS = (25, 18, 15, 12, 10, 8, 6, 4, 2, 1)
CLASSIFIED_FRACTION = 0.9


def classify(entries, fastest=None):
    """entries: [{car, owner, laps, time (s, None if not finished), penalty, progress}] in any order.
    Finished cars (crossed the line after the flag) rank by laps then time+penalty; the rest by progress.
    -> rows with pos, classified, points, fastest_lap."""
    fin = [e for e in entries if e.get("time") is not None]
    dnf = [e for e in entries if e.get("time") is None]
    fin.sort(key=lambda e: (-e["laps"], e["time"] + e.get("penalty", 0.0)))
    dnf.sort(key=lambda e: -e.get("progress", 0.0))
    rows = fin + dnf
    win_laps = rows[0]["laps"] if rows else 0
    out = []
    for i, e in enumerate(rows):
        r = dict(e)
        r["pos"] = i + 1
        r["classified"] = r["laps"] >= CLASSIFIED_FRACTION * win_laps and win_laps > 0
        r["points"] = POINTS[i] if i < len(POINTS) and r["classified"] else 0
        r["fastest_lap"] = False
        out.append(r)
    if fastest is not None:
        for r in out:
            if r["car"] == fastest and r["classified"] and r["pos"] <= 10:
                r["points"] += 1
                r["fastest_lap"] = True
    return out


def _table(results, key):
    tab = {}
    for res in results:
        per = {}
        for r in res["rows"]:
            k = r[key]
            per.setdefault(k, []).append(r)
        for k, rows in per.items():
            t = tab.setdefault(k, {"name": k, "points": 0, "wins": 0, "podiums": 0, "starts": 0, "finishes": [], "history": []})
            pts = sum(r["points"] for r in rows)
            t["points"] += pts
            t["starts"] += 1
            for r in rows:
                t["wins"] += r["pos"] == 1
                t["podiums"] += r["pos"] <= 3
                t["finishes"].append(r["pos"])
            t["history"].append({"race_id": res["race_id"], "points": pts, "total": t["points"]})
    rows = list(tab.values())
    rows.sort(key=lambda t: (-t["points"], -t["wins"], -t["podiums"], sorted(t["finishes"]) + [999] * 50))
    for i, t in enumerate(rows):
        t["pos"] = i + 1
    return rows


def drivers(results):
    return _table(results, "car")


def constructors(results):
    return _table(results, "owner")
