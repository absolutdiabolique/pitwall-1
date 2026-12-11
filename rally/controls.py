"""Rally bot controls -> car inputs (strict, like Grand Prix API v2: bad values are ignored and explained in your log).

  throttle   -1..1   (negative = reverse when nearly stopped; while moving forward it brakes)
  brake      0..1    (ABS: the wheels never lock)
  steer      -1..1   (+ = left; x the car's steering lock, rate limited)
  handbrake  0..1 or bool   (locks the rear wheels above ~0.6: the way to rotate a car into a hairpin)
  gear       "auto" (default) or 1..6 to hold a gear (the gearbox still waits for the clutch: ~0.12 s)
  tyre       "gravel" | "tarmac" | "snow"   (fitted at the next stage start; the service park changes them)
  recover    True: the marshals put the car back on the road (only when nearly stopped); +10 s
  target_speed, line   the built-in driver (rally/autodrive.py), as in the Grand Prix
Grand Prix keys (drs, pit, ers, service, release) are accepted and ignored, so a GP v2 script loads unchanged.
"""
import math

from rally.car import TYRES

NUMERIC = {"throttle": (-1.0, 1.0), "brake": (0.0, 1.0), "steer": (-1.0, 1.0)}
IGNORED = {"drs", "pit", "ers", "service", "release"}
KNOWN = set(NUMERIC) | {"handbrake", "gear", "tyre", "tire", "recover", "target_speed", "line"} | IGNORED


def _number(v):
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    f = float(v)
    return f if math.isfinite(f) else None


def parse(c):
    out, warn = {}, []
    if not isinstance(c, dict):
        return {}, ["drive() must return a dict"]
    for k, (lo, hi) in NUMERIC.items():
        if k in c:
            f = _number(c[k])
            if f is None:
                warn.append("%s must be a number, got %r" % (k, c[k]))
            else:
                out[k] = lo if f < lo else hi if f > hi else f
    if "handbrake" in c:
        v = c["handbrake"]
        if isinstance(v, bool):
            out["handbrake"] = 1.0 if v else 0.0
        else:
            f = _number(v)
            if f is None:
                warn.append("handbrake must be a bool or 0..1, got %r" % (v,))
            else:
                out["handbrake"] = 0.0 if f < 0 else 1.0 if f > 1 else f
    if "gear" in c:
        v = c["gear"]
        if v is None or v == "auto":
            out["gear"] = None
        elif isinstance(v, int) and not isinstance(v, bool) and 1 <= v <= 6:
            out["gear"] = v
        else:
            warn.append("gear must be 'auto' or 1..6, got %r" % (v,))
    t = c.get("tyre", c.get("tire"))
    if t is not None:
        if isinstance(t, str) and t.lower() in TYRES:
            out["tyre"] = t.lower()
        elif not (isinstance(t, str) and t.lower() in ("soft", "medium", "hard", "inter", "wet")):
            warn.append("tyre must be one of %s, got %r" % ("/".join(TYRES), t))
    if "recover" in c:
        if isinstance(c["recover"], bool):
            out["recover"] = c["recover"]
        else:
            warn.append("recover must be True/False")
    unknown = sorted(str(k) for k in c if k not in KNOWN)
    if unknown:
        warn.append("unknown control(s) ignored: %s" % ", ".join(unknown[:8]))
    return out, warn
