"""Markets bookkeeping: the Book (house + player makers), routing, escrow caps, settlement, voids, resets."""
import json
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
    m = E.Markets(str(tmp_path / "markets"), clock=Clock(), house_quotes=True)
    m.load(users=["sid", "will"])
    for u in ("sid", "will"):           # the tests below are written around 1,000-coin wallets
        m.wallet(u)["cash"] = 1000.0
    m.open("r1-win", "race", "r1", "Who wins?", CARS, P)
    return m


def total_coins(mk):
    """Everything players and makers own, plus what is locked in books, minus what the house minted, plus burned."""
    cash = sum(w["cash"] for w in mk.wallets.values())
    bonds = sum(m["bond"] + m.get("unbonding", 0.0) for m in mk.makers.values())
    return cash + bonds


def make_maker(mk, user, coins=20000, take=0.02, depth=2000):
    mk.wallet(user)["cash"] = coins
    mk.bond(user, coins)
    mk.makers[user]["script"] = "maker.py"
    mk.set_maker(user, take=take, depth=depth)


# ---------------------------------------------------------------- pricing
def test_book_maths():
    bk = {"p": {"a": 0.5, "b": 0.5}, "q": {}, "b": 100.0, "cash": 0.0, "escrow": 1e9}
    assert BK.prices(bk, ["a", "b"])["a"] == pytest.approx(0.5)
    d = BK.shares_for_coins(0.5, 30.0, 100.0)
    assert BK.cost_of_shares(0.5, d, 100.0) == pytest.approx(30.0)
    BK.apply(bk, "a", d, 30.0)
    assert BK.prices(bk, ["a", "b"])["a"] > 0.5                    # buying moves the price up
    assert -BK.cost_of_shares(BK.prices(bk, ["a", "b"])["a"], -d, 100.0) == pytest.approx(30.0)   # path independent
    assert BK.normalise({"a": 3, "b": 1, "c": "x"}, ["a", "b", "c"])["c"] > 0       # junk -> the floor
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


def test_house_price_includes_its_take_and_moves_with_size(mk):
    rec = mk.trade("sid", "r1-win", "a#1", "buy", coins=10)
    assert rec["price"] == pytest.approx(0.5 * (1 + E.HOUSE_TAKE), rel=0.01)
    big = mk.trade("will", "r1-win", "a#1", "buy", coins=900)
    assert big["price"] > rec["price"] * 1.05                       # a big order pays up as it fills
    back = mk.trade("sid", "r1-win", "a#1", "sell", shares="all")
    assert mk.wallet("sid")["cash"] < 1000 + 5                       # no free round trip
    assert list(back["makers"]) == ["house"] and back["makers"]["house"] == pytest.approx(back["coins"], abs=0.2)


def test_limit_price_rejects_a_moved_price(mk):
    with pytest.raises(E.TradeError, match="moved"):
        mk.trade("sid", "r1-win", "a#1", "buy", coins=50, limit=0.5)
    mk.trade("sid", "r1-win", "a#1", "buy", coins=50, limit=0.6)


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


# ---------------------------------------------------------------- the house can't print coins any more
def test_dec_4_replay_house_loses_at_most_its_escrow(tmp_path):
    """Dec 4, 18:00: the model had logan's cars at ~6%; theman put 60k on each and logan#1 won. Then that printed
    ~900k coins. Now the house's book fills until its escrow is at risk and refuses the rest."""
    m = E.Markets(str(tmp_path / "m"), clock=Clock(), house_quotes=True)
    m.load(users=["theman"])
    m.wallet("theman")["cash"] = 120000
    cars = [{"car": "logan#1", "owner": "logan"}, {"car": "logan#2", "owner": "logan"}] + \
           [{"car": "x%d#1" % i, "owner": "x%d" % i} for i in range(10)]
    probs = {"logan#1": 0.063, "logan#2": 0.066}
    probs.update({"x%d#1" % i: (1 - 0.129) / 10 for i in range(10)})
    m.open("r-win", "race", "r", "Who wins?", cars, probs)
    before = total_coins(m)
    a = m.trade("theman", "r-win", "logan#1", "buy", coins=60000)
    b = m.trade("theman", "r-win", "logan#2", "buy", coins=60000)
    assert a["coins"] < 60000 and b["coins"] < 60000                 # most of the order didn't fill
    m.close("r-win")
    m.settle("r-win", "logan#1")
    house_loss = -m.house["pnl"]
    assert 0 < house_loss <= E.HOUSE_ESCROW + 1e-6
    assert total_coins(m) + m.house["burned"] - before == pytest.approx(house_loss, abs=0.01)   # what the house lost, no more


