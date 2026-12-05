"""PITWALL market maker: a starting point.

Upload this on /markets (Maker tab), bond at least 5,000 coins, and set your take. From then on your book quotes
every market alongside any other makers (the house doesn't quote); each bet fills at whoever offers the best price after fees.

quote(state) returns your chance for each car. state has:
  market, kind ("race" | "pole"), phase ("break" | "quali" | "grid" | "race"), now
  cars:   [{"car", "owner", "out"}]          the cars in this market (out = retired, can't win)
  house:  {car: chance}                      the house model's chances right now
  snap:   the live race state, the same one the site shows (cars with laps, gaps, tyres, battery, penalties...)
  ratings:{owner: form}                      team form when the market opened
  book:   your own book in this market: {"q": {car: shares you've sold}, "cash", "escrow", "take", "depth"}

depth(state) (optional) sets how far each coin moves your price: bigger = deeper book, more risk per bet.
You never quote your own team's cars, and you can never lose more than the escrow you locked into a market.
quote() gets 100 ms. No network, no files.
"""
import math

TEMPERATURE = 0.7       # < 1 flattens the house model (it has been overconfident), > 1 sharpens it


def quote(state):
    house = state["house"]
    logits = {c: math.log(max(p, 1e-4)) * TEMPERATURE for c, p in house.items() if p > 0}
    top = max(logits.values())
    ex = {c: math.exp(v - top) for c, v in logits.items()}
    tot = sum(ex.values())
    return {c: v / tot for c, v in ex.items()}


def depth(state):
    # thinner books in the race itself, when the price moves fastest and late bettors know the most
    return 800 if state["phase"] == "race" else 2000
