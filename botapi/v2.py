"""API v2 state: everything v1 bots get (exactly), plus the v2 sensors the server adds to each tick.

The server puts the v2 extras in world["x2"] (v1 bots never look there, so their state is unchanged):
  x2.session              {type, race_id, lap, laps_total, time_left, flag, lights}
  x2.cars[id]             per-car extras: slot, tyre_age_laps, gap_ahead, gap_behind, car_ahead, car_behind,
                          race_gap, battery, ...  (merged into `me` and each entry of `cars`)
  x2.pit_lane             cars in the pit lane: [{id, status, u, speed}]
  x2.weather / x2.rules   (added as those features land)
"""
from botview import build_state

PUBLIC_EXTRAS = ("tyre_age_laps", "battery", "race_gap", "slot")   # what you can see about other cars


def build_state_v2(view, world, my_id, mem, team):
    st = build_state(view, world, my_id)
    if st is None:
        return None
    x2 = world.get("x2") or {}
    ext = x2.get("cars") or {}
    st["me"].update(ext.get(str(my_id), {}))
    for o in st["cars"]:
        e = ext.get(str(o["id"]))
        if e:
            for k in PUBLIC_EXTRAS:
                if k in e:
                    o[k] = e[k]
    st["api"] = 2
    st["session"] = x2.get("session", {})
    st["pit_lane"] = x2.get("pit_lane", [])
    for k in ("weather", "rules"):
        if k in x2:
            st[k] = x2[k]
    st["mem"] = mem
    st["team"] = team
    return st
