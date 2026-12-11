"""Each rally bot's `state`, built inside the bot's own process from the shared world line (as in the Grand Prix).

The world line has every car's full record; this adds what is relative to you: other cars' positions relative to
your car, the road ahead (`ahead`), the next pace notes, and a lazy 36-ray lidar that sees trees, rocks, other cars
and the road edges.
"""
import math

import numpy as np

from botview import LazyRays

LIDAR_RAYS = 36
LIDAR_RANGE = 150.0
RAY_ANGLES = np.array([-math.pi + i * 2 * math.pi / LIDAR_RAYS for i in range(LIDAR_RAYS)])
_KINDS = ("edge", "tree", "rock", "car")
AHEAD_STEP = 10
AHEAD_N = 41                  # 0 .. 400 m


class RallyView:
    def __init__(self, track, tyres):
        self.t = track
        self.tyres = tyres or {}
        self.n = track["n"]
        self.ds = track["ds"]
        self.L = track.get("lap_length") or track["n"] * track["ds"]
        cl = np.array(track["centerline"], dtype=float)
        hd = np.array(track["heading"], dtype=float)
        hw = np.array(track["half_width"], dtype=float)
        nrm = np.stack([-np.sin(hd), np.cos(hd)], axis=1)
        self.left = cl + nrm * hw[:, None]
        self.right = cl - nrm * hw[:, None]
        trees = track.get("trees") or []
        self.tree_xy = np.array([[t[0], t[1]] for t in trees], dtype=float).reshape(-1, 2)
        self.tree_r = np.array([t[3] for t in trees], dtype=float)
        self.tree_kind = np.array([2 if t[5] == "rock" else 1 for t in trees], dtype=int)
        self.cell = 40.0
        grid = {}
        for k, (x, y) in enumerate(self.tree_xy.tolist()):
            grid.setdefault((int(x // self.cell), int(y // self.cell)), []).append(k)
        self.grid = {key: np.array(v, dtype=int) for key, v in grid.items()}
        self.notes = track.get("pacenotes") or []
        self.note_s = [nt["s"] for nt in self.notes]
        self.jump_lips = [j["s"] for j in track.get("jumps") or []]
        self.crest_tops = [c["s"] for c in track.get("crests") or []]
        self.narrows = [(nw["s0"], nw["s1"]) for nw in track.get("narrows") or []]

    def _trees_in(self, x, y, reach):
        c = self.cell
        r = int(reach // c) + 1
        cx, cy = int(x // c), int(y // c)
        parts = [self.grid[k] for k in ((gx, gy) for gx in range(cx - r, cx + r + 1) for gy in range(cy - r, cy + r + 1)) if k in self.grid]
        return np.concatenate(parts) if parts else np.zeros(0, dtype=int)

    def lidar(self, x, y, h, idx, others):
        """36 horizontal rays: the road edges (white lines), tree trunks, rocks and other cars' hitboxes"""
        ang = RAY_ANGLES + h
        dx, dy = np.cos(ang), np.sin(ang)
        best = np.full(LIDAR_RAYS, np.inf)
        kind = np.full(LIDAR_RAYS, -1)
        owner = [None] * LIDAR_RAYS
        # road edges: segments of the left and right edge lines within +-160 m
        w = 80
        ia = np.arange(idx - w, idx + w) % self.n                   # the loop: indices wrap
        ib = (ia + 1) % self.n
        A = np.concatenate([self.left[ia], self.right[ia]])
        B = np.concatenate([self.left[ib], self.right[ib]])
        segs = [(A, B, 0, None)]
        cars_a, cars_b, ids = [], [], []
        for o in others:
            if o["status"] not in ("running", "staged") or (o["x"] - x) ** 2 + (o["y"] - y) ** 2 > (LIDAR_RANGE + 5) ** 2:
                continue
            cs = [tuple(p) for p in o["hitbox"]["corners"]]
            cars_a += cs
            cars_b += cs[1:] + cs[:1]
            ids += [o["id"]] * 4
        if cars_a:
            segs.append((np.array(cars_a), np.array(cars_b), 3, ids))
        for A, B, kd, own in segs:
            if not len(A):
                continue
            E = B - A
            Q = A - (x, y)
            ex, ey, qx, qy = E[:, 0], E[:, 1], Q[:, 0], Q[:, 1]
            den = dx[:, None] * ey - dy[:, None] * ex
            den[np.abs(den) < 1e-9] = np.nan
            t = (qx * ey - qy * ex) / den
            u = (qx * dy[:, None] - qy * dx[:, None]) / den
            with np.errstate(invalid="ignore"):
                t[~((t > 0) & (t <= LIDAR_RANGE) & (u >= 0) & (u <= 1))] = np.inf
            j = t.argmin(axis=1)
            tb = t[np.arange(LIDAR_RAYS), j]
            better = tb < best
            best = np.where(better, tb, best)
            kind = np.where(better, kd, kind)
            if own is not None:
                jl = j.tolist()
                for r in np.nonzero(better)[0].tolist():
                    owner[r] = own[jl[r]]
            elif better.any():
                for r in np.nonzero(better)[0].tolist():
                    owner[r] = None
        # trees and rocks: ray / circle
        ks = self._trees_in(x, y, LIDAR_RANGE)
        if len(ks):
            P = self.tree_xy[ks] - (x, y)
            rr = self.tree_r[ks]
            near = (P[:, 0] ** 2 + P[:, 1] ** 2) < (LIDAR_RANGE + 2) ** 2
            ks, P, rr = ks[near], P[near], rr[near]
            if len(ks):
                b = dx[:, None] * P[:, 0] + dy[:, None] * P[:, 1]
                c = (P[:, 0] ** 2 + P[:, 1] ** 2 - rr ** 2)[None, :]
                disc = b * b - c
                with np.errstate(invalid="ignore"):
                    t = b - np.sqrt(disc)
                    t[~((disc >= 0) & (t > 0) & (t <= LIDAR_RANGE))] = np.inf
                j = t.argmin(axis=1)
                tb = t[np.arange(LIDAR_RAYS), j]
                better = tb < best
                best = np.where(better, tb, best)
                kind = np.where(better, self.tree_kind[ks][j], kind)
                for r in np.nonzero(better)[0].tolist():
                    owner[r] = None
        hit = np.isfinite(best)
        dist = np.where(hit, best, LIDAR_RANGE).tolist()
        kl = kind.tolist()
        return dist, [_KINDS[k] if h else "none" for k, h in zip(kl, hit.tolist())], owner

    def ahead(self, s0, tyre):
        """the road every 10 m for the next 400 m (round the loop and past the line)"""
        t = self.t
        n, ds, L = self.n, self.ds, self.L
        grip_t = self.tyres.get(tyre) or {}
        surfs = t["surfaces"]
        out = []
        for q in range(AHEAD_N):
            d = q * AHEAD_STEP
            s = (s0 + d) % L
            f = (s / ds) % n
            i = int(f) % n
            u = f - int(f)
            j = (i + 1) % n
            sf = t["surface"][i]
            lip = any(0 <= (js - s) % L < AHEAD_STEP for js in self.jump_lips)
            out.append({
                "d": d, "s": round(s, 1),
                "x": t["centerline"][i][0] + (t["centerline"][j][0] - t["centerline"][i][0]) * u,
                "y": t["centerline"][i][1] + (t["centerline"][j][1] - t["centerline"][i][1]) * u,
                "z": t["z"][i] + (t["z"][j] - t["z"][i]) * u,
                "heading": t["heading"][i], "curvature": t["curvature"][i],
                "half_width": t["half_width"][i], "width": 2 * t["half_width"][i],
                "surface": sf, "grip": surfs[sf]["mu"] * grip_t.get(sf, 1.0),
                "grade": t["grade"][i], "bank": t["bank"][i],
                "jump": lip, "crest": any(abs((cs - s + L / 2) % L - L / 2) < AHEAD_STEP / 2 for cs in self.crest_tops),
                "narrow": any(a <= s <= b for a, b in self.narrows),
                "tree_gap_left": t["tree_gap_left"][i], "tree_gap_right": t["tree_gap_right"][i],
                "line": s0 % L + d >= L,                            # past the start / finish line
            })
        return out

    def next_notes(self, s0, k=10):
        """the next k calls from s0, round the loop (dist < 0: you're in it now)"""
        L = self.L
        s0 = s0 % L
        out = []
        for nt in self.notes:
            d = nt["s"] - s0
            e = nt.get("s_end", nt["s"]) - s0
            if e < 0 and d < 0:                       # behind us this lap: comes up again next lap
                d += L
            o = dict(nt)
            o["dist"] = round(d, 1)
            out.append(o)
        out.sort(key=lambda o: o["dist"])
        return out[:k]


def build_state(view, world, my_id):
    me = None
    others = []
    for c in world["cars"]:
        if c["id"] == my_id:
            me = dict(c)
        else:
            others.append(dict(c))
    if me is None:
        return None
    idx = me.pop("_idx", 0)
    x, y, h = me["x"], me["y"], me["heading"]
    fx, fy = math.cos(h), math.sin(h)
    for o in others:
        o.pop("_idx", None)
        for k in ("wheels", "_priv"):
            o.pop(k, None)
        dx, dy = o["x"] - x, o["y"] - y
        o["rel_x"] = dx * fx + dy * fy
        o["rel_y"] = -dx * fy + dy * fx
        o["distance"] = math.hypot(dx, dy)
        L = view.L
        o["track_gap"] = (o["s"] - me["s"] + L / 2) % L - L / 2      # metres ahead (+) / behind (-) on the loop
        o["race_gap_m"] = o.get("dist", 0.0) - me.get("dist", 0.0)    # race distance (laps count)
        o["teammate"] = o["owner"] == me["owner"]
    seen = [{"status": o["status"], "x": o["x"], "y": o["y"], "id": o["id"], "hitbox": {"corners": o["hitbox"]["corners"]}}
            for o in others]
    return {
        "type": "tick", "tick": world["tick"], "t": world["t"], "dt": world["dt"], "api": 2,
        "me": me, "cars": others,
        "lidar": LazyRays((view, x, y, h, idx, seen)),
        "ahead": view.ahead(me["s"], me.get("tyre", "gravel")),
        "pacenotes": view.next_notes(me["s"]),
    }


def build_state_v2(view, world, my_id, mem, team):
    st = build_state(view, world, my_id)
    if st is None:
        return None
    x2 = world.get("x2") or {}
    st["session"] = x2.get("session", {})
    st["stage"] = x2.get("stage", {})
    st["rules"] = x2.get("rules", {})
    st["pit_lane"] = []
    st["weather"] = {"rain": 0.0, "wetness": 0.0, "grip": {}, "forecast": []}
    st["mem"] = mem
    st["team"] = team
    return st
