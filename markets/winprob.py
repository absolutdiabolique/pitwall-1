"""Win-probability models for the markets: P(car wins the race) and P(car takes pole).

One small neural net scores every car from its own numbers and its place in the field; a softmax over the
field turns the scores into probabilities that sum to 1. The same features and weights run in the browser
(static/js/winprob.js), so the odds on the site are exactly the odds the server trades at.

Inputs are snapshot-shaped dicts (what /api/snapshot and the live socket carry), so they can be built from
the live sim, from the browser's copy of the state, or from a race replay (ml/extract.py):
    snap = {"cars": [{name, laps, s, st, tyre, wear, dmg, last, best, stops, pitreq, bat, pen, age}, ...],
            "quali": {car name: best valid quali lap}, "weather": {"rain", "wetness"} or None, "now": epoch s,
            "race": {"laps_total", "type", "quali_ends_at"}}
"""
import json
import math
import os

TYPES = ("classic", "power", "technical", "street", "flowing", "mixed")
TYRES = ("soft", "medium", "hard", "inter", "wet")
PIT = ("pit_in", "boxed", "pit_out")

RACE_FEATURES = [
    "gap_laps", "gap_per_lap_left", "rank_frac", "is_leader", "ahead_m", "behind_m",
    "laps_left_frac", "laps_left_log", "s_frac",
    "pace_best", "pace_last", "has_best", "quali_gap", "has_quali",
    "wear", "dmg", "age", "stops", "pitreq", "pen", "in_pit",
    "api2", "bat", "rain", "wet", "n_cars", "form",
] + ["tyre_" + t for t in TYRES] + ["type_" + t for t in TYPES]

POLE_FEATURES = [
    "q_gap", "q_has_time", "q_rank_frac", "q_best_gap", "q_has_best", "q_time_left", "q_on_track",
    "api2", "rain", "wet", "n_cars", "form",
] + ["type_" + t for t in TYPES]


def _f(v, d=0.0):
    try:
        v = float(v)
    except (TypeError, ValueError):
        return d
    return v if math.isfinite(v) else d


