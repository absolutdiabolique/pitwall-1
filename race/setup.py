"""Car setup under a cost cap (API v2). Five stats, integer levels 0..10; level 5 is today's car.

    downforce   more grip in corners, a little more drag      k_down x (0.94 + 0.012 L), wing drag x (1 + 0.010 (L-5))
    drag        aero efficiency: less drag, more top speed    k_drag x (1.06 - 0.012 L)
    battery     ERS capacity, but batteries weigh             2.0 + 0.3 L MJ,  +6 kg per MJ above 2
    tyres       tyre management: slower wear                  wear x (1.12 - 0.024 L)
    weight      lighter car (every 10 kg is ~0.2 s/lap)       mass +12 - 2.4 L kg

Each stat costs L^2/4 + L; the total must be <= 60 (all fives = 56.25). v1 bots always run the neutral car
with no battery. Mass also scales downforce, drag and collisions (heavier = slower everywhere).
"""
STATS = ("downforce", "drag", "battery", "tyres", "weight")
CAP = 60.0
NEUTRAL = {k: 5 for k in STATS}
BASE_MASS = 800.0


def cost(levels):
    return sum(L * L / 4.0 + L for L in levels.values())


def validate(setup):
    """-> (levels dict, error or None). Missing stats default to 5."""
    if not isinstance(setup, dict):
        return None, "setup must be a dict of {stat: level}"
    out = dict(NEUTRAL)
    for k, v in setup.items():
        if k not in STATS:
            return None, "unknown setup stat %r (use %s)" % (k, ", ".join(STATS))
        if isinstance(v, bool) or not isinstance(v, int) or not 0 <= v <= 10:
            return None, "%s must be a whole number 0..10, got %r" % (k, v)
        out[k] = v
    c = cost(out)
    if c > CAP + 1e-9:
        return None, "setup costs %.2f; the cap is %.0f" % (c, CAP)
    return out, None


def effects(levels):
    """Physics multipliers for a validated setup."""
    d, r, b, t, w = (levels[k] for k in STATS)
    battery_mj = 2.0 + 0.3 * b
    return {
        "k_down": 0.94 + 0.012 * d,
        "k_drag": (1.06 - 0.012 * r) * (1 + 0.010 * (d - 5)),
        "ers_capacity": battery_mj * 1e6,
        "mass": BASE_MASS + 6.0 * (battery_mj - 2.0) + 12.0 - 2.4 * w,
        "wear": 1.12 - 0.024 * t,
    }
