"""Train the market models (P(car wins the race), P(car takes pole)) on rows from ml/extract.py.

Model: one small MLP scores each car from its feature row; a softmax over the cars in the same snapshot gives
the probabilities (a conditional-logit model with a neural utility). Fitted full-batch with L-BFGS on the
race-weighted log loss plus L2. Leave-races-out cross-validation picks the size and L2 against baselines
(uniform, linear); the winner is refitted on every race and written to static/models/winprob.json.

    python3 ml/train_winprob.py ml/data.npz static/models/winprob.json
"""
import json
import os
import sys
import time
from concurrent.futures import ProcessPoolExecutor

for _k in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS"):
    os.environ.setdefault(_k, "1")

import numpy as np  # noqa: E402
from scipy.optimize import minimize  # noqa: E402

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from markets import winprob as W  # noqa: E402


# ------------------------------------------------------------------ data
# Races from this id on (the current rules) count RECENT_WEIGHT times as much as older ones in training.
# 2026-12-03 afternoon: wrecked cars towed back with +30 s instead of retiring, 22-car fields, the new pit lane.
RECENT_FROM = os.environ.get("WINPROB_RECENT_FROM", "2026-12-03-1930")
RECENT_WEIGHT = float(os.environ.get("WINPROB_RECENT_WEIGHT", "3"))


class Groups:
    """Rows of many snapshots; group g is rows off[g]:off[g+1], its winner is row lab[g]."""

    def __init__(self, X, off, lab, race, w=None):
        self.X, self.off, self.lab, self.race = X, off, lab, race
        self.G = len(off) - 1
        self.gid = np.repeat(np.arange(self.G), np.diff(off))
        if w is None:                                   # every race counts the same, however many samples it has
            _, inv, cnt = np.unique(race, return_inverse=True, return_counts=True)
            w = 1.0 / cnt[inv]
            w = w * np.where(race.astype(str) >= RECENT_FROM, RECENT_WEIGHT, 1.0)
            w = w / w.sum()
        self.w = w

    def subset(self, gmask):
        idx = np.nonzero(gmask)[0]
        sizes = np.diff(self.off)[idx]
        off = np.concatenate([[0], np.cumsum(sizes)])
        rows = np.concatenate([np.arange(self.off[g], self.off[g + 1]) for g in idx])
        lab = off[:-1] + (self.lab[idx] - self.off[idx])
        return Groups(self.X[rows], off, lab, self.race[idx])


def load(path, kind):
    d = np.load(path, allow_pickle=False)
    g = Groups(d[f"{kind}_X"], d[f"{kind}_off"], d[f"{kind}_lab"], d[f"{kind}_race"])
    return g, d[f"{kind}_ph"], d[f"{kind}_left"]


# ------------------------------------------------------------------ model
def shapes_for(d, hidden):
    sizes = [d] + list(hidden) + [1]
    return [((sizes[i + 1], sizes[i]), (sizes[i + 1],)) for i in range(len(sizes) - 1)]


def unflatten(theta, shapes):
    out, i = [], 0
    for ws, bs in shapes:
        n = ws[0] * ws[1]
        Wm = theta[i:i + n].reshape(ws)
        i += n
        b = theta[i:i + bs[0]]
        i += bs[0]
        out.append((Wm, b))
    return out


def forward(params, Xs):
    hs = [Xs]
    for li, (Wm, b) in enumerate(params):
        a = hs[-1] @ Wm.T + b
        if li < len(params) - 1:
            a = np.tanh(a)
        hs.append(a)
    return hs


def group_probs(z, g):
    zmax = np.maximum.reduceat(z, g.off[:-1])
    e = np.exp(z - zmax[g.gid])
    se = np.add.reduceat(e, g.off[:-1])
    return e / se[g.gid], np.log(se) + zmax