def _median(xs):
    xs = sorted(xs)
    if not xs:
        return None
    n = len(xs)
    return xs[n // 2] if n % 2 else 0.5 * (xs[n // 2 - 1] + xs[n // 2])


def _team_quali(snap):
    """Team -> best valid quali lap (only #1 cars qualify; the grid holds for the team's other cars)."""
    out = {}
    for name, t in (snap.get("quali") or {}).items():
        t = _f(t, None)
        if t is None or t <= 0:
            continue
        team = str(name).split("#")[0]
        out[team] = min(t, out.get(team, 1e9))
    return out


def team_form(results, n=10, prior=2.0):
    """Each team's recent form, 0..1, from past results (results.json dicts, oldest first): teams are ranked
    by their best car in each race (1 = won it, 0 = last team), averaged over the last n races and pulled
    toward 0.5 by `prior` races' worth of 'unknown'. The server sends this to browsers as snap["ratings"]."""
    hist = {}
    for res in results:
        if not res or res.get("abandoned"):
            continue
        best = {}
        for r in res.get("rows") or []:
            if r.get("pos") and r.get("owner"):
                best[r["owner"]] = min(best.get(r["owner"], 1e9), int(r["pos"]))
        teams = sorted(best, key=lambda t: best[t])
        if len(teams) < 2:
            continue
        for i, t in enumerate(teams):
            hist.setdefault(t, []).append(1.0 - i / (len(teams) - 1))
    return {t: round((sum(v[-n:]) + 0.5 * prior) / (len(v[-n:]) + prior), 4) for t, v in hist.items()}


def _form(snap, c):
    """The team's recent form, 0..1 (1 = always wins), from snap["ratings"]; 0.5 when unknown."""
    r = (snap.get("ratings") or {}).get(str(c.get("owner") or str(c.get("name", "")).split("#")[0]))
    return _f(r, 0.5)


def pre_race_snap(entries, snap, L):
    """Before lights out (break, qualifying, grid): every entered car lined up on the grid at lap 0, in quali
    order (then form), so the race model prices the race from qualifying and form alone.
    entries: [{"name", "owner", "api"}] for every car in the race (the #2 cars sit in the garage during quali)."""
    tq = _team_quali(snap)
    rat = snap.get("ratings") or {}
    def key(e):
        t = tq.get(e["owner"])
        num = int(str(e["name"]).rsplit("#", 1)[-1]) if "#" in str(e["name"]) else 1
        return (0 if t else 1, t or 0.0, -_f(rat.get(e["owner"]), 0.5), e["owner"], num)
    grid = sorted(entries, key=key)
    cars = []
    for i, e in enumerate(grid):
        cars.append({"name": e["name"], "owner": e["owner"], "laps": 0, "s": -(14.0 + 9.0 * i), "st": "track",
                     "tyre": "medium", "wear": 0.0, "dmg": 0.0, "age": 0, "stops": 0, "pen": 0.0,
                     "bat": 1.0 if e.get("api") == 2 else None, "last": None, "best": None})
    return dict(snap, cars=cars)


def _context(snap):
    race = snap.get("race") or {}
    wx = snap.get("weather") or {}
    typ = race.get("type") or "classic"
    return {"rain": _f(wx.get("rain")), "wet": _f(wx.get("wetness")), "type": typ if typ in TYPES else "mixed"}


def race_features(snap, L):
    """-> (names of the cars that can still win, feature rows). Retired cars are left out (probability 0)."""
    L = float(L)
    race = snap.get("race") or {}
    total = max(1, int(_f(race.get("laps_total"), 50)))
    cars = [c for c in snap.get("cars") or [] if c.get("st") != "retired"]
    if not cars:
        return [], []
    prog = {c["name"]: _f(c.get("laps")) * L + _f(c.get("s")) for c in cars}
    # a lap-0 car in the pit lane is a pit-lane starter: its box is just past the line, ahead of the
    # grid, but it starts behind everyone on track (else it "leads" for the first seconds of a race)
    on_track = [prog[c["name"]] for c in cars if c.get("st") not in PIT]
    if on_track:
        last = min(on_track)
        for c in cars:
            if c.get("st") in PIT and _f(c.get("laps")) == 0:
                prog[c["name"]] = min(prog[c["name"]], last - 1.0)
    lead = max(prog.values())
    left = max(0.0, total * L - lead) / L                      # laps the leader still has to run
    order = sorted(cars, key=lambda c: -prog[c["name"]])
    rank = {c["name"]: i for i, c in enumerate(order)}
    bests = [_f(c.get("best"), None) for c in cars]
    bests = [b for b in bests if b and b > 0]
    lasts = [_f(c.get("last"), None) for c in cars]
    lasts = [b for b in lasts if b and b > 0]
    mb, ml = _median(bests), _median(lasts)
    tq = _team_quali(snap)
    pole = min(tq.values()) if tq else None
    ctx = _context(snap)
    n = len(cars)
    rows = []
    for c in cars:
        nm = c["name"]
        i = rank[nm]
        gap = (lead - prog[nm]) / L
        ahead = (prog[order[i - 1]["name"]] - prog[nm]) if i > 0 else 0.0
        behind = (prog[nm] - prog[order[i + 1]["name"]]) if i + 1 < n else 0.0
        best, last = _f(c.get("best"), None), _f(c.get("last"), None)
        q = tq.get(str(c.get("owner") or nm.split("#")[0]))
        st = c.get("st")
        bat = c.get("bat")
        f = {
            "gap_laps": min(gap, 5.0),
            "gap_per_lap_left": min(gap / (left + 0.5), 5.0),
            "rank_frac": i / max(1, n - 1),
            "is_leader": 1.0 if i == 0 else 0.0,
            "ahead_m": min(ahead, 2000.0) / 1000.0,
            "behind_m": min(behind, 2000.0) / 1000.0,
            "laps_left_frac": left / total,
            "laps_left_log": math.log1p(left),
            "s_frac": (_f(c.get("s")) % L) / L,
            "pace_best": max(-0.2, min(0.2, (best - mb) / mb)) if best and mb else 0.0,
            "pace_last": max(-0.2, min(0.5, (last - ml) / ml)) if last and ml else 0.0,
            "has_best": 1.0 if best else 0.0,
            "quali_gap": max(0.0, min(0.2, (q - pole) / pole)) if q and pole else 0.0,
            "has_quali": 1.0 if q else 0.0,
            "wear": _f(c.get("wear")),
            "dmg": _f(c.get("dmg")),
            "age": min(_f(c.get("age")), 60.0) / 10.0,
            "stops": min(_f(c.get("stops")), 6.0),
            "pitreq": 1.0 if c.get("pitreq") else 0.0,
            "pen": min(_f(c.get("pen")), 60.0) / 10.0,
            "in_pit": 1.0 if st in PIT else 0.0,
            "api2": 0.0 if bat is None else 1.0,
            "bat": _f(bat),
            "rain": ctx["rain"],
            "wet": ctx["wet"],
            "n_cars": n / 20.0,
            "form": _form(snap, c),
        }
        tyre = c.get("tyre")
        for t in TYRES:
            f["tyre_" + t] = 1.0 if tyre == t else 0.0
        for t in TYPES:
            f["type_" + t] = 1.0 if ctx["type"] == t else 0.0
        rows.append([f[k] for k in RACE_FEATURES])
    return [c["name"] for c in cars], rows


def pole_features(snap, L=None):
    """Qualifying: only each team's #1 car runs. -> (#1 car names, feature rows)."""
    race = snap.get("race") or {}
    cars = [c for c in snap.get("cars") or [] if int(_f(c.get("num"), 1)) == 1 or str(c.get("name", "")).endswith("#1")]
    if not cars:
        return [], []
    q = {k: _f(v, None) for k, v in (snap.get("quali") or {}).items()}
    times = {c["name"]: q.get(c["name"]) for c in cars}
    valid = sorted(t for t in times.values() if t)
    pole = valid[0] if valid else None
    bests = [b for b in (_f(c.get("best"), None) for c in cars) if b and b > 0]
    mb = min(bests) if bests else None
    ends, now = _f(race.get("quali_ends_at"), None), _f(snap.get("now"), None)
    tl = max(0.0, min(1.0, (ends - now) / 900.0)) if ends and now else 1.0
    ctx = _context(snap)
    n = len(cars)
    rows = []
    for c in cars:
        t = times[c["name"]]
        b = _f(c.get("best"), None)
        rk = valid.index(t) / max(1, n - 1) if t else 1.0
        f = {
            "q_gap": max(0.0, min(0.2, (t - pole) / pole)) if t and pole else 0.2,
            "q_has_time": 1.0 if t else 0.0,
            "q_rank_frac": rk,
            "q_best_gap": max(0.0, min(0.2, (b - mb) / mb)) if b and mb else 0.2,
            "q_has_best": 1.0 if b else 0.0,
            "q_time_left": tl,
            "q_on_track": 1.0 if c.get("st") == "track" else 0.0,
            "api2": 0.0 if c.get("bat") is None else 1.0,
            "rain": ctx["rain"],
            "wet": ctx["wet"],
            "n_cars": n / 20.0,
            "form": _form(snap, c),
        }
        for ty in TYPES:
            f["type_" + ty] = 1.0 if ctx["type"] == ty else 0.0
        rows.append([f[k] for k in POLE_FEATURES])
    return [c["name"] for c in cars], rows


# ---------------------------------------------------------------- the net (pure Python: ~22 cars, a few µs each)
def scores(model, rows):
    mu, sd = model["mu"], model["sd"]
    layers = model["layers"]           # [[W (out x in), b], ...]; tanh between layers, linear last
    out = []
    for r in rows:
        h = [(x - m) / s for x, m, s in zip(r, mu, sd)]
        for li, (W, b) in enumerate(layers):
            h = [sum(w * x for w, x in zip(row, h)) + bb for row, bb in zip(W, b)]
            if li < len(layers) - 1:
                h = [math.tanh(v) for v in h]
        out.append(h[0])
    return out


def softmax(zs):
    if not zs:
        return []
    m = max(zs)
    e = [math.exp(z - m) for z in zs]
    tot = sum(e)
    return [v / tot for v in e]


def predict(models, kind, snap, L):
    """-> {car name: probability} for kind "race" or "pole" (retired cars absent = 0)."""
    model = models.get(kind) if models else None
    names, rows = (race_features if kind == "race" else pole_features)(snap, L)
    if not names:
        return {}
    if model is None:                  # no trained model yet: every car level
        return {n: 1.0 / len(names) for n in names}
    return dict(zip(names, softmax(scores(model, rows))))


def market_probs(models, kind, phase, snap, entries, ratings, L):
    """The odds of a market right now. kind "race" | "pole"; phase: the race weekend's phase (snap["race"]["phase"]);
    entries: the market's cars [{"name", "owner", "api"}]; ratings: team form frozen when the market opened.
    Before lights out the race is priced from the grid (quali order); before qualifying, pole from form alone."""
    snap = dict(snap, ratings=ratings or {})
    if kind == "race":
        if phase == "race":
            return predict(models, "race", snap, L)
        q = snap.get("quali") if phase in ("quali", "grid") else {}     # in the break: last race's times, not ours
        return predict(models, "race", pre_race_snap(entries, dict(snap, quali=q or {}), L), L)
    if phase == "quali":
        return predict(models, "pole", snap, L)
    cars = [{"name": e["name"], "owner": e["owner"], "num": 1, "st": "boxed", "best": None,
             "bat": 1.0 if e.get("api") == 2 else None} for e in entries]
    race = dict(snap.get("race") or {}, quali_ends_at=None)
    return predict(models, "pole", dict(snap, cars=cars, quali={}, race=race), L)


_MODELS = {"path": None, "mtime": None, "models": None}


def load(path):
    """The trained weights (static/models/winprob.json), reloaded when the file changes."""
    try:
        mt = os.path.getmtime(path)
    except OSError:
        return None
    if _MODELS["path"] != path or _MODELS["mtime"] != mt:
        with open(path) as f:
            _MODELS.update(path=path, mtime=mt, models=json.load(f))
    return _MODELS["models"]
