"""Markets bookkeeping: LMSR market makers (trader-set prices), settlement, voids, resets, transfers, seasons."""
import json
import math
import os

import pytest

from markets import book as BK
from markets import engine as E
from markets import winprob as W


class Clock:
    def __init__(self):
        self.t = 1796400000.0

    def __call__(self):
        return self.t


CARS = [{"car": "a#1", "owner": "a"}, {"car": "b#1", "owner": "b"}, {"car": "c#1", "owner": "c"}]
P = {"a#1": 0.5, "b#1": 0.3, "c#1": 0.2}


@pytest.fixture
def mk(tmp_path):
    m = E.Markets(str(tmp_path / "markets"), clock=Clock())
    m.load(users=["sid", "will"])
    for u in ("sid", "will"):           # the tests below are written around 1,000-coin wallets
        m.wallet(u)["cash"] = 1000.0
    m.open("r1-win", "race", "r1", "Who wins?", CARS, P)
    return m


def cash(mk):
    return sum(w["cash"] for w in mk.wallets.values())


def test_book_maths():
    bk = {"p": {"a": 0.5, "b": 0.5}, "q": {}, "b": 100.0, "cash": 0.0}
    assert BK.prices(bk, ["a", "b"])["a"] == pytest.approx(0.5)
    d = BK.shares_for_coins(0.5, 30.0, 100.0)
    assert BK.cost_of_shares(0.5, d, 100.0) == pytest.approx(30.0)
    BK.apply(bk, "a", d, 30.0)
    assert BK.prices(bk, ["a", "b"])["a"] > 0.5
    assert -BK.cost_of_shares(BK.prices(bk, ["a", "b"])["a"], -d, 100.0) == pytest.approx(30.0)   # path independent
    assert BK.shares_for_coins(0.01, 1e6, 100.0) < 1.1e6            # no overflow on huge orders


def test_everyone_starts_with_START_and_the_old_pool_is_archived(tmp_path):
    legacy = tmp_path / "bets.json"
    legacy.write_text(json.dumps({"bal": {"sid": 40}, "races": {}}))
    m = E.Markets(str(tmp_path / "markets"), clock=Clock())
    m.load(users=["sid", "will"], legacy_bets=str(legacy))
    assert m.wallet("sid")["cash"] == E.START and m.wallet("will")["cash"] == E.START
    assert not legacy.exists() and (tmp_path / "markets" / "bets-v1-archive.json").exists()
    m.wallet("sid")["cash"] = 5
    m.save()
    again = E.Markets(str(tmp_path / "markets"), clock=Clock())
    again.load(users=["sid", "will"], legacy_bets=str(legacy))    # second boot: no second reset
    assert again.wallet("sid")["cash"] == 5


def test_opens_at_the_model_odds_and_trading_moves_the_price(mk):
    o = mk.markets["r1-win"]["outcomes"]
    assert o["a#1"]["p"] == pytest.approx(0.5) and o["a#1"]["p0"] == pytest.approx(0.5)
    rec = mk.trade("sid", "r1-win", "b#1", "buy", coins=100)
    assert rec["price"] > 0.3 and rec["p_after"] > rec["price"] > rec["p"]
    assert sum(x["p"] for x in o.values()) == pytest.approx(1.0)
    assert o["a#1"]["p"] < 0.5                                     # the others fall
    mk.update("r1-win", {"a#1": 0.9, "b#1": 0.05, "c#1": 0.05})   # the model no longer moves prices
    assert o["b#1"]["p"] == pytest.approx(rec["p_after"], abs=1e-4)


def test_net_worth_is_what_you_could_sell_for(mk):
    mk.trade("sid", "r1-win", "c#1", "buy", coins=500)
    assert mk.net_worth("sid") == pytest.approx(1000, abs=0.05)    # buying doesn't pump your net worth
    mk.trade("will", "r1-win", "c#1", "buy", coins=500)            # someone else buying does
    assert mk.net_worth("sid") > 1000


def test_limit_price(mk):
    with pytest.raises(E.TradeError, match="moved"):
        mk.trade("sid", "r1-win", "a#1", "buy", coins=500, limit=0.5)
    mk.trade("sid", "r1-win", "a#1", "buy", coins=10, limit=0.52)


