"""Markets bookkeeping: prices around the model, trades, settlement, voids, resets, the first-boot switch."""
import json
import os

import pytest

from markets import engine as E
from markets import winprob as W


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


CARS = [{"car": "a#1", "owner": "a"}, {"car": "b#1", "owner": "b"}, {"car": "c#1", "owner": "c"}]


@pytest.fixture
def mk(tmp_path):
    m = E.Markets(str(tmp_path / "markets"), clock=Clock())
    m.load(users=["sid", "will"])
    m.open("r1-win", "race", "r1", "Who wins?", CARS, {"a#1": 0.5, "b#1": 0.3, "c#1": 0.2})
    return m


def test_everyone_starts_with_1000_and_the_old_pool_is_archived(tmp_path):
    legacy = tmp_path / "bets.json"
    legacy.write_text(json.dumps({"bal": {"sid": 40}, "races": {}}))
    m = E.Markets(str(tmp_path / "markets"), clock=Clock())
    m.load(users=["sid", "will"], legacy_bets=str(legacy))
    assert m.wallet("sid")["cash"] == 1000 and m.wallet("will")["cash"] == 1000
    assert not legacy.exists() and (tmp_path / "markets" / "bets-v1-archive.json").exists()
    m.wallet("sid")["cash"] = 5
    m.save()
    again = E.Markets(str(tmp_path / "markets"), clock=Clock())
    again.load(users=["sid", "will"], legacy_bets=str(legacy))    # second boot: no second reset
    assert again.wallet("sid")["cash"] == 5


def test_buy_at_ask_sell_at_bid_and_no_free_money_at_a_fixed_price(mk):
    rec = mk.trade("sid", "r1-win", "a#1", "buy", 0.5, coins=100)
    assert rec["price"] == pytest.approx(0.51) and rec["shares"] == pytest.approx(100 / 0.51, rel=1e-4)
    assert mk.wallet("sid")["cash"] == pytest.approx(900)
    back = mk.trade("sid", "r1-win", "a#1", "sell", 0.5, shares="all")
    assert back["price"] == pytest.approx(0.49)
    assert mk.wallet("sid")["cash"] < 1000                         # the 2¢ round trip: no scalping the model
    assert mk.portfolio("sid")["open"] == []


def test_limit_price_rejects_a_moved_price(mk):
    with pytest.raises(E.TradeError, match="moved"):
        mk.trade("sid", "r1-win", "a#1", "buy", 0.6, coins=50, limit=0.52)
    mk.trade("sid", "r1-win", "a#1", "buy", 0.5, coins=50, limit=0.52)


def test_validation(mk):
    with pytest.raises(E.TradeError):
        mk.trade("sid", "r1-win", "a#1", "buy", 0.5, coins=5000)   # more than you have
    with pytest.raises(E.TradeError):
        mk.trade("sid", "r1-win", "zz#1", "buy", 0.5, coins=10)    # not in the market
    with pytest.raises(E.TradeError):
        mk.trade("sid", "r1-win", "a#1", "sell", 0.5, shares=3)    # nothing held
    with pytest.raises(E.TradeError):
        mk.trade("sid", "r1-win", "a#1", "buy", 0.0, coins=10)     # retired: can't win
    with pytest.raises(E.TradeError):
        mk.trade("sid", "r1-win", "a#1", "buy", 0.5, coins=0.5)    # too small


def test_settlement_pays_one_coin_per_winning_share(mk):
    mk.trade("sid", "r1-win", "b#1", "buy", 0.3, coins=31)         # 100 shares at 31¢
    mk.trade("will", "r1-win", "a#1", "buy", 0.5, coins=51)        # 100 shares at 51¢
    mk.close("r1-win")
    with pytest.raises(E.TradeError, match="closed"):
        mk.trade("sid", "r1-win", "a#1", "buy", 0.5, coins=10)
    pay = mk.settle("r1-win", "b#1")
    assert pay["sid"] == pytest.approx(100) and pay["will"] == 0
    assert mk.wallet("sid")["cash"] == pytest.approx(1000 - 31 + 100)
    assert mk.wallet("will")["cash"] == pytest.approx(1000 - 51)
    port = mk.portfolio("sid")
    assert port["settled"][0]["won"] and port["settled"][0]["result"] == pytest.approx(69)
    assert mk.settle("r1-win", "a#1") == {}                         # settles once


def test_partial_sell_keeps_profit_and_cost_straight(mk):
    mk.trade("sid", "r1-win", "a#1", "buy", 0.5, coins=102)       # 200 shares at 51¢
    mk.trade("sid", "r1-win", "a#1", "sell", 0.81, shares=100)    # sold half at 80¢: +29 realised
    mk.settle("r1-win", "c#1")
    assert mk.markets["r1-win"]["pnl"]["sid"] == pytest.approx(80 - 102)
    assert mk.wallet("sid")["cash"] == pytest.approx(1000 - 102 + 80)


def test_void_refunds_what_is_still_in(mk):
    mk.trade("sid", "r1-win", "a#1", "buy", 0.5, coins=100)
    mk.trade("will", "r1-win", "c#1", "buy", 0.2, coins=42)
    mk.void("r1-win", "race abandoned")
    assert mk.wallet("sid")["cash"] == pytest.approx(1000)
    assert mk.wallet("will")["cash"] == pytest.approx(1000)
    assert mk.markets["r1-win"]["status"] == "void"


