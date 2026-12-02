"""Pre-generate a day's tracks with drivability checks (the director just loads them at reveal time).

    python3 -m trackgen.pregen 2026-12-02        (the server runs this in a subprocess overnight)
Writes DATA_DIR/tracks/<race_id>.json; existing files are kept.
"""
import datetime as dt
import json
import os
import sys

from track import Track


def save(t, path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".tmp", "w") as f:
        json.dump({"pts": t.pts, "meta": t.meta}, f)
    os.replace(path + ".tmp", path)


def load(path):
    with open(path) as f:
        d = json.load(f)
    return Track(d["pts"], tuple(d["pts"][0]), d["meta"], dense=True)


def path_for(data_dir, rid):
    return os.path.join(data_dir, "tracks", rid + ".json")


def main(date_s, data_dir):
    from race import schedule as SC
    from trackgen.generator import generate
    from trackgen.drivability import drive
    date = dt.date.fromisoformat(date_s)
    for slot in SC.day(date):
        p = path_for(data_dir, slot["race_id"])
        if os.path.exists(p) or slot.get("classic"):
            continue
        t = generate(slot, drive_check=lambda t: drive(t)["ok"] and drive(t, "examples/v2_template.py")["ok"])
        save(t, p)
        print(slot["race_id"], slot["type"], t.id, round(t.length), flush=True)


if __name__ == "__main__":
    main(sys.argv[1], os.environ.get("PITWALL_DATA") or os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data"))