def test_validation(mk):
    with pytest.raises(E.TradeError):
        mk.trade("sid", "r1-win", "a#1", "buy", coins=5000)          # more than you have
    with pytest.raises(E.TradeError):
        mk.trade("sid", "r1-win", "zz#1", "buy", coins=10)           # not in the market
    with pytest.raises(E.TradeError):
        mk.trade("sid", "r1-win", "a#1", "sell", shares=3)           # nothing held
    with pytest.raises(E.TradeError):
        mk.trade("sid", "r1-win", "a#1", "buy", coins=0.5)           # too small
    mk.update("r1-win", {"a#1": 0.0, "b#1": 0.6, "c#1": 0.4})
    with pytest.raises(E.TradeError, match="can't win"):
        mk.trade("sid", "r1-win", "a#1", "buy", coins=10)            # retired
    o = mk.markets["r1-win"]["outcomes"]
    assert o["a#1"]["out"] and o["a#1"]["p"] == 0 and o["b#1"]["p"] + o["c#1"]["p"] == pytest.approx(1)


def test_dec_4_replay_the_house_loses_at_most_b_ln_n(tmp_path):
    """Dec 4, 18:00: the model had logan's cars at ~6%; theman put 60k on each and logan#1 won. At a fixed price that
    printed ~900k coins. With an LMSR the price runs away from the bet and the house's loss is capped at b ln n."""
    m = E.Markets(str(tmp_path / "m"), clock=Clock())
    m.load(users=["theman"])
    m.wallet("theman")["cash"] = 120000
    cars = [{"car": "logan#1", "owner": "logan"}, {"car": "logan#2", "owner": "logan"}] + \
           [{"car": "x%d#1" % i, "owner": "x%d" % i} for i in range(10)]
    probs = {"logan#1": 0.063, "logan#2": 0.066}
    probs.update({"x%d#1" % i: (1 - 0.129) / 10 for i in range(10)})
    m.open("r-win", "race", "r", "Who wins?", cars, probs)
    before = cash(m)
    a = m.trade("theman", "r-win", "logan#1", "buy", coins=60000)
    m.trade("theman", "r-win", "logan#2", "buy", coins=60000)
    assert a["price"] > 0.5                                          # the price ran away from the bet
    m.close("r-win")
    m.settle("r-win", "logan#1")
    loss = cash(m) - before
    assert loss == pytest.approx(-m.house["pnl"], abs=0.01)
    assert loss <= E.LIQUIDITY * math.log(len(cars)) + 1e-6          # was ~900k at a fixed price


def test_settlement_pays_one_coin_per_winning_share(mk):
    b = mk.trade("sid", "r1-win", "b#1", "buy", coins=31)
    mk.trade("will", "r1-win", "a#1", "buy", coins=51)
    mk.close("r1-win")
    with pytest.raises(E.TradeError, match="closed"):
        mk.trade("sid", "r1-win", "a#1", "buy", coins=10)
    pay = mk.settle("r1-win", "b#1")
    assert pay["sid"] == pytest.approx(b["shares"], abs=0.01) and pay["will"] == 0
    assert mk.wallet("sid")["cash"] == pytest.approx(1000 - 31 + b["shares"], abs=0.01)
    assert mk.wallet("will")["cash"] == pytest.approx(1000 - 51)
    port = mk.portfolio("sid")
    assert port["settled"][0]["won"] and port["settled"][0]["result"] == pytest.approx(b["shares"] - 31, abs=0.01)
    assert mk.settle("r1-win", "a#1") == {}                          # settles once
    assert mk.markets["r1-win"]["house_pnl"] == pytest.approx(31 + 51 - b["shares"], abs=0.01)


def test_partial_sell_keeps_profit_and_cost_straight(mk):
    mk.trade("sid", "r1-win", "a#1", "buy", coins=100)
    held = mk.markets["r1-win"]["pos"]["sid"]["a#1"]["sh"]
    mk.trade("will", "r1-win", "a#1", "buy", coins=300)            # the price goes up
    s = mk.trade("sid", "r1-win", "a#1", "sell", shares=held / 2)
    assert s["coins"] > 50                                          # sold half at a profit
    mk.settle("r1-win", "c#1")
    assert mk.markets["r1-win"]["pnl"]["sid"] == pytest.approx(s["coins"] - 100, abs=0.01)


def test_void_refunds_what_is_still_in(mk):
    mk.trade("sid", "r1-win", "a#1", "buy", coins=100)
    mk.trade("will", "r1-win", "c#1", "buy", coins=42)
    mk.void("r1-win", "race abandoned")
    assert mk.wallet("sid")["cash"] == pytest.approx(1000)
    assert mk.wallet("will")["cash"] == pytest.approx(1000)
    assert mk.markets["r1-win"]["status"] == "void"


