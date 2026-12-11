"""PITWALL Markets: trader-priced prediction markets on fake coins (an LMSR market maker per market).

Every market is a question with one outcome per car ("Who wins Glacier Raceway?", "Who takes pole?"). A share of an
outcome pays 1 coin if that car wins and 0 otherwise. Players can't open markets: the server opens one "who wins" and
one "who takes pole" market per race.

Prices are set by trading (the LMSR idea from TurtlesMaster1's PR #1). Each market is a logarithmic market scoring
rule market maker: a car's price is softmax(ln p0 + q / b) over the shares traders hold (q), so every buy pushes that
car's price up and every sell pushes it down, and prices always sum to 1. A market opens at the win-probability
model's odds (p0); after that the model only says which cars are out of the race (they can't be bought, and drop out
of the price). The house funds the market maker, and its worst case is b ln n coins per market: no fixed price for
anyone to farm, so no more printing coins. The maths is in markets/book.py.

Pure bookkeeping: no sim or HTTP here. server.py decides when markets open, close and settle; everything is persisted
under DATA_DIR/markets/.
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
MIN_TRANSFER = 1.0      # coins
SEND_MIN_AGE = 3 * 86400  # an account can send coins once it's this old (stops new alts funnelling START to a main)
SEND_DAY_CAP = 2000.0     # coins a player can send in any 24 hours
HIST_EVERY = 10.0       # seconds between price-history points
KEEP = 40               # markets kept in markets.json (older ones are archived to their own file)
LIQUIDITY = 1000.0      # LMSR b: bigger = prices move less per coin. The house can lose at most b ln(cars) a market
                        # (~3,100 with 22 cars). PR #1 used 400 for 1,000-coin wallets; wallets are 10,000 now.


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


def _cents(p):
    c = p * 100
    return ("%.1f" % c) if c < 10 else str(round(c))


class TradeError(Exception):
    def __init__(self, msg, status=400):
        super().__init__(msg)
        self.status = status


class Markets:
    def __init__(self, folder, clock=time.time, save=_save_json):
        self.dir = folder
        os.makedirs(folder, exist_ok=True)
        self.clock = clock
        self.save_fn = save
        self.lock = threading.RLock()
        self.wallets = {}       # user -> {"cash": coins, "resets": n}
        self.markets = {}       # market id -> market (see open())
        self.recent = []        # last trades, newest last (for the ticker)
        self.house = {"pnl": 0.0, "minted": 0.0}   # what the house's market makers made or lost, all markets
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
            for k in ("pnl", "minted"):
                self.house[k] = (bk.get("house") or {}).get(k, 0.0)
            self.hall = bk.get("hall", [])
            if bk.get("makers"):
                self._refund_makers(bk["makers"])
            if self.season < SEASON:
                self.new_season(users)

    def _refund_makers(self, makers):
        """The maker-exchange version kept player market makers' coins in book.json ("makers"): a bond (the escrow
        locked in open markets is part of it) plus anything still unbonding. That version is gone, so each maker
        gets all of it back as cash, once: save() writes book.json without "makers". Players who bought from a
        maker's book keep their shares; the market maker that replaced the books pays them out."""
        for user, mk in makers.items():
            back = round(float(mk.get("bond") or 0.0) + float(mk.get("unbonding") or 0.0), 6)
            if back <= 0:
                continue
            w = self.wallets.setdefault(user, {"cash": START, "resets": 0})
            w["cash"] = round(w["cash"] + back, 6)
            self._log({"t": self.clock(), "user": user, "bond_refund": back})
        self.save()

    def new_season(self, users=()):
        """Everyone back to START. Markets still running are void (stakes refunded, then reset anyway), and every
        balance of at least HALL_MIN goes into the hall of fame for good."""
        with self.lock:
            self.save_fn(os.path.join(self.dir, "wallets-season%d.json" % self.season),     # a copy, just in case
                         {"v": 1, "season": self.season, "users": self.wallets})
            for mid, m in list(self.markets.items()):
                if m["status"] in ("open", "closed"):
                    self.void(mid, "season reset")
            rows = sorted(((u, self.net_worth(u)) for u in self.wallets), key=lambda r: -r[1])
            when = time.strftime("%Y-%m-%d", time.gmtime(self.clock()))
            for rank, (u, worth) in enumerate(rows, 1):
                if worth >= HALL_MIN:
                    self.hall.append({"season": self.season, "user": u, "worth": round(worth, 0), "rank": rank,
                                      "ended": when})
            for u in set(self.wallets) | set(users):
                self.wallets[u] = {"cash": START, "resets": 0}
            self.house.update(pnl=0.0, minted=0.0)
            self._log({"t": self.clock(), "season": SEASON, "hall": [h for h in self.hall if h["season"] == self.season]})
            self.season = SEASON
            self.save()

    def _upgrade(self, m):
        """Older markets get an "mm" (market maker) record:
        - from the maker-exchange version (books): the house book becomes the market maker as it was;
        - from the fixed-price version: a market maker that owes exactly what players hold, at the last price, with
          b so large the price can't move. Either way they settle exactly as they would have."""
        if "mm" in m:
            return
        hb = (m.get("books") or {}).get("house")
        if hb and not hb.get("legacy"):
            m["mm"] = {"p": hb["p"], "q": hb["q"], "b": hb["b"], "cash": hb["cash"], "paid": hb.get("paid", {})}
        else:
            q = {}
            for cars in m["pos"].values():
                for car, p in cars.items():
                    q[car] = q.get(car, 0.0) + p["sh"]
            m["mm"] = {"p": {c: o.get("p") or B.P_MIN for c, o in m["outcomes"].items()}, "q": q, "b": 1e12,
                       "cash": 0.0, "paid": {}, "legacy": True}
        m.pop("books", None)
        m.setdefault("out", [c for c, o in m["outcomes"].items() if o.get("out")])

    def save(self):
        with self.lock:
            self.save_fn(self.wallets_path, {"v": 1, "season": self.season, "users": self.wallets})
            live = sorted(self.markets.values(), key=lambda m: m["opened_at"])
            for m in live[:-KEEP]:                      # archive old markets: one file each
                if m["status"] in ("settled", "void"):
                    self.save_fn(os.path.join(self.dir, "%s.json" % m["id"]), m)
                    self.markets.pop(m["id"], None)
            self.save_fn(self.markets_path, {"markets": self.markets, "recent": self.recent[-60:]})
            self.save_fn(self.book_path, {"house": self.house, "hall": self.hall})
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

    def sell_value(self, m, car, sh):
        """What `sh` shares would sell for right now (so buying can't pump your own net worth); 0 if the car is out.
        A closed market (waiting for its result) is valued at its last price."""
        if sh <= 1e-9 or car in m.get("out", []) or car not in m["outcomes"]:
            return 0.0
        if m["status"] != "open" or m["mm"].get("legacy"):
            return sh * m["outcomes"][car].get("p", 0.0)
        pi = self.prices(m).get(car, 0.0)
        return max(0.0, -B.cost_of_shares(pi, -sh, m["mm"]["b"]))

    def net_worth(self, user):
        """Cash plus every open position valued at what it would sell for now."""
        with self.lock:
            w = self.wallet(user)
            return w["cash"] + sum(self.sell_value(m, car, pos["sh"]) for m, car, pos in self.positions(user))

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

    # ------------------------------------------------------------ market lifecycle
    def live_cars(self, m):
        out = set(m.get("out", []))
        return [c for c in m["outcomes"] if c not in out]

    def prices(self, m):
        """{car: price} for the cars still in it (they sum to 1)."""
        return B.prices(m["mm"], self.live_cars(m))

    def open(self, mid, kind, race_id, title, outcomes, probs, info=None):
        """outcomes: [{"car", "owner", "color", "api"}]; probs: the model's {car: p}, the opening odds.
        No-op if it already exists."""
        with self.lock:
            if mid in self.markets:
                return self.markets[mid]
            now = self.clock()
            m = {"id": mid, "kind": kind, "race_id": race_id, "title": title, "status": "open",
                 "opened_at": now, "closed_at": None, "settled_at": None, "winner": None,
                 "outcomes": {}, "hist": {"t": [], "p": {}}, "pos": {}, "volume": 0.0, "trades": 0,
                 "info": info or {}, "out": [],
                 "mm": {"p": {}, "q": {}, "b": LIQUIDITY, "cash": 0.0, "paid": {}}}
            self.markets[mid] = m
            cars = [o["car"] for o in outcomes]
            m["mm"]["p"] = B.normalise(probs or {}, cars) if cars else {}
            self.set_outcomes(mid, outcomes)
            self.update(mid, probs, force_hist=True)
            for o in m["outcomes"].values():
                o["p0"] = o["p"]
            self.save()
            return m

    def set_outcomes(self, mid, outcomes):
        """Add cars that joined (a team uploaded a bot after the market opened); never removes any.
        A late entry starts at the floor price."""
        with self.lock:
            m = self.markets[mid]
            for o in outcomes:
                car = o["car"]
                if car not in m["outcomes"]:
                    m["outcomes"][car] = {"car": car, "owner": o.get("owner"), "color": o.get("color"),
                                          "api": o.get("api"), "p": 0.0, "p0": None, "out": False}
                    m["mm"]["p"].setdefault(car, B.P_MIN)
                else:
                    for k in ("color", "api"):
                        if o.get(k) is not None:
                            m["outcomes"][car][k] = o[k]
            self._reprice(m)

    def _reprice(self, m):
        pr = self.prices(m)
        for car, o in m["outcomes"].items():
            o["out"] = car in m.get("out", [])
            o["p"] = round(pr.get(car, 0.0), 6)

    def update(self, mid, probs=None, force_hist=False):
        """Record the price history. Prices come only from trading; the model just says which cars are out of the
        race (a car it gives 0 can't be bought any more and drops out of the price)."""
        with self.lock:
            m = self.markets.get(mid)
            if not m or m["status"] != "open":
                return
            if probs is not None:
                m["out"] = [c for c in m["outcomes"] if float(probs.get(c, 0.0)) <= 0.0]
            self._reprice(m)
            now = self.clock()
            h = m["hist"]
            if force_hist or not h["t"] or now - h["t"][-1] >= HIST_EVERY:
                n = len(h["t"])
                h["t"].append(round(now, 1))
                for car, o in m["outcomes"].items():
                    h["p"].setdefault(car, [None] * n).append(round(o["p"], 4))
                self._dirty = True

    def close(self, mid, reason=None):
        with self.lock:
            m = self.markets.get(mid)
            if m and m["status"] == "open":
                m["status"] = "closed"
                m["closed_at"] = self.clock()
                if reason:
                    m["info"]["closed_because"] = reason
                self.save()

    def settle(self, mid, winner):
        """Pay 1 coin a share on the winner. -> {user: payout}."""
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
            mm = m["mm"]
            if not mm.get("legacy"):
                house = mm["cash"] - mm["q"].get(winner, 0.0)
                self.house["pnl"] = round(self.house["pnl"] + house, 2)
                m["house_pnl"] = round(house, 2)
            for car, o in m["outcomes"].items():
                o["p"] = 1.0 if car == winner else 0.0
            m.update(status="settled", winner=winner, settled_at=self.clock(), closed_at=m["closed_at"] or self.clock())
            self._log({"t": self.clock(), "market": mid, "settled": winner, "paid": round(sum(pay.values()), 2),
                       "house": m.get("house_pnl")})
            self.save()
            return pay

    def void(self, mid, reason=None):
        """Refund what everyone still has in (the cost of the shares they hold); sales made already stand."""
        with self.lock:
            m = self.markets.get(mid)
            if not m or m["status"] in ("settled", "void"):
                return {}
            refunds = {}
            for user, cars in m["pos"].items():
                net = sum(p["cost"] for p in cars.values())
                if net > 0:
                    self.wallet(user)["cash"] += net
                refunds[user] = net
                for p in cars.values():
                    p["result"] = p.get("rz", 0.0)
                m.setdefault("pnl", {})[user] = round(sum(p["result"] for p in cars.values()), 2)
            m.update(status="void", settled_at=self.clock(), closed_at=m["closed_at"] or self.clock())
            if reason:
                m["info"]["void_because"] = reason
            self._log({"t": self.clock(), "market": mid, "void": reason})
            self.save()
            return refunds

    # ------------------------------------------------------------ trading
    def trade(self, user, mid, car, side, coins=None, shares=None, limit=None):
        """Buy `coins` worth (or a number of `shares`) of a car, or sell `shares` ("all"), against the market maker.
        The price moves with every trade. limit: the worst average price per share you accept. -> the trade record."""
        with self.lock:
            m = self.markets.get(mid)
            if not m:
                raise TradeError("no such market", 404)
            if m["status"] != "open" or m["mm"].get("legacy"):
                raise TradeError("this market is closed", 409)
            o = m["outcomes"].get(car)
            if not o:
                raise TradeError("that car isn't in this market", 400)
            mm = m["mm"]
            w = self.wallet(user)
            p_before = o["p"]
            pos = m["pos"].setdefault(user, {}).setdefault(car, {"sh": 0.0, "cost": 0.0, "rz": 0.0})
            if car in m.get("out", []):
                raise TradeError("that car can't win any more" if side == "buy"
                                 else "that car is out: its shares are worth nothing now", 409)
            pi = self.prices(m)[car]
            b = mm["b"]
            if side == "buy":
                if coins is None and shares is not None:
                    coins = B.cost_of_shares(pi, float(shares), b)
                coins = round(float(coins or 0), 2)
                if coins < MIN_TRADE:
                    raise TradeError("spend at least %d coin" % MIN_TRADE)
                if coins > w["cash"] + 1e-9:
                    raise TradeError("you only have %d coins" % int(w["cash"]))
                sh = B.shares_for_coins(pi, coins, b)
                price = coins / sh
                if limit is not None and price > float(limit) + 1e-9:
                    raise TradeError("the price moved to %s¢; try again" % _cents(price), 409)
                B.apply(mm, car, sh, coins)
                w["cash"] = round(w["cash"] - coins, 6)
                pos["sh"] += sh
                pos["cost"] += coins
            elif side == "sell":
                held = pos["sh"]
                sh = held if shares in ("all", None) else float(shares)
                if held <= 1e-9:
                    raise TradeError("you don't hold that car")
                if sh <= 0 or sh > held + 1e-6:
                    raise TradeError("you hold %.1f shares" % held)
                sh = min(sh, held)
                coins = round(max(0.0, -B.cost_of_shares(pi, -sh, b)), 2)
                price = coins / sh if sh else 0.0
                if limit is not None and price < float(limit) - 1e-9:
                    raise TradeError("the price moved to %s¢; try again" % _cents(price), 409)
                basis = pos["cost"] if sh >= held - 1e-9 else pos["cost"] * sh / held
                pos["rz"] = pos.get("rz", 0.0) + coins - basis          # realised profit on what was sold
                pos["cost"] -= basis
                pos["sh"] = 0.0 if sh >= held - 1e-9 else held - sh
                B.apply(mm, car, -sh, -coins)
                w["cash"] = round(w["cash"] + coins, 6)
            else:
                raise TradeError("side must be buy or sell")
            net = coins if side == "buy" else -coins
            mm["paid"][user] = round(mm["paid"].get(user, 0.0) + net, 6)
            self._reprice(m)
            m["volume"] = round(m["volume"] + coins, 2)
            m["trades"] += 1
            rec = {"t": round(self.clock(), 2), "user": user, "market": mid, "car": car, "side": side,
                   "shares": round(sh, 4), "price": round(price, 4), "coins": coins, "p": round(p_before, 4),
                   "p_after": round(o["p"], 4)}
            self._log(rec)
            self.recent.append(rec)
            del self.recent[:-60]
            self.save()
            return rec

    def transfer(self, src, dst, coins, users=None, since=None, exempt=False):
        """Send coins from one player's wallet to another's (from PR #1). users: the accounts that exist (dst must
        be one); since: when src's account was made (None: one of the original accounts). Coins are conserved.
        Anti-farming guards (Dec 2026, an alt sent its START and 13 resets' worth to a main): new accounts can't send,
        an account that has reset this season can't send (reset coins are free money), and at most SEND_DAY_CAP
        coins go out per 24 hours. exempt: a player race control vouches for (server TRUSTED): none of those guards."""
        with self.lock:
            try:
                coins = round(float(coins), 2)
            except (TypeError, ValueError):
                raise TradeError("amount must be a number")
            if not coins >= MIN_TRANSFER:
                raise TradeError("send at least %d coin" % MIN_TRANSFER)
            dst = str(dst or "").strip().lower()
            if users is not None and dst not in users:
                raise TradeError("no such player", 404)
            if dst == src:
                raise TradeError("that's you")
            now = self.clock()
            if not exempt and since is not None and now - since < SEND_MIN_AGE:
                raise TradeError("new accounts can send coins once they're %d days old" % (SEND_MIN_AGE // 86400), 403)
            w = self.wallet(src)
            if not exempt and w.get("resets", 0):
                raise TradeError("you've reset this season, so you can't send coins until the next one", 403)
            if coins > w["cash"] + 1e-9:
                raise TradeError("you only have %d coins" % int(w["cash"]))
            sent = [s for s in w.get("sent", []) if now - s[0] < 86400]
            left = SEND_DAY_CAP - sum(s[1] for s in sent)
            if not exempt and coins > left + 1e-9:
                raise TradeError("you can send %d more coins today (%d a day)" % (max(0, int(left)), SEND_DAY_CAP), 429)
            w["sent"] = sent + [[round(now, 2), coins]]
            w["cash"] = round(w["cash"] - coins, 6)
            d = self.wallet(dst)
            d["cash"] = round(d["cash"] + coins, 6)
            rec = {"t": round(self.clock(), 2), "user": src, "to": dst, "coins": coins}
            self._log(dict(rec, transfer=True))
            self.save()
            return rec

    # ------------------------------------------------------------ views
    def public(self, m, user=None, hist=False):
        out = {k: m[k] for k in ("id", "kind", "race_id", "title", "status", "opened_at", "closed_at", "settled_at",
                                 "winner", "volume", "trades", "info")}
        out["outcomes"] = [dict(o, holders=sum(1 for u in m["pos"].values() if (u.get(o["car"]) or {}).get("sh", 0) > 1e-9))
                           for o in sorted(m["outcomes"].values(), key=lambda o: -o["p"])]
        out["liquidity"] = None if m["mm"].get("legacy") else m["mm"]["b"]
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

    def board(self):
        """The hall of fame and the house's running total (GET /api/book)."""
        with self.lock:
            return {"hall": list(self.hall), "season": self.season, "start": START, "liquidity": LIQUIDITY,
                    "house": {"pnl": round(self.house["pnl"], 2), "minted": round(self.house["minted"], 2)}}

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
                        row.update(p=o.get("p", 0.0), value=round(self.sell_value(m, car, p["sh"]), 2),
                                   if_wins=round(p["sh"], 2))
                        open_pos.append(row)
                    elif p.get("result") is not None:
                        row.update(won=m.get("winner") == car, result=round(p["result"], 2))
                        settled.append(row)
            nw = self.net_worth(user)
            return {"cash": round(w["cash"], 2), "worth": round(nw, 2), "resets": w.get("resets", 0),
                    "can_reset": nw < RESET_TO, "open": open_pos, "settled": settled[:30],
                    "start": START, "reset_to": RESET_TO}
