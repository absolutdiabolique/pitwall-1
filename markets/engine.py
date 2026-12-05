"""PITWALL Markets: an open exchange of player market makers, on fake coins.

Every market is a question with one outcome per car ("Who wins Glacier Raceway?", "Who takes pole?"). A share of
an outcome pays 1 coin if that car wins and 0 otherwise.

Who you trade with: the Book. Any player can become a market maker by uploading a pricing script (quote(state) ->
win chances) and bonding coins. When a market opens, each maker locks a slice of its bond as that market's escrow
and quotes it; the house's own model quotes too, as the maker of last resort. Each trade fills at whichever book
offers the best all-in price (its price plus its take), split across books as they fill up. Prices move with size
(markets/book.py) and no book can ever lose more than its escrow, so coins only move between makers and players:
the house mints nothing beyond its small, hard-capped backstop.

The take is each maker's fee bid (capped at TAKE_CAP): makers compete on price and take for every trade. Of every
fee, MAKER_CUT goes to the maker and the rest is burned (a coin sink against the coins resets still create).

Rules against conflicts: a maker never quotes its own team's cars, and a maker whose team is in the race can lock at
most RACING_ESCROW coins in it.

Pure bookkeeping: no sim or HTTP here. server.py decides when markets open, close and settle, passes in the house
model's chances and the makers' quotes; everything is persisted under DATA_DIR/markets/.
"""
import json
import os
import threading
import time

from markets import book as B

START = 10000.0         # coins everyone starts with (season 2 on: the season reset put everyone here)
SEASON = 2              # bump to reset every wallet to START (the old balances go to the hall of fame)
HALL_MIN = 10000.0      # a season's balances at least this big are kept in the hall of fame
RESET_TO = 100.0        # a player whose net worth is under this can reset to it, any time
MIN_TRADE = 1.0         # coins
HIST_EVERY = 10.0       # seconds between price-history points
KEEP = 40               # markets kept in markets.json (older ones are archived to their own file)
CHUNKS = 24             # an order is routed in this many slices, each to the best book at that moment

# the Book
MIN_BOND = 5000.0       # coins a maker must have bonded to quote
TAKE_CAP = 0.20         # the most a maker can charge, per trade, on top of its price
ESCROW_SHARE = 0.25     # default share of its free bond a maker locks into each market
RACING_ESCROW = 1000.0  # most a maker can lock into a market its own team races in
DEPTH = 2000.0          # default LMSR depth b
DEPTH_RANGE = (200.0, 50000.0)
QUOTE_STALE_S = 10.0    # a book whose last quote is older than this is pulled until the next one
UNBOND_WAIT_S = 24 * 3600   # unbonding is paid out this long after the request

MAKER_CUT, BURN_CUT = 0.75, 0.25     # how each fee coin is shared: to the maker, burned

# the house: maker of last resort
HOUSE = "house"
HOUSE_QUOTES = False    # the house model doesn't make markets: every price is a player maker's offer. The model is
                        # still run, to know which cars are out and as an input makers can use (state["house"]).
HOUSE_TAKE = 0.05
HOUSE_ESCROW = 2000.0   # most the house can lose in one market
HOUSE_DAY_CAP = 10000.0     # most the house can lose (plus have at risk) in one UTC day



def _save_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f, separators=(",", ":"))
    os.replace(tmp, path)


def _load_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def _day(t):
    return time.strftime("%Y-%m-%d", time.gmtime(t))


class TradeError(Exception):
    def __init__(self, msg, status=400):
        super().__init__(msg)
        self.status = status


