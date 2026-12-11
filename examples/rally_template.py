"""PITWALL Rally: a starter bot. It gets round; making it fast (and brave in traffic) is your job.

A stage is a race: the whole field on a two-wide grid, five lights, then 25 laps of a closed loop of forest road.

Deploy it on /rally (Bot tab), or test it at home: `python -m rally.local examples/rally_template.py`.

drive(state) is called 20 times a second while your car is on a stage and returns your controls:
  throttle -1..1, brake 0..1, steer -1..1 (+ = left), handbrake 0..1, gear "auto" | 1..6,
  tyre "gravel" | "tarmac" | "snow" (for the next stage), recover True (marshals put you back on the road, +10 s)
Or return {"target_speed": m/s, "line": metres left of centre} and the built-in driver fills in the pedals and wheel.

What's in state (the full list is on /rally/docs):
  state["me"]        your car: x y z, heading, speed, v_long v_lat vz, yaw_rate pitch roll, airborne air_time,
                     s (metres round the loop from the line, wraps), lateral_offset (+ = left), half_width,
                     course_error, surface, grip_now, wheels[4] (contact, compression, load, slip_angle_deg ...),
                     gear rpm, damage, laps, laps_total, lap_time, last_lap, best_lap, position, gap_ahead,
                     car_ahead, progress (race distance), distance_to_finish, start_in, status ...
  state["ahead"]     the road every 10 m for 400 m: d, curvature, half_width, surface, grip, grade, bank,
                     jump, crest, narrow, tree_gap_left / right (metres from the road edge to the first tree)
  state["pacenotes"] the co-driver's next calls: {"type": "corner", "dir": "left", "severity": 1..6, "dist": m, ...}
  state["lidar"]     36 rays (every 10 deg, 0 = straight ahead): {"angle", "dist", "hit": edge|tree|rock|car|none}
  state["cars"]      everyone else: rel_x / rel_y (relative to your car), track_gap (metres ahead + / behind -
                     on the road), lateral_offset, speed, status ...
  state["track"]     the whole loop: centerline, z, heading, curvature, half_width, surface, trees, jumps ...
                     (point n-1 joins point 0: index everything modulo n)
  state["stage"], state["session"], state["rules"], state["mem"] (yours to keep between stages)
"""
import math

AGGRESSION = 0.80        # how close to the limit the speed planner drives (higher = faster, and more trees)
GRIP_USE = 0.85          # the share of the surface's grip a car really gets mid-corner (load transfer, bumps)
LOOK = 260               # metres of road the speed planner reads
G = 9.81

T = {}                   # the stage, from init()


def init(track, params):
    T.clear()
    T.update(track=track, params=params, n=track["n"], ds=track["ds"],
             k=track["curvature"], hw=track["half_width"], surf=track["surface"])
    # smooth the curvature over +-6 m: what the car actually has to follow (round the loop)
    k = track["curvature"]
    n = len(k)
    T["ks"] = [sum(k[(i + d) % n] for d in range(-3, 4)) / 7 for i in range(n)]
    # speed limits for the road's features, per road point: jumps (land on the downslope, not flat past it),
    # crests (don't take off) and bumpy sections (keep the wheels on the ground)
    cap = {}
    ds = track["ds"]

    def limit(s0, s1, v):
        for q in range(int(s0 / ds), int(s1 / ds) + 1):
            cap[q % n] = min(cap.get(q % n, 99.0), v)
    for j in track.get("jumps", []):
        limit(j["s"] - j["ramp"] - 4, j["s"] + 2, jump_speed(j))
    for c in track.get("crests", []):
        limit(c["s"] - 8, c["s"] + 6, max(14.0, min(30.0, 1.1 * math.sqrt(G * c["radius"]))))
    for b in track.get("bumps", []):
        limit(b["s0"] - 5, b["s1"], max(13.0, 24.0 - (b["amplitude"] - 0.10) * 85))
    T["cap"] = cap
    T["line"] = 0.0