def loss_grad(theta, shapes, Xs, g, lam):
    params = unflatten(theta, shapes)
    hs = forward(params, Xs)
    z = hs[-1][:, 0]
    p, lse = group_probs(z, g)
    nll = lse - z[g.lab]
    loss = float(np.dot(g.w, nll))
    dz = p * g.w[g.gid]
    dz[g.lab] -= g.w
    grads = []
    delta = dz[:, None]
    for li in range(len(params) - 1, -1, -1):
        Wm, b = params[li]
        gW = delta.T @ hs[li]
        gb = delta.sum(0)
        grads.append((gW, gb))
        if li > 0:
            delta = (delta @ Wm) * (1.0 - hs[li] ** 2)
    grads.reverse()
    reg = 0.0
    flat = []
    for (Wm, _), (gW, gb) in zip(params, grads):
        reg += lam * float((Wm ** 2).sum())
        flat.append((gW + 2 * lam * Wm).ravel())
        flat.append(gb)
    return loss + reg, np.concatenate(flat)


# Inputs whose effect has a known direction: -1 = can only lower a car's chances, +1 = can only raise them.
# Without this the Dec 3 model learned that a slower best lap *raises* the odds (a car slowed by a crash and a
# pit stop was priced at 60% from 14th). Enforced on the linear model (the one that ships).
SIGNS = {
    "race": {"gap_laps": -1, "gap_per_lap_left": -1, "pace_best": -1, "pace_last": -1, "quali_gap": -1,
             "pen": -1, "dmg": -1, "form": +1},
    "pole": {"q_gap": -1, "q_rank_frac": -1, "q_best_gap": -1, "form": +1},
}


def bounds_for(names, signs, shapes):
    """L-BFGS-B bounds: sign constraints on the linear model's weights, free everywhere else."""
    n = sum(ws[0] * ws[1] + bs[0] for ws, bs in shapes)
    b = [(None, None)] * n
    if len(shapes) == 1 and signs:
        for j, nm in enumerate(names):
            sg = signs.get(nm)
            if sg is not None:
                b[j] = (None, 0.0) if sg < 0 else (0.0, None)
    return b


def fit(g, hidden, lam, seed=0, maxiter=400, names=None, signs=None):
    mu = g.X.mean(0)
    sd = g.X.std(0)
    sd = np.where(sd < 1e-6, 1.0, sd)
    Xs = (g.X - mu) / sd
    shapes = shapes_for(g.X.shape[1], hidden)
    rng = np.random.default_rng(seed)
    theta0 = np.concatenate([np.concatenate([(rng.standard_normal(ws) / np.sqrt(ws[1]) * (0.5 if hidden else 0.0)).ravel(),
                                             np.zeros(bs)]) for ws, bs in shapes])
    bounds = bounds_for(names or [], signs, shapes) if signs else None
    r = minimize(loss_grad, theta0, args=(shapes, Xs, g, lam), jac=True, method="L-BFGS-B",
                 bounds=bounds, options={"maxiter": maxiter})
    return {"mu": mu, "sd": sd, "params": unflatten(r.x, shapes), "hidden": list(hidden), "lam": lam}


def predict(m, g):
    hs = forward(m["params"], (g.X - m["mu"]) / m["sd"])
    p, _ = group_probs(hs[-1][:, 0], g)
    return p


# ------------------------------------------------------------------ evaluation
def metrics(p, g, mask=None):
    """Race-weighted held-out log loss, Brier score and top-pick accuracy (optionally on some groups only)."""
    w = g.w.copy() if mask is None else np.where(mask, g.w, 0.0)
    if w.sum() <= 0:
        return None
    w = w / w.sum()
    pw = np.clip(p[g.lab], 1e-6, 1.0)
    y = np.zeros_like(p)
    y[g.lab] = 1.0
    brier = np.add.reduceat((p - y) ** 2, g.off[:-1])
    top = np.maximum.reduceat(p, g.off[:-1])
    acc = (p[g.lab] >= top - 1e-12).astype(float)
    n = np.diff(g.off)
    return {"logloss": float(np.dot(w, -np.log(pw))), "brier": float(np.dot(w, brier)),
            "acc": float(np.dot(w, acc)), "uniform_logloss": float(np.dot(w, np.log(n)))}