def test_reset_to_100_only_when_under_100(mk):
    with pytest.raises(E.TradeError):
        mk.reset("sid")
    mk.trade("sid", "r1-win", "c#1", "buy", 0.2, coins=1000)
    mk.update("r1-win", {"a#1": 0.95, "b#1": 0.05, "c#1": 0.0})   # c retired: worth nothing now
    assert mk.net_worth("sid") < 100
    mk.reset("sid")
    assert mk.wallet("sid")["cash"] == 100 and mk.portfolio("sid")["open"] == []
    mk.settle("r1-win", "c#1")                                     # the given-up position pays nothing
    assert mk.wallet("sid")["cash"] == 100


def test_history_and_persistence(mk, tmp_path):
    mk.clock.t += 5
    mk.update("r1-win", {"a#1": 0.6, "b#1": 0.3, "c#1": 0.1})
    mk.clock.t += 11
    mk.update("r1-win", {"a#1": 0.7, "b#1": 0.2, "c#1": 0.1})
    h = mk.markets["r1-win"]["hist"]
    assert len(h["t"]) == 2 and h["p"]["a#1"] == [0.5, 0.7]
    mk.trade("sid", "r1-win", "a#1", "buy", 0.7, coins=10)
    again = E.Markets(mk.dir, clock=Clock())
    again.load()
    assert again.markets["r1-win"]["pos"]["sid"]["a#1"]["sh"] > 0
    assert os.path.exists(os.path.join(mk.dir, "trades.jsonl"))


def test_late_team_is_added_as_an_outcome(mk):
    mk.set_outcomes("r1-win", CARS + [{"car": "d#1", "owner": "d"}])
    assert "d#1" in mk.markets["r1-win"]["outcomes"]


# ---------------------------------------------------------------- the model's features
def _snap(**kw):
    cars = [
        {"name": "a#1", "owner": "a", "num": 1, "laps": 10, "s": 500.0, "st": "track", "tyre": "medium", "wear": 0.2,
         "dmg": 0.0, "last": 60.0, "best": 59.0, "stops": 1, "pitreq": False, "bat": 0.5, "pen": 0.0, "age": 4},
        {"name": "b#1", "owner": "b", "num": 1, "laps": 10, "s": 300.0, "st": "track", "tyre": "soft", "wear": 0.1,
         "dmg": 0.1, "last": 60.5, "best": 59.5, "stops": 1, "pitreq": False, "bat": None, "pen": 5.0, "age": 2},
        {"name": "c#1", "owner": "c", "num": 1, "laps": 7, "s": 100.0, "st": "retired", "tyre": "hard", "wear": 0.6,
         "dmg": 1.0, "last": None, "best": 61.0, "stops": 0, "pitreq": False, "bat": None, "pen": 0.0, "age": 7},
    ]
    s = {"cars": cars, "quali": {"a#1": 58.0, "b#1": 58.5}, "weather": {"rain": 0.0, "wetness": 0.0},
         "now": 100.0, "race": {"laps_total": 50, "type": "street", "quali_ends_at": None}, "ratings": {"a": 0.8}}
    s.update(kw)
    return s


def test_features_leave_out_retired_cars_and_probabilities_sum_to_one():
    names, rows = W.race_features(_snap(), 4000.0)
    assert names == ["a#1", "b#1"] and len(rows[0]) == len(W.RACE_FEATURES)
    model = {"mu": [0.0] * len(W.RACE_FEATURES), "sd": [1.0] * len(W.RACE_FEATURES),
             "layers": [[[[0.1] * len(W.RACE_FEATURES)] * 3, [0.0] * 3], [[[1.0, -1.0, 0.5]], [0.0]]]}
    p = W.predict({"race": model}, "race", _snap(), 4000.0)
    assert set(p) == {"a#1", "b#1"} and sum(p.values()) == pytest.approx(1.0)
    assert W.predict({}, "race", _snap(), 4000.0) == {"a#1": 0.5, "b#1": 0.5}


def test_pre_race_grid_follows_quali_then_form():
    entries = [{"name": n, "owner": n[0], "api": 2} for n in ("c#1", "b#2", "a#1", "b#1")]
    snap = W.pre_race_snap(entries, {"quali": {"b#1": 50.0, "a#1": 51.0}, "ratings": {"c": 0.9}}, 4000.0)
    assert [c["name"] for c in snap["cars"]] == ["b#1", "b#2", "a#1", "c#1"]
    names, _ = W.race_features(snap, 4000.0)
    assert len(names) == 4


def test_a_pit_lane_starter_does_not_lead_at_lights_out():
    """Grid cars sit just behind the line (s < 0); a car left in its box sits just past it. It starts last."""
    entries = [{"name": n, "owner": n[0], "api": 1} for n in ("a#1", "b#1", "c#1")]
    snap = W.pre_race_snap(entries, {"quali": {"a#1": 50.0, "b#1": 51.0}}, 4000.0)
    snap["cars"][2].update(st="boxed", s=60.0)
    names, rows = W.race_features(snap, 4000.0)
    f = dict(zip(names, rows))
    lead, rank = W.RACE_FEATURES.index("is_leader"), W.RACE_FEATURES.index("rank_frac")
    assert f["a#1"][lead] == 1 and f["c#1"][lead] == 0 and f["c#1"][rank] == 1.0
    snap["cars"][2].update(laps=3)      # a normal stop later in the race keeps its real place
    names, rows = W.race_features(snap, 4000.0)
    assert dict(zip(names, rows))["c#1"][lead] == 1


def test_team_form():
    res = [{"rows": [{"owner": "a", "pos": 1}, {"owner": "b", "pos": 2}, {"owner": "a", "pos": 3}]},
           {"abandoned": True, "rows": [{"owner": "b", "pos": 1}, {"owner": "a", "pos": 2}]}]
    f = W.team_form(res, prior=2.0)
    assert f["a"] == pytest.approx(2 / 3, abs=1e-4) and f["b"] == pytest.approx(1 / 3, abs=1e-4)
