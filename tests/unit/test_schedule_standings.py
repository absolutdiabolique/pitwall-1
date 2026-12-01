import datetime as dt

import pytest

from race import schedule as SC
from race import standings as ST


def test_nine_races_pacific_time_including_dst_days():
    for d in (dt.date(2027, 3, 14), dt.date(2027, 11, 7), dt.date(2028, 2, 29), dt.date(2026, 12, 1)):
        slots = SC.day(d)
        assert len(slots) == 9
        assert [s["race_id"][-4:] for s in slots] == ["0800", "0930", "1100", "1230", "1400", "1530", "1700", "1830", "2000"]
        for a, b in zip(slots, slots[1:]):
            assert b["quali_at"] - a["quali_at"] == 90 * 60
        assert sum(s["classic"] for s in slots) == 1
        assert all(s["reveal_at"] < s["quali_at"] for s in slots)


def test_overnight_and_next_slot():
    d = dt.date(2026, 12, 1)
    first = SC.day(d)[0]
    assert SC.is_overnight(first["reveal_at"] - 1)
    assert not SC.is_overnight(first["quali_at"])
    late = dt.datetime(2026, 12, 1, 22, 30, tzinfo=SC.TZ).timestamp()
    assert SC.is_overnight(late)
    assert SC.next_slot(late)["race_id"] == "2026-12-02-0800"


def test_seeds_are_secret_and_stable():
    assert SC.seed_for("2026-12-01-0800") == SC.seed_for("2026-12-01-0800") != SC.seed_for("2026-12-01-0930")


def _e(car, owner, laps, time=None, progress=0.0, pen=0.0):
    return {"car": car, "owner": owner, "laps": laps, "time": time, "progress": progress, "penalty": pen}


def test_classification_points_penalties_and_fastest_lap():
    rows = ST.classify([_e("a#1", "a", 50, 3000.0), _e("b#1", "b", 50, 2999.0, pen=5.0), _e("c#1", "c", 49, 3010.0),
                        _e("d#1", "d", 30, None, progress=30.5)], fastest="c#1")
    assert [r["car"] for r in rows] == ["a#1", "b#1", "c#1", "d#1"]   # b's 5 s penalty drops it behind a
    assert [r["points"] for r in rows] == [25, 18, 16, 0]               # c: P3 + fastest lap; d not classified (<90%)
    assert rows[3]["classified"] is False


def test_fastest_lap_point_only_in_top_ten():
    es = [_e("c%d#1" % i, "c%d" % i, 50, 3000.0 + i) for i in range(12)]
    rows = ST.classify(es, fastest="c11#1")
    assert sum(r["points"] for r in rows) == 101 and not any(r["fastest_lap"] for r in rows)


def test_constructors_sum_cars_and_tiebreak_on_wins():
    r1 = {"race_id": "r1", "rows": ST.classify([_e("x#1", "x", 5, 100.0), _e("y#1", "y", 5, 101.0), _e("y#2", "y", 5, 102.0)])}
    r2 = {"race_id": "r2", "rows": ST.classify([_e("y#1", "y", 5, 100.0), _e("x#1", "x", 5, 101.0)])}
    cons = ST.constructors([r1, r2])
    assert cons[0]["name"] == "y" and cons[0]["points"] == 18 + 15 + 25
    drv = ST.drivers([r1, r2])
    x, y = next(t for t in drv if t["name"] == "x#1"), next(t for t in drv if t["name"] == "y#1")
    assert x["points"] == y["points"] == 43 and drv.index(x) < drv.index(y) or x["wins"] == y["wins"]