def _names(kind):
    return W.RACE_FEATURES if kind == "race" else W.POLE_FEATURES


def _cv_job(args):
    path, kind, hidden, lam, test_races = args
    g, _, _ = load(path, kind)
    te = np.isin(g.race, test_races)
    m = fit(g.subset(~te), hidden, lam, names=_names(kind), signs=SIGNS[kind])
    gt = g.subset(te)
    return test_races, predict(m, gt)


def cross_validate(path, kind, configs, folds=9, workers=8):
    g, ph, left = load(path, kind)
    races = np.unique(g.race)
    rng = np.random.default_rng(7)
    order = rng.permutation(races)
    fold_races = [list(order[i::folds]) for i in range(folds)]
    report = {}
    with ProcessPoolExecutor(workers) as ex:
        for name, (hidden, lam) in configs.items():
            t0 = time.time()
            p = np.zeros(len(g.X))
            for test_races, pt in ex.map(_cv_job, [(path, kind, hidden, lam, fr) for fr in fold_races]):
                te = np.isin(g.race, test_races)
                rows = np.concatenate([np.arange(g.off[i], g.off[i + 1]) for i in np.nonzero(te)[0]])
                p[rows] = pt
            rep = {"all": metrics(p, g)}
            if kind == "race":
                pre = np.isin(ph, ["quali", "grid"])
                rep["pre-race"] = metrics(p, g, pre)
                for lo, hi in ((0.66, 1.01), (0.33, 0.66), (0.1, 0.33), (0.0, 0.1)):
                    rep[f"laps left {lo:.0%}-{min(hi, 1):.0%}"] = metrics(p, g, (ph == "race") & (left >= lo) & (left < hi))
            else:
                for lo, hi in ((600, 1e9), (300, 600), (0, 300)):
                    rep[f"quali {lo // 60:.0f}-{min(hi, 900) // 60:.0f} min left"] = metrics(p, g, (left >= lo) & (left < hi))
            rep["calibration"] = calibration(p, g)
            rep["_p"] = p
            report[name] = rep
            print(f"  {kind} {name:<14} logloss {rep['all']['logloss']:.4f}  brier {rep['all']['brier']:.4f}  "
                  f"acc {rep['all']['acc']:.3f}  (uniform {rep['all']['uniform_logloss']:.4f})  {time.time() - t0:.0f}s", flush=True)
    return report


def calibration(p, g, bins=(0, .02, .05, .1, .2, .35, .5, .7, .9, 1.0001)):
    y = np.zeros_like(p)
    y[g.lab] = 1.0
    w = g.w[g.gid]
    out = []
    for lo, hi in zip(bins[:-1], bins[1:]):
        m = (p >= lo) & (p < hi)
        if w[m].sum() > 0:
            out.append({"bin": f"{lo:.2f}-{min(hi, 1):.2f}", "pred": float(np.average(p[m], weights=w[m])),
                        "actual": float(np.average(y[m], weights=w[m])), "rows": int(m.sum())})
    return out


def temperature(p, g):
    """The power T that makes held-out probabilities honest: p_i^T / sum_j p_j^T (T < 1 = less sure)."""
    lp = np.log(np.clip(p, 1e-12, 1.0))
    def nll(T):
        z = T * lp
        _, lse = group_probs(z, g)
        return float(np.dot(g.w, lse - z[g.lab]))
    Ts = np.linspace(0.1, 1.5, 141)
    return float(Ts[int(np.argmin([nll(T) for T in Ts]))])


def export(m, names, X, T=1.0):
    """Weights as JSON. Inputs that never varied in training (e.g. rain: replays don't record weather yet) get
    zero weight, so a value the model never saw can't swing the odds."""
    r6 = lambda a: [round(float(x), 6) for x in np.ravel(a)]  # noqa: E731
    params = [(Wm.copy(), b.copy()) for Wm, b in m["params"]]
    params[0][0][:, X.std(0) < 1e-6] = 0.0
    params[-1] = (params[-1][0] * T, params[-1][1] * T)          # calibrated: scores scaled by the temperature
    return {"features": names, "mu": r6(m["mu"]), "sd": r6(m["sd"]),
            "layers": [[[r6(row) for row in Wm], r6(b)] for Wm, b in params]}