def test_house_daily_cap(tmp_path):
    m = E.Markets(str(tmp_path / "m"), clock=Clock(), house_quotes=True)
    m.load(users=["sid"])
    escrows = []
    for i in range(8):
        m.open("r%d" % i, "race", "r%d" % i, "?", CARS, P)
        escrows.append(m.markets["r%d" % i]["books"]["house"]["escrow"])
    assert sum(escrows) <= E.HOUSE_DAY_CAP + 1e-6 and escrows[-1] == 0
    with pytest.raises(E.TradeError, match="no maker"):
        m.trade("sid", "r7", "a#1", "buy", coins=10)


# ---------------------------------------------------------------- makers
def test_by_default_only_makers_set_prices(tmp_path):
    """The house model is never shown as odds and never takes bets: no maker quoting = no price."""
    m = E.Markets(str(tmp_path / "m"), clock=Clock())
    m.load(users=["sid"])
    m.open("r-win", "race", "r", "?", CARS, P)
    mk = m.markets["r-win"]
    assert "house" not in mk["books"]
    assert all(o["p"] == 0 and not o["offered"] for o in mk["outcomes"].values())
    assert all(v == [None] for v in mk["hist"]["p"].values())
    with pytest.raises(E.TradeError, match="no maker"):
        m.trade("sid", "r-win", "a#1", "buy", coins=10)
    make_maker(m, "logan", take=0.02)
    m.attach_makers("r-win")
    m.quote("r-win", "logan", {"a#1": 0.2, "b#1": 0.5, "c#1": 0.3})
    o = mk["outcomes"]
    assert o["b#1"]["p"] == pytest.approx(0.5) and o["b#1"]["offered"] and o["b#1"]["p0"] == pytest.approx(0.5)
    rec = m.trade("sid", "r-win", "b#1", "buy", coins=10)
    assert rec["makers"] == {"logan": 10}
    pub = m.public(mk)
    assert [b["maker"] for b in pub["books"]] == ["logan"]


def test_makers_compete_on_price_and_take(mk):
    make_maker(mk, "logan", take=0.01)
    make_maker(mk, "dxu", take=0.10)
    mk.open("r2-win", "race", "r2", "?", CARS, P)
    for u in ("logan", "dxu"):
        mk.quote("r2-win", u, P)
    rec = mk.trade("sid", "r2-win", "b#1", "buy", coins=20)
    assert set(rec["makers"]) == {"logan"}                           # cheapest all-in price gets the flow
    big = mk.trade("will", "r2-win", "b#1", "buy", coins=900)
    assert "logan" in big["makers"]
    mk.quote("r2-win", "dxu", {"a#1": 0.6, "b#1": 0.15, "c#1": 0.25})   # dxu thinks b is overpriced
    rec = mk.trade("sid", "r2-win", "b#1", "buy", coins=20)
    assert "dxu" in rec["makers"]                                    # a better model wins the trade despite its take


def test_a_maker_never_quotes_its_own_cars_and_races_with_a_small_escrow(mk):
    make_maker(mk, "a", take=0.0)
    mk.open("r2-win", "race", "r2", "?", CARS, P)
    mk.quote("r2-win", "a", P)
    bk = mk.markets["r2-win"]["books"]["a"]
    assert bk["closed"] == ["a#1"] and bk["escrow"] <= E.RACING_ESCROW
    rec = mk.trade("sid", "r2-win", "a#1", "buy", coins=20)
    assert "a" not in rec["makers"]


