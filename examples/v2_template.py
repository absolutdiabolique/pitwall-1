"""PITWALL bot, API v2. One script drives both of your cars.

API = 2 unlocks everything v1 bots don't get:
    ers        -1..1   battery: +1 deploys up to 150 kW (4 MJ per lap), -1 harvests (free under braking)
    drs        True/False or 0..100 (only opens when you're within 1 s of the car ahead on a straight)
    pit        True to take the pit lane; then YOU drive the lane: brake to stop on your box mark
    service    {"tyres": 0|2|4, "compound": "soft"|..., "repair": True}   what the crew does at the stop
    release    True (leave now), "auto" (crew waits for a gap), or False (stay)
    target_speed / line   the built-in driver, if you'd rather only do strategy
New state (on top of everything in v1):
    state["me"]["ers"]      {soc (0..1), capacity_mj, deployed_lap_mj, deploy_left_mj}
    state["me"]["pit"]      while in the pit lane: {state, u, box_u, error_m, service_left_s, box_busy}
                            (one box per team: box_busy = your teammate is in it, you wait 12 m short)
    state["me"]  gap_ahead / gap_behind (s, the car physically ahead/behind), tyre_age_laps, slot, setup
    state["cars"][i]  battery (0..1), tyre_age_laps, race_gap
    state["session"]  {type, lap, laps_total, time_left, flag, race_id}
    state["pit_lane"], state["rules"], state["mem"] (saved for you), state["team"] (shared by your 2 cars)
Optional: def setup(ctx) -> {"downforce": 0..10, "drag": .., "battery": .., "tyres": .., "weight": ..}
(cost of each level L is L*L/4 + L, total <= 60), called in the break before each race.
Full docs: /docs/api/v2
"""
API = 2

import math

# ---- tuning knobs ----
GRIP_USE = 0.90       # fraction of the grip limit to drive at
BRAKE_USE = 0.85      # fraction of grip to plan braking with
LINE_GAIN = 350.0     # how hard to cut toward the apex (0 = drive the centerline)
PIT_WEAR = 0.72       # pit when tyre wear passes this
STINT_TYRE = "medium"

P = {}


def init(track, params):
    P.update(params)


def corner_speed(k, grip_factor):
    mu = P["mu"] * grip_factor * GRIP_USE
    den = abs(k) - mu * P["k_down"]
    if den <= 1e-6:
        return 120.0
    return min(120.0, math.sqrt(mu * P["g"] / den))