def test_reset_to_100_only_when_under_100(mk):
    with pytest.raises(E.TradeError):
        mk.reset("sid")
    mk.trade("sid", "r1-win", "c#1", "buy", coins=1000)
    mk.update("r1-win", {"a#1": 0.95, "b#1": 0.05, "c#1": 0.0})   # c retired: worth nothing now
    assert mk.net_worth("sid") < 100
    mk.reset("sid")
    assert mk.wallet("sid")["cash"] == 100 and mk.portfolio("sid")["open"] == []
    mk.settle("r1-win", "c#1")                                     # the given-up position pays nothing
    assert mk.wallet("sid")["cash"] == 100


def test_transfers(mk):
    mk.transfer("sid", "will", 250, users={"sid", "will"})
    assert mk.wallet("sid")["cash"] == 750 and mk.wallet("will")["cash"] == 1250
    for args, msg in (((("sid", "nobody", 5)), "no such"), (("sid", "sid", 5), "you"), (("sid", "will", 0.5), "at least"),
                      (("sid", "will", 5000), "only have"), (("sid", "will", "lots"), "number")):
        with pytest.raises(E.TradeError, match=msg):
            mk.transfer(*args, users={"sid", "will"})
    assert cash(mk) == 2000


def test_transfer_guards(mk):
    """Anti-farming: new accounts can't send, an account that reset can't send, 2,000 a day at most."""
    users = {"sid", "will"}
    mk.wallet("sid")["cash"] = 10000
    with pytest.raises(E.TradeError, match="days old"):
        mk.transfer("sid", "will", 10, users=users, since=mk.clock() - 86400)
    mk.transfer("sid", "will", 1500, users=users, since=mk.clock() - 4 * 86400)
    with pytest.raises(E.TradeError, match="500 more"):
        mk.transfer("sid", "will", 501, users=users)
    mk.transfer("sid", "will", 500, users=users)
    mk.clock.t += 86401
    mk.transfer("sid", "will", 2000, users=users)
    mk.wallet("will")["resets"] = 1
    with pytest.raises(E.TradeError, match="reset"):
        mk.transfer("will", "sid", 10, users=users)


def test_history_and_persistence(mk):
    mk.clock.t += 5
    mk.update("r1-win")
    mk.clock.t += 11
    mk.trade("sid", "r1-win", "a#1", "buy", coins=100)
    mk.update("r1-win")
    h = mk.markets["r1-win"]["hist"]
    assert len(h["t"]) == 2 and h["p"]["a#1"][0] == pytest.approx(0.5, abs=1e-3) and h["p"]["a#1"][1] > 0.5
    again = E.Markets(mk.dir, clock=Clock())
    again.load()
    assert again.markets["r1-win"]["pos"]["sid"]["a#1"]["sh"] > 0
    assert again.markets["r1-win"]["outcomes"]["a#1"]["p"] == pytest.approx(mk.markets["r1-win"]["outcomes"]["a#1"]["p"])
    assert os.path.exists(os.path.join(mk.dir, "trades.jsonl"))


def test_older_markets_still_settle(tmp_path):
    """A fixed-price market and one from the maker-exchange version, both saved before this: both settle."""
    m = E.Markets(str(tmp_path / "m"), clock=Clock())
    m.load(users=["sid"])
    base = {"kind": "race", "title": "?", "status": "closed", "opened_at": 1.0, "closed_at": 2.0, "settled_at": None,
            "winner": None, "outcomes": {"a#1": {"car": "a#1", "p": 0.5}, "b#1": {"car": "b#1", "p": 0.5}},
            "hist": {"t": [], "p": {}}, "pos": {"sid": {"a#1": {"sh": 10.0, "cost": 5.0, "rz": 0.0}}},
            "volume": 5.0, "trades": 1, "info": {}}
    m.markets["old"] = dict(base, id="old", race_id="old")
    m.markets["ex"] = dict(base, id="ex", race_id="ex", status="open", books={"house": {
        "maker": "house", "p": {"a#1": 0.5, "b#1": 0.5}, "q": {"a#1": 10.0}, "cash": 5.0, "escrow": 2000.0,
        "take": 0.05, "b": 2000.0, "closed": [], "live": True, "t": 0, "paid": {"sid": 5.0}, "fees": 0.0}})
    m.save()
    m2 = E.Markets(str(tmp_path / "m"), clock=Clock())
    m2.load()
    c = m2.wallet("sid")["cash"]
    m2.trade("sid", "ex", "b#1", "buy", coins=10)                  # the exchange-era market keeps trading
    m2.settle("old", "a#1")
    m2.close("ex")
    m2.settle("ex", "a#1")
    assert m2.wallet("sid")["cash"] == pytest.approx(c + 10 - 10 + 10)