HOLDOUT = int(os.environ.get("WINPROB_HOLDOUT", "4"))      # newest races held out to set the temperature


def forward_holdout(g, kind, hidden, lam, n=HOLDOUT):
    """Fit on every race before the newest n, predict those n: how the model does on races it has never seen,
    run after the ones it learned from (the way it is used live). -> (holdout groups, probabilities) or None."""
    races = np.unique(g.race.astype(str))
    if len(races) < n + 3 or n <= 0:
        return None
    te = np.isin(g.race.astype(str), races[-n:])
    m = fit(g.subset(~te), hidden, lam, names=_names(kind), signs=SIGNS[kind])
    gt = g.subset(te)
    return gt, predict(m, gt)


# With ~30 recorded races the nets overfit (Dec 2026 CV: linear 1.92 held-out log loss, best net 1.97, uniform
# 3.05), so the linear model ships until a net beats it; the JSON format is the same either way.
CONFIGS = {
    "linear": ((), 1e-4),
    "mlp8 l2=3e-2": ((8,), 3e-2),
    "mlp16 l2=1e-1": ((16,), 1e-1),
}


def main(path, out_path):
    out = {"version": 1, "trained": time.strftime("%Y-%m-%d %H:%M"), "report": {}}
    for kind, names in (("race", W.RACE_FEATURES), ("pole", W.POLE_FEATURES)):
        print(kind, "cross-validation (leave races out):", flush=True)
        rep = cross_validate(path, kind, CONFIGS)
        lin = rep["linear"]["all"]["logloss"]
        best = min(rep, key=lambda k: rep[k]["all"]["logloss"])
        if best != "linear" and rep[best]["all"]["logloss"] > lin - 0.002:     # the MLP has to earn its place
            best = "linear"
        if SIGNS.get(kind):         # the sign limits only bind a linear model: a net could undo them
            best = "linear"
        hidden, lam = CONFIGS[best]
        g, _, _ = load(path, kind)
        fh = forward_holdout(g, kind, hidden, lam)
        if fh is not None:          # the temperature comes from the newest races, not a random mix of old and new
            gh, ph = fh
            T = temperature(ph, gh)
            pT, _ = group_probs(T * np.log(np.clip(ph, 1e-12, 1.0)), gh)
            cal = {"T": T, "set": "newest %d races" % HOLDOUT, "raw": metrics(ph, gh), "raw_calibration": calibration(ph, gh),
                   "all": metrics(pT, gh), "calibration": calibration(pT, gh)}
        else:
            T = temperature(rep[best]["_p"], g)
            pT, _ = group_probs(T * np.log(np.clip(rep[best]["_p"], 1e-12, 1.0)), g)
            cal = {"T": T, "set": "cross-validation", "all": metrics(pT, g), "calibration": calibration(pT, g)}
        for r in rep.values():
            r.pop("_p", None)
        m = fit(g, hidden, lam, names=names, signs=SIGNS[kind])
        out[kind] = export(m, names, g.X, T)
        out["report"][kind] = {"chosen": best, "races": int(len(np.unique(g.race))), "snapshots": int(g.G),
                               "cv": rep, "calibrated": cal}
        raw = cal.get("raw", rep[best]["all"])
        print(f"{kind}: shipping {best}, temperature {T:.2f} ({cal['set']}): log loss {raw['logloss']:.4f} -> "
              f"{cal['all']['logloss']:.4f} (uniform {cal['all']['uniform_logloss']:.4f})", flush=True)
    with open(out_path, "w") as f:
        json.dump(out, f, separators=(",", ":"))
    print("wrote", out_path, os.path.getsize(out_path), "bytes")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "ml/data.npz",
         sys.argv[2] if len(sys.argv) > 2 else "static/models/winprob.json")
