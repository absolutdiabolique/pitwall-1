"""Back to back, the schedule's times are live estimates: the race on track says when it will end (from the
leader's pace and the laps left), the next qualifying follows it, and a finished race teaches the pace."""
import datetime as dt
import tempfile

import server as S
from race import schedule as SC
from race.director import Director
from tests.sim.test_race_weekend import FakeClock, build_teams


def _setup():
    S.set_world()
    S.SIM.__init__()
    S.EVENTS.clear()
    S.EV_LOG.clear()
    clock = FakeClock(dt.datetime(2026, 12, 1, 7, 50, tzinfo=SC.TZ).timestamp())
    S.SIM.clock = clock
    S.SIM.rng.seed(7)
    d = Director(S, tempfile.mkdtemp(), laps_total=3, quali_s=120.0, grid_s=10.0, results_s=30.0)
    d.schedule = SC.BackToBack(SC, d)
    S.SIM.director = d
    build_teams([("v2_template", "a"), ("template", "b")])
    return d, clock


def test_estimates_follow_the_race():
    d, clock = _setup()
    sch = d.schedule
    dt_ = 1.0 / S.PHYS_HZ
    seen, preds, results_at, quali2, sample_at = [], [], None, None, 0.0
    for _ in range(int(2 * 3600 * S.PHYS_HZ)):
        d.update()
        if not seen or seen[-1] != d.phase:
            seen.append(d.phase)
            if d.phase == "results" and results_at is None:
                results_at = clock.t
            if d.phase == "quali" and results_at is not None:
                quali2 = clock.t
                break
        if d.phase == "race" and d.flag_t is None and clock.t >= sample_at:
            sample_at = clock.t + 10.0
            tl = sch.timeline(clock.t)
            live = [r for r in tl if r["state"] == "live"]
            nxt = [r for r in tl if r["state"] == "next"]
            assert live and nxt, tl
            preds.append((clock.t, live[0]["end_at"], nxt[0]["quali_at"]))
        if d.idle():
            clock.t = max(clock.t + 0.05, d.next_event_at())
            continue
        S.SIM.step(dt_)
        clock.t += dt_
    assert results_at and quali2, seen
    real_end = results_at + d.results_s
    late = [p for p in preds if p[0] > d.recent[-2]["start_at"] + 0.6 * (results_at - d.recent[-2]["start_at"])]
    assert late, preds
    for t, end, q in late:                        # past halfway the live estimate is close
        assert abs(end - real_end) < 60, (t, end, real_end)
        assert abs(q - quali2) < 90, (t, q, quali2)
    assert d.pace_s_km and 3 < d.pace_s_km < 60    # learned from the winner
    h = d.recent[0]
    assert h["start_at"] > h["quali_at"] and h["end_at"] >= h["start_at"]
    tl = sch.timeline(clock.t)
    assert tl[0]["state"] == "done" and tl[0]["race_id"] == h["race_id"]
    assert any(r["state"] == "live" for r in tl)
    ups = [r for r in tl if r["state"] in ("next", "later")]
    assert len(ups) == 8 and all(ups[i]["quali_at"] < ups[i + 1]["quali_at"] for i in range(len(ups) - 1))
    assert all(r["start_at"] > r["quali_at"] and r["end_at"] > r["start_at"] for r in ups)


def test_time_cap_bounds_the_estimate():
    """A crawl of a race: the estimate stops at the time cap (the leader's lap after MAX_RACE_S), not 50 slow laps."""
    from race.director import MAX_RACE_S
    d, clock = _setup()
    sch = d.schedule
    d.laps_total = 50
    d.pace_s_km = 40.0                             # 50 laps of ~4.4 km would be hours
    est = sch.race_est(4.4)
    lap = 40.0 * 4.4
    assert est <= MAX_RACE_S + lap + 180 + 1, est
