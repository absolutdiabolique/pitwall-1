"""Race data on disk. results.json is the source of truth; season/all-time tables are caches rebuilt from it.

DATA_DIR/races/<race_id>/{meta.json, quali.json, results.json}
DATA_DIR/seasons/<YYYY-MM>.json      drivers + constructors standings for the month
DATA_DIR/history/alltime.json        all seasons together
"""
import glob
import json
import os

from race import standings as ST


def _write(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f, separators=(",", ":"))
    os.replace(tmp, path)


def _read(path, default=None):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return default


class Store:
    def __init__(self, data_dir):
        self.dir = data_dir

    def race_dir(self, rid):
        return os.path.join(self.dir, "races", rid)

    def save_race(self, rid, name, obj):
        _write(os.path.join(self.race_dir(rid), name + ".json"), obj)

    def load_race(self, rid, name):
        return _read(os.path.join(self.race_dir(rid), name + ".json"))

    def results(self, season=None):
        out = []
        for p in sorted(glob.glob(os.path.join(self.dir, "races", "*", "results.json"))):
            r = _read(p)
            if r and r.get("rows") and not r.get("void") and (season is None or r["race_id"].startswith(season)):
                out.append(r)
        return out

    def rebuild(self, season):
        """Recompute a season's tables and the all-time table from results files."""
        res = self.results(season)
        tab = {"season": season, "races": [r["race_id"] for r in res],
               "drivers": ST.drivers(res), "constructors": ST.constructors(res)}
        _write(os.path.join(self.dir, "seasons", season + ".json"), tab)
        allr = self.results()
        _write(os.path.join(self.dir, "history", "alltime.json"),
               {"races": len(allr), "drivers": ST.drivers(allr), "constructors": ST.constructors(allr)})
        return tab

    def season(self, season):
        return _read(os.path.join(self.dir, "seasons", season + ".json")) or self.rebuild(season)

    def alltime(self):
        return _read(os.path.join(self.dir, "history", "alltime.json"), {"races": 0, "drivers": [], "constructors": []})

    def race_ids(self, limit=50):
        ids = sorted(os.path.basename(os.path.dirname(p)) for p in glob.glob(os.path.join(self.dir, "races", "*", "results.json")))
        return ids[-limit:]