def drive(state):
    me = state["me"]
    ahead = state["ahead"]
    v = me["speed"]
    surf = P["surface"].get(me["surface"], 1.0)
    gf = me["tyre_grip_factor"] * (1 - 0.3 * me["damage"]) * (surf if surf < 0.9 else 1.0)

    # ---------- target speed: corner limits, then a backward braking pass ----------
    # (braking capacity shrinks when the tyres are also busy turning - friction circle)
    mu = P["mu"] * gf
    vmax = [corner_speed(p["curvature"], gf) for p in ahead]
    for i in range(len(ahead) - 2, -1, -1):
        vn = vmax[i + 1]
        g_av = mu * BRAKE_USE * (P["g"] + P["k_down"] * vn * vn)
        lat = vn * vn * abs(ahead[i + 1]["curvature"])
        a_b = math.sqrt(max(g_av * g_av - lat * lat, 0.15 * g_av * g_av)) + P["k_drag"] * vn * vn
        vmax[i] = min(vmax[i], math.sqrt(vn * vn + 2 * a_b * (ahead[i + 1]["d"] - ahead[i]["d"])))
    lead = min(1.0, v * 0.12 / 10.0)        # look ~0.12 s ahead to cover control latency
    target = vmax[0] + (vmax[1] - vmax[0]) * lead

    # ---------- racing line + traffic ----------
    look = max(12.0, min(48.0, 9.0 + 0.36 * v))
    i = min(len(ahead) - 2, int(look // 10))
    u = (look - ahead[i]["d"]) / 10.0
    pa, pb = ahead[i], ahead[i + 1]
    tx = pa["x"] + (pb["x"] - pa["x"]) * u
    ty = pa["y"] + (pb["y"] - pa["y"]) * u
    th = pa["heading"]
    k_here = max((p["curvature"] for p in ahead[i:i + 4]), key=abs)
    offset = max(-5.0, min(5.0, k_here * LINE_GAIN))

    for o in state["cars"]:
        if o["in_pit"] or o["ghost"]:
            continue
        if 0 < o["rel_x"] < 40 and abs(o["rel_y"]) < 4.0:
            closing = v - o["speed"]
            if closing > -1:
                side = 1 if o["lateral_offset"] < 0 else -1      # pass on the side with more room
                offset = max(-5.5, min(5.5, o["lateral_offset"] + side * 4.2))
            if o["rel_x"] < 14 and abs(o["rel_y"]) < 2.4:
                target = min(target, o["speed"] - 1.0)          # don't rear-end them

    tx += -math.sin(th) * offset
    ty += math.cos(th) * offset

    # ---------- pure pursuit steering ----------
    c, s = math.cos(me["heading"]), math.sin(me["heading"])
    dx, dy = tx - me["x"], ty - me["y"]
    fx = dx * c + dy * s
    fy = -dx * s + dy * c
    curv = 2 * fy / max(1.0, fx * fx + fy * fy)
    steer = math.atan(curv * P["wheelbase"]) / P["max_steer"]

    if abs(me["heading_error"]) > 1.3:      # facing the wrong way: turn around slowly
        target = min(target, 10.0)

    # ---------- pedals ----------
    if v < target - 0.8:
        throttle, brake = 1.0, 0.0
    elif v > target + 0.3:
        throttle, brake = 0.0, min(1.0, (v - target) / 2.0)
    else:
        throttle, brake = 0.5, 0.0
    # trail-brake: never ask the tyres for more than the friction circle allows
    grip = me["grip_now"]
    lat_need = v * v * abs(ahead[1]["curvature"])
    brake_cap = math.sqrt(max(0.0, grip * grip - lat_need * lat_need)) / (P["brake_limit"] * grip + 1e-6)
    brake = min(brake, max(0.15, brake_cap * 0.95))
    if me["sliding"]:                       # catch the slide: countersteer, off the pedals
        steer += 0.08 * me["v_lat"]
        throttle, brake = min(throttle, 0.2), min(brake, 0.3)

    # ---------- DRS: open on straights only ----------
    horizon = max(60.0, v * 1.2)
    straight = all(abs(p["curvature"]) < 1 / 600 for p in ahead if p["d"] <= horizon)
    drs = 100 if straight and brake == 0 else 0

    # ---------- strategy: tyres for the conditions, pit when worn or on the wrong tyres ----------
    wet = (state.get("weather") or {}).get("wetness", 0.0)
    want = "wet" if wet > 0.78 else "inter" if wet > 0.22 else STINT_TYRE
    tyre = me["tyre"]           # wrong tyres for the conditions (with a margin, so we don't flip-flop)
    wrong = ((tyre not in ("inter", "wet") and wet > 0.27) or (tyre == "inter" and (wet < 0.17 or wet > 0.83))
             or (tyre == "wet" and wet < 0.73))
    pit = me["tyre_wear"] > PIT_WEAR or me["damage"] > 0.45 or wrong

    # ---------- battery: deploy flat out on the straights, harvest under braking ----------
    ers = 0.0
    e = me.get("ers") or {}
    if brake > 0.05:
        ers = -1.0
    elif throttle >= 1.0 and e.get("soc", 0) > 0.05 and e.get("deploy_left_mj", 0) > 0:
        ers = 1.0

    out = {"throttle": throttle, "brake": brake, "steer": max(-1, min(1, steer)),
           "drs": drs, "pit": pit, "tyre": want, "ers": ers,
           "service": {"tyres": 4, "compound": want, "repair": True}, "release": "auto"}

    # ---------- pit lane (API v2: you stop the car on your box mark) ----------
    pl = me.get("pit")
    if pl and pl["state"] in ("pit_in", "pit_out"):
        # no limiter: stay under 80 km/h between the speed-limit lines or take a penalty
        lim = pl["speed_limit"] - 0.8
        v = pl["speed"]
        if pl["state"] == "pit_out":
            vt = lim if pl["u"] < pl["limit_to_u"] else 60.0
        else:
            togo = pl["box_u"] - pl["u"]              # metres to the box mark
            line = pl["limit_from_u"] - pl["u"]       # metres to the speed-limit line
            vt = min(math.sqrt(lim * lim + 2 * 14.0 * max(line - 0.12 * v, 0.0)), 60.0)   # brake early: 1 tick of latency
            vt = min(vt, math.sqrt(max(0.0, 2 * 7.0 * max(togo - 0.15, 0.0))))
            if togo < 0.3 and v < 0.6:
                vt = 0.0
        if v < vt - 0.3:
            out["throttle"], out["brake"] = 1.0, 0.0
        elif v > vt + 0.2:
            out["throttle"], out["brake"] = 0.0, min(1.0, (v - vt) / 1.5 + 0.4)
        else:
            out["throttle"], out["brake"] = 0.15, 0.0
        if vt == 0.0:
            out["throttle"], out["brake"] = 0.0, 1.0
    return out


def setup(ctx):
    """Called in the break before a race with the track (ctx["track"]). Spend the budget (cap 60)."""
    return {"downforce": 6, "drag": 5, "battery": 5, "tyres": 4, "weight": 5}
