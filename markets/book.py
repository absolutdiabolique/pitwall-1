"""The maths of one market maker's book: model-anchored LMSR with a hard cap on what the maker can lose.

A book quotes every car of one market. Its price for car i is its model's chance skewed by what it has sold:

    price_i = p_i * exp(q_i / b) / sum_j p_j * exp(q_j / b)

p is the maker's latest quote (sums to 1 over the cars still running), q[i] the net shares of car i it has sold
in this market, b its depth (bigger = prices move less per coin). Buying moves the price up as you fill, so a
fixed price can never be farmed without limit. It is the LMSR cost function C(q) = b ln sum p_j e^(q_j/b) with a
base (p) that the maker may move between trades; the inventory skew carries over when it does.

cash is the net coins the book has taken in from players. If car i wins the book owes q[i] and keeps cash, so its
worst case is max_i q[i] - cash over the cars that can still win. Every fill is clipped so that this never goes over
the escrow the maker locked up for the market: the maker can never lose more than it put down.

Pure functions on plain dicts so the router can try fills on a copy and commit only if the whole order fits.
"""
import math

P_MIN = 0.005       # a quote is clamped to [0.5%, 99.5%] per car before it is used


def normalise(probs, cars):
    """A maker's raw quote -> {car: p} over `cars` (the ones that can still win), clamped and summing to 1.
    Cars the maker didn't quote get P_MIN (and the caller marks them closed for buying)."""
    raw = {}
    for c in cars:
        try:
            v = float(probs.get(c, 0.0))
        except (TypeError, ValueError):
            v = 0.0
        raw[c] = v if v == v and v > 0 else 0.0
    tot = sum(raw.values())
    if tot <= 0:
        return {c: 1.0 / len(cars) for c in cars} if cars else {}
    p = {c: min(1 - P_MIN, max(P_MIN, v / tot)) for c, v in raw.items()}
    tot = sum(p.values())
    return {c: v / tot for c, v in p.items()}


def prices(bk, live):
    """-> {car: marginal price} for the cars in `live` (the others are out: price 0)."""
    b = bk["b"]
    q = bk["q"]
    p = bk["p"]
    logs = {c: math.log(max(p.get(c, P_MIN), 1e-12)) + q.get(c, 0.0) / b for c in live}
    if not logs:
        return {}
    top = max(logs.values())
    ex = {c: math.exp(v - top) for c, v in logs.items()}
    tot = sum(ex.values())
    return {c: v / tot for c, v in ex.items()}


def cost_of_shares(pi, d, b):
    """Coins (before fee) to buy d shares of a car whose price is pi; negative d = selling (-> minus proceeds)."""
    if d == 0:
        return 0.0
    x = d / b
    if x > 0:       # b ln(1 - pi + pi e^x), written to stay finite for big x
        return b * (x + math.log(pi + (1 - pi) * math.exp(-x)))
    return b * math.log(1 - pi + pi * math.exp(x))


def shares_for_coins(pi, coins, b):
    """Shares that `coins` (before fee) buys at price pi: the inverse of cost_of_shares for d > 0."""
    if coins <= 0:
        return 0.0
    y = coins / b
    # e^y - 1 + pi over pi, in logs so big orders don't overflow
    return b * (y + math.log((1 - math.exp(-y) * (1 - pi)) / pi))


def worst_case(bk, live):
    """What the book loses if the worst car (for it) wins: max q over live cars - cash. Negative = sure profit."""
    q = bk["q"]
    if not live:
        return -bk["cash"]
    return max(q.get(c, 0.0) for c in live) - bk["cash"]


def apply(bk, car, d, coins_in):
    """Record a fill: the book sold d shares of car (negative = bought back) and took coins_in (negative = paid)."""
    bk["q"][car] = bk["q"].get(car, 0.0) + d
    bk["cash"] += coins_in


def max_buy(bk, car, live, coins, keep):
    """Largest spend <= coins (before fee) on car that keeps the book within escrow. keep: the share of each coin
    paid that stays in the book (1 + take * (1 - burn)). -> (spend, shares)."""
    b = bk["b"]
    pi = prices(bk, live)[car]
    room = bk["escrow"]

    def ok(c):
        d = shares_for_coins(pi, c, b)
        q = dict(bk["q"])
        q[car] = q.get(car, 0.0) + d
        return max(q.get(x, 0.0) for x in live) - (bk["cash"] + c * keep) <= room + 1e-9, d

    good, d = ok(coins)
    if good:
        return coins, d
    lo, hi = 0.0, coins
    for _ in range(40):
        mid = (lo + hi) / 2
        if ok(mid)[0]:
            lo = mid
        else:
            hi = mid
    return lo, shares_for_coins(pi, lo, b)


def max_sell(bk, car, live, shares, give):
    """Largest number of shares <= shares the book can buy back without going over escrow. give: the share of the
    proceeds that leaves the book (1 - take * (1 - burn)). -> (shares, proceeds before fee)."""
    b = bk["b"]
    pi = prices(bk, live)[car]
    room = bk["escrow"]

    def ok(s):
        proceeds = -cost_of_shares(pi, -s, b)
        q = dict(bk["q"])
        q[car] = q.get(car, 0.0) - s
        return max(q.get(x, 0.0) for x in live) - (bk["cash"] - proceeds * give) <= room + 1e-9, proceeds

    good, pr = ok(shares)
    if good:
        return shares, pr
    lo, hi = 0.0, shares
    for _ in range(40):
        mid = (lo + hi) / 2
        if ok(mid)[0]:
            lo = mid
        else:
            hi = mid
    return lo, -cost_of_shares(pi, -lo, b)
