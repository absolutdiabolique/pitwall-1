"""The optional built-in driver for API v2 bots.

Return {"target_speed": m/s, "line": metres left of the centreline} (either or both) instead of
throttle/brake/steer, and this turns it into inputs, inside your own bot process (same latency as your code).
  * line: the lateral offset to follow (number, + = left). Default 0 (the centreline).
  * target_speed: the speed to hold right now. If omitted, a safe speed for the corners ahead is used.
Any of throttle / brake / steer you also return wins over the built-in driver's value.
"""
import math


def safe_speed(state, margin=0.92):
    """A conservative speed for the next 400 m: corner speed from curvature and grip, plus braking distance."""
    p = state["params"]
    me = state["me"]
    mu = p["mu"] * me.get("tyre_grip_factor", 1.0) * margin
    g, kd = p["g"], p["k_down"]
    brake = 0.8 * mu * g + 8.0
    best = 1e9
    for a in state["ahead"]:
        k = abs(a["curvature"])
        den = k - mu * kd
        vc = math.sqrt(mu * g / den) if den > 1e-9 else 120.0
        best = min(best, math.sqrt(vc * vc + 2 * brake * max(0.0, a["d"] - 8.0)))
    return min(best, 120.0)


def apply(state, res):
    """Fill in throttle/brake/steer from target_speed/line if the bot asked for the built-in driver."""
    if "target_speed" not in res and "line" not in res:
        return res
    me, p = state["me"], state["params"]
    v = me["speed"]
    line = res.get("line", 0.0)
    line = float(line) if isinstance(line, (int, float)) and not isinstance(line, bool) and math.isfinite(line) else 0.0
    out = dict(res)
    if "steer" not in res:
        ld = min(45.0, max(10.0, 8.0 + 0.35 * v))
        ah = state["ahead"]
        i = min(len(ah) - 1, max(1, int(round(ld / 10.0))))
        a = ah[i]
        nx, ny = -math.sin(a["heading"]), math.cos(a["heading"])
        tx, ty = a["x"] + nx * line, a["y"] + ny * line
        dx, dy = tx - me["x"], ty - me["y"]
        alpha = math.atan2(dy, dx) - me["heading"]
        alpha = (alpha + math.pi) % (2 * math.pi) - math.pi
        dist = max(1.0, math.hypot(dx, dy))
        kappa = 2.0 * math.sin(alpha) / dist
        steer = math.atan(p["wheelbase"] * kappa) / p["max_steer"]
        out["steer"] = max(-1.0, min(1.0, steer))
    if "throttle" not in res and "brake" not in res:
        ts = res.get("target_speed")
        ts = float(ts) if isinstance(ts, (int, float)) and not isinstance(ts, bool) and math.isfinite(ts) else safe_speed(state)
        err = ts - v
        if err > 0.6:
            out["throttle"], out["brake"] = 1.0, 0.0
        elif err < -1.5:
            out["throttle"], out["brake"] = 0.0, max(0.15, min(1.0, -err / 10.0))
        else:
            out["throttle"], out["brake"] = max(0.0, min(1.0, 0.45 + 0.9 * err)), 0.0
    out.pop("target_speed", None)
    out.pop("line", None)
    return out
