"""PITWALL Markets: model-priced prediction markets on fake coins.

Every market is a question with one outcome per car ("Who wins Glacier Raceway?", "Who takes pole?"). A
share of an outcome pays 1 coin if that car wins and 0 otherwise. Prices come only from the win-probability
model (markets/winprob.py): you buy at the model's chance + 1¢ and sell at the chance - 1¢; trading never
moves the price. The server works out the chance afresh at the moment of every trade.

Pure bookkeeping: no sim or HTTP here. server.py decides when markets open, close and settle and passes in
the probabilities; everything is persisted under DATA_DIR/markets/.
"""
import json
import os
import threading
import time

START = 1000.0          # coins everyone starts with (and gets on the v1 -> markets switch)
RESET_TO = 100.0        # a player whose net worth is under this can reset to it, any time
SPREAD = 0.01           # buy at p + 1¢, sell at p - 1¢
MIN_TRADE = 1.0         # coins
HIST_EVERY = 10.0       # seconds between price-history points
KEEP = 40               # markets kept in markets.json (older ones are archived to their own file)


def ask_price(p):
    return min(1.0, p + SPREAD)


def bid_price(p):
    return max(0.0, p - SPREAD)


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
        self._dirty = False

    # ------------------------------------------------------------ persistence
    @property
    def wallets_path(self):
        return os.path.join(self.dir, "wallets.json")

    @property
    def markets_path(self):
        return os.path.join(self.dir, "markets.json")

    def load(self, users=(), legacy_bets=None):
        """Read state. The first boot gives every player START coins and archives the v1 betting pool."""
        with self.lock:
            w = _load_json(self.wallets_path, None)
            if w is None:
                if legacy_bets and os.path.exists(legacy_bets):
                    os.replace(legacy_bets, os.path.join(self.dir, "bets-v1-archive.json"))
                self.wallets = {u: {"cash": START, "resets": 0} for u in users}
                self.save_fn(self.wallets_path, {"v": 1, "users": self.wallets})
            else:
                self.wallets = w.get("users", {})
            m = _load_json(self.markets_path, {})
            self.markets = m.get("markets", {})
            self.recent = m.get("recent", [])

    def save(self):
        with self.lock:
            self.save_fn(self.wallets_path, {"v": 1, "users": self.wallets})
            live = sorted(self.markets.values(), key=lambda m: m["opened_at"])
            for m in live[:-KEEP]:                      # archive old markets: one file each
                if m["status"] in ("settled", "void"):
                    self.save_fn(os.path.join(self.dir, "%s.json" % m["id"]), m)
                    self.markets.pop(m["id"], None)
            self.save_fn(self.markets_path, {"markets": self.markets, "recent": self.recent[-60:]})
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
        """Cash plus every open position valued at what it would sell for now."""
        with self.lock:
            w = self.wallet(user)
            val = sum(pos["sh"] * bid_price(m["outcomes"][car]["p"]) for m, car, pos in self.positions(user)
                      if car in m["outcomes"])
            return w["cash"] + val

    def reset(self, user):
        """Back to RESET_TO coins, allowed whenever net worth is under it. Open positions are given up."""
        with self.lock:
            if self.net_worth(user) >= RESET_TO:
                raise TradeError("you can reset once you're under %d coins" % RESET_TO, 409)
            for m, car, pos in self.positions(user):
                m["pos"][user].pop(car, None)
            w = self.wallet(user)
            w["cash"] = RESET_TO
            w["resets"] = w.get("resets", 0) + 1
            self._log({"t": self.clock(), "user": user, "reset": RESET_TO})
            self.save()
            return w

    # ------------------------------------------------------------ market lifecycle
    def open(self, mid, kind, race_id, title, outcomes, probs, info=None):
        """outcomes: [{"car", "owner", "color", "api"}]; probs: {car: p}. No-op if it already exists."""
        with self.lock:
            if mid in self.markets:
                return self.markets[mid]
            now = self.clock()
            m = {"id": mid, "kind": kind, "race_id": race_id, "title": title, "status": "open",
                 "opened_at": now, "closed_at": None, "settled_at": None, "winner": None,
                 "outcomes": {}, "hist": {"t": [], "p": {}}, "pos": {}, "volume": 0.0, "trades": 0,
                 "info": info or {}}
            self.markets[mid] = m
            self.set_outcomes(mid, outcomes)
            self.update(mid, probs, force_hist=True)
            for o in m["outcomes"].values():
                o["p0"] = o["p"]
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
                else:
                    for k in ("color", "api"):
                        if o.get(k) is not None:
                            m["outcomes"][car][k] = o[k]

    def update(self, mid, probs, force_hist=False):
        """New model probabilities for an open market (cars missing from probs = 0, i.e. retired)."""
        with self.lock:
            m = self.markets.get(mid)
            if not m or m["status"] != "open":
                return
            for car, o in m["outcomes"].items():
                o["p"] = round(float(probs.get(car, 0.0)), 6)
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
            for car, o in m["outcomes"].items():
                o["p"] = 1.0 if car == winner else 0.0
            m.update(status="settled", winner=winner, settled_at=self.clock(), closed_at=m["closed_at"] or self.clock())
            self._log({"t": self.clock(), "market": mid, "settled": winner, "paid": round(sum(pay.values()), 2)})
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
    def trade(self, user, mid, car, side, p, coins=None, shares=None, limit=None):
        """Buy with `coins` (or a number of `shares`) at ask(p), or sell `shares` ("all") at bid(p).
        p is the model's probability for that car right now. limit: the worst price per share you accept.
        -> the trade record."""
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
            pos = m["pos"].setdefault(user, {}).setdefault(car, {"sh": 0.0, "cost": 0.0, "rz": 0.0})
            p = max(0.0, min(1.0, float(p)))
            o["p"] = round(p, 6)
            if side == "buy":
                if p <= 0.0:
                    raise TradeError("that car can't win any more", 409)
                price = ask_price(p)
                if limit is not None and price > float(limit) + 1e-9:
                    raise TradeError("the price moved to %d¢; try again" % round(price * 100), 409)
                if coins is None and shares is not None:
                    coins = float(shares) * price
                coins = round(float(coins or 0), 2)
                if coins < MIN_TRADE:
                    raise TradeError("spend at least %d coin" % MIN_TRADE)
                if coins > w["cash"] + 1e-9:
                    raise TradeError("you only have %d coins" % int(w["cash"]))
                sh = coins / price
                w["cash"] = round(w["cash"] - coins, 6)
                pos["sh"] += sh
                pos["cost"] += coins
            elif side == "sell":
                price = bid_price(p)
                if limit is not None and price < float(limit) - 1e-9:
                    raise TradeError("the price moved to %d¢; try again" % round(price * 100), 409)
                held = pos["sh"]
                sh = held if shares in ("all", None) else float(shares)
                if held <= 1e-9:
                    raise TradeError("you don't hold that car")
                if sh <= 0 or sh > held + 1e-6:
                    raise TradeError("you hold %.1f shares" % held)
                sh = min(sh, held)
                coins = round(sh * price, 2)
                basis = pos["cost"] if sh >= held - 1e-9 else pos["cost"] * sh / held
                pos["rz"] = pos.get("rz", 0.0) + coins - basis          # realised profit on what was sold
                pos["cost"] -= basis
                pos["sh"] = 0.0 if sh >= held - 1e-9 else held - sh
                w["cash"] = round(w["cash"] + coins, 6)
            else:
                raise TradeError("side must be buy or sell")
            m["volume"] = round(m["volume"] + coins, 2)
            m["trades"] += 1
            rec = {"t": round(self.clock(), 2), "user": user, "market": mid, "car": car, "side": side,
                   "shares": round(sh, 4), "price": round(price, 4), "coins": coins, "p": round(p, 4)}
            self._log(rec)
            self.recent.append(rec)
            del self.recent[:-60]
            self.save()
            return rec

    # ------------------------------------------------------------ views
    def public(self, m, user=None, hist=False):
        out = {k: m[k] for k in ("id", "kind", "race_id", "title", "status", "opened_at", "closed_at", "settled_at",
                                 "winner", "volume", "trades", "info")}
        out["outcomes"] = [dict(o, ask=round(ask_price(o["p"]), 4), bid=round(bid_price(o["p"]), 4),
                                holders=sum(1 for u in m["pos"].values() if (u.get(o["car"]) or {}).get("sh", 0) > 1e-9))
                           for o in sorted(m["outcomes"].values(), key=lambda o: -o["p"])]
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
                        row.update(p=o.get("p", 0.0), value=round(p["sh"] * bid_price(o.get("p", 0.0)), 2),
                                   if_wins=round(p["sh"], 2))
                        open_pos.append(row)
                    elif p.get("result") is not None:
                        row.update(won=m.get("winner") == car, result=round(p["result"], 2))
                        settled.append(row)
            return {"cash": round(w["cash"], 2), "worth": round(self.net_worth(user), 2), "resets": w.get("resets", 0),
                    "can_reset": self.net_worth(user) < RESET_TO, "open": open_pos, "settled": settled[:30],
                    "start": START, "reset_to": RESET_TO}
