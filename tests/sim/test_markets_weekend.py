"""Markets through a whole race day on a fake clock: both markets open at the track reveal, prices move,
trades work in play, pole settles when the grid forms, the winner market at the results, then it's all shut."""
import datetime as dt
import tempfile

import pytest

import server as S
from markets import engine as MKE
from race import schedule as SC
from race.director import Director
from tests.sim.test_race_weekend import FakeClock, build_teams


def test_markets_follow_the_race_day(monkeypatch):
    S.set_world()
    S.SIM.__init__()
    S.EVENTS.clear()
    S.EV_LOG.clear()
    clock = FakeClock(dt.datetime(2026, 12, 1, 7, 30, tzinfo=SC.TZ).timestamp())
    S.SIM.clock = clock
    S.SIM.rng.seed(7)
    tmp = tempfile.mkdtemp()
    d = Director(S, tmp, laps_total=3, quali_s=240.0, grid_s=10.0, results_s=30.0)
    S.SIM.director = d
    mk = MKE.Markets(tmp + "/markets", house_quotes=True)     # the house quotes here so there's someone to trade with
    mk.load(users=["sid", "will"])
    monkeypatch.setattr(S, "MARKETS", mk)
    build_teams([("v2_template", "fast"), ("template", "slow"), ("v2_template", "mid")])

    rid = "2026-12-01-0800"
    seen, prices, traded = [], {}, set()
    dt_ = 1.0 / S.PHYS_HZ
    sim_t, next_tick = 0.0, 0.0

    def tick():
        S.mk_tick()
        for m in mk.markets.values():
            if m["status"] == "open":
                prices.setdefault((m["id"], d.phase), []).append({c: o["p"] for c, o in m["outcomes"].items()})

    while sim_t < 3600:
        d.update()
        if not seen or seen[-1] != d.phase:
            seen.append(d.phase)
            tick()
        if d.phase == "break" and len(seen) > 4:
            tick()
            break
        if sim_t >= next_tick:
            next_tick = sim_t + 2.0
            tick()
            if d.phase == "quali" and "pole" not in traded and sim_t > 60:
                m = mk.markets[rid + "-pole"]
                fav = max(m["outcomes"].values(), key=lambda o: o["p"])["car"]
                rec = S.mk_trade("sid", {"market": rid + "-pole", "car": fav, "side": "buy", "coins": 100})
                assert rec["price"] >= rec["p"] * (1 + MKE.HOUSE_TAKE) - 1e-3 and list(rec["makers"]) == ["house"]
                traded.add("pole")
            if d.phase == "race" and "race" not in traded and sim_t > 5:
                m = mk.markets[rid + "-win"]
                for car in ("fast#1", "slow#2"):
                    S.mk_trade("will", {"market": rid + "-win", "car": car, "side": "buy", "coins": 50})
                S.mk_trade("will", {"market": rid + "-win", "car": "slow#2", "side": "sell", "shares": "all"})
                traded.add("race")
        if d.idle():
            clock.t = max(clock.t + 0.05, d.next_event_at())
            continue
        S.SIM.step(dt_)
        clock.t += dt_
        sim_t += dt_

    assert seen[:6] == ["overnight", "break", "quali", "grid", "race", "results"], seen
    win, pole = mk.markets[rid + "-win"], mk.markets[rid + "-pole"]
    # both opened at the reveal (the break), with every car / every #1 car
    assert (rid + "-win", "break") in prices and (rid + "-pole", "break") in prices
    assert len(win["outcomes"]) == 9 and set(pole["outcomes"]) == {"fast#1", "slow#1", "mid#1"}
    for snaps in prices.values():
        for ps in snaps:
            assert sum(ps.values()) == pytest.approx(1.0, abs=1e-4)
    assert len({tuple(sorted(p.items())) for p in prices[(rid + "-win", "race")]}) > 1     # prices move in the race
    assert traded == {"pole", "race"}
    # pole settled from the grid, the race from the results
    q = d.store.load_race(rid, "quali")
    res = d.store.load_race(rid, "results")
    assert pole["status"] == "settled" and pole["winner"] == q["grid"][0]["owner"] + "#1"
    assert win["status"] == "settled" and win["winner"] == next(r["car"] for r in res["rows"] if r["pos"] == 1)
    assert pole["closed_at"] <= win["closed_at"]
    # wallets add up: cash = start - stakes + sales + payouts
    sid_pos = pole["pos"]["sid"]
    assert mk.wallet("sid")["cash"] == pytest.approx(MKE.START - 100 + sum(p["sh"] for c, p in sid_pos.items() if c == pole["winner"]), abs=0.01)
    assert mk.markets[rid + "-win"]["pnl"]["will"] == pytest.approx(mk.wallet("will")["cash"] - MKE.START, abs=0.01)
    with pytest.raises(MKE.TradeError):
        S.mk_trade("sid", {"market": rid + "-win", "car": "fast#1", "side": "buy", "coins": 10})
    lst = S.mk_list("sid")
    assert lst["wallet"]["cash"] == pytest.approx(mk.wallet("sid")["cash"]) and lst["leaderboard"]
