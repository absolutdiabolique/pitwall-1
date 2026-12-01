"""Bot controls -> car inputs. v1 parsing is today's (lenient, frozen); v2 is strict and reports mistakes.

v2 controls (every key optional; a missing key means "off", exactly like v1):
  throttle  -1..1  (negative = reverse)      brake  0..1        steer  -1..1 (+ = left)
  drs       bool or 0..100                   ers    -1..1 (-1 = full harvest, +1 = full deploy)
  pit       bool  (keep True until you're in the pit lane)
  tyre      "soft" | "medium" | "hard" | "inter" | "wet"   (fitted at your next stop)
  service   {"tyres": 0|2|4, "compound": str, "repair": bool}   what the crew does at the stop
  release   bool or "auto"   leave the box (v2 bots drive their own pit stop)
  target_speed, line         the built-in driver (handled inside your bot process, see autodrive.py)
"""
import math

NUMERIC = {"throttle": (-1.0, 1.0), "brake": (0.0, 1.0), "steer": (-1.0, 1.0), "ers": (-1.0, 1.0)}
KNOWN = set(NUMERIC) | {"drs", "pit", "tyre", "tire", "service", "release", "target_speed", "line"}
COMPOUNDS = ("soft", "medium", "hard", "inter", "wet")


def _number(v):
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    f = float(v)
    return f if math.isfinite(f) else None


def parse_v2(c, compounds=COMPOUNDS):
    """Strictly parse a v2 bot's controls. Returns (controls, warnings). Bad values are ignored (treated as
    missing) and explained in `warnings`, which go to the bot's log."""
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
    if "drs" in c:
        v = c["drs"]
        if isinstance(v, bool):
            out["drs"] = 100.0 if v else 0.0
        else:
            f = _number(v)
            if f is None:
                warn.append("drs must be a bool or 0..100, got %r" % (v,))
            else:
                out["drs"] = 0.0 if f < 0 else 100.0 if f > 100 else f
    if "pit" in c:
        if isinstance(c["pit"], bool):
            out["pit"] = c["pit"]
        else:
            warn.append("pit must be True/False, got %r" % (c["pit"],))
    tyre = c.get("tyre", c.get("tire"))
    if tyre is not None:
        if isinstance(tyre, str) and tyre.lower() in compounds:
            out["tyre"] = tyre.lower()
        else:
            warn.append("tyre must be one of %s, got %r" % ("/".join(compounds), tyre))
    if "service" in c:
        sv = c["service"]
        if not isinstance(sv, dict):
            warn.append("service must be a dict like {'tyres': 4, 'repair': True}")
        else:
            s2 = {}
            if "tyres" in sv:
                if sv["tyres"] in (0, 2, 4) and not isinstance(sv["tyres"], bool):
                    s2["tyres"] = int(sv["tyres"])
                else:
                    warn.append("service.tyres must be 0, 2 or 4, got %r" % (sv["tyres"],))
            if "compound" in sv:
                if isinstance(sv["compound"], str) and sv["compound"].lower() in compounds:
                    s2["compound"] = sv["compound"].lower()
                else:
                    warn.append("service.compound must be one of %s" % "/".join(compounds))
            if "repair" in sv:
                if isinstance(sv["repair"], bool):
                    s2["repair"] = sv["repair"]
                else:
                    warn.append("service.repair must be True/False")
            out["service"] = s2
    if "release" in c:
        v = c["release"]
        if isinstance(v, bool) or v == "auto":
            out["release"] = v
        else:
            warn.append("release must be True/False or 'auto', got %r" % (v,))
    unknown = sorted(k for k in c if k not in KNOWN)
    if unknown:
        warn.append("unknown control(s) ignored: %s" % ", ".join(map(str, unknown[:8])))
    return out, warn