class Markets:
    def __init__(self, folder, clock=time.time, save=_save_json, house_quotes=None):
        self.house_quotes = HOUSE_QUOTES if house_quotes is None else house_quotes
        self.dir = folder
        os.makedirs(folder, exist_ok=True)
        self.clock = clock
        self.save_fn = save
        self.lock = threading.RLock()
        self.wallets = {}       # user -> {"cash": coins, "resets": n}
        self.markets = {}       # market id -> market (see open())
        self.recent = []        # last trades, newest last (for the ticker)
        self.makers = {}        # user -> maker account (see maker())
        self.house = {"pnl": 0.0, "days": {}, "burned": 0.0, "minted": 0.0}
        self.hall = []          # [{"season", "user", "worth", "rank", "ended"}]: past seasons' big balances
        self.season = SEASON
        self._dirty = False

    # ------------------------------------------------------------ persistence
    @property
    def wallets_path(self):
        return os.path.join(self.dir, "wallets.json")

    @property
    def markets_path(self):
        return os.path.join(self.dir, "markets.json")

    @property
    def book_path(self):
        return os.path.join(self.dir, "book.json")

    def load(self, users=(), legacy_bets=None):
        """Read state. The first boot gives every player START coins and archives the v1 betting pool."""
        with self.lock:
            w = _load_json(self.wallets_path, None)
            if w is None:
                if legacy_bets and os.path.exists(legacy_bets):
                    os.replace(legacy_bets, os.path.join(self.dir, "bets-v1-archive.json"))
                self.wallets = {u: {"cash": START, "resets": 0} for u in users}
                self.season = SEASON
                self.save_fn(self.wallets_path, {"v": 1, "season": SEASON, "users": self.wallets})
            else:
                self.wallets = w.get("users", {})
                self.season = w.get("season", 1)
            m = _load_json(self.markets_path, {})
            self.markets = m.get("markets", {})
            self.recent = m.get("recent", [])
            for mk in self.markets.values():
                self._upgrade(mk)
            bk = _load_json(self.book_path, {})
            self.makers = bk.get("makers", {})
            self.house.update(bk.get("house", {}))
            self.hall = bk.get("hall", [])
            if self.season < SEASON:
                self.new_season(users)

    def new_season(self, users=()):
        """Everyone back to START. Markets still running are void (stakes refunded, then reset anyway), makers'
        bonds come back, and every balance of at least HALL_MIN goes into the hall of fame for good."""
        with self.lock:
            self.save_fn(os.path.join(self.dir, "wallets-season%d.json" % self.season),     # a copy, just in case
                         {"v": 1, "season": self.season, "users": self.wallets, "makers": self.makers})
            for mid, m in list(self.markets.items()):
                if m["status"] in ("open", "closed"):
                    self.void(mid, "season reset")
            for user, mk in self.makers.items():
                mk.update(bond=0.0, locked=0.0, unbonding=0.0, unbond_at=None, pnl=0.0, fees=0.0, markets=0, hist=[])
            rows = sorted(((u, self.net_worth(u)) for u in self.wallets), key=lambda r: -r[1])
            when = time.strftime("%Y-%m-%d", time.gmtime(self.clock()))
            for rank, (u, worth) in enumerate(rows, 1):
                if worth >= HALL_MIN:
                    self.hall.append({"season": self.season, "user": u, "worth": round(worth, 0), "rank": rank,
                                      "ended": when})
            for u in set(self.wallets) | set(users):
                self.wallets[u] = {"cash": START, "resets": 0}
            self.house.update(pnl=0.0, days={}, burned=0.0, minted=0.0)
            self._log({"t": self.clock(), "season": SEASON, "hall": [h for h in self.hall if h["season"] == self.season]})
            self.season = SEASON
            self.save()

    def _upgrade(self, m):
        """Markets saved before the Book: the house was the only counterparty, at fixed prices, with no escrow.
        Give them a house book that owes exactly what players hold, so they settle the old way."""
        if "books" in m:
            return
        q = {}
        for cars in m["pos"].values():
            for car, p in cars.items():
                q[car] = q.get(car, 0.0) + p["sh"]
        m["books"] = {HOUSE: {"maker": HOUSE, "p": {c: o["p"] for c, o in m["outcomes"].items()}, "q": q,
                              "cash": 0.0, "escrow": 1e18, "take": 0.0, "b": 1e12, "closed": [], "live": False,
                              "t": 0.0, "paid": {}, "fees": 0.0, "legacy": True}}
        m.setdefault("out", [])

    def save(self):
        with self.lock:
            self.save_fn(self.wallets_path, {"v": 1, "season": getattr(self, "season", SEASON), "users": self.wallets})
            live = sorted(self.markets.values(), key=lambda m: m["opened_at"])
            for m in live[:-KEEP]:                      # archive old markets: one file each
                if m["status"] in ("settled", "void"):
                    self.save_fn(os.path.join(self.dir, "%s.json" % m["id"]), m)
                    self.markets.pop(m["id"], None)
            self.save_fn(self.markets_path, {"markets": self.markets, "recent": self.recent[-60:]})
            self.save_fn(self.book_path, {"makers": self.makers, "house": self.house, "hall": getattr(self, "hall", [])})
            self._dirty = False

    def _log(self, rec):
        with open(os.path.join(self.dir, "trades.jsonl"), "a") as f:
            f.write(json.dumps(rec, separators=(",", ":")) + "\n")

    # ------------------------------------------------------------ wallets
    def wallet(self, user):
        with self.lock:
            return self.wallets.setdefault(user, {"cash": START, "resets": 0})

    def positions(self, user):
        """-> [(market, car, position)] for the user's open (unsettled) holdings."""
        out = []
        for m in self.markets.values():
            if m["status"] in ("settled", "void"):
                continue
            for car, pos in (m["pos"].get(user) or {}).items():
                if pos["sh"] > 1e-9:
                    out.append((m, car, pos))
        return out

    def net_worth(self, user):
        """Cash + bonded coins + every open position valued at the best price it would sell for now."""
        with self.lock:
            w = self.wallet(user)
            val = sum(pos["sh"] * self.quote_view(m, car)["bid"] for m, car, pos in self.positions(user))
            mk = self.makers.get(user)
            bonded = (mk["bond"] + mk.get("unbonding", 0.0)) if mk else 0.0
            return w["cash"] + val + bonded

    def reset(self, user):
        """Back to RESET_TO coins, allowed whenever net worth is under it. Open positions are given up."""
        with self.lock:
            if self.net_worth(user) >= RESET_TO:
                raise TradeError("you can reset once you're under %d coins" % RESET_TO, 409)
            for m, car, pos in self.positions(user):
                m["pos"][user].pop(car, None)
            w = self.wallet(user)
            self.house["minted"] += RESET_TO - w["cash"]
            w["cash"] = RESET_TO
            w["resets"] = w.get("resets", 0) + 1
            self._log({"t": self.clock(), "user": user, "reset": RESET_TO})
            self.save()
            return w

    # ------------------------------------------------------------ makers
    def maker(self, user):
        return self.makers.setdefault(user, {"bond": 0.0, "locked": 0.0, "take": TAKE_CAP, "b": DEPTH,
                                             "share": ESCROW_SHARE, "since": self.clock(), "pnl": 0.0, "fees": 0.0,
                                             "markets": 0, "hist": [], "unbonding": 0.0, "unbond_at": None,
                                             "script": None, "paused": False})

    def bond(self, user, coins):
        """Move coins from the wallet into the maker's bond."""
        with self.lock:
            coins = round(float(coins), 2)
            w = self.wallet(user)
            if coins < 1:
                raise TradeError("bond at least 1 coin")
            if coins > w["cash"] + 1e-9:
                raise TradeError("you only have %d coins" % int(w["cash"]))
            mk = self.maker(user)
            w["cash"] = round(w["cash"] - coins, 6)
            mk["bond"] = round(mk["bond"] + coins, 6)
            self._log({"t": self.clock(), "user": user, "bond": coins})
            self.save()
            return mk

    def unbond(self, user, coins):
        """Ask for free (not escrowed) bond back. It is paid out UNBOND_WAIT_S later (see tick())."""
        with self.lock:
            mk = self.makers.get(user)
            if not mk:
                raise TradeError("you aren't a maker")
            free = mk["bond"] - mk["locked"]
            coins = free if coins in ("all", None) else round(float(coins), 2)
            if coins <= 0 or coins > free + 1e-6:
                raise TradeError("you have %d coins of free bond (the rest is in open markets)" % int(free))
            mk["bond"] = round(mk["bond"] - coins, 6)
            mk["unbonding"] = round(mk.get("unbonding", 0.0) + coins, 6)
            mk["unbond_at"] = self.clock() + UNBOND_WAIT_S
            self._log({"t": self.clock(), "user": user, "unbond": coins})
            self.save()
            return mk

    def set_maker(self, user, take=None, depth=None, share=None, paused=None):
        """Take, depth and escrow share apply to markets that open from now on."""
        with self.lock:
            mk = self.maker(user)
            if take is not None:
                take = float(take)
                if not 0 <= take <= TAKE_CAP:
                    raise TradeError("take must be between 0 and %d%%" % round(TAKE_CAP * 100))
                mk["take"] = round(take, 4)
            if depth is not None:
                depth = float(depth)
                if not DEPTH_RANGE[0] <= depth <= DEPTH_RANGE[1]:
                    raise TradeError("depth must be between %d and %d" % DEPTH_RANGE)
                mk["b"] = depth
            if share is not None:
                share = float(share)
                if not 0.01 <= share <= 1.0:
                    raise TradeError("escrow share must be between 1%% and 100%%")
                mk["share"] = share
            if paused is not None:
                mk["paused"] = bool(paused)
            self.save()
            return mk

    def tick(self):
        """Housekeeping: pay out unbonding that has waited long enough."""
        with self.lock:
            now = self.clock()
            for user, mk in self.makers.items():
                if mk.get("unbonding") and mk.get("unbond_at") and now >= mk["unbond_at"]:
                    self.wallet(user)["cash"] += mk["unbonding"]
                    self._log({"t": now, "user": user, "unbonded": mk["unbonding"]})
                    mk["unbonding"], mk["unbond_at"] = 0.0, None
                    self._dirty = True

    def _house_room(self):
        """How much the house can still put at risk today."""
        day = _day(self.clock())
        lost = max(0.0, -self.house["days"].get(day, 0.0))
        at_risk = sum(m["books"][HOUSE]["escrow"] for m in self.markets.values()
                      if m["status"] in ("open", "closed") and HOUSE in m.get("books", {})
                      and not m["books"][HOUSE].get("legacy") and m.get("day") == day)
        return max(0.0, min(HOUSE_ESCROW, HOUSE_DAY_CAP - lost - at_risk))

    def _attach(self, m, user):
        """Open a maker's book on market m: lock its escrow. -> the book or None."""
        mk = self.makers.get(user)
        if not mk or mk.get("paused") or not mk.get("script") or user in m["books"]:
            return None
        free = mk["bond"] - mk["locked"]
        if mk["bond"] < MIN_BOND or free <= 0:
            return None
        esc = free * mk.get("share", ESCROW_SHARE)
        own = [c for c, o in m["outcomes"].items() if o.get("owner") == user]
        if own:
            esc = min(esc, RACING_ESCROW)
        esc = round(esc, 2)
        if esc < 1:
            return None
        mk["locked"] = round(mk["locked"] + esc, 6)
        bk = {"maker": user, "p": {}, "q": {}, "cash": 0.0, "escrow": esc, "take": mk["take"], "b": mk["b"],
              "closed": own, "live": False, "t": 0.0, "paid": {}, "fees": 0.0}
        m["books"][user] = bk
        return bk

    def attach_makers(self, mid):
        """Give every eligible maker a book on an open market (also called when a maker bonds mid-weekend)."""
        with self.lock:
            m = self.markets.get(mid)
            if not m or m["status"] != "open":
                return
            for user in list(self.makers):
                if self._attach(m, user):
                    self._dirty = True

    # ------------------------------------------------------------ market lifecycle
    def open(self, mid, kind, race_id, title, outcomes, probs, info=None):
        """outcomes: [{"car", "owner", "color", "api"}]; probs: the house model's {car: p}. No-op if it exists."""
        with self.lock:
            if mid in self.markets:
                return self.markets[mid]
            now = self.clock()
            m = {"id": mid, "kind": kind, "race_id": race_id, "title": title, "status": "open",
                 "opened_at": now, "closed_at": None, "settled_at": None, "winner": None, "day": _day(now),
                 "outcomes": {}, "hist": {"t": [], "p": {}}, "pos": {}, "volume": 0.0, "trades": 0,
                 "info": info or {}, "books": {}, "out": []}
            self.markets[mid] = m
            self.set_outcomes(mid, outcomes)
            if self.house_quotes:
                m["books"][HOUSE] = {"maker": HOUSE, "p": {}, "q": {}, "cash": 0.0,
                                     "escrow": round(self._house_room(), 2), "take": HOUSE_TAKE, "b": DEPTH,
                                     "closed": [], "live": True, "t": now, "paid": {}, "fees": 0.0}
            for user in list(self.makers):
                self._attach(m, user)
            self.update(mid, probs, force_hist=True)
            self.save()
            return m

    def set_outcomes(self, mid, outcomes):
        """Add cars that joined (a team uploaded a bot after the market opened); never removes any."""
        with self.lock:
            m = self.markets[mid]
            for o in outcomes:
                car = o["car"]
                if car not in m["outcomes"]:
                    m["outcomes"][car] = {"car": car, "owner": o.get("owner"), "color": o.get("color"),
                                          "api": o.get("api"), "p": 0.0, "p0": None, "out": False}
                    for user, bk in m.get("books", {}).items():
                        if o.get("owner") == user and car not in bk["closed"]:
                            bk["closed"].append(car)
                else:
                    for k in ("color", "api"):
                        if o.get(k) is not None:
                            m["outcomes"][car][k] = o[k]

    def live_cars(self, m):
        out = set(m.get("out", []))
        return [c for c in m["outcomes"] if c not in out]

    def update(self, mid, probs, force_hist=False):
        """New house-model chances for an open market. A car the model gives 0 is out (retired): nobody can buy it
        and it is left out of every book's worst case. The house book quotes the house model."""
        with self.lock:
            m = self.markets.get(mid)
            if not m or m["status"] != "open":
                return
            now = self.clock()
            m["model"] = {c: round(float(probs.get(c, 0.0)), 6) for c in m["outcomes"]}
            m["out"] = [c for c, v in m["model"].items() if v <= 0.0]
            live = self.live_cars(m)
            src = m["model"]
            hb = m["books"].get(HOUSE)
            if hb and not hb.get("legacy"):
                hb["p"] = B.normalise(src, live)
                hb["t"] = now
            for user, bk in m["books"].items():
                if user != HOUSE and bk["live"] and now - bk["t"] > QUOTE_STALE_S:
                    bk["live"] = False
            self._refresh(m)
            h = m["hist"]
            if force_hist or not h["t"] or now - h["t"][-1] >= HIST_EVERY:
                n = len(h["t"])
                h["t"].append(round(now, 1))
                for car, o in m["outcomes"].items():      # None = nobody was offering a price for it
                    h["p"].setdefault(car, [None] * n).append(round(o["p"], 4) if o.get("offered") or o["out"] else None)
                self._dirty = True

    def quote(self, mid, user, probs, depth=None):
        """A maker's chances for an open market: its book's price from now on. probs: {car: p} (normalised here); cars it leaves out can't be bought from it."""
        with self.lock:
            m = self.markets.get(mid)
            if not m or m["status"] != "open" or user == HOUSE:
                return
            live = self.live_cars(m)
            if not live:
                return
            p = B.normalise(probs, live)
            now = self.clock()
            bk = m["books"].get(user)
            if bk and not bk.get("legacy"):
                bk["p"] = p
                bk["t"] = now
                bk["live"] = True
                self._dirty = True
                bk["unquoted"] = [c for c in live if not (isinstance(probs.get(c), (int, float)) and probs.get(c) > 0)]
                if depth is not None:
                    try:
                        bk["b"] = min(DEPTH_RANGE[1], max(DEPTH_RANGE[0], float(depth)))
                    except (TypeError, ValueError):
                        pass
            self._refresh(m)

    def suspend(self, mid, user, why=None):
        """Pull a maker's book (its script crashed, timed out or returned junk) until its next good quote."""
        with self.lock:
            m = self.markets.get(mid)
            bk = m and m["books"].get(user)
            if bk:
                bk["live"] = False
                bk["error"] = why
                self._refresh(m)

    def _refresh(self, m):
        """Each outcome's displayed price = the best price a maker is offering (pre-fee); offered = someone is.
        No offers = no price: the house model is never shown as odds."""
        live = set(self.live_cars(m))
        for car, o in m["outcomes"].items():
            o["out"] = car not in live
            if car not in live:
                o["p"], o["offered"] = 0.0, False
                continue
            v = self.quote_view(m, car)
            o["p"] = round(v["mid"], 6)
            o["offered"] = v["ask"] > 0
            if o["offered"] and o.get("p0") is None:
                o["p0"] = o["p"]

    def _books(self, m, car, side):
        """Books that can trade car right now."""
        out = []
        for user, bk in m["books"].items():
            if bk.get("legacy") or not bk["live"] or not bk["p"]:
                continue
            if side == "buy" and (car in bk["closed"] or car in bk.get("unquoted", [])):
                continue
            if side == "sell" and car in bk["closed"]:
                continue
            out.append(bk)
        return out

    def quote_view(self, m, car):
        """-> {"ask", "bid", "mid"}: best all-in marginal prices for car across the live books (0 when none)."""
        live = self.live_cars(m)
        if car not in live:
            return {"ask": 0.0, "bid": 0.0, "mid": 0.0}
        asks, bids, mids = [], [], []
        for side in ("buy", "sell"):
            for bk in self._books(m, car, side):
                pi = B.prices(bk, live)[car]
                if side == "buy":
                    asks.append(pi * (1 + bk["take"]))
                    mids.append(pi)
                else:
                    bids.append(pi * (1 - bk["take"]))
        return {"ask": min(1.0, min(asks)) if asks else 0.0, "bid": max(bids) if bids else 0.0,
                "mid": min(mids) if mids else 0.0}

    def close(self, mid, reason=None):
        with self.lock:
            m = self.markets.get(mid)
            if m and m["status"] == "open":
                m["status"] = "closed"
                m["closed_at"] = self.clock()
                if reason:
                    m["info"]["closed_because"] = reason
                self.save()

    def _release(self, user, bk, back):
        """A book is done: `back` coins (escrow + takings - payouts) go back to the maker's bond."""
        pnl = back - bk["escrow"]
        if user == HOUSE:
            if bk.get("legacy"):
                return
            self.house["pnl"] += pnl
            d = _day(self.clock())
            self.house["days"][d] = round(self.house["days"].get(d, 0.0) + pnl, 2)
            for k in sorted(self.house["days"])[:-14]:
                self.house["days"].pop(k, None)
            if back < 0:
                self.house["minted"] += -back
            return
        mk = self.makers.get(user)
        if not mk:
            return
        mk["locked"] = round(max(0.0, mk["locked"] - bk["escrow"]), 6)
        mk["bond"] = round(mk["bond"] + pnl, 6)
        mk["pnl"] = round(mk.get("pnl", 0.0) + pnl, 2)
        mk["fees"] = round(mk.get("fees", 0.0) + bk.get("fees", 0.0), 2)
        mk["markets"] = mk.get("markets", 0) + 1
        return pnl

    def settle(self, mid, winner):
        """Pay 1 coin a share on the winner, out of the books that sold them; release every escrow.
        -> {user: payout}."""
        with self.lock:
            m = self.markets.get(mid)
            if not m or m["status"] in ("settled", "void"):
                return {}
            pay = {}
            for user, cars in m["pos"].items():
                sh = (cars.get(winner) or {}).get("sh", 0.0)
                pay[user] = sh
                if sh:
                    self.wallet(user)["cash"] += sh
                for car, p in cars.items():   # profit: what selling made + the payout - what's still paid in
                    p["result"] = p.get("rz", 0.0) + (p["sh"] if car == winner else 0.0) - p["cost"]
                m.setdefault("pnl", {})[user] = round(sum(p["result"] for p in cars.values()), 2)
            makers = {}
            for user, bk in m["books"].items():
                back = bk["escrow"] + bk["cash"] - bk["q"].get(winner, 0.0)
                if user != HOUSE and back < 0:       # only possible if a car the model had out came back and won
                    self.house["minted"] += -back
                    back = 0.0
                r = self._release(user, bk, back)
                if r is not None:
                    makers[user] = round(r, 2)
                    self.makers[user]["hist"] = (self.makers[user].get("hist", []) +
                                                 [{"market": mid, "pnl": round(r, 2), "fees": round(bk.get("fees", 0), 2)}])[-30:]
            m["maker_pnl"] = makers
            for car, o in m["outcomes"].items():
                o["p"] = 1.0 if car == winner else 0.0
            m.update(status="settled", winner=winner, settled_at=self.clock(), closed_at=m["closed_at"] or self.clock())
            self._log({"t": self.clock(), "market": mid, "settled": winner, "paid": round(sum(pay.values()), 2),
                       "makers": makers})
            self.save()
            return pay

    def void(self, mid, reason=None):
        """Every book refunds what each player still has in with it (net of sales), out of its escrow and
        takings; whatever is left goes back to the maker."""
        with self.lock:
            m = self.markets.get(mid)
            if not m or m["status"] in ("settled", "void"):
                return {}
            refunds = {}
            for user, bk in m["books"].items():
                if bk.get("legacy"):
                    continue
                owed = {u: v for u, v in bk["paid"].items() if v > 0}
                tot = sum(owed.values())
                have = bk["escrow"] + bk["cash"] + bk.get("burn", 0.0)     # a void un-burns its fees
                self.house["burned"] -= bk.get("burn", 0.0)
                scale = min(1.0, have / tot) if tot > 0 else 0.0
                for u, v in owed.items():
                    refunds[u] = refunds.get(u, 0.0) + v * scale
                self._release(user, bk, have - tot * scale)
            legacy = m["books"].get(HOUSE, {}).get("legacy")
            for user, cars in m["pos"].items():
                if legacy:       # an old market: refund the cost of the shares still held, as before
                    refunds[user] = refunds.get(user, 0.0) + sum(p["cost"] for p in cars.values())
                for p in cars.values():
                    p["result"] = p.get("rz", 0.0)
                m.setdefault("pnl", {})[user] = round(sum(p["result"] for p in cars.values()), 2)
            for u, v in refunds.items():
                if v > 0:
                    self.wallet(u)["cash"] += v
            m.update(status="void", settled_at=self.clock(), closed_at=m["closed_at"] or self.clock())
            if reason:
                m["info"]["void_because"] = reason
            self._log({"t": self.clock(), "market": mid, "void": reason})
            self.save()
            return refunds

    # ------------------------------------------------------------ trading
    def _route_buy(self, m, car, coins):
        """Split `coins` (all-in, fees included) across the books, best all-in price first. Works on copies.
        -> (fills, books after, spent)."""
        live = self.live_cars(m)
        books = {bk["maker"]: dict(bk, q=dict(bk["q"])) for bk in self._books(m, car, "buy")}
        fills, left = [], coins
        step = coins / CHUNKS
        full = set()
        while left > 1e-6:
            cand = [(B.prices(bk, live)[car] * (1 + bk["take"]), u) for u, bk in books.items() if u not in full]
            if not cand:
                break
            _, u = min(cand)
            bk = books[u]
            chunk = min(step, left)
            pre = chunk / (1 + bk["take"])                       # coins before the fee
            keep = (1 + bk["take"] * MAKER_CUT) / (1 + bk["take"])   # what stays in the book per all-in coin
            spend, d = B.max_buy(bk, car, live, pre, (1 + bk["take"] * MAKER_CUT))
            if spend < 1e-6:
                full.add(u)
                continue
            allin = spend * (1 + bk["take"])
            fee = spend * bk["take"]
            B.apply(bk, car, d, allin * keep)
            fills.append({"maker": u, "shares": d, "coins": allin, "fee": fee})
            left -= allin
            if spend < pre - 1e-6:
                full.add(u)
        return fills, books, coins - max(0.0, left)

    def _route_sell(self, m, car, shares):
        live = self.live_cars(m)
        books = {bk["maker"]: dict(bk, q=dict(bk["q"])) for bk in self._books(m, car, "sell")}
        fills, left = [], shares
        step = shares / CHUNKS
        full = set()
        while left > 1e-9:
            cand = [(B.prices(bk, live)[car] * (1 - bk["take"]), u) for u, bk in books.items() if u not in full]
            if not cand:
                break
            _, u = max(cand)
            bk = books[u]
            want = min(step, left)
            give = 1 - bk["take"] * MAKER_CUT              # what leaves the book per pre-fee coin
            s, proceeds = B.max_sell(bk, car, live, want, give)
            if s < 1e-9:
                full.add(u)
                continue
            fee = proceeds * bk["take"]
            B.apply(bk, car, -s, -proceeds * give)
            fills.append({"maker": u, "shares": s, "coins": proceeds - fee, "fee": fee})
            left -= s
            if s < want - 1e-9:
                full.add(u)
        return fills, books, shares - max(0.0, left)

    def trade(self, user, mid, car, side, coins=None, shares=None, limit=None):
        """Buy with `coins` (or about `shares` shares) or sell `shares` ("all"), routed across the books at the best
        all-in prices. limit: the worst average price per share (fees in) you accept. -> the trade record.
        A big order fills as far as the books' escrow allows; the rest is left unfilled (fill < asked)."""
        with self.lock:
            m = self.markets.get(mid)
            if not m:
                raise TradeError("no such market", 404)
            if m["status"] != "open":
                raise TradeError("this market is closed", 409)
            o = m["outcomes"].get(car)
            if not o:
                raise TradeError("that car isn't in this market", 400)
            w = self.wallet(user)
            p_before = o["p"]
            pos = m["pos"].setdefault(user, {}).setdefault(car, {"sh": 0.0, "cost": 0.0, "rz": 0.0})
            if side == "buy":
                if car not in self.live_cars(m):
                    raise TradeError("that car can't win any more", 409)
                if coins is None and shares is not None:
                    coins = float(shares) * max(self.quote_view(m, car)["ask"], 0.01)
                coins = round(float(coins or 0), 2)
                if coins < MIN_TRADE:
                    raise TradeError("spend at least %d coin" % MIN_TRADE)
                if coins > w["cash"] + 1e-9:
                    raise TradeError("you only have %d coins" % int(w["cash"]))
                fills, books, spent = self._route_buy(m, car, coins)
                sh = sum(f["shares"] for f in fills)
                if spent < MIN_TRADE or sh <= 0:
                    raise TradeError("no maker can take that bet right now (every book on %s is full)" % car, 409)
                price = spent / sh
                if limit is not None and price > float(limit) + 1e-9:
                    raise TradeError("the price moved to %d¢; try again" % round(price * 100), 409)
                spent = round(spent, 2)
                w["cash"] = round(w["cash"] - spent, 6)
                pos["sh"] += sh
                pos["cost"] += spent
                coins = spent
            elif side == "sell":
                held = pos["sh"]
                want = held if shares in ("all", None) else float(shares)
                if held <= 1e-9:
                    raise TradeError("you don't hold that car")
                if want <= 0 or want > held + 1e-6:
                    raise TradeError("you hold %.1f shares" % held)
                want = min(want, held)
                if car not in self.live_cars(m):
                    raise TradeError("that car is out: its shares are worth nothing now", 409)
                fills, books, sh = self._route_sell(m, car, want)
                got = sum(f["coins"] for f in fills)
                if sh <= 1e-9:
                    raise TradeError("no maker can buy those back right now", 409)
                price = got / sh
                if limit is not None and price < float(limit) - 1e-9:
                    raise TradeError("the price moved to %d¢; try again" % round(price * 100), 409)
                coins = round(got, 2)
                basis = pos["cost"] if sh >= held - 1e-9 else pos["cost"] * sh / held
                pos["rz"] = pos.get("rz", 0.0) + coins - basis          # realised profit on what was sold
                pos["cost"] -= basis
                pos["sh"] = 0.0 if sh >= held - 1e-9 else held - sh
                w["cash"] = round(w["cash"] + coins, 6)
            else:
                raise TradeError("side must be buy or sell")
            # commit the fills to the real books
            for f in fills:
                bk = m["books"][f["maker"]]
                nb = books[f["maker"]]
                bk["q"], bk["cash"] = nb["q"], nb["cash"]
                net = f["coins"] if side == "buy" else -f["coins"]
                bk["paid"][user] = round(bk["paid"].get(user, 0.0) + net, 6)
                bk["fees"] = bk.get("fees", 0.0) + f["fee"] * MAKER_CUT
                self.house["burned"] += f["fee"] * BURN_CUT
                bk["burn"] = bk.get("burn", 0.0) + f["fee"] * BURN_CUT
            self._refresh(m)
            m["volume"] = round(m["volume"] + coins, 2)
            m["trades"] += 1
            by = {}
            for f in fills:
                by[f["maker"]] = by.get(f["maker"], 0.0) + f["coins"]
            by = {u: round(v, 2) for u, v in by.items()}
            rec = {"t": round(self.clock(), 2), "user": user, "market": mid, "car": car, "side": side,
                   "shares": round(sh, 4), "price": round(price, 4), "coins": coins, "p": round(p_before, 4),
                   "makers": by}
            self._log(rec)
            self.recent.append(rec)
            del self.recent[:-60]
            self.save()
            return rec

    # ------------------------------------------------------------ views
    def public(self, m, user=None, hist=False):
        out = {k: m[k] for k in ("id", "kind", "race_id", "title", "status", "opened_at", "closed_at", "settled_at",
                                 "winner", "volume", "trades", "info")}
        rows = []
        for o in sorted(m["outcomes"].values(), key=lambda o: -o["p"]):
            v = self.quote_view(m, o["car"]) if m["status"] == "open" else {"ask": 0.0, "bid": 0.0}
            rows.append(dict(o, ask=round(v["ask"], 4), bid=round(v["bid"], 4),
                             holders=sum(1 for u in m["pos"].values() if (u.get(o["car"]) or {}).get("sh", 0) > 1e-9)))
        out["outcomes"] = rows
        books = []
        for u, bk in m.get("books", {}).items():
            if bk.get("legacy"):
                continue
            books.append({"maker": u, "take": bk["take"], "escrow": round(bk["escrow"], 2), "live": bk["live"],
                          "depth": bk["b"], "at_risk": round(max(0.0, B.worst_case(bk, self.live_cars(m))), 2),
                          "closed": bk["closed"], "error": bk.get("error")})
        out["books"] = sorted(books, key=lambda b: (b["maker"] == HOUSE, b["take"]))
        if m.get("maker_pnl"):
            out["maker_pnl"] = m["maker_pnl"]
        if user:
            out["mine"] = {car: {"sh": round(p["sh"], 4), "cost": round(p["cost"], 2)}
                           for car, p in (m["pos"].get(user) or {}).items() if p["sh"] > 1e-9}
            if m.get("pnl") and user in m["pnl"]:
                out["my_pnl"] = m["pnl"][user]
        if hist:
            out["hist"] = m["hist"]
        return out

    def leaderboard(self, users, n=20):
        with self.lock:
            rows = [{"user": u, "worth": round(self.net_worth(u), 1)} for u in users]
        return sorted(rows, key=lambda r: -r["worth"])[:n]

    def book_board(self):
        """The makers' standings and the house's books."""
        with self.lock:
            makers = []
            for u, mk in self.makers.items():
                if not mk.get("script") and mk["bond"] <= 0:
                    continue
                makers.append({"user": u, "bond": round(mk["bond"], 2), "locked": round(mk["locked"], 2),
                               "take": mk["take"], "depth": mk["b"], "pnl": round(mk.get("pnl", 0.0), 2),
                               "fees": round(mk.get("fees", 0.0), 2), "markets": mk.get("markets", 0),
                               "active": bool(mk.get("script")) and not mk.get("paused") and mk["bond"] >= MIN_BOND})
            return {"makers": sorted(makers, key=lambda r: -r["pnl"]), "hall": list(self.hall), "season": self.season,
                    "house": {"pnl": round(self.house["pnl"], 2), "burned": round(self.house["burned"], 2),
                              "minted": round(self.house["minted"], 2),
                              "today": self.house["days"].get(_day(self.clock()), 0.0)},
                    "rules": {"min_bond": MIN_BOND, "take_cap": TAKE_CAP, "house_take": HOUSE_TAKE,
                              "house_escrow": HOUSE_ESCROW, "house_day_cap": HOUSE_DAY_CAP,
                              "racing_escrow": RACING_ESCROW, "escrow_share": ESCROW_SHARE, "depth": DEPTH,
                              "fee_split": {"maker": MAKER_CUT, "burn": BURN_CUT},
                              "unbond_wait_h": UNBOND_WAIT_S / 3600}}

    def maker_view(self, user):
        with self.lock:
            mk = self.makers.get(user)
            if not mk:
                return None
            out = {k: mk.get(k) for k in ("bond", "locked", "take", "b", "share", "pnl", "fees", "markets", "unbonding",
                                          "unbond_at", "script", "paused", "hist")}
            out["free"] = round(mk["bond"] - mk["locked"], 2)
            out["active"] = bool(mk.get("script")) and not mk.get("paused") and mk["bond"] >= MIN_BOND
            return out

    def portfolio(self, user):
        with self.lock:
            w = self.wallet(user)
            open_pos, settled = [], []
            for m in sorted(self.markets.values(), key=lambda m: -m["opened_at"]):
                for car, p in (m["pos"].get(user) or {}).items():
                    o = m["outcomes"].get(car) or {}
                    row = {"market": m["id"], "title": m["title"], "kind": m["kind"], "car": car,
                           "color": o.get("color"), "shares": round(p["sh"], 3), "cost": round(p["cost"], 2),
                           "status": m["status"]}
                    if m["status"] in ("open", "closed"):
                        if p["sh"] <= 1e-9:
                            continue
                        bid = self.quote_view(m, car)["bid"] if m["status"] == "open" else 0.0
                        row.update(p=o.get("p", 0.0), value=round(p["sh"] * bid, 2), if_wins=round(p["sh"], 2))
                        open_pos.append(row)
                    elif p.get("result") is not None:
                        row.update(won=m.get("winner") == car, result=round(p["result"], 2))
                        settled.append(row)
            nw = self.net_worth(user)
            return {"cash": round(w["cash"], 2), "worth": round(nw, 2), "resets": w.get("resets", 0),
                    "can_reset": nw < RESET_TO, "open": open_pos, "settled": settled[:30],
                    "start": START, "reset_to": RESET_TO, "maker": self.maker_view(user)}