def jump_speed(j, hard=-3.0):
    """the fastest take-off that still lands on the downslope gently: fly a point from the lip (ramp angle at
    the top) and find where it meets the landing; the speed into the ground across the slope must stay above `hard`"""
    H, D, Lr, Ll = j["height"], j["drop"], j["ramp"], j["land"]
    th = math.atan(1.6 * H / Lr)
    def ground(x):
        u = max(0.0, min(1.0, x / Ll))
        return H - (H + D) * u * u * (3 - 2 * u), (H + D) * 6 * u * (1 - u) / Ll if x < Ll else 0.0
    for v10 in range(300, 79, -5):
        v = v10 / 10.0
        vx, vz = v * math.cos(th), v * math.sin(th)
        t = 0.0
        while t < 4.0:
            t += 0.01
            x, z = vx * t, H + vz * t - 0.5 * G * t * t
            g, slope = ground(x)
            if z <= g:
                vn = ((vz - G * t) + slope * vx) / math.sqrt(1 + slope * slope)
                if vn > hard:
                    return v
                break
    return 8.0


def setup(ctx):
    """called at each service before a stage; ctx says what's coming (surfaces, jumps, length)"""
    s = ctx["surfaces"]
    tyre = "tarmac" if s.get("tarmac", 0) > 0.6 else "snow" if s.get("snow", 0) > 0.4 else "gravel"
    soft = ctx["jumps"] >= 3
    return {"tyre": tyre, "springs": 4 if soft else 6, "dampers": 5, "ride_height": 6 if soft else 4,
            "anti_roll": 5, "diff": 5, "brake_bias": 4, "gearing": 5, "steering": 6}


LINE = 0.0               # metres left of the road centre to drive on


def point(s, lat):
    """the point `lat` metres left of the centreline at distance s"""
    ds, n = T["ds"], T["n"]
    f = (s / ds) % n
    i = int(f) % n
    u = f - int(f)
    j = (i + 1) % n
    cl, hd = T["track"]["centerline"], T["track"]["heading"]
    x = cl[i][0] + (cl[j][0] - cl[i][0]) * u
    y = cl[i][1] + (cl[j][1] - cl[i][1]) * u
    h = hd[i]
    return x - math.sin(h) * lat, y + math.cos(h) * lat


def wrap(a):
    return (a + math.pi) % (2 * math.pi) - math.pi


def grip(i, me, state):
    sf = T["surf"][i]
    mu = state["track"]["surfaces"][sf]["mu"] * state["tyres"].get(me["tyre"], {}).get(sf, 1.0)
    return mu * (1 - 0.15 * me["damage"])


def target_speed(me, state):
    ds, n = T["ds"], T["n"]
    i0 = int(me["s"] / ds)
    best = 70.0
    for q in range(0, int(LOOK / ds)):
        i = (i0 + q) % n
        mu = grip(i, me, state) * GRIP_USE * AGGRESSION
        k = abs(T["ks"][i])
        vc = math.sqrt(mu * G / k) if k > 1e-4 else 70.0
        if i in T["cap"]:
            vc = min(vc, T["cap"][i])               # jumps, crests, bumps
        d = max(0.0, q * ds - me["speed"] * 0.25)   # a quarter of a second to react
        v = math.sqrt(vc * vc + 2 * mu * G * 0.8 * d)
        if v < best:
            best = v
    return best


def traffic(me, state, vt):
    """cars just ahead on the road: go round on the side with room, or sit a safe distance behind"""
    want = LINE
    hw = me["half_width"]
    v = me["speed"]
    i0 = int(me["s"] / T["ds"])
    calm = all((i0 + q) % T["n"] not in T["cap"] for q in range(0, int(50 / T["ds"])))   # no jump/crest/bumps close
    for o in state["cars"]:
        if o["status"] != "running":
            continue
        g = o["track_gap"]
        if not 0 < g < 50:
            continue
        dl = o["lateral_offset"] - me["lateral_offset"]
        if v - o["speed"] < -1 and g > 8:
            continue                                     # pulling away from us
        safe = o["speed"] + max(0.0, g - 7.0) * 0.45     # stops us ~7 m behind it if it brakes as hard as we can
        room_l = hw - o["lateral_offset"] - 1.0
        room_r = hw + o["lateral_offset"] - 1.0
        if calm and max(room_l, room_r) > 1.9:           # space beside it, on a calm bit of road: go round
            side = 1 if room_l > room_r else -1
            want = max(-(hw - 1.0), min(hw - 1.0, o["lateral_offset"] + side * 2.3))
            if abs(dl) < 2.1:
                vt = min(vt, safe + 2.0)                 # still behind it while pulling out
        else:                                            # no room, or a jump coming: follow
            vt = min(vt, safe)
        if abs(dl) < 2.0 and g < 6 + v * 0.3:
            vt = min(vt, o["speed"] - 1.5)               # about to hit it
    return want, vt