def test_maker_bonds_from_the_exchange_version_are_refunded_once(tmp_path):
    """book.json from the maker-exchange version holds each maker's bond (escrow included) and unbonding coins:
    the first boot of this version pays them back as cash, and only once."""
    d = tmp_path / "m"
    d.mkdir()
    (d / "wallets.json").write_text(json.dumps({"v": 1, "season": E.SEASON, "users": {
        "ronchen": {"cash": 3000.0, "resets": 0}, "nathan": {"cash": 4000.0, "resets": 0}}}))
    (d / "book.json").write_text(json.dumps({"house": {"pnl": 481.0, "minted": 0.0}, "hall": [], "makers": {
        "ronchen": {"bond": 5000.0, "locked": 1000.0, "unbonding": 0.0},
        "nathan": {"bond": 6000.0, "locked": 0.0, "unbonding": 500.0},
        "ghost": {"bond": 0.0, "locked": 0.0, "unbonding": 0.0}}}))
    m = E.Markets(str(d), clock=Clock())
    m.load(users=["ronchen", "nathan"])
    assert m.wallet("ronchen")["cash"] == 8000.0 and m.wallet("nathan")["cash"] == 10500.0
    assert "ghost" not in m.wallets and m.house["pnl"] == 481.0
    assert "makers" not in json.loads((d / "book.json").read_text())
    again = E.Markets(str(d), clock=Clock())
    again.load(users=["ronchen", "nathan"])
    assert again.wallet("ronchen")["cash"] == 8000.0 and again.wallet("nathan")["cash"] == 10500.0


def test_season_reset_puts_everyone_on_START_and_keeps_a_hall_of_fame(tmp_path):
    d = tmp_path / "m"
    d.mkdir()
    (d / "wallets.json").write_text(json.dumps({"v": 1, "users": {
        "theman": {"cash": 948564.9, "resets": 0}, "ronchen": {"cash": 906124.2, "resets": 1},
        "sid": {"cash": 2204.9, "resets": 0}, "will": {"cash": 3.0, "resets": 4}}}))
    open_market = {"id": "o", "kind": "race", "race_id": "o", "title": "?", "status": "open", "opened_at": 1.0,
                   "closed_at": None, "settled_at": None, "winner": None, "outcomes": {"a#1": {"car": "a#1", "p": 0.5}},
                   "hist": {"t": [], "p": {}}, "pos": {"sid": {"a#1": {"sh": 10.0, "cost": 5.0, "rz": 0.0}}},
                   "volume": 5.0, "trades": 1, "info": {}}
    (d / "markets.json").write_text(json.dumps({"markets": {"o": open_market}, "recent": []}))
    m = E.Markets(str(d), clock=Clock())
    m.load(users=["theman", "ronchen", "sid", "will", "newbie"])
    assert {u: w["cash"] for u, w in m.wallets.items()} == {u: E.START for u in ("theman", "ronchen", "sid", "will", "newbie")}
    assert [(h["user"], h["rank"]) for h in m.hall] == [("theman", 1), ("ronchen", 2)]
    assert m.markets["o"]["status"] == "void" and m.board()["hall"][0]["worth"] == 948565
    again = E.Markets(str(d), clock=Clock())
    again.load(users=["sid"])
    assert len(again.hall) == 2 and again.season == E.SEASON          # only once
    assert json.loads((d / "wallets-season1.json").read_text())["users"]["theman"]["cash"] == 948564.9


def test_late_team_is_added_as_an_outcome(mk):
    mk.set_outcomes("r1-win", CARS + [{"car": "d#1", "owner": "d"}])
    o = mk.markets["r1-win"]["outcomes"]
    assert "d#1" in o and 0 < o["d#1"]["p"] < 0.01 and sum(x["p"] for x in o.values()) == pytest.approx(1, abs=1e-5)
    mk.trade("sid", "r1-win", "d#1", "buy", coins=10)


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