def test_a_maker_can_lose_its_escrow_and_no_more(mk):
    make_maker(mk, "logan", coins=20000, take=0.0, depth=50000)
    mk.open("r2-win", "race", "r2", "?", CARS, P)
    mk.quote("r2-win", "logan", {"a#1": 0.98, "b#1": 0.01, "c#1": 0.01})   # a terrible model
    mk.markets["r2-win"]["books"]["house"]["escrow"] = 0.0
    mk.wallet("sid")["cash"] = 50000
    before = total_coins(mk)
    mk.trade("sid", "r2-win", "c#1", "buy", coins=50000)
    esc = mk.markets["r2-win"]["books"]["logan"]["escrow"]
    mk.close("r2-win")
    mk.settle("r2-win", "c#1")
    assert mk.makers["logan"]["bond"] == pytest.approx(20000 - esc, abs=0.05)
    assert total_coins(mk) == pytest.approx(before, abs=0.05)        # coins moved, none were made


def test_coins_are_conserved_with_fees_burned(mk):
    make_maker(mk, "logan", take=0.10)
    mk.open("r2-win", "race", "r2", "?", CARS, P)
    mk.quote("r2-win", "logan", P)
    mk.markets["r2-win"]["books"]["house"]["escrow"] = 0.0
    before = total_coins(mk)
    mk.trade("sid", "r2-win", "a#1", "buy", coins=300)
    mk.trade("will", "r2-win", "b#1", "buy", coins=200)
    mk.trade("sid", "r2-win", "a#1", "sell", shares="all")
    mk.close("r2-win")
    mk.settle("r2-win", "b#1")
    assert mk.house["burned"] > 0
    assert total_coins(mk) + mk.house["burned"] == pytest.approx(before, abs=0.05)


def test_stale_or_crashed_makers_are_pulled(mk):
    make_maker(mk, "logan", take=0.0)
    mk.open("r2-win", "race", "r2", "?", CARS, P)
    mk.quote("r2-win", "logan", P)
    mk.clock.t += E.QUOTE_STALE_S + 1
    mk.update("r2-win", P)
    assert not mk.markets["r2-win"]["books"]["logan"]["live"]
    mk.quote("r2-win", "logan", P)
    mk.suspend("r2-win", "logan", "quote() raised")
    assert not mk.markets["r2-win"]["books"]["logan"]["live"]
    assert "logan" not in mk.trade("sid", "r2-win", "a#1", "buy", coins=10)["makers"]


def test_bond_needs_the_minimum_and_unbonding_waits(mk):
    make_maker(mk, "logan", coins=E.MIN_BOND - 1)
    mk.open("r2-win", "race", "r2", "?", CARS, P)
    assert "logan" not in mk.markets["r2-win"]["books"]
    mk.unbond("logan", "all")
    assert mk.wallet("logan")["cash"] == 0
    mk.clock.t += E.UNBOND_WAIT_S + 1
    mk.tick()
    assert mk.wallet("logan")["cash"] == pytest.approx(E.MIN_BOND - 1)
    with pytest.raises(E.TradeError):
        mk.set_maker("logan", take=0.5)


def test_escrow_is_locked_while_a_market_runs(mk):
    make_maker(mk, "logan", coins=20000)
    mk.open("r2-win", "race", "r2", "?", CARS, P)
    locked = mk.makers["logan"]["locked"]
    assert locked == pytest.approx(20000 * E.ESCROW_SHARE)
    with pytest.raises(E.TradeError):
        mk.unbond("logan", 20000)
    mk.close("r2-win")
    mk.settle("r2-win", "a#1")
    assert mk.makers["logan"]["locked"] == 0


# ---------------------------------------------------------------- settlement, voids, resets
def test_settlement_pays_one_coin_per_winning_share(mk):
    b = mk.trade("sid", "r1-win", "b#1", "buy", coins=31)
    a = mk.trade("will", "r1-win", "a#1", "buy", coins=51)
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
    assert a["shares"] > 0