def drive(state):
    me = state["me"]
    if me["status"] != "running":
        return {"throttle": 0.0, "brake": 1.0}
    v = me["speed"]
    ds, n = T["ds"], T["n"]
    i0 = int(me["s"] / ds) % n
    L = state["params"]["wheelbase"]
    vt = target_speed(me, state)
    want, vt = traffic(me, state, vt)
    T["line"] += max(-0.12, min(0.12, want - T["line"]))   # ease across (2.4 m/s)

    # ---- steering: aim the car's velocity (not its nose) at a point on the road ahead (pure pursuit),
    # and countersteer automatically when the car slides more than the corner explains
    a_cg = state["params"]["cg_to_front"]
    b_cg = L - a_cg
    look = max(9.0, 0.75 * v)
    tx, ty = point(me["s"] + look, T["line"])
    aim = math.atan2(ty - me["y"], tx - me["x"])
    err = wrap(aim - me["course"])
    dist = math.hypot(tx - me["x"], ty - me["y"])
    kappa = 2 * math.sin(err) / max(dist, 1.0)                 # the curvature that reaches the aim point
    beta = wrap(me["course"] - me["heading"])                  # body slip: + = sliding to the left
    # The front tyres make the sideways force. Point them along the way the front axle is actually moving
    # (that's the countersteer when the car slides), then add just the slip angle that makes the force this
    # curvature needs: the inverse of the tyre curve sin(C * atan(B * slip)). Past the peak they only push wide,
    # so never ask for more than ~90 % of it.
    sname = me["surface"] if me["surface"] in state["track"]["surfaces"] else T["surf"][i0]
    sf = state["track"]["surfaces"][sname]
    mu = grip(i0, me, state)
    need = max(-0.97, min(0.97, v * v * kappa / (mu * GRIP_USE * G)))
    slip = math.tan(math.asin(need) / sf["C"]) / sf["B"]
    if v > 4:
        delta = beta + a_cg * me["yaw_rate"] / v + slip
    else:
        delta = math.atan(L * kappa)                           # parking speed: just geometry
    steer = delta / me["max_steer"]

    # ---- pedals
    thr = max(0.0, min(1.0, 0.3 + 0.6 * (vt - v)))
    brk = max(0.0, min(1.0, (v - vt - 0.4) / 3.0))
    # traction: full power on loose ground swings the tail out, and the countersteer that catches it can
    # whip it out the other way. Ease off as soon as the car starts to slide, and feed the power back in gently.
    bdeg = abs(math.degrees(beta))
    thr = min(thr, max(0.1, 1.0 - max(0.0, bdeg - 4.0) / 7.0))
    thr = min(thr, T.get("thr", 0.0) + 0.12)                   # at most +2.4 per second
    T["thr"] = thr

    # ---- hairpins: a touch of handbrake on the way in turns the car
    hb = 0.0
    if abs(T["ks"][(i0 + 3) % n]) > 1 / 14 and 8 < v < 18 and abs(me["course_error"]) < 0.5:
        hb = 0.7

    # ---- stuck, facing the wrong way, or off in the trees: let the marshals sort it out (+10 s beats a wreck)
    off = abs(me["lateral_offset"]) - me["half_width"]
    if me["stuck_time"] > 3 or abs(me["heading_error"]) > 2.2 and v < 2:
        return {"recover": True}
    side = "tree_gap_left" if me["lateral_offset"] > 0 else "tree_gap_right"
    trees = state["ahead"][0][side] if state["ahead"] else 9.0
    if off > 0.5 and not me["airborne"] and (off > trees - 1.5 or abs(me["heading_error"]) > 0.6):
        # off the road with the trees close (or facing the wrong way): stop, and the marshals take it from
        # there (they only come below 3 m/s)
        return {"recover": True, "throttle": 0.0, "brake": 1.0, "steer": max(-1.0, min(1.0, steer)), "handbrake": 0.0}
    if me["airborne"]:
        thr, brk, steer = 0.4, 0.0, 0.0              # keep the wheels turning, land straight

    return {"throttle": thr, "brake": brk, "steer": max(-1.0, min(1.0, steer)), "handbrake": hb}