def test_void_refunds_what_is_still_in(mk):
    mk.trade("sid", "r1-win", "a#1", "buy", coins=100)
    mk.trade("will", "r1-win", "c#1", "buy", coins=42)
    mk.void("r1-win", "race abandoned")
    assert mk.wallet("sid")["cash"] == pytest.approx(1000)
    assert mk.wallet("will")["cash"] == pytest.approx(1000)
    assert mk.markets["r1-win"]["status"] == "void"
    assert mk.house["pnl"] == pytest.approx(0, abs=0.01) and mk.house["burned"] == pytest.approx(0, abs=1e-6)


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


def test_history_and_persistence(mk, tmp_path):
    make_maker(mk, "logan")
    mk.clock.t += 5
    mk.update("r1-win", {"a#1": 0.6, "b#1": 0.3, "c#1": 0.1})
    mk.clock.t += 11
    mk.update("r1-win", {"a#1": 0.7, "b#1": 0.2, "c#1": 0.1})
    h = mk.markets["r1-win"]["hist"]
    assert len(h["t"]) == 2 and h["p"]["a#1"][0] == pytest.approx(0.5, abs=1e-3)
    mk.trade("sid", "r1-win", "a#1", "buy", coins=10)
    again = E.Markets(mk.dir, clock=Clock())
    again.load()
    assert again.markets["r1-win"]["pos"]["sid"]["a#1"]["sh"] > 0
    assert again.makers["logan"]["bond"] == 20000
    assert os.path.exists(os.path.join(mk.dir, "trades.jsonl"))


def test_markets_saved_before_the_book_still_settle(tmp_path):
    m = E.Markets(str(tmp_path / "m"), clock=Clock())
    m.load(users=["sid"])
    old = {"id": "o", "kind": "race", "race_id": "o", "title": "?", "status": "closed", "opened_at": 1.0,
           "closed_at": 2.0, "settled_at": None, "winner": None, "outcomes": {"a#1": {"car": "a#1", "p": 0.5}},
           "hist": {"t": [], "p": {}}, "pos": {"sid": {"a#1": {"sh": 10.0, "cost": 5.0, "rz": 0.0}}},
           "volume": 5.0, "trades": 1, "info": {}}
    m.markets["o"] = old
    m.save()
    m2 = E.Markets(str(tmp_path / "m"), clock=Clock())
    m2.load()
    cash = m2.wallet("sid")["cash"]
    m2.settle("o", "a#1")
    assert m2.wallet("sid")["cash"] == pytest.approx(cash + 10)
    assert m2.house["pnl"] == 0                                    # old losses aren't counted against today's cap


def test_season_reset_puts_everyone_on_START_and_keeps_a_hall_of_fame(tmp_path):
    """A server with season-1 wallets (no "season" key): the next boot resets everyone and remembers the big ones."""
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
    assert m.markets["o"]["status"] == "void" and m.book_board()["hall"][0]["worth"] == 948565
    again = E.Markets(str(d), clock=Clock())
    again.wallet("sid")
    again.load(users=["sid"])
    assert len(again.hall) == 2 and again.season == E.SEASON          # only once
    assert json.loads((d / "wallets-season1.json").read_text())["users"]["theman"]["cash"] == 948564.9


def test_late_team_is_added_as_an_outcome(mk):
    mk.set_outcomes("r1-win", CARS + [{"car": "d#1", "owner": "d"}])
    assert "d#1" in mk.markets["r1-win"]["outcomes"]


def test_views(mk):
    make_maker(mk, "logan")
    mk.open("r2-win", "race", "r2", "?", CARS, P)
    mk.quote("r2-win", "logan", P)
    pub = mk.public(mk.markets["r2-win"], "sid")
    assert {b["maker"] for b in pub["books"]} == {"house", "logan"}
    assert all(o["ask"] > o["bid"] for o in pub["outcomes"])
    board = mk.book_board()
    assert board["makers"][0]["user"] == "logan" and board["rules"]["take_cap"] == E.TAKE_CAP
    assert mk.portfolio("logan")["maker"]["active"]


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
