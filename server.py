#!/usr/bin/env python3
"""PITWALL — a bot racing sim. Each account gets one car, driven by the Python script they upload.

Run:  python3 manage.py init      (creates accounts, once)
      python3 server.py           then open http://localhost:8765
"""
import base64
import collections
import gzip
import hashlib
import hmac
import json
import math
import secrets
import os
import queue
import random
import re
import select
import socket
import signal
import struct
import subprocess
import sys
import threading
import time
import traceback
import zlib
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, unquote, parse_qs
import urllib.request

for _k in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS"):   # the container reports 48 cores:
    os.environ.setdefault(_k, "1")                                    # no BLAS thread pool in the server

import numpy as np

from track import Track, HALF_WIDTH, KERB, WALL, PIT_SPEED
from race.timing import Timing
from race import setup as SETUP
from race import weather as WX
from botapi.controls import parse_v2

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.environ.get("PITWALL_DATA") or os.path.join(ROOT, "data")   # never committed: accounts, sessions, scripts, stats
BOT_DIR = os.path.join(DATA_DIR, "bots")
ACCOUNTS_FILE = os.environ.get("PITWALL_ACCOUNTS_FILE") or os.path.join(DATA_DIR, "accounts.json")   # practice reads the race server's
SESSIONS_FILE = os.path.join(DATA_DIR, "sessions.json")
STATS_FILE = os.path.join(DATA_DIR, "stats.json")
TEMPLATE_FILE = os.path.join(ROOT, "examples", "template.py")
SANDBOX = os.path.join(ROOT, "sandbox.sb")
STATIC = os.path.join(ROOT, "static")
MAX_CODE = 200_000
CARS_PER_PLAYER = int(os.environ.get("PITWALL_CARS", "1"))   # cars per player, all running their one script
NAME_RE = re.compile(r"^[a-z][a-z0-9_]{2,15}$")
RESERVED_NAMES = {"admin", "root", "pitwall", "system", "bot", "bots", "api", "null", "none", "undefined"}
MIN_SPEED, MAX_SPEED = 0.1, 50.0   # admin sim-speed range
SLOTS_FILE = os.path.join(DATA_DIR, "slots.json")   # each car's permanent (random) pit box
BANNED_FILE = os.path.join(DATA_DIR, "banned.json")   # names removed by race control (alts): can't be signed up again
TRUSTED_FILE = os.path.join(DATA_DIR, "trusted.json")  # names race control vouches for: verified for good, see trusted()
ALWAYS_TRUSTED = {"drdre"}   # Siddhartha's call (Dec 11 2026): a real player, verified permanently whatever the checks say
# Sign in with Google (Dec 2026): one Google account verifies one Pitwall account, which stops alts. The OAuth "Web
# client" ID from Google Cloud Console; empty = Google sign-in off and everything works as before.
GOOGLE_CLIENT_ID = os.environ.get("PITWALL_GOOGLE_CLIENT_ID", "").strip()
# With Google on, new accounts must sign up with Google (no more free password-only alts). 0 keeps password sign-ups.
GOOGLE_SIGNUP_ONLY = os.environ.get("PITWALL_GOOGLE_SIGNUP_ONLY", "1") != "0"
# Everyone must verify by this time (UTC ISO); the site shows unverified players a banner with it. Empty: no banner.
VERIFY_BY = os.environ.get("PITWALL_VERIFY_BY", "2026-12-18T15:42:00Z")   # Siddhartha, Dec 11: "before next week same time"
GOOGLE_TOKENINFO = os.environ.get("PITWALL_GOOGLE_TOKENINFO", "https://oauth2.googleapis.com/tokeninfo")   # tests point it at a fake
REPLAY_DIR = os.path.join(DATA_DIR, "replay")      # full race recording: telemetry frames, events, cars, track
SCRIPT_ARCHIVE = os.path.join(DATA_DIR, "scripts")  # every version of every uploaded bot script
LIVE_FILE = os.path.join(DATA_DIR, "live.json")   # car positions, so a restart resumes mid-race
QUEUE_DIR = os.path.join(DATA_DIR, "queued")         # new teams that upload during a session: they join in the break
MEM_DIR = os.path.join(os.environ.get("PITWALL_MAIN_DATA") or DATA_DIR, "memory")   # API v2 bots' state["mem"] / state["team"], per
                                                  # player (Race B server shares the race server's)
PORT = int(os.environ.get("PORT", "8765"))
# Practice: a second copy of this server, started by the race server as its own process (so it can never touch
# the race), runs the Classic track all day for anyone who switches it on. Viewers reach it through the race
# server (/practice/api/...); scripts go to DATA_DIR/practice/bots/<user>.py, one car each.
PRACTICE = os.environ.get("PITWALL_PRACTICE_MODE") == "1"     # this process is the practice server
PRACTICE_ON = os.environ.get("PITWALL_PRACTICE", "1") == "1"   # on (PITWALL_PRACTICE=0 turns it off: no process, no endpoints)
PRACTICE_PORT = int(os.environ.get("PITWALL_PRACTICE_PORT", "18765"))
PRACTICE_DIR = os.path.join(DATA_DIR, "practice")
PRACTICE_BOTS = os.path.join(PRACTICE_DIR, "bots")
PRACTICE_MAX = int(os.environ.get("PITWALL_PRACTICE_MAX", "30"))       # cars on the practice track at once (full: the
                                                                       # car saved longest ago makes room for a new one)
PRACTICE_TTL = float(os.environ.get("PITWALL_PRACTICE_HOURS", "24")) * 3600   # a car stops this long after its last upload
PRACTICE_KEY = os.environ.get("PITWALL_PRACTICE_KEY") or secrets.token_hex(16)   # race server <-> practice server
PRACTICE_PROC = [None]
PRACTICE_TRACK = "track.json"   # the race server writes the next Grand Prix's track here; the practice server drives it
PRACTICE_SETUPS = os.environ.get("PITWALL_PRACTICE_SETUPS")   # practice server: the race server's manual setups (read only)
PRACTICE_VIEWERS = [0]
# Race B (race/support.py): the teams outside the top RACE_TEAMS in qualifying race each other, on the
# same track at the same time as the Grand Prix, in a third copy of this server (like practice). Viewers reach it
# through the race server (/race-b/api/...); its results and standings are files under DATA_DIR/support.
SUPPORT = os.environ.get("PITWALL_SUPPORT_MODE") == "1"     # this process is Race B server
SUPPORT_ON = os.environ.get("PITWALL_SUPPORT", "1") == "1"   # PITWALL_SUPPORT=0: the non-qualifiers sit out
SUPPORT_PORT = int(os.environ.get("PITWALL_SUPPORT_PORT", "18766"))
SUPPORT_DIR = os.path.join(DATA_DIR, "support")
SUPPORT_BOTS = os.path.join(SUPPORT_DIR, "bots")
SUPPORT_PROC = [None]
SUPPORT_VIEWERS = [0]
RB_LIVE = {}            # race server: Race B's latest state (polled from its server; rb_poll)

PHYS_HZ = 120
CTRL_HZ = 20
NET_HZ = 30
TAU = 2 * math.pi
FAST_HZ = 10        # live stream (v2/v3 sockets): compact binary positions this often
FAST_HZ_V4 = 5      # v4 sockets: half the position frames, smoothed by the client's velocity-aware interpolation
SLOW_DT = 1.0       # ...and the full compressed state once a second
FAST_HZ_LOW = 2     # opted-in viewers on a bad connection (q=low): positions 2x/s, the state every SLOW_DT_LOW
SLOW_DT_LOW = 2.0
FAST_HZ_IDLE = 1    # opted-in pages that show no cars moving (view=none): standings, schedule, markets
PROFILE_GAP = 0.5   # s: a v4 socket that switches views gets the new view's state this soon, never more often

# ---------------- car physics parameters (also handed to bots) ----------------
P = {
    "mass": 800.0,
    "power": 760e3,            # W
    "g": 9.81,
    "mu": 1.75,                # tyre friction coefficient (new medium, on asphalt)
    "k_down": 0.00265,         # downforce accel per (m/s)^2  -> extra grip = mu*k_down*v^2
    "k_drag": 0.00098,         # drag decel per (m/s)^2
    "rolling": 0.15,           # m/s^2
    "drs_drag_cut": 0.20,      # at 100% DRS drag is reduced 20%
    "drs_down_cut": 0.45,      # ...and downforce is reduced 45% (corners get slower)
    "max_drive_accel": 13.0,   # traction-limited launch
    "max_brake_accel": 55.0,
    "wheelbase": 3.6,
    "max_steer": 0.32,         # rad at full steer input
    "length": 5.6,
    "width": 2.0,
    "traction_limit": 0.97,    # throttle can use at most 97% of grip (no wheelspin unless cornering too)
    "brake_limit": 0.93,       # full brake uses 93% of grip -> ~37% left for steering
    "kinetic_grip": 0.80,      # grip multiplier while sliding
    "steer_overreach": 1.15,   # how far past the grip limit steering can push yaw (=> slides)
    "reverse_speed": 8.0,
    "surface": {"asphalt": 1.0, "kerb": 0.92, "grass": 0.50},
    "grass_drag": 2.5,         # extra decel on grass, m/s^2 (+ proportional to speed)
    "pit_speed_limit": PIT_SPEED,
    "pit_stop_time": 2.4,      # seconds stationary for a tyre change
    "repair_time_per_damage": 6.0,
}
TYRES = {
    #          grip   wear rate
    "soft":   (1.06, 1.75),
    "medium": (1.00, 1.00),
    "hard":   (0.955, 0.62),
}
WEAR_BASE = 4.0e-5   # per metre at moderate load (medium)
SAFETY_CAR = os.environ.get("PITWALL_SAFETY_CAR") == "1"   # removed from the game; the code stays behind this switch
# ---- v2 rules (not in P, so v1 bots' params are unchanged; v2 bots get them in state["rules"]) ----
V2 = {
    "ers_deploy_kw": 150.0,      # extra power at ers=1 (x throttle)
    "ers_harvest_kw": 250.0,     # harvest power at ers=-1: free under braking, extra drag otherwise
    "ers_efficiency": 0.85,      # stored / harvested
    "ers_deploy_per_lap_mj": 4.0,
    "pit_throttle_accel": 8.0,   # v2 pit lane: your throttle/brake drive the car along the lane
    "pit_brake_accel": 25.0,
    "pit_queue_gap": 6.0,
    "lane_stall_s": 3.0,         # stopped in the lane this long without a car in the way: the marshals push you
    "park_free_m": 0.5, "park_per_m_s": 0.6, "park_far_s": 2.5, "park_pushback_s": 6.0, "park_window_m": 4.0,
    "service_reaction_s": 0.3, "service_4_tyres_s": 2.4, "service_2_tyres_s": 1.7, "repair_per_damage_s": 6.0,
    "two_tyre_wear_keep": 0.55,
    "unsafe_release_penalty_s": 10.0, "auto_release_gap_s": 3.5,
    "box_hold_mate_s": 1.0,      # service done and the teammate is queued for the (shared) box: the crew sends you out
    "box_hold_max_s": 8.0,       # service done, still not released after this: the crew sends you out anyway
    # adults are adults: no limiter for v2 drivers. Over 80 km/h between the speed-limit lines = +15 s, and +25 s
    # more if over by > 10 km/h (once per tier per visit). Brutal on purpose.
    "pit_limit_from_u": 90.0, "pit_limit_to_end_m": 40.0, "pit_speed_tolerance": 0.3,
    "pit_speeding_penalty_s": 15.0, "pit_speeding_bad_kmh": 10.0, "pit_speeding_bad_penalty_s": 25.0, "pit_max_speed": 60.0,
    "track_limits_penalty_s": 5.0,   # all four wheels past the white line in a race (every car, v1 too)
    "legacy_pit_speed": 12.0, "legacy_stop_s": 9.0, "legacy_repair_per_damage_s": 8.0, "legacy_clear_s": 4.0,
}
BOX_QUEUE_M = 12.0   # one pit box per team: a car whose teammate is in the box waits this far short of it
INERTIA = 1400.0
LIDAR_RAYS = 36
LIDAR_RANGE = 150.0

COLORS = ["#ff2d55", "#00c2ff", "#ffb800", "#2bd96b", "#b76dff", "#ff7a1a", "#f5f5f5",
          "#00e0c6", "#ff5fd2", "#9adf2a", "#4f7dff", "#ffd84d", "#c0c0c0", "#ff4040",
          "#33ffaa", "#a8865f", "#7fd1ff", "#e0a3ff", "#88ff66", "#ff9e9e"]



def _lab(hexc):
    """sRGB hex -> CIE Lab, for judging how different two team colours look."""
    rgb = [int(hexc[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    lin = [c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in rgb]
    x = (lin[0] * 0.4124 + lin[1] * 0.3576 + lin[2] * 0.1805) / 0.95047
    y = lin[0] * 0.2126 + lin[1] * 0.7152 + lin[2] * 0.0722
    z = (lin[0] * 0.0193 + lin[1] * 0.1192 + lin[2] * 0.9505) / 1.08883
    f = lambda t: t ** (1 / 3) if t > 0.008856 else 7.787 * t + 16 / 116
    fx, fy, fz = f(x), f(y), f(z)
    return 116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)


def _hsl_hex(h, s, l):
    import colorsys
    r, g, b = colorsys.hls_to_rgb(h, l, s)
    return "#%02x%02x%02x" % (round(r * 255), round(g * 255), round(b * 255))


COLOR_CANDIDATES = [c for c in COLORS if c not in ("#a8865f", "#c0c0c0", "#f5f5f5")] + [_hsl_hex(h / 72, s, l) for h in range(72) for s, l in ((0.9, 0.55), (0.85, 0.68), (0.8, 0.42))]


def fresh_color(used):
    """The candidate colour that looks most different from every colour already taken."""
    taken = [_lab(c) for c in used if isinstance(c, str) and re.match(r"^#[0-9a-fA-F]{6}$", c)]
    if not taken:
        return COLORS[0]
    def gap(c):
        L1, a1, b1 = _lab(c)
        return min(((L1 - L2) * 0.6) ** 2 + (a1 - a2) ** 2 + (b1 - b2) ** 2 for L2, a2, b2 in taken)
    return max(COLOR_CANDIDATES, key=gap)


# The track being raced. One race runs at a time, so the module-level names below are the current race's;
# set_world() swaps them (and the lidar arrays) between races. tools/ and tests import these names.
WORLD = track = GEOM = L = None


def clamp(v, a, b):
    return a if v < a else b if v > b else v


def num(v, default=0.0):
    try:
        f = float(v)
        if math.isnan(f) or math.isinf(f):
            return default
        return f
    except Exception:
        return default


def wrap_angle(a):
    return (a + math.pi) % (2 * math.pi) - math.pi


ALL_TYRES = dict(TYRES, **WX.WET_TYRES)     # + inter, wet (TYRES itself stays the 3 slicks v1 bots know)


def tyre_grip(comp, wear):
    base = ALL_TYRES.get(comp, TYRES["medium"])[0]
    if wear <= 0.75:
        f = 1 - 0.16 * wear
    else:
        f = 1 - 0.12 - (wear - 0.75) * 1.7
    return base * max(0.42, f)


# ---------------- event log ----------------
EVENTS = []
EV_LOG = []   # every event, waiting for the recorder to append it to disk
EV_LOCK = threading.Lock()
EV_ID = [0]


def event(kind, text, **extra):
    with EV_LOCK:
        EV_ID[0] += 1
        lap = None
        if "SIM" in globals() and SIM.director is not None and SIM.director.phase == "race":
            lap = min(max((c.laps for c in SIM.cars.values()), default=0) + 1, SIM.director.laps_total)
        EVENTS.append({"id": EV_ID[0], "kind": kind, "text": text, "t": round(SIM.t, 2) if "SIM" in globals() else 0,
                       **({"lap": lap} if lap else {}), **extra})
        del EVENTS[:-200]
        if not PRACTICE and not SUPPORT:   # practice records nothing (the recorder drains this)
            EV_LOG.append(dict(EVENTS[-1], w=round(time.time(), 2)))


# ---------------- bot processes (one sandboxed subprocess per player) ----------------
# A player's cars all run the same script, so one process hosts all of them: each car gets its own
# namespace (globals) inside it. One JSON parse of the world per tick per player instead of per car,
# and a third of the processes (memory is most of the hosting bill).
HOSTS = {}                       # (owner, script path) -> BotHost
HOSTS_LOCK = threading.Lock()


def popen_bot(path):
    """Start a sandboxed bot process for the script at `path` (it waits for its init line)."""
    return subprocess.Popen(
        bot_command(path),
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        cwd=ROOT, text=True, bufsize=1,
        env={"PATH": "/usr/bin:/bin", "PYTHONDONTWRITEBYTECODE": "1", "PYTHONUNBUFFERED": "1",
             "HOME": "/var/empty", "OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1",
             "PITWALL_GUARD": "1" if _linux_bot_user() else "0"},
        **bot_popen_extra())


def _pump(stream, q):
    """Copy a pipe into a queue (None at EOF), so a hot-swap trial and then the live host can read it in turn."""
    try:
        for line in stream:
            q.put(line)
    except (OSError, ValueError):
        pass
    q.put(None)


def _drain(q):
    while True:
        line = q.get()
        if line is None:
            return
        yield line


class BotHost:
    def __init__(self, key):
        self.key = key
        self.owner, self.path = key
        self.workers = {}        # car id -> Worker
        self.proc = None
        self.gen = 0
        self.busy_since = None
        self.dirty = False
        self.alive = False
        self.backoff = 0.0       # seconds before restarting a process that died on its own (doubles, max 30)
        self.retry_at = None
        self.api = 1             # bot API version the script declared (reported by the runner when it loads)
        self.setups = {}         # car name -> levels its setup(ctx) returned this break
        self.memory = None       # API v2: {"mem": {car name: dict}, "team": dict}, persisted in MEM_DIR
        self.mem_saved_at = 0.0

    def spawn(self):
        """(Re)start the process with the current set of cars. Called from the sim loop (under SIM.lock)."""
        self.kill()
        self.dirty = False
        self.gen += 1
        gen = self.gen
        self.busy_since = None
        self.retry_at = None
        ws = list(self.workers.values())
        if not ws:
            return
        for w in ws:
            with w.lock:
                w.error, w.log = None, []
        try:
            self.proc = popen_bot(self.path)
        except Exception as e:
            for w in ws:
                w.error = "failed to start: %s" % e
            return
        init = self.init_msg()
        if _linux_bot_user():   # the bot user can't read the data volume, so send the code itself
            try:
                with open(self.path) as f:
                    init["code"] = f.read()
            except Exception as e:
                init["code"] = "raise RuntimeError(%r)" % ("could not read script: %s" % e)
        try:
            self.proc.stdin.write(json.dumps(init) + "\n")
            self.proc.stdin.flush()
        except Exception as e:
            for w in ws:
                w.error = "init failed: %s" % e
        self.alive = True
        self._listen(self.proc.stdout, self.proc.stderr, gen)

    def init_msg(self):
        """The init line a fresh bot process gets: track, params, this team's cars and their saved memory."""
        ws = list(self.workers.values())
        if self.memory is None:
            self.memory = load_json(os.path.join(MEM_DIR, "%s.json" % self.owner), {"mem": {}, "team": {}})
        init = {"type": "init", "track": GEOM, "params": P, "tyres": {k: {"grip": v[0], "wear_rate": v[1]} for k, v in TYRES.items()},
                "cars": [{"car_id": w.car.id, "name": w.car.name} for w in ws],
                "car_id": ws[0].car.id, "name": ws[0].car.name,
                "mem": {str(w.car.id): self.memory.get("mem", {}).get(w.car.name, {}) for w in ws},
                "team": self.memory.get("team", {})}
        d = SIM.director
        if d is not None and d.phase in ("break", "overnight") and d.setup_ctx():
            init["setup_ctx"] = d.setup_ctx()
        elif PRACTICE:   # practice: API v2 bots choose a setup for the practice track, like in a race weekend's break
            init["setup_ctx"] = practice_ctx()
        return init

    def _listen(self, out_lines, err_lines, gen):
        threading.Thread(target=self._reader, args=(out_lines, gen), daemon=True).start()
        threading.Thread(target=self._stderr, args=(err_lines, gen), daemon=True).start()

    def adopt(self, proc, out_q, err_q, api, log):
        """Hot swap: a process that already loaded the team's new script (and drove one trial tick) takes over
        from the running one between two control ticks. Called under SIM.lock. The cars keep every bit of state."""
        self.kill()                 # the old script stops here; its late replies are dropped (gen changes)
        self.gen += 1
        self.proc, self.api = proc, api
        self.dirty, self.alive = False, True
        self.busy_since = self.retry_at = None
        self.backoff = 0.0
        for w in list(self.workers.values()):
            with w.lock:
                w.error, w.log = None, list(log)[-12:]
        self._listen(_drain(out_q), _drain(err_q), self.gen)

    def _reader(self, lines, gen):
        for line in lines:
            if gen != self.gen:
                return
            try:
                msg = json.loads(line)
            except Exception:
                continue
            if msg.get("type") == "fatal":
                for w in list(self.workers.values()):
                    with w.lock:
                        w.error, w.latest = msg.get("error", "fatal error"), None
                continue
            if msg.get("type") == "ready":
                self.api = msg.get("api", 1) if msg.get("api") in (1, 2) else 1
                continue
            if msg.get("type") == "mem":
                self._memory(msg)
                continue
            if msg.get("type") == "setup":
                for cid, lv in (msg.get("cars") or {}).items():
                    w = self.workers.get(int(cid)) if str(cid).isdigit() else None
                    if not w:
                        continue
                    ok, err = SETUP.validate(lv) if isinstance(lv, dict) and "error" not in lv else (None, (lv or {}).get("error", "bad setup"))
                    if ok:
                        self.setups[w.car.name] = ok
                    with w.lock:
                        w.log = (w.log + ["[setup] " + (("using %s" % ok) if ok else err)])[-12:]
                continue
            self.busy_since = None
            self.backoff = 0.0   # healthy again
            for cid, r in (msg.get("r") or {}).items():
                w = self.workers.get(int(cid))
                if w:
                    w.result(r)
        if gen == self.gen:
            self.alive = False
            self.backoff = min(30.0, self.backoff * 2 or 1.0)
            self.retry_at = time.time() + self.backoff   # check_hang() restarts it then
            for w in list(self.workers.values()):
                if not w.error:
                    w.error = "bot process exited (restarting in %.0f s)" % self.backoff

    def _memory(self, msg):
        """API v2 memory from the bot process: keep it (by car name, ids change across restarts) and save it."""
        by_id = {str(w.car.id): w.car.name for w in list(self.workers.values())}
        mem = self.memory.setdefault("mem", {})
        for cid, m in (msg.get("mem") or {}).items():
            if cid in by_id and isinstance(m, dict):
                mem[by_id[cid]] = m
        if isinstance(msg.get("team"), dict):
            self.memory["team"] = msg["team"]
        for cid, err in (msg.get("errors") or {}).items():
            for w in list(self.workers.values()):
                if cid == "team" or str(w.car.id) == cid:
                    with w.lock:
                        w.log = (w.log + ["[memory] " + err])[-12:]
        if time.time() - self.mem_saved_at > 10:
            self.mem_saved_at = time.time()
            try:
                os.makedirs(MEM_DIR, exist_ok=True)
                save_json(os.path.join(MEM_DIR, "%s.json" % self.owner), self.memory)
            except Exception:
                pass

    def _stderr(self, lines, gen):
        for line in lines:
            if gen != self.gen:
                return
            for w in list(self.workers.values()):
                with w.lock:
                    w.log = (w.log + ["[stderr] " + line.rstrip()])[-12:]

    def ready(self):
        return self.alive and not self.dirty and self.busy_since is None

    def send(self, line):
        if not self.alive:
            return
        try:
            self.busy_since = time.time()
            self.proc.stdin.write(line)
            self.proc.stdin.flush()
        except Exception as e:
            self.alive = False
            for w in list(self.workers.values()):
                w.error = "pipe broken: %s" % e

    def check_hang(self):
        now = time.time()
        if self.busy_since and now - self.busy_since > 3.0:
            event("error", "%s: bot timed out, restarting" % self.owner)
            self.spawn()
            for w in list(self.workers.values()):
                w.error = "drive() took > 3 s — restarted the bot"
        elif not self.alive and not self.dirty and self.retry_at is not None and now >= self.retry_at and self.workers:
            self.retry_at = None   # died on its own (os._exit, crash, OOM): bring it back, with backoff
            event("error", "%s: bot process died, restarting" % self.owner)
            self.spawn()

    def kill(self):
        self.gen += 1
        self.alive = False
        if self.proc:
            try:
                self.proc.kill()
                self.proc.wait(timeout=2)
            except Exception:
                pass
            self.proc = None


def spawn_dirty_hosts():
    with HOSTS_LOCK:
        hosts = [h for h in HOSTS.values() if h.dirty]
    for h in hosts:
        h.spawn()


class Worker:
    """One car's handle on its player's BotHost: latest controls, error, log, timing."""
    def __init__(self, car):
        self.car = car
        self.host = None
        self.lock = threading.Lock()
        self.latest = None      # latest controls dict
        self.error = None
        self.log = []
        self.ms = 0.0
        self.busy_since = None

    @property
    def alive(self):
        return bool(self.host and self.host.alive)

    def start(self):
        """(Re)start this car's bot. The player's process restarts on the next control tick, with all their cars."""
        key = (self.car.owner, self.car.path)
        with HOSTS_LOCK:
            if self.host and self.host.key != key:
                self._leave()
            h = HOSTS.get(key)
            if h is None:
                h = HOSTS[key] = BotHost(key)
            h.workers[self.car.id] = self
            h.dirty = True
            self.host = h

    def _leave(self):
        h, self.host = self.host, None
        if h:
            h.workers.pop(self.car.id, None)
            if h.workers:
                h.dirty = True
            else:
                HOSTS.pop(h.key, None)
                h.kill()

    def stop(self):
        with HOSTS_LOCK:
            self._leave()

    def result(self, msg):
        with self.lock:
            self.ms = msg.get("ms", 0.0)
            if msg.get("log"):
                self.log = (self.log + msg["log"].rstrip("\n").split("\n"))[-12:]
            if msg.get("error"):
                self.error = msg["error"]
                self.latest = None
            else:
                self.error = None
                self.latest = msg.get("controls") or {}

    def ready(self):
        return bool(self.host and self.host.ready())

    def send(self, line):
        if self.host:
            self.host.send(line)

    def check_hang(self):
        if self.host:
            self.host.check_hang()


def bot_command(path, runner="runner.py"):
    """macOS: bots run under sandbox-exec (no network, no file writes, can't read your home folder
    or other people's scripts). Linux (Railway): see bot_popen_extra()."""
    cmd = [sys.executable, "-u", os.path.join(ROOT, runner), path]
    if sys.platform == "darwin" and os.path.exists("/usr/bin/sandbox-exec") and os.environ.get("PITWALL_NO_SANDBOX") != "1":
        home = os.path.expanduser("~")
        return ["/usr/bin/sandbox-exec", "-f", SANDBOX, "-D", "HOME=" + home, "-D", "PYHOME=" + sys.base_prefix,
                "-D", "PYHOME2=" + sys.prefix, "-D", "APPDIR=" + ROOT, "-D", "DATADIR=" + DATA_DIR,
                "-D", "BOTFILE=" + path] + cmd
    return cmd


def _linux_bot_user():
    if sys.platform != "linux" or os.environ.get("PITWALL_NO_SANDBOX") == "1" or os.geteuid() != 0:
        return None
    try:
        import pwd
        return pwd.getpwnam("bot")
    except (ImportError, KeyError):
        return None


def _bot_limits():
    import resource
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))              # can't write files
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_AS, (1536 << 20, 1536 << 20))  # 1.5 GB of address space
    os.setsid()


def bot_popen_extra():
    """Linux: bots run as an unprivileged 'bot' user that can't read the data volume (accounts,
    other people's scripts), with no file writes, and runner.py's audit hook blocks sockets,
    subprocesses and ctypes. The script itself is handed over in the init message."""
    u = _linux_bot_user()
    if not u:
        return {}
    return {"user": u.pw_uid, "group": u.pw_gid, "extra_groups": [], "preexec_fn": _bot_limits}


# ---------------- car ----------------
class Car:
    def __init__(self, cid, owner, num, path, slot, color):
        name = "%s#%d" % (owner, num)
        self.id = cid
        self.owner = owner
        self.num = num
        self.name = name
        self.path = path
        self.slot = slot
        self.color = color
        self.mtime = os.path.getmtime(path)
        self.x = self.y = self.h = 0.0
        self.vx = self.vy = 0.0
        self.omega = 0.0        # yaw rate (actual)
        self.omega_ext = 0.0    # yaw from impacts, decays
        self.throttle = self.brake = self.steer = 0.0
        self.drs = 0.0
        self.drs_cmd = 0.0
        self.pit_req = False
        self.next_tyre = "medium"
        self.compound = "medium"
        self.wear = 0.0
        self.damage = 0.0
        self.sliding = False
        self.slip = 0.0
        self.surface = "asphalt"
        self.idx = 0
        self.s = 0.0
        self.lat = 0.0
        self.dist = 0.0
        self.laps = 0
        self.lap_start = None
        self.last_lap = None
        self.best_lap = None
        self.cp = [False, False, False]
        self.status = "boxed"   # track | pit_in | boxed | pit_out
        self.grid_hold = False  # parked on the starting grid, waiting for lights out
        self.flying = False     # current lap began on track at speed (counts for qualifying)
        self.pit_u = 0.0
        self.pit_v = 0.0
        self.pit_blend = 0.0
        self.box_timer = 0.0
        self.ghost = True
        self.stuck = 0.0
        self._rail_key = None   # (pit_u, blend, slot, track) the pit-lane pose was last computed for
        self.lane_still = 0.0   # seconds stopped in the pit lane with nothing in the way
        self.lane_push = False  # the marshals are pushing this car along the lane
        self.a_long = 0.0
        self.a_lat = 0.0
        self.collisions = 0
        self.pit_stops = 0
        self.tyre_laps0 = 0      # lap count when the current tyres went on (tyre age = laps - this)
        self.mass = P["mass"]    # setup: v1 cars stay at exactly these neutral values
        self.k_down_m = 1.0
        self.k_drag_m = 1.0
        self.wear_m = 1.0
        self.setup = None        # validated setup levels (API v2 only)
        self.ers_cap = 0.0       # J; 0 = no battery (every v1 car)
        self.soc = 0.0           # J stored
        self.deploy_lap = 0.0    # J deployed since the line
        self.ers_now = 0.0       # W, + deploying / - harvesting (telemetry)
        self.penalty = 0.0       # s of time penalties owed: served stationary at the next pit stop in a race, and
                                 # whatever is still owed at the flag is added to race time
        self.pen_left = 0.0      # s still to serve in the box right now (the crew can't touch the car until 0)
        self.pen_served = 0.0    # s of penalties served in the pits this race
        self.track_limits = 0    # track limits penalties this race (all four wheels off)
        self.off_track = False   # all four wheels past the white line right now
        self.tl_armed = True     # the next four-wheels-off counts
        self.tl_on_t = 0.0       # s with a wheel back on track since the last penalty
        self.service_left = 0.0  # v2 pit stop: crew still working
        self.serviced = False
        self.ers_cmd = 0.0       # API v2 inputs (used as the features land)
        self.service = {}
        self.release = False
        self.ctrl_warned = set()
        self.lidar = [LIDAR_RANGE] * LIDAR_RAYS
        self.lidar_hit = ["none"] * LIDAR_RAYS
        self.lidar_car = [None] * LIDAR_RAYS
        st = STATS.get(name, {})
        self.laps = st.get("laps", 0)
        self.best_lap = st.get("best")
        self.last_lap = st.get("last")
        self.pit_stops = st.get("stops", 0)
        self.collisions = st.get("collisions", 0)
        self.dist = st.get("dist", 0.0)
        self.worker = Worker(self)
        self.put_in_box(first=True)
        restore_live(self)

    @property
    def speed(self):
        return math.hypot(self.vx, self.vy)

    def apply_setup(self, levels):
        """API v2: a validated setup (race/setup.py) -> this car's physics. Fills the battery."""
        e = SETUP.effects(levels)
        self.setup = dict(levels)
        self.mass = e["mass"]
        self.k_down_m = e["k_down"] * (SETUP.BASE_MASS / self.mass)   # mass scales downforce and drag accel
        self.k_drag_m = e["k_drag"] * (SETUP.BASE_MASS / self.mass)
        self.wear_m = e["wear"]
        self.ers_cap = e["ers_capacity"]
        self.soc = self.ers_cap
        self.deploy_lap = 0.0

    def wet_factor(self, w):
        """Grip multiplier for wetness w: the compound's wet grip vs its dry grip, and slippery kerbs/grass."""
        dry = ALL_TYRES.get(self.compound, TYRES["medium"])[0]
        surf = P["surface"][self.surface]
        return (WX.grip_at(self.compound, w) / dry) * (WX.surface_wet(self.surface, surf, w) / surf)

    @property
    def api(self):
        """Bot API version: what the car's bot process declared (1 until it has loaded)."""
        w = self.worker
        h = getattr(w, "host", None)
        return getattr(h, "api", None) or getattr(w, "api", 1)

    def put_in_box(self, first=False, wait=1.5):
        self.status = "boxed"
        self.pit_u = track.box_u(self.slot)
        self.pit_v = 0.0
        self.lane_still, self.lane_push = 0.0, False
        self.pit_blend = 0.0
        self.box_timer = wait
        self.vx = self.vy = 0.0
        self.omega = self.omega_ext = 0.0
        self.ghost = True
        self.sliding = False
        self._pose_from_pit()
        if first:
            self.wear = 0.0
            self.compound = "medium"
            self.tyre_laps0 = self.laps

    def _pose_from_pit(self):
        bu = track.box_u(self.slot)
        x, y, _ = track.pit_pose(self.pit_u, bu, self.pit_blend)
        x2, y2, _ = track.pit_pose(self.pit_u + 0.5, bu, self.pit_blend)
        self.x, self.y = x, y
        self.h = math.atan2(y2 - y, x2 - x)
        self.s = track.pit_s(self.pit_u)
        self.idx = track.idx_at(self.s)
        _, _, self.lat = track.project(x, y, self.idx, 3)

    def corners(self):
        c, s = math.cos(self.h), math.sin(self.h)
        hl, hw = P["length"] / 2, P["width"] / 2
        out = []
        for lx, ly in ((hl, hw), (hl, -hw), (-hl, -hw), (-hl, hw)):
            out.append((self.x + c * lx - s * ly, self.y + s * lx + c * ly))
        return out

    def wheels_lat(self):
        """Lateral offset (+ = left of the centreline) of each wheel centre, from the car's centre offset and its
        heading relative to the track."""
        d = wrap_angle(self.h - track.hd[self.idx])
        sd, cd = math.sin(d), math.cos(d)
        return [self.lat + lx * sd + ly * cd
                for lx, ly in ((TL_WHEEL_X, TL_WHEEL_Y), (TL_WHEEL_X, -TL_WHEEL_Y),
                               (-TL_WHEEL_X, TL_WHEEL_Y), (-TL_WHEEL_X, -TL_WHEEL_Y))]

    def four_wheels_off(self):
        """All four tyres completely past the white line (kerbs and grass both count as off)."""
        return all(abs(w) > HALF_WIDTH + TL_TYRE_HALF for w in self.wheels_lat())

    def grip(self):
        surf = P["surface"][self.surface]
        down = P["k_down"] * self.k_down_m * (1 - P["drs_down_cut"] * self.drs) * (1 - 0.35 * self.damage)
        v = self.speed
        g = P["mu"] * surf * tyre_grip(self.compound, self.wear) * (P["g"] + down * v * v)
        wx = SIM.weather
        if wx is not None:
            g *= self.wet_factor(wx.w)
        if self.sliding:
            g *= P["kinetic_grip"]
        return g

    # ---- physics on track ----
    def step_track(self, dt):
        h = self.h
        fx, fy = math.cos(h), math.sin(h)
        rx, ry = -fy, fx
        vl = self.vx * fx + self.vy * fy
        vt = self.vx * rx + self.vy * ry
        v = math.hypot(vl, vt)

        # DRS flap moves at most 250%/s
        self.drs += clamp(self.drs_cmd - self.drs, -2.5 * dt, 2.5 * dt)

        grip = self.grip()
        # steering -> yaw (kinematic), but limited by what the front tyres can hold
        delta = self.steer * P["max_steer"]
        w_cmd = vl * math.tan(delta) / P["wheelbase"]
        w_cap = grip * P["steer_overreach"] / max(abs(vl), 3.0)
        w = clamp(w_cmd, -w_cap, w_cap)
        self.omega = w + self.omega_ext
        self.h = wrap_angle(self.h + self.omega * dt)
        self.omega_ext *= math.exp(-2.5 * dt)

        # longitudinal tyre force demand
        thr = self.throttle
        a_tyre = 0.0
        p_dep = 0.0
        if self.ers_cap > 0.0 and self.ers_cmd > 0.0 and thr > 0.0 and not SIM.sc_on:   # ERS deploy (v2)
            want = V2["ers_deploy_kw"] * 1e3 * self.ers_cmd * thr * dt
            used = min(want, self.soc, V2["ers_deploy_per_lap_mj"] * 1e6 - self.deploy_lap)
            if used > 0.0:
                p_dep = used / dt
                self.soc -= used
                self.deploy_lap += used
        if thr >= 0:
            power = (P["power"] + p_dep) * (1 - 0.25 * self.damage)
            a_drive = thr * min(power / self.mass / max(abs(vl), 1.0), P["max_drive_accel"])
            if vl < -0.5:  # throttle while rolling backwards acts as a brake
                a_drive = thr * P["max_drive_accel"]
            a_tyre += min(a_drive, P["traction_limit"] * grip)   # built-in traction control
        else:
            a_tyre += thr * 6.0 if vl > -P["reverse_speed"] else 0.0
        if self.brake > 0 and abs(vl) > 0.05:
            a_b = self.brake * min(P["brake_limit"] * grip, P["max_brake_accel"])   # ABS-ish: keeps a little steering
            a_tyre -= math.copysign(a_b, vl)
        # friction circle: longitudinal first (wheelspin / lockup = slide)
        long_slip = abs(a_tyre) > grip
        a_tyre = clamp(a_tyre, -grip, grip)
        lat_avail = math.sqrt(max(grip * grip - a_tyre * a_tyre, 0.0))
        a_lat_need = -vt / dt
        a_lat = clamp(a_lat_need, -lat_avail, lat_avail)

        # resistances
        kd = P["k_drag"] * self.k_drag_m * (1 - P["drs_drag_cut"] * self.drs) * (1 + 0.25 * self.damage)
        a_res = kd * vl * abs(vl) + math.copysign(P["rolling"], vl) * (abs(vl) > 0.1)
        self.ers_now = p_dep
        if self.ers_cap > 0.0 and self.ers_cmd < 0.0 and self.soc < self.ers_cap and abs(vl) > 1.0:   # ERS harvest (v2)
            p_h = V2["ers_harvest_kw"] * 1e3 * -self.ers_cmd
            if self.brake > 0:   # recovered from braking you were doing anyway: no handling change
                p_h = min(p_h, abs(a_tyre) * self.mass * abs(vl)) if a_tyre * vl < 0 else 0.0
            else:                # off the brakes the motor-generator drags the car
                a_res += math.copysign(p_h / (self.mass * max(abs(vl), 5.0)), vl)
            self.soc = min(self.ers_cap, self.soc + V2["ers_efficiency"] * p_h * dt)
            self.ers_now = -p_h
        if self.surface == "grass":
            a_res += math.copysign(P["grass_drag"] + 0.04 * abs(vl), vl) * (abs(vl) > 0.1)
        if self.brake > 0 and abs(vl) <= 0.3 and thr <= 0.05:
            vl_new = 0.0
        else:
            vl_new = vl + (a_tyre - a_res) * dt
            if (vl > 0 and vl_new < 0 and thr >= 0) or (vl < 0 and vl_new > 0 and thr <= 0 and self.brake > 0):
                vl_new = 0.0
        vt_new = vt + a_lat * dt
        if SIM.sc_on:                                   # safety car: the field is governed to its pace
            cap = SIM.sc_cap(self)
            if vl_new > cap:
                vl_new = max(cap, vl - 12.0 * dt)
        # sliding scrubs speed a bit
        if abs(vt_new) > 0.3:
            vl_new -= math.copysign(min(abs(vl_new), 0.15 * grip * dt * min(1.0, abs(vt_new) / 4)), vl_new)

        # write back in the pre-rotation frame: next step the heading/velocity mismatch is the
        # centripetal demand the tyres must supply (that's what makes grip limits & slides real)
        self.vx = fx * vl_new + rx * vt_new
        self.vy = fy * vl_new + ry * vt_new
        self.x += self.vx * dt
        self.y += self.vy * dt
        self.a_long = (vl_new - vl) / dt
        self.a_lat = a_lat

        # slide state with hysteresis
        speed = math.hypot(vl_new, vt_new)
        self.slip = math.degrees(math.atan2(abs(vt_new), max(abs(vl_new), 1.0)))
        if not self.sliding and ((self.slip > 5.0 and abs(vt_new) > 1.5) or abs(vt_new) > 4.0 or (long_slip and speed > 5)):
            self.sliding = True
        elif self.sliding and self.slip < 2.5 and abs(vt_new) < 1.5 and not long_slip:
            self.sliding = False

        # tyre wear
        usage = min(1.5, math.hypot(a_tyre, a_lat) / max(grip, 1e-3))
        rate = ALL_TYRES.get(self.compound, TYRES["medium"])[1] * self.wear_m
        if SIM.weather is not None:
            rate *= WX.wet_wear(self.compound, SIM.weather.w)
        self.wear += rate * WEAR_BASE * speed * dt * (0.25 + 0.75 * usage * usage)
        if self.sliding:
            self.wear += rate * 0.0010 * abs(vt_new) * dt + (0.0004 * speed * dt if long_slip else 0)
        if self.surface == "grass":
            self.wear += 0.00002 * speed * dt
        self.wear = min(self.wear, 1.0)

    # ---- pit-lane autopilot ----
    def held(self):
        return SIM.car_held(self)

    def begin_serve(self):
        """Stopped in the box during a race: serve every time penalty owed, stationary, before the crew starts work."""
        if self.penalty > 0.05 and self.pen_left <= 0 and SIM.rules == "race" and SIM.phase == "race":
            self.pen_left = self.penalty
            event("penalty", "%s serving a %.0f s penalty in the pit box" % (self.name, self.penalty), car=self.id)

    def serve_tick(self, dt):
        """Count down a penalty being served. True while the car must stay put."""
        if self.pen_left <= 0:
            return False
        d = min(dt, self.pen_left)
        self.pen_left -= d
        self.penalty = max(0.0, self.penalty - d)
        self.pen_served += d
        if self.pen_left <= 1e-6:
            self.pen_left = 0.0
            self.penalty = 0.0 if self.penalty < 1e-3 else round(self.penalty, 3)
            self.pen_served = round(self.pen_served, 3)
            event("pit", "%s has served the penalty: the crew goes to work" % self.name, car=self.id)
        return True

    def owed_note(self):
        """Tail for a penalty event: where it will be paid."""
        return ", to serve at the next stop" if SIM.rules == "race" else ""

    def box_wait(self, bu):
        """One pit box per team: is a teammate in it? (then this car waits short of it). Announced once a stop."""
        mate = SIM.box_mate(self)
        if mate is None:
            self.box_waited = False
            return False
        if not getattr(self, "box_waited", False) and self.pit_u > bu - 60.0:
            self.box_waited = True
            event("pit", "%s waits: %s is in the team's box" % (self.name, mate.name), car=self.id)
        return True

    def step_pit(self, dt):
        if self.api == 2:
            return self.step_pit_v2(dt)
        legacy = SIM.rules == "race"   # v1 bots in a real race: the old crew, deliberately slow
        bu = track.box_u(self.slot)
        lim = V2["legacy_pit_speed"] if legacy else PIT_SPEED
        if self.status == "pit_in":
            # stop at the box (or short of it while the teammate is in it: one box per team)
            taken = self.box_wait(bu)
            dist = (bu - BOX_QUEUE_M if taken else bu) - self.pit_u
            v_stop = math.sqrt(max(0.0, 2 * 9.0 * max(dist, 0)))
            target = min(lim, v_stop)
            if self.pit_v > target:
                self.pit_v = max(target, self.pit_v - 30.0 * dt)
            else:
                self.pit_v = min(target, self.pit_v + 10.0 * dt)
            if taken:
                if dist <= 0.05:
                    self.pit_v = 0.0
            elif dist <= 0.05:
                self.pit_u = bu
                self.pit_v = 0.0
                self.status = "boxed"
                if legacy:
                    t = V2["legacy_stop_s"] + V2["legacy_repair_per_damage_s"] * self.damage
                else:
                    t = P["pit_stop_time"] + P["repair_time_per_damage"] * self.damage
                self.box_timer = t
                self.pit_stops += 1
                self.begin_serve()
                old = self.compound
                new = self.next_tyre if self.next_tyre in TYRES else "medium"
                if legacy and SIM.weather is not None:
                    new = SIM.weather.legacy_tyre(new)
                event("pit", "%s pit stop: %s → %s (%.1fs)" % (self.name, old, new, t), car=self.id)
        elif self.status == "boxed":
            self.pit_v = 0.0
            held = SIM.car_held(self)
            # grid start: everyone waits in their box; single-car quali: only the car on its run may leave
            if not held and not self.serve_tick(dt):
                self.box_timer -= dt
            if self.box_timer <= 0 and not held and legacy and SIM.lane_busy(self, V2["legacy_clear_s"]):
                held = True   # the legacy crew waits for a big gap before releasing
            if self.box_timer <= 0 and not held:
                self.compound = self.next_tyre if self.next_tyre in TYRES else "medium"
                if legacy and SIM.weather is not None:
                    self.compound = SIM.weather.legacy_tyre(self.compound)
                self.wear = 0.0
                self.tyre_laps0 = self.laps
                self.damage = 0.0
                self.status = "pit_out"
        elif self.status == "pit_out":
            self.pit_v = min(lim, self.pit_v + 9.0 * dt)
            if self.pit_u >= track.pit_len - 0.5:
                # release onto the track
                self.status = "track"
                x, y, hd = track.point_at(track.pit_s(track.pit_len), 0.0)
                self.x, self.y, self.h = x, y, hd
                self.vx, self.vy = math.cos(hd) * self.pit_v, math.sin(hd) * self.pit_v
                self.idx, self.s, self.lat = track.project(x, y, track.idx_at(track.pit_s(track.pit_len)), 4)
                self.ghost = True
                return
        self._move_on_rails(dt)

    def step_pit_v2(self, dt):
        """API v2 pit stop: you drive the car down the lane (throttle/brake on rails, limiter automatic), stop on
        your box mark (graded), the crew does what `service` asked, then you choose when to `release`."""
        bu = track.box_u(self.slot)
        if self.status == "pit_in":
            self.pit_v = v = self.lane_speed(dt, bu)
            err = self.pit_u - bu
            if err > 12.0:                                                 # drove straight past the box: no service
                self.status = "pit_out"
                event("pit", "%s drove past their pit box" % self.name, car=self.id)
            elif (v < 0.1 and abs(err) <= V2["park_window_m"] or (v < 0.1 and err > V2["park_window_m"])) \
                    and not self.box_wait(bu):
                self.park(err)
                return
        elif self.status == "boxed":
            self.pit_v = 0.0
            if self.held():
                return
            if self.serve_tick(dt):              # serving a time penalty: nobody touches the car
                return
            if self.service_left > 0:
                self.service_left -= dt
                if self.service_left <= 0:
                    self.finish_service()
                return
            rel = self.release
            self.box_idle = getattr(self, "box_idle", 0.0) + dt
            limit = V2["box_hold_mate_s"] if SIM.mate_queued(self) else V2["box_hold_max_s"]
            forced = rel is not True and self.box_idle >= limit   # a car can't sit in the box and block the lane
            if forced:
                event("pit", "%s: the crew sends it out of the box" % self.name, car=self.id)
            if forced or rel is True or (rel == "auto" and not SIM.lane_busy(self, V2["auto_release_gap_s"])):
                self.box_idle = 0.0
                if rel is True and SIM.lane_busy(self, 1.5, behind=30.0):
                    self.penalty += V2["unsafe_release_penalty_s"]
                    event("penalty", "%s: unsafe release, +%.0f s%s" % (self.name, V2["unsafe_release_penalty_s"], self.owed_note()), car=self.id)
                self.status = "pit_out"
            return
        elif self.status == "pit_out":
            self.pit_v = self.lane_speed(dt, None)
            if self.pit_u >= track.pit_len - 0.5:
                self.status = "track"
                self.lane_still, self.lane_push = 0.0, False
                x, y, hd = track.point_at(track.pit_s(track.pit_len), 0.0)
                self.x, self.y, self.h = x, y, hd
                self.vx, self.vy = math.cos(hd) * self.pit_v, math.sin(hd) * self.pit_v
                self.idx, self.s, self.lat = track.project(x, y, track.idx_at(track.pit_s(track.pit_len)), 4)
                self.ghost = True
                return
        self.check_pit_speed()
        self._move_on_rails(dt)

    def lane_speed(self, dt, box):
        """Speed along the pit lane: your throttle/brake (no limiter: your speed, your problem), single file
        behind the car ahead. Sitting still for lane_stall_s with nothing in the way gets you pushed by the
        marshals (to your box on the way in, to the exit on the way out), so one car can never block the lane."""
        a = V2["pit_throttle_accel"] * max(0.0, self.throttle) - V2["pit_brake_accel"] * self.brake
        v = min(max(0.0, self.pit_v + a * dt), V2["pit_max_speed"])
        if self.lane_push:
            if box is None:
                v = 0.9 * PIT_SPEED
            else:
                rem = max(0.0, box - self.pit_u)
                v = min(0.9 * PIT_SPEED, math.sqrt(8.0 * rem), rem / max(dt, 1e-3))
        ahead = SIM.lane_ahead(self)
        room = None if ahead is None else ahead - self.pit_u - V2["pit_queue_gap"]
        if box is not None and self.box_wait(box):         # one box per team: queue behind the teammate in it
            wait = box - BOX_QUEUE_M - self.pit_u
            room = wait if room is None else min(room, wait)
        if room is not None:
            v = min(v, max(0.0, room / max(dt, 1e-3)))
        if v < 0.1 and (room is None or room > 1.0) and (box is None or self.pit_u < box - V2["park_window_m"]):
            self.lane_still += dt
            if self.lane_still >= V2["lane_stall_s"] and not self.lane_push:
                self.lane_push = True
                event("pit", "%s stopped in the pit lane: the marshals push it %s" % (
                    self.name, "to the pit exit" if box is None else "to its box"), car=self.id)
        else:
            self.lane_still = 0.0
        return v

    def check_pit_speed(self):
        """Over the limit between the speed-limit lines = time penalty: +15 s, and +25 s more if > 10 km/h over."""
        if not (V2["pit_limit_from_u"] <= self.pit_u <= track.pit_len - V2["pit_limit_to_end_m"]):
            return
        over = self.pit_v - PIT_SPEED
        if over <= V2["pit_speed_tolerance"]:
            return
        tier = 2 if over * 3.6 > V2["pit_speeding_bad_kmh"] else 1
        done = getattr(self, "speeding_tier", 0)
        if tier > done:
            pen = V2["pit_speeding_penalty_s"] if done == 0 else 0.0
            if tier == 2:
                pen += V2["pit_speeding_bad_penalty_s"]
            self.speeding_tier = tier
            self.penalty += pen
            event("penalty", "%s: speeding in the pit lane (%.0f km/h), +%.0f s%s" % (self.name, self.pit_v * 3.6, pen,
                  ", to serve at this stop" if self.status == "pit_in" and SIM.rules == "race" else self.owed_note()), car=self.id)

    def park(self, err):
        """Stopped near the box: grade the stop, start the service the bot asked for."""
        bu = track.box_u(self.slot)
        e = abs(err)
        if err > V2["park_window_m"]:
            extra = V2["park_pushback_s"]                      # overshot: the crew pushes the car back
        elif e <= V2["park_free_m"]:
            extra = 0.0
        elif e <= 2.0:
            extra = V2["park_per_m_s"] * (e - V2["park_free_m"])
        else:
            extra = V2["park_far_s"]
        sv = self.service or {}
        tyres = sv.get("tyres", 4)
        comp = sv.get("compound", self.next_tyre if self.next_tyre in TYRES else self.compound)
        if tyres == 2 and comp != self.compound:
            tyres = 4                                          # two-tyre stops keep the same compound
        repair = sv.get("repair", True) and self.damage > 0
        t = V2["service_reaction_s"] + extra
        t += {0: 0.0, 2: V2["service_2_tyres_s"], 4: V2["service_4_tyres_s"]}[tyres]
        t += V2["repair_per_damage_s"] * self.damage if repair else 0.0
        self.pit_u, self.pit_v = bu, 0.0
        self._pose_from_pit()
        self.vx = self.vy = self.omega = 0.0
        self.status = "boxed"
        self.lane_still, self.lane_push = 0.0, False
        self.box_idle = 0.0
        self.service_left = t
        self.serviced = False
        self._plan = (tyres, comp, repair)
        self.pit_stops += 1
        self.park_err = err
        self.begin_serve()
        event("pit", "%s pit stop: %s, parked %+.2f m, %s%s (%.1fs)" % (
            self.name, "%d tyres %s" % (tyres, comp) if tyres else "no tyres", err,
            "repair " if repair else "", "+%.1fs parking" % extra if extra else "", t), car=self.id)

    def finish_service(self):
        tyres, comp, repair = getattr(self, "_plan", (4, self.next_tyre, True))
        if tyres == 4:
            self.compound, self.wear, self.tyre_laps0 = comp, 0.0, self.laps
        elif tyres == 2:
            self.wear *= V2["two_tyre_wear_keep"]
        if repair:
            self.damage = 0.0
        self.service_left = 0.0
        self.serviced = True

    def _move_on_rails(self, dt):
        prev_s = self.s
        self.pit_u = min(self.pit_u + self.pit_v * dt, track.pit_len)
        key = (self.pit_u, self.pit_blend, self.slot, id(track))
        if key == self._rail_key:            # standing still in the lane or the box: same pose as last tick
            self.vx = self.vy = self.omega = 0.0
        else:
            old = (self.x, self.y, self.h)
            self._pose_from_pit()
            if self.pit_v < 0.1:
                self.h = old[2]
            self.vx = (self.x - old[0]) / dt
            self.vy = (self.y - old[1]) / dt
            self.omega = wrap_angle(self.h - old[2]) / dt
            self._rail_key = key
        self.drs = 0.0
        self.sliding = False
        self.surface = "asphalt"
        self.after_move(prev_s)

    def after_move(self, prev_s):
        ds = self.s - prev_s
        if ds < -L / 2:
            ds += L
        elif ds > L / 2:
            ds -= L
        self.dist += ds
        # checkpoints and lap counting
        for i, frac in enumerate((0.25, 0.5, 0.75)):
            if abs(self.s - frac * L) < 40:
                self.cp[i] = True
        if prev_s > 0.8 * L and self.s < 0.2 * L:
            now = SIM.t
            if all(self.cp) and self.lap_start is not None:
                self.laps += 1
                lt = now - self.lap_start
                self.last_lap = lt
                best = self.best_lap is None or lt < self.best_lap
                if best:
                    self.best_lap = lt
                event("lap", "%s lap %d — %s%s" % (self.name, self.laps, fmt_time(lt), " (PB)" if best else ""), car=self.id)
            elif all(self.cp):
                self.laps += 1
                event("lap", "%s lap %d" % (self.name, self.laps), car=self.id)
            self.lap_start = now
            self.deploy_lap = 0.0                  # ERS: a fresh 4 MJ allowance every lap
            self.flying = self.status == "track"   # lap started at speed on track (not from the pit lane)
            self.cp = [False, False, False]
        elif prev_s < 0.2 * L and self.s > 0.8 * L:
            self.cp = [False, False, False]  # went backwards over the line

    def update_track_info(self):
        # cars move < 1 m per step and points are 4 m apart, so a small search window is plenty;
        # fall back to a wide search if the car somehow ended up far from its last index
        i, s, lat = track.project(self.x, self.y, self.idx, 4)
        px, py = track.pts[i]
        if (self.x - px) ** 2 + (self.y - py) ** 2 > 40.0 ** 2:
            i, s, lat = track.project(self.x, self.y, self.idx, 25)
        self.idx, self.s, self.lat = i, s, lat
        a = abs(self.lat)
        self.surface = "asphalt" if a <= HALF_WIDTH else "kerb" if a <= HALF_WIDTH + KERB else "grass"

    def public(self):
        return {
            "id": self.id, "name": self.name, "owner": self.owner, "car_number": self.num, "x": self.x, "y": self.y, "heading": self.h,
            "vx": self.vx, "vy": self.vy, "speed": self.speed, "yaw_rate": self.omega,
            "s": self.s, "lateral_offset": self.lat, "laps": self.laps, "dist": self.dist,
            "status": self.status, "in_pit": self.status != "track", "ghost": self.ghost,
            "sliding": self.sliding, "tyre": self.compound, "tyre_wear": self.wear, "damage": self.damage,
            "drs": self.drs * 100, "hitbox": {"length": P["length"], "width": P["width"],
                                                "corners": [list(p) for p in self.corners()]},
        }


def car_full(car, sim):
    d = car.public()
    fx, fy = math.cos(car.h), math.sin(car.h)
    hd = track.hd[car.idx]
    d.update({
        "v_long": car.vx * fx + car.vy * fy, "v_lat": -car.vx * fy + car.vy * fx,
        "accel_long": car.a_long, "accel_lat": car.a_lat,
        "throttle": car.throttle, "brake": car.brake, "steer": car.steer,
        "slip_angle_deg": car.slip, "surface": car.surface, "on_track": car.surface != "grass",
        "track_heading": hd, "heading_error": wrap_angle(car.h - hd),
        "lap_progress": car.s / L, "lap_time": (sim.t - car.lap_start) if car.lap_start is not None else None,
        "last_lap": car.last_lap, "best_lap": car.best_lap, "grip_now": car.grip(),
        "tyre_grip_factor": tyre_grip(car.compound, car.wear) * (car.wet_factor(sim.weather.w) if sim.weather is not None else 1.0),
        "next_tyre": car.next_tyre,
        "pit_stops": car.pit_stops, "collisions": car.collisions, "pit_requested": car.pit_req,
        "distance_to_pit_entry": (track.pit_entry_s - car.s) % L,
        "position": getattr(car, "position", None),
        "_idx": car.idx,
    })
    return d


def fmt_time(t):
    if t is None:
        return "—"
    m = int(t // 60)
    return "%d:%06.3f" % (m, t - 60 * m)


# ---------------- collisions ----------------
def obb_axes(car):
    c, s = math.cos(car.h), math.sin(car.h)
    return [(c, s), (-s, c)]


def sat(a, b):
    ca, cb = a.corners(), b.corners()
    best = None
    for ax in obb_axes(a) + obb_axes(b):
        pa = [p[0] * ax[0] + p[1] * ax[1] for p in ca]
        pb = [p[0] * ax[0] + p[1] * ax[1] for p in cb]
        o = min(max(pa), max(pb)) - max(min(pa), min(pb))
        if o <= 0:
            return None
        if best is None or o < best[0]:
            best = (o, ax)
    depth, n = best
    dx, dy = b.x - a.x, b.y - a.y
    if dx * n[0] + dy * n[1] < 0:
        n = (-n[0], -n[1])
    # contact point: corners of one inside the other
    pts = [p for p in cb if inside(a, p)] + [p for p in ca if inside(b, p)]
    if pts:
        cx = sum(p[0] for p in pts) / len(pts)
        cy = sum(p[1] for p in pts) / len(pts)
    else:
        cx, cy = (a.x + b.x) / 2, (a.y + b.y) / 2
    return depth, n, (cx, cy)


def inside(car, p):
    c, s = math.cos(car.h), math.sin(car.h)
    dx, dy = p[0] - car.x, p[1] - car.y
    lx = dx * c + dy * s
    ly = -dx * s + dy * c
    return abs(lx) <= P["length"] / 2 and abs(ly) <= P["width"] / 2


def cross(ax, ay, bx, by):
    return ax * by - ay * bx


def resolve_pair(a, b, depth, n, cp):
    m = P["mass"]
    a.x -= n[0] * depth / 2
    a.y -= n[1] * depth / 2
    b.x += n[0] * depth / 2
    b.y += n[1] * depth / 2
    rax, ray = cp[0] - a.x, cp[1] - a.y
    rbx, rby = cp[0] - b.x, cp[1] - b.y
    va = (a.vx - a.omega * ray, a.vy + a.omega * rax)
    vb = (b.vx - b.omega * rby, b.vy + b.omega * rbx)
    rvx, rvy = vb[0] - va[0], vb[1] - va[1]
    vn = rvx * n[0] + rvy * n[1]
    if vn >= 0:
        return 0.0
    ran = cross(rax, ray, n[0], n[1])
    rbn = cross(rbx, rby, n[0], n[1])
    e = 0.25
    j = -(1 + e) * vn / (2 / m + ran * ran / INERTIA + rbn * rbn / INERTIA)
    # friction
    tx, ty = -n[1], n[0]
    vt = rvx * tx + rvy * ty
    rat = cross(rax, ray, tx, ty)
    rbt = cross(rbx, rby, tx, ty)
    jt = -vt / (2 / m + rat * rat / INERTIA + rbt * rbt / INERTIA)
    jt = clamp(jt, -0.3 * j, 0.3 * j)
    ix, iy = n[0] * j + tx * jt, n[1] * j + ty * jt
    a.vx -= ix / m
    a.vy -= iy / m
    b.vx += ix / m
    b.vy += iy / m
    a.omega_ext -= cross(rax, ray, ix, iy) / INERTIA * 0.6
    b.omega_ext += cross(rbx, rby, ix, iy) / INERTIA * 0.6
    dv = j / m
    a.damage = min(1.0, a.damage + max(0, dv - 2.0) / 70)
    b.damage = min(1.0, b.damage + max(0, dv - 2.0) / 70)
    return dv


def wall_collide(car):
    if abs(car.lat) + 3.2 < WALL:   # no corner can reach a wall (half-diagonal of the car is ~3 m)
        return 0.0, None
    m = P["mass"]
    hit = 0.0
    pos = None
    for _ in range(2):
        worst = None
        for (px, py) in car.corners():
            i, s, lat = track.project(px, py, car.idx, 6)
            pen = abs(lat) - WALL
            if pen > 0 and (worst is None or pen > worst[0]):
                sign = 1 if lat > 0 else -1
                n = (-track.nx[i] * sign, -track.ny[i] * sign)  # points back toward the track
                worst = (pen, n, (px, py))
        if worst is None:
            break
        pen, n, (px, py) = worst
        car.x += n[0] * pen
        car.y += n[1] * pen
        rx, ry = px - car.x, py - car.y
        vx = car.vx - car.omega * ry
        vy = car.vy + car.omega * rx
        vn = vx * n[0] + vy * n[1]
        if vn < 0:
            rn = cross(rx, ry, n[0], n[1])
            j = -(1 + 0.3) * vn / (1 / m + rn * rn / INERTIA)
            tx, ty = -n[1], n[0]
            vt = vx * tx + vy * ty
            rt = cross(rx, ry, tx, ty)
            jt = clamp(-vt / (1 / m + rt * rt / INERTIA), -0.35 * j, 0.35 * j)
            ix, iy = n[0] * j + tx * jt, n[1] * j + ty * jt
            car.vx += ix / m
            car.vy += iy / m
            car.omega_ext += cross(rx, ry, ix, iy) / INERTIA * 0.6
            hit = max(hit, j / m)
            pos = (px, py)
    if hit > 2.0:
        car.damage = min(1.0, car.damage + (hit - 2.0) / 60)
    return hit, pos


# ---------------- lidar (numpy raycast) ----------------
# static boundary segments: [left edge, right edge, left wall, right wall], flattened per track by set_world()
_N = _SA = _SB = _POLY_OFF = None
_KIND_NAMES = ("edge", "wall", "car")
_HIT_CHARS = "ewc"
RAY_ANGLES = np.array([-math.pi + i * 2 * math.pi / LIDAR_RAYS for i in range(LIDAR_RAYS)])
_LIDAR_W = 40                                     # +-40 points (+-160 m) covers the 150 m range
_WIN = np.arange(-_LIDAR_W, _LIDAR_W)
_STATIC_KINDS = np.repeat(np.array([0, 0, 1, 1]), len(_WIN))


def set_world(new_track=None):
    """Race on `new_track` (a track.Track; None = the Classic). Rebinds track/GEOM/L and the lidar segment
    arrays that the whole module reads. Bots must be respawned afterwards so they get the new geometry."""
    global WORLD, track, GEOM, L, _N, _SA, _SB, _POLY_OFF
    t = new_track if new_track is not None else Track()
    g = t.geometry()
    WORLD, track, GEOM, L = t, t, g, t.length
    _N = t.n
    _SA = np.concatenate([np.array(g[k], dtype=float) for k in ("left", "right", "wall_left", "wall_right")])
    _SB = np.concatenate([np.roll(np.array(g[k], dtype=float), -1, axis=0) for k in ("left", "right", "wall_left", "wall_right")])
    _POLY_OFF = (np.arange(4) * _N)[:, None]
    _track_profiles(t)
    return t


VREF = DRS_MASK = None


def _track_profiles(t):
    """Reference speed (safety car pace) and DRS straights for the current track."""
    global VREF, DRS_MASK
    n, k = t.n, np.abs(np.array(t.k, dtype=float))
    mu, g, kd = P["mu"] * 0.9, P["g"], P["k_down"]
    den = k - mu * kd
    vc = np.where(den > 1e-6, np.sqrt(mu * g / np.maximum(den, 1e-6)), 90.0).clip(0, 90.0)
    v = vc.copy()
    ds = t.length / n
    for _ in range(2):                       # braking pass backwards around the loop (twice: wraps)
        for i in range(n - 1, -1, -1):
            v[i] = min(v[i], math.sqrt(v[(i + 1) % n] ** 2 + 2 * 30.0 * ds))
    VREF = v.tolist()
    look = max(1, int(round(150.0 / ds)))
    straight = np.array([k[(i + np.arange(look)) % n].max() < 1 / 700 for i in range(n)])
    mask = np.zeros(n, bool)
    need = int(round(250.0 / ds))
    i = 0
    if straight.all():
        mask[:] = True
    else:
        start = int(np.argmin(straight))     # begin scanning at a non-straight point
        run = []
        for j in range(n + 1):
            ii = (start + j) % n
            if j < n and straight[ii]:
                run.append(ii)
            else:
                if len(run) >= need:
                    mask[run] = True
                run = []
    DRS_MASK = mask.tolist()


set_world()


def lidar_scan(car, cars):
    sel = (_POLY_OFF + (car.idx + _WIN) % _N).ravel()
    A, B, kinds = _SA[sel], _SB[sel], _STATIC_KINDS
    owners = None
    extra_a, extra_b, ids = [], [], []
    r2 = (LIDAR_RANGE + 5) ** 2
    for o in cars:
        if o is car or o.status == "boxed" or (o.x - car.x) ** 2 + (o.y - car.y) ** 2 > r2:
            continue
        cs = o.corners()
        extra_a += cs
        extra_b += cs[1:] + cs[:1]
        ids += [o.id] * 4
    if extra_a:
        A = np.concatenate([A, extra_a])
        B = np.concatenate([B, extra_b])
        kinds = np.concatenate([kinds, np.full(len(extra_a), 2)])
        owners = [None] * len(sel) + ids
    ang = RAY_ANGLES + car.h
    dx, dy = np.cos(ang)[:, None], np.sin(ang)[:, None]
    E = B - A
    Q = A - (car.x, car.y)
    ex, ey, qx, qy = E[:, 0], E[:, 1], Q[:, 0], Q[:, 1]
    den = dx * ey - dy * ex
    den[np.abs(den) < 1e-9] = np.nan
    inv = 1.0 / den
    t = (qx * ey - qy * ex) * inv
    u = (qx * dy - qy * dx) * inv
    t[~((t > 0) & (t <= LIDAR_RANGE) & (u >= 0) & (u <= 1))] = np.inf
    j = t.argmin(axis=1)
    best = t[np.arange(LIDAR_RAYS), j]
    hm = np.isfinite(best)
    car.lidar = np.where(hm, best, LIDAR_RANGE).tolist()
    kj = np.where(hm, kinds[j], -1).tolist()
    car.lidar_hit = [_KIND_NAMES[k] if k >= 0 else "none" for k in kj]
    if owners is None:
        car.lidar_car = [None] * LIDAR_RAYS
    else:
        jl = j.tolist()
        car.lidar_car = [owners[jl[r]] if kj[r] == 2 else None for r in range(LIDAR_RAYS)]


WRECK_PENALTY_S = 30.0   # 100% damage: towed back to the box and rebuilt, plus this much on race time
# Track limits: a wheel is off when its whole tyre is past the white line (|lateral| > HALF_WIDTH). All four off
# in a race = +5 s. One penalty per excursion: the car must have a wheel back on track for TL_REARM_S first.
TL_WHEEL_X = 1.8         # wheel centres: +-half the wheelbase...
TL_WHEEL_Y = 0.8         # ...and +-this across the car
TL_TYRE_HALF = 0.2       # half a tyre's width
TL_REARM_S = 1.0

# ---------------- simulation ----------------
class Sim:
    def __init__(self):
        self.t = 0.0
        self.cars = {}
        self.lock = threading.RLock()
        self.paused = False
        self.speed = 1.0
        self.next_id = 1
        self.ctrl_acc = 0.0
        self.tick = 0
        self.sparks = []
        self.rate = 1.0
        self.start_at = 0.0     # wall-clock time of the next start (boxed / gridded cars wait until then)
        self.phase = "race"     # race | quali | grid
        self.quali = {}         # car name -> qualifying lap time (no director: practice / tools)
        self.timing = Timing(L)    # 50 m timing points: real time gaps between cars
        self.rules = "practice"     # "race" turns on race rules (legacy v1 pit crew, DRS gating, SC, ...)
        self.director = None        # race/director.py runs the race day (None = old endless race / tools)
        self.sc_on = False          # safety car deployed
        self.weather = None         # race/weather.Weather during quali + race (None = dry, practice)
        self.sc = {}                # safety car state (see sc_* methods)
        self.sc_last_end_lap = -99
        self.drs_from_lap = 0       # no DRS before this leader lap (start, after a safety car)
        self.spins = []             # (t, s) recent spins for the safety car rule
        self.clock = time.time      # wall clock for starts/holds; tests swap in a fake one
        self.rng = random.Random()  # box shuffles, quali order: seedable for reproducible tests

    def free_slot(self, name=None):
        """A car's permanent pit box: the one in SLOTS if it's free, otherwise a random free box
        (not one reserved for another car), which then becomes its permanent box."""
        used = {c.slot for c in self.cars.values()}
        if self.director is not None:
            used |= {c.slot for c in self.director.garage.values()}
        if name and SLOTS.get(name) is not None and SLOTS[name] not in used and SLOTS[name] < track.max_boxes:
            return SLOTS[name]
        reserved = {v for k, v in SLOTS.items() if k != name and k.endswith("#1")}   # a team's box is its #1 car's
        free = [i for i in range(track.max_boxes) if i not in used and i not in reserved] or \
               [i for i in range(track.max_boxes) if i not in used]
        if not free:
            return None
        slot = self.rng.choice(free)
        if name:
            SLOTS[name] = slot
            save_json(SLOTS_FILE, SLOTS)
        return slot

    def _reset_car(self, c):
        self.timing.forget(c.id)   # laps restart at 0: the old crossings would block its timing (no gaps, no DRS)
        c.laps = 0
        c.tyre_laps0 = 0
        c.last_lap = c.best_lap = None
        c.lap_start = None
        c.pit_stops = 0
        c.collisions = 0
        c.dist = 0.0
        c.cp = [False, False, False]
        c.pit_req = False
        c.next_tyre = "medium"
        c.grid_hold = False
        c.flying = False

    def form_grid(self, cars, order=None, times=None):
        """Line everyone up behind the start line (2 wide, staggered) and hold them. Qualifying order
        (`times`: car name -> lap) unless an explicit order is given."""
        times = self.quali if times is None else times
        if order is None:
            order = sorted(cars, key=lambda c: (times.get(c.name, 1e9), c.owner, c.num))
        STATS.clear()
        for i, c in enumerate(order):
            s0 = (L - 14.0 - 9.0 * i) % L
            lat = 3.2 if i % 2 == 0 else -3.2
            x, y, hd = track.point_at(s0, lat)
            self._reset_car(c)
            c.status = "track"
            c.x, c.y, c.h = x, y, hd
            c.vx = c.vy = c.omega = c.omega_ext = 0.0
            c.throttle = c.brake = c.steer = 0.0
            c.sliding = False
            c.wear = 0.0
            c.compound = "medium"
            c.damage = 0.0
            c.idx, c.s, c.lat = track.global_project(x, y)
            c.update_track_info()
            c.ghost = True
            c.grid_hold = True
            c.dist = -(L - s0) if s0 > L / 2 else s0   # distance from the start line, so standings start in grid order
        self.phase = "grid"
        self.start_at = math.ceil((self.clock() + 45.0) / 300.0) * 300.0   # lights out on the next 5-minute mark
        event("grid", "GRID: " + ", ".join("P%d %s %s" % (i + 1, c.name, fmt_time(times[c.name]) if c.name in times else "no time")
                                           for i, c in enumerate(order)))

    def team(self, owner):
        return sorted((c for c in self.cars.values() if c.owner == owner), key=lambda c: c.num)

    def add_team(self, owner, path):
        """Give a player their cars (all running the same script). Only adds the ones they don't have yet,
        each in a free pit box, so existing cars keep racing untouched."""
        added = []
        if self.director is not None and not self.director.can_join(owner) and not self.team(owner):
            self.director.pending[owner] = path   # new teams join at the next qualifying
            return added
        with self.lock:
            have = {c.num for c in self.team(owner)}
            if self.director is not None:   # the #2/#3 cars parked in the garage during qualifying still exist
                have |= {c.num for c in self.director.garage.values() if c.owner == owner}
            color = ACCOUNTS.get(owner, {}).get("color")
            if not color:   # a new team: the colour most unlike every team's, kept on the account for good
                used = {c.color for c in self.cars.values() if c.owner != owner}
                used |= {a.get("color") for u, a in ACCOUNTS.items() if u != owner and a.get("color")}
                color = fresh_color(used)
                if owner in ACCOUNTS and not PRACTICE and not SUPPORT:
                    with ACC_LOCK:
                        ACCOUNTS[owner]["color"] = color
                        save_json(ACCOUNTS_FILE, ACCOUNTS)
            mates = self.team(owner) + ([c for c in self.director.garage.values() if c.owner == owner]
                                        if self.director is not None else [])
            team_box = mates[0].slot if mates else None     # one pit box per team: every car of the team uses it
            for num in range(1, CARS_PER_PLAYER + 1):
                if num in have:
                    continue
                name = "%s#%d" % (owner, num)
                if team_box is not None:
                    slot = team_box
                else:
                    live = LIVE.get(name)
                    slot = SLOTS.get(name, live.get("slot") if live else None)
                    if slot is None or slot in {c.slot for c in self.cars.values()}:
                        slot = self.free_slot(name)
                    elif name not in SLOTS:
                        SLOTS[name] = slot
                        save_json(SLOTS_FILE, SLOTS)
                    if slot is None:
                        break
                    team_box = slot
                car = Car(self.next_id, owner, num, path, slot, color)
                self.next_id += 1
                if car.status == "boxed" and name not in LIVE:
                    car.box_timer = 1.0 + 1.5 * len(added)
                self.cars[name] = car
                added.append(car)
        for car in added:
            car.worker.start()
            event("join", "%s joined (pit box %d)" % (car.name, car.slot + 1), car=car.id)
        return added

    def reload_team(self, owner):
        for car in self.team(owner):
            car.mtime = os.path.getmtime(car.path)
            car.worker.start()
        event("reload", "%s: new script loaded" % owner if PRACTICE else "%s: new script deployed to all %d cars" % (owner, len(self.team(owner))))

    # --- control: build state for each bot that is ready ---
    def world_line(self, cars):
        """One JSON line describing every car, shared by all bots this tick (botview.py builds each bot's state)."""
        world = {"type": "tick", "tick": self.tick, "t": self.t, "dt": 1.0 / CTRL_HZ,
                 "cars": [car_full(c, self) for c in cars]}
        if any(c.api == 2 for c in cars):   # v1 bots never read "x2", so their state is unchanged
            world["x2"] = self.v2_extras(cars)
        return json.dumps(world, separators=(",", ":")) + "\n"

    def v2_extras(self, cars):
        """API v2 sensors, computed once per tick for everyone (botapi/v2.py merges them into each state)."""
        nb = self.timing.neighbours(cars)
        ranked = sorted(cars, key=lambda c: -self.timing.progress(c))
        lead_laps = max((c.laps for c in cars), default=0)
        ext = {}
        for i, c in enumerate(ranked):
            a, ga, b, gb = nb.get(c.id, (None, None, None, None))
            bu = track.box_u(c.slot)
            e = {"slot": c.slot, "box_u": bu, "tyre_age_laps": c.laps - c.tyre_laps0,
                 "car_ahead": a.id if a else None, "gap_ahead": ga, "car_behind": b.id if b else None, "gap_behind": gb,
                 "race_gap": self.timing.race_gap(c, ranked[i - 1]) if i > 0 else None,
                 "leader_gap": self.timing.race_gap(c, ranked[0]) if i > 0 else 0.0,
                 "battery": c.soc / c.ers_cap if c.ers_cap else 0.0,
                 "ers": {"soc": c.soc / c.ers_cap if c.ers_cap else 0.0, "capacity_mj": c.ers_cap / 1e6,
                         "deployed_lap_mj": c.deploy_lap / 1e6,
                         "deploy_left_mj": max(0.0, V2["ers_deploy_per_lap_mj"] - c.deploy_lap / 1e6) if c.ers_cap else 0.0,
                         "power_kw": c.ers_now / 1e3},
                 "setup": c.setup, "mass": c.mass, "penalty_s": c.penalty, "penalty_served_s": c.pen_served,
                 "track_limits": c.track_limits, "off_track": c.off_track,
                 "drs_zone": bool(DRS_MASK[c.idx]) if c.status == "track" else False,
                 "drs_available": (self.drs_ok(c, nb, lead_laps) if self.rules == "race" else bool(DRS_MASK[c.idx]))
                                  if c.status == "track" else False}
            if c.status != "track":
                e["pit"] = {"state": c.status, "u": c.pit_u, "box_u": bu, "error_m": c.pit_u - bu, "speed": c.pit_v,
                            "speed_limit": PIT_SPEED, "limit_from_u": V2["pit_limit_from_u"],
                            "limit_to_u": track.pit_len - V2["pit_limit_to_end_m"], "lane_length": track.pit_len,
                            "service_left_s": (c.service_left if c.api == 2 else c.box_timer) if c.status == "boxed" else None,
                            "serviced": c.serviced,
                            "penalty_left_s": c.pen_left if c.status == "boxed" else 0.0,
                            "box_busy": c.status == "pit_in" and self.box_mate(c) is not None}   # teammate in your box: wait
            ext[str(c.id)] = e
        d = self.director
        time_left = None
        if d is not None and d.phase == "quali":
            time_left = max(0.0, d.t_phase + d.quali_s - self.clock())
        session = {"type": "practice" if PRACTICE else self.phase, "race_id": d.slot["race_id"] if d is not None and d.slot else None,
                   "lap": ranked[0].laps if ranked else 0, "laps_total": d.laps_total if d is not None else None,
                   "time_left": time_left, "flag": "chequered" if d is not None and d.flag_t is not None else "green",
                   "lights": 0, "t": self.t, "series": "race_b" if SUPPORT else "practice" if PRACTICE else "grand_prix"}
        pit_lane = [{"id": c.id, "status": c.status, "u": c.pit_u, "speed": c.speed}
                    for c in cars if c.status in ("pit_in", "boxed", "pit_out")]
        out = {"session": session, "cars": ext, "pit_lane": pit_lane, "rules": V2}
        if self.weather is not None:
            fc = getattr(self, "_fc", None)
            if fc is None or self.t - fc[0] >= 1.0:
                self._fc = fc = (self.t, self.weather.forecast())
            out["weather"] = dict(self.weather.public(), forecast=fc[1])
        else:
            out["weather"] = {"rain": 0.0, "wetness": 0.0, "grip": {k: WX.grip_at(k, 0.0) for k in WX.GRIP}, "forecast": []}
        session["sc"] = {"on": self.sc_on, "ending": bool(self.sc.get("ending")) if self.sc_on else False}
        session["drs_from_lap"] = self.drs_from_lap
        return out

    def apply_controls(self, car, c):
        if c is None:
            # bot is erroring: coast to a stop
            car.throttle, car.brake, car.steer = 0.0, 0.4, 0.0
            return
        if car.api == 2:
            return self.apply_controls_v2(car, c)
        car.throttle = clamp(num(c.get("throttle", 0)), -1, 1)
        car.brake = clamp(num(c.get("brake", 0)), 0, 1)
        car.steer = clamp(num(c.get("steer", 0)), -1, 1)
        car.drs_cmd = clamp(num(c.get("drs", 0)), 0, 100) / 100.0
        car.pit_req = bool(c.get("pit", False))
        tyre = c.get("tyre", c.get("tire"))
        if isinstance(tyre, str) and tyre.lower() in TYRES:
            car.next_tyre = tyre.lower()

    def tick_acc_ctrl(self):
        """True on the physics step right after a control tick (rules run at 20 Hz, not 120)."""
        t = self.tick
        if getattr(self, "_rules_tick", None) == t:
            return False
        self._rules_tick = t
        return True

    def race_rules(self, cars):
        """20 Hz under race rules: weather, DRS gating, safety car."""
        dt = 1.0 / CTRL_HZ
        if self.weather is not None:
            on = sum(1 for c in cars if c.status == "track")
            self.weather.step(dt, on / 33.0)
        nb = self.timing.neighbours(cars)
        self._nb = nb
        leader_laps = max((c.laps for c in cars), default=0)
        for c in cars:
            if c.drs_cmd > 0 and not self.drs_ok(c, nb, leader_laps):
                c.drs_cmd = 0.0
        if self.phase == "race":
            self.sc_rules(cars, nb, leader_laps)

    def drs_ok(self, c, nb, leader_laps):
        if c.status != "track" or c.brake > 0.05 or not DRS_MASK[c.idx]:
            return False
        if self.phase == "quali":
            return True
        if self.phase != "race" or self.sc_on or leader_laps + 1 < 3 or leader_laps < self.drs_from_lap:
            return False
        if self.weather is not None and self.weather.w >= 0.35:
            return False
        a, gap, _, _ = nb.get(c.id, (None, None, None, None))
        return a is not None and gap is not None and gap <= 1.0

    # ---- safety car ----
    def sc_cap(self, car):
        base = min(0.62 * VREF[car.idx], 50.0)
        nb = getattr(self, "_nb", {})
        a, gap, _, _ = nb.get(car.id, (None, None, None, None))
        return base * 1.2 if gap is not None and gap > 2.5 else base

    def tow(self, car):
        """Recovery truck: the car goes straight to its pit box; the crew fits fresh tyres and repairs it."""
        car.put_in_box(wait=8.0)
        if car.api == 2:   # v2 cars: the crew services a towed car (fresh tyres + repair)
            comp = car.next_tyre if car.next_tyre in ALL_TYRES else car.compound
            car.service_left, car._plan, car.serviced = 8.0, (4, comp, True), False

    def incident(self, why):
        if not SAFETY_CAR or self.rules != "race" or self.phase != "race" or self.sc_on:   # safety car is off in v2
            return
        leader = max((c.laps for c in self.cars.values()), default=0)
        if leader - self.sc_last_end_lap < 3:
            return
        self.sc_on = True
        order = sorted((c for c in self.cars.values() if c.status == "track"), key=lambda c: -self.timing.progress(c))
        self.sc = {"since": self.t, "lap": leader, "why": why, "ending": False, "order": [c.id for c in order], "pass": {}}
        event("sc", "SAFETY CAR: %s" % why)

    def sc_rules(self, cars, nb, leader_laps):
        if not self.sc_on:
            for c in cars:   # a stopped car on the racing surface
                if c.status == "track" and c.speed < 2.0 and abs(c.lat) < 9.5 and c.stuck > 4.0 and not c.grid_hold:
                    self.incident("%s stopped on track" % c.name)
                    return
            return
        sc = self.sc
        # no overtaking: anyone who passes a car that was ahead at deployment has 10 s to give it back
        if int(self.t * 2) != int((self.t - 1.0 / CTRL_HZ) * 2):
            order = [c for c in sorted(cars, key=lambda c: -self.timing.progress(c)) if c.status == "track"]
            rank = {c.id: i for i, c in enumerate(order)}
            frozen = {cid: i for i, cid in enumerate(sc["order"])}
            byid = {c.id: c for c in cars}
            for c in order:
                passed = any(rank.get(o, -1) > rank[c.id] and frozen.get(o, 1e9) < frozen.get(c.id, -1)
                             and byid[o].speed > 0.5 * min(0.62 * VREF[byid[o].idx], 50.0)
                             for o in frozen if o in byid and o != c.id)
                if passed:
                    since = sc["pass"].setdefault(c.id, self.t)
                    if self.t - since > 10.0:
                        c.penalty += 5.0
                        event("penalty", "%s: overtook under the safety car, +5 s%s" % (c.name, c.owed_note()), car=c.id)
                        sc["order"] = [x.id for x in order]
                        sc["pass"] = {}
                        break
                else:
                    sc["pass"].pop(c.id, None)
        stopped = any(c.status == "track" and c.speed < 2.0 and c.stuck > 0 for c in cars)
        if not sc["ending"] and leader_laps - sc["lap"] >= 2 and not stopped:
            sc["ending"] = True
            sc["end_lap"] = leader_laps + 1
            event("sc", "SAFETY CAR IN THIS LAP")
        if sc["ending"] and leader_laps >= sc["end_lap"]:
            self.sc_on = False
            self.sc_last_end_lap = leader_laps
            self.drs_from_lap = leader_laps + 2
            event("sc", "GREEN FLAG: racing resumes")

    def car_held(self, car):
        """Must this boxed car stay put? (the director decides when one is running)"""
        if self.director is not None:
            return self.director.held(car) or self.clock() < self.start_at
        return self.clock() < self.start_at

    def lane_ahead(self, car):
        """pit_u of the nearest car ahead of `car` in the pit lane (still moving in it), or None."""
        best = None
        for o in self.cars.values():
            if o is car or o.status not in ("pit_in", "pit_out"):
                continue
            if o.pit_u > car.pit_u and (best is None or o.pit_u < best):
                best = o.pit_u
        return best

    def box_mate(self, car):
        """The teammate sitting in `car`'s pit box (teams share one box), or None."""
        for o in self.cars.values():
            if o is not car and o.status == "boxed" and o.slot == car.slot and o.owner == car.owner:
                return o
        return None

    def mate_queued(self, car):
        """Is a teammate in the lane waiting for `car`'s box (teams share one)?"""
        return any(o is not car and o.status == "pit_in" and o.owner == car.owner and o.slot == car.slot
                   for o in self.cars.values())

    def lane_busy(self, car, secs, behind=60.0):
        """Would leaving the box now put `car` in front of a car arriving within `secs`? (unsafe / not clear)"""
        bu = track.box_u(car.slot)
        for o in self.cars.values():
            if o is car or o.status not in ("pit_in", "pit_out"):
                continue
            if o.status == "pit_in" and o.owner == car.owner and o.slot == car.slot and o.pit_u < bu:
                continue        # the teammate queued for this box: it waits for us, it can't be hit
            gap = bu - o.pit_u
            if -6.0 <= gap <= behind and (gap <= 6.0 or gap / max(o.pit_v, 0.1) < secs):
                return True
        return False

    def apply_controls_v2(self, car, c):
        """API v2: strict parsing; anything malformed is ignored and explained once in the bot's log."""
        v, warns = parse_v2(c, tuple(ALL_TYRES))
        car.throttle = v.get("throttle", 0.0)
        car.brake = v.get("brake", 0.0)
        car.steer = v.get("steer", 0.0)
        car.drs_cmd = v.get("drs", 0.0) / 100.0
        car.ers_cmd = v.get("ers", 0.0)
        car.pit_req = v.get("pit", False)
        if "tyre" in v:
            car.next_tyre = v["tyre"]
        car.service = v.get("service", {})
        car.release = v.get("release", "auto")   # bots that don't choose get the cautious automatic release
        new = [w for w in warns if w not in car.ctrl_warned]
        if new:
            car.ctrl_warned.update(new)
            w = car.worker
            with w.lock:
                w.log = (w.log + ["[controls] " + m for m in new])[-12:]

    def step(self, dt):
        with self.lock:
            cars = list(self.cars.values())
            self.ctrl_acc += dt
            if self.ctrl_acc >= 1.0 / CTRL_HZ:
                self.ctrl_acc -= 1.0 / CTRL_HZ
                self.tick += 1
                spawn_dirty_hosts()
                ready = []
                for car in cars:
                    w = car.worker
                    with w.lock:
                        c = w.latest
                        err = w.error
                    if c is not None or err:
                        self.apply_controls(car, c if not err else None)
                    w.check_hang()
                    if w.ready():
                        ready.append(w)
                if ready:
                    line = self.world_line(cars)
                    sent = set()
                    for w in ready:   # one line per player process, not per car
                        h = getattr(w, "host", None)
                        if h is None:   # stand-in workers (tools/harness.py) take the line directly
                            w.send(line)
                            continue
                        if h in sent:
                            continue
                        sent.add(h)
                        h.send(line)

            if self.rules == "race" and self.tick_acc_ctrl():
                self.race_rules(cars)
            now = self.clock()
            if self.phase == "grid" and now >= self.start_at:
                self.phase = "race"
                event("start", "LIGHTS OUT — race on!")
            for car in cars:
                if car.grid_hold:
                    if now < self.start_at:
                        car.vx = car.vy = car.omega = car.omega_ext = 0.0
                        continue
                    car.grid_hold = False
                if car.status == "retired":
                    continue
                if car.status == "track":
                    prev_s = car.s
                    car.step_track(dt)
                    car.update_track_info()
                    car.after_move(prev_s)
                    # pit capture: request + near the entry
                    if car.pit_req and car.status == "track":
                        u = (car.s - track.pit_entry_s) % L
                        if u < 25 and car.lat < 4.0 and abs(wrap_angle(car.h - track.hd[car.idx])) < 1.0:
                            car.status = "pit_in"
                            car._rail_key = None
                            car.speeding_tier = 0
                            car.pit_u = u
                            car.pit_blend = car.lat
                            car.pit_v = max(car.speed, 5.0)
                            car.ghost = True
                            event("pit", "%s enters the pit lane" % car.name, car=car.id)
                    # stuck detection -> tow to the box
                    if car.speed < 1.0 and car.status == "track":
                        car.stuck += dt
                        if car.stuck > 10:
                            car.stuck = 0
                            event("tow", "%s stuck — towed to the pits" % car.name, car=car.id)
                            self.tow(car)
                    else:
                        car.stuck = 0
                else:
                    if car.status == "pit_in" and car.pit_v > PIT_SPEED and car.api != 2:   # v1: crew limiter
                        car.pit_v = max(PIT_SPEED, car.pit_v - 28 * dt)  # brake for limiter
                    car.step_pit(dt)

            # car-car collisions
            solid = [c for c in cars if c.status == "track"]
            for i in range(len(solid)):
                a = solid[i]
                for j in range(i + 1, len(solid)):
                    b = solid[j]
                    if (a.x - b.x) ** 2 + (a.y - b.y) ** 2 > 36:
                        continue
                    r = sat(a, b)
                    if r is None:
                        continue
                    if a.ghost or b.ghost:
                        continue
                    dv = resolve_pair(a, b, *r)
                    if dv >= 15.0 and self.rules == "race":
                        self.incident("heavy contact, %s and %s" % (a.name, b.name))
                    if dv > 3.0:
                        a.collisions += 1
                        b.collisions += 1
                        self.sparks.append({"x": r[2][0], "y": r[2][1], "p": min(1, dv / 20)})
                        if dv > 6:
                            event("crash", "Contact: %s × %s (%.0f km/h)" % (a.name, b.name, dv * 3.6), a=a.id, b=b.id)
            # ghosts become solid once clear of everyone
            for c in solid:
                if c.ghost:
                    clear = all(((o is c) or (o.x - c.x) ** 2 + (o.y - c.y) ** 2 > 64 or sat(c, o) is None)
                                for o in solid)
                    if clear:
                        c.ghost = False
            for c in solid:
                hit, pos = wall_collide(c)
                if hit >= 20.0 and self.rules == "race":
                    self.incident("%s in the wall" % c.name)
                if hit > 3.0:
                    c.collisions += 1
                    self.sparks.append({"x": pos[0], "y": pos[1], "p": min(1, hit / 20)})
                    if hit > 10:
                        event("crash", "%s hit the wall (%.0f km/h)" % (c.name, hit * 3.6), car=c.id)
            for c in cars:
                if c.status == "track" and c.damage >= 1.0:   # wrecked: towed to its box and rebuilt, +30 s in a race
                    self.tow(c)
                    c.damage = 0.0
                    if self.rules == "race":
                        c.penalty += WRECK_PENALTY_S
                        event("penalty", "%s wrecked — towed to the pits, +%.0f s" % (c.name, WRECK_PENALTY_S), car=c.id)
                        c.begin_serve()   # served right there in the box, before the crew rebuilds it
                        self.incident("%s wrecked" % c.name)
                    else:
                        event("tow", "%s wrecked — towed to the pits" % c.name, car=c.id)
            if self.rules == "race":
                for c in cars:
                    if c.status == "track" and c.sliding and abs(wrap_angle(c.h - track.hd[c.idx])) > 1.6:
                        if not self.spins or self.spins[-1][2] != c.id or self.t - self.spins[-1][0] > 5:
                            self.spins.append((self.t, c.s, c.id))
                            self.spins = [x for x in self.spins if self.t - x[0] < 60.0]
                            near = [x for x in self.spins if abs(((x[1] - c.s + L / 2) % L) - L / 2) < 250.0]
                            if len(near) >= 3:
                                self.incident("spins at %d m" % c.s)
                                self.spins = []
            self.track_limits(cars, dt)
            self.t += dt
            self.timing.update(cars, self.t)
            if self.director is not None:
                self.director.on_step()

    def track_limits(self, cars, dt):
        """All four wheels past the white line during a race: +5 s, once per excursion."""
        done = self.director.finish if self.director is not None else {}
        for c in cars:
            if c.status != "track":
                c.off_track, c.tl_armed, c.tl_on_t = False, True, 0.0
                continue
            c.off_track = c.four_wheels_off()
            if not c.off_track:
                c.tl_on_t += dt
                if c.tl_on_t >= TL_REARM_S:
                    c.tl_armed = True
                continue
            c.tl_on_t = 0.0
            if c.tl_armed and self.rules == "race" and self.phase == "race" and c.name not in done:
                c.tl_armed = False
                c.track_limits += 1
                pen = V2["track_limits_penalty_s"]
                c.penalty += pen
                event("penalty", "%s: track limits, all four wheels off at %d m, +%.0f s%s" % (c.name, c.s, pen, c.owed_note()), car=c.id)

    def rank(self):
        def progress(c):   # where the car really is: laps done + metres into the current lap
            s = c.s - L if c.s > L / 2 and not c.cp[0] else c.s   # still before the line (grid / just backed over it)
            return c.laps * L + s
        cars = sorted(self.cars.values(), key=lambda c: -progress(c))
        for i, c in enumerate(cars):
            c.position = i + 1
        return cars

    def snapshot(self):
        now = time.perf_counter()
        cached = getattr(self, "_snap", None)
        if cached and now - cached[0] < 1.0 / 45:      # every viewer shares one snapshot per frame
            return dict(cached[1])
        snap = self._snapshot(now)
        self._snap = (now, snap)
        return dict(snap)

    def _snapshot(self, now):
        parked = getattr(self.director, "parked", False)
        with self.lock:
            cars = self.rank()
            nb = self.timing.neighbours(cars)
            out = []
            for c in cars:
                w = c.worker
                with w.lock:
                    err, ms, alive = w.error, w.ms, w.alive
                if parked and not alive:
                    alive = None            # bot processes are parked for the break (the site says so)
                out.append({
                    "id": c.id, "name": c.name, "owner": c.owner, "num": c.num, "color": c.color, "slot": c.slot, "pos": c.position,
                    "x": round(c.x, 3), "y": round(c.y, 3), "h": round(c.h, 4), "v": round(c.speed, 2),
                    "thr": round(c.throttle, 2), "brk": round(c.brake, 2), "str": round(c.steer, 3),
                    "drs": round(c.drs * 100), "laps": c.laps, "s": round(c.s, 1), "dist": round(c.dist, 1),
                    "lt": round(self.t - c.lap_start, 2) if c.lap_start is not None else None,
                    "last": c.last_lap, "best": c.best_lap, "tyre": c.compound, "next": c.next_tyre,
                    "wear": round(c.wear, 4), "grip": round(tyre_grip(c.compound, c.wear), 3),
                    "dmg": round(c.damage, 3), "st": c.status, "slide": c.sliding, "slip": round(c.slip, 1),
                    "ghost": c.ghost, "surf": c.surface, "pitreq": c.pit_req, "stops": c.pit_stops,
                    "glat": round(c.a_lat / 9.81, 2), "glong": round(c.a_long / 9.81, 2),
                    "err": bool(err), "ms": round(ms, 2), "alive": alive,
                    "api": c.api, "bat": round(c.soc / c.ers_cap, 3) if c.ers_cap else None, "ers": round(c.ers_now / 1e3, 1),
                    "age": c.laps - c.tyre_laps0, "pen": round(c.penalty, 2), "psv": round(c.pen_left, 2), "psd": round(c.pen_served, 1), "tl": c.track_limits, "liv": (ACCOUNTS.get(c.owner) or {}).get("livery"), "setup": c.setup, "mass": round(c.mass, 1),
                    "gap": (lambda g: round(g, 3) if g is not None else None)(nb.get(c.id, (None, None))[1]),
                    "int": (lambda g: round(g, 3) if g is not None else None)(self.timing.race_gap(c, cars[len(out) - 1]) if out else None),
                    "lead": (lambda g: round(g, 3) if g is not None else None)(self.timing.race_gap(c, cars[0]) if out else 0.0),
                })
            return {"t": round(self.t, 3), "paused": self.paused, "speed": self.speed, "rate": round(self.rate, 2), "start_at": self.start_at, "now": self.clock(), "phase": self.phase, "cars_per_player": CARS_PER_PLAYER,
                    "quali": self.director.quali if self.director is not None else self.quali, "cars": out, "sparks": [],
                    "race": self.director.snapshot() if self.director is not None else None,
                    "weather": {"rain": round(self.weather.rain(self.weather.t), 2), "wetness": round(self.weather.w, 3)} if self.weather else None,
                    "sc": {"on": self.sc_on, "ending": bool(self.sc.get("ending"))} if self.sc_on else None,
                    "track_id": getattr(track, "id", "classic"),
                    "track_name": track.meta.get("name") or "Classic",
                    "race_b": {k: RB_LIVE.get(k) for k in ("race_id", "phase", "lineup", "lap", "laps_total", "flag", "leader")}
                    if RB_LIVE.get("phase") in ("grid", "race", "results") else None}

    def run(self):
        """Fixed-step physics at PHYS_HZ, run self.speed times faster than real time when the CPU allows.
        self.rate is the speed actually achieved (shown in the UI when it falls short)."""
        dt = 1.0 / PHYS_HZ
        last = time.perf_counter()
        acc = 0.0
        win_real, win_sim = 0.0, 0.0
        while True:
            now = time.perf_counter()
            frame = min(now - last, 0.1)
            last = now
            t_before = self.t
            if PRACTICE and not self.cars:            # nobody practising: nothing to simulate
                time.sleep(0.2)
                last = time.perf_counter()
                continue
            d = self.director
            if d is not None:
                try:
                    d.update()
                except Exception:
                    traceback.print_exc()
                if d.idle():
                    spawn_dirty_hosts()
                    last = time.perf_counter()
                    time.sleep(0.05)
                    continue
            if not self.paused:
                acc += frame * self.speed
                budget_end = now + 0.025               # never hog the loop for more than 25 ms
                while acc >= dt and time.perf_counter() < budget_end:
                    try:
                        self.step(dt)
                    except Exception:
                        traceback.print_exc()
                    acc -= dt
                acc = min(acc, 0.25 * self.speed)     # can't keep up: drop the backlog instead of spiralling
            win_real += frame
            win_sim += self.t - t_before
            if win_real >= 1.0:
                self.rate = 0.0 if self.paused else win_sim / win_real
                win_real = win_sim = 0.0
            # sleep until the next physics step is due (was a flat 1 ms: 1000 wakeups/s for 120 steps/s)
            due = (dt - acc) / max(self.speed, 1e-6) if not self.paused else 0.05
            time.sleep(min(0.05, max(0.001, due)))


STATS = {}
SIM = Sim()


# ---------------- persistence ----------------
def load_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return default


def save_json(path, obj):
    body = json.dumps(obj, separators=(",", ":"))   # dumps (not dump) uses the C encoder: ~10x less CPU
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        f.write(body)
    os.replace(tmp, path)


LIVE_FIELDS = ("x", "y", "h", "vx", "vy", "status", "pit_u", "pit_v", "pit_blend", "box_timer", "s", "idx", "lat",
               "wear", "compound", "next_tyre", "damage", "ghost", "slot", "cp", "drs", "dist",
               "setup", "mass", "k_down_m", "k_drag_m", "wear_m", "ers_cap", "soc", "deploy_lap",   # v2 setup + battery
               "penalty", "pen_left", "pen_served", "track_limits")                    # penalties owed / being served


FROZEN = threading.Event()   # set while an import replaces the data files; nothing may overwrite them


def save_live():
    if FROZEN.is_set():
        return
    with SIM.lock:
        cars = {}
        for c in SIM.cars.values():
            d = {k: getattr(c, k) for k in LIVE_FIELDS}
            d["lap_age"] = (SIM.t - c.lap_start) if c.lap_start is not None else None
            cars[c.name] = d
    save_json(LIVE_FILE, {"saved_at": time.time(), "cars": cars, "speed": SIM.speed, "paused": SIM.paused,
                          "start_at": SIM.start_at, "phase": SIM.phase})


def restore_live(car):
    """Put a car back exactly where it was before the last restart (if that was recent)."""
    d = LIVE.pop(car.name, None)   # use once
    if not d:
        return False
    for k in LIVE_FIELDS:
        if k in d and k != "slot":
            setattr(car, k, d[k])
    car.lap_start = (SIM.t - d["lap_age"]) if d.get("lap_age") is not None else None
    if car.status == "track":
        car.idx, car.s, car.lat = track.global_project(car.x, car.y)   # re-find where on the lap it is
        car.update_track_info()
    if "cp" not in d:   # checkpoints already passed this lap
        car.cp = [car.s > f * L + 40 for f in (0.25, 0.5, 0.75)]
    car.ghost = True   # becomes solid again as soon as it's clear of other cars
    if car.status != "track":
        car.status = "boxed" if car.status == "boxed" else car.status
    return True


def save_stats():
    if FROZEN.is_set():
        return
    with SIM.lock:
        for c in SIM.cars.values():
            STATS[c.name] = {"laps": c.laps, "best": c.best_lap, "last": c.last_lap, "stops": c.pit_stops,
                             "collisions": c.collisions, "dist": round(c.dist, 1)}
    save_json(STATS_FILE, STATS)


def stats_saver():
    while True:
        time.sleep(5)
        try:
            save_stats()
            save_live()
        except Exception:
            traceback.print_exc()


# ---------------- accounts ----------------
def hash_pw(pw, salt):
    return hashlib.pbkdf2_hmac("sha256", pw.encode(), bytes.fromhex(salt), 200_000).hex()


def check_pw(user, pw):
    acc = ACCOUNTS.get(user)
    if not acc:
        hash_pw(pw, "00" * 16)  # same work either way
        return False
    return hmac.compare_digest(hash_pw(pw, acc["salt"]), acc["hash"])


SESS_LOCK = threading.Lock()
ACC_LOCK = threading.Lock()
FAILS = {}
SIGNUPS = {}   # ip -> recent sign-up times


def trusted(user):
    """Players race control vouches for: always verified, never kicked or banned by name, and none of the anti-alt
    guards (transfer limits, the copied-script check) apply to them. ALWAYS_TRUSTED plus DATA_DIR/trusted.json."""
    return bool(user) and (user in ALWAYS_TRUSTED or user in set(load_json(TRUSTED_FILE, [])))


def verified(user):
    """A verified account: linked to a Google account (one per Pitwall account), trusted, or an admin."""
    acc = ACCOUNTS.get(user) or {}
    return bool(acc) and (bool(acc.get("google")) or bool(acc.get("admin")) or trusted(user))


def verify_deadline():
    """VERIFY_BY as a unix time (None: no deadline)."""
    try:
        import calendar
        return calendar.timegm(time.strptime(VERIFY_BY, "%Y-%m-%dT%H:%M:%SZ")) if VERIFY_BY else None
    except ValueError:
        return None


def benched(user, now=None):
    """Past the verify-by deadline, an unverified account is benched (Siddhartha's call, Dec 11): its cars sit out
    every session from the next qualifying and it can't deploy, trade or send coins. Nothing is deleted:
    verifying with Google lifts it, and the team rejoins at the next qualifying."""
    dl = verify_deadline()
    return bool(GOOGLE_CLIENT_ID and dl and (now or time.time()) >= dl and user in ACCOUNTS and not verified(user))


def bench_sweep():
    """Start of qualifying: take benched teams' cars out of the weekend (accounts, scripts and wallets stay)."""
    d = SIM.director
    gone = []
    with SIM.lock:
        owners = {c.owner for c in SIM.cars.values()} | ({c.owner for c in d.garage.values()} if d is not None else set())
        for user in sorted(o for o in owners if benched(o)):
            team = SIM.team(user)
            if d is not None:
                team += [d.garage.pop(n) for n in [n for n, c in d.garage.items() if c.owner == user]]
                d.pending.pop(user, None)
            for c in team:
                SIM.cars.pop(c.name, None)
                SLOTS.pop(c.name, None)
            gone.append((user, team))
    for user, team in gone:
        for c in team:
            try:
                c.worker.stop()
            except Exception:
                pass
    if gone:
        save_json(SLOTS_FILE, SLOTS)
        event("info", "Benched until they verify with Google: %s" % ", ".join(u for u, _ in gone))
    return [u for u, _ in gone]


def google_gid(sub):
    """What we keep of a Google account: a hash of its stable id (no email, no name)."""
    return hashlib.sha256(("pitwall-google:" + sub).encode()).hexdigest()[:32]


def google_identity(credential):
    """A Google Identity Services ID token (the 'credential' the Sign in with Google button hands the page) -> its
    gid. Google's tokeninfo endpoint checks the signature and expiry; we check it was made for our client ID, by
    Google, for a verified email. Raises ValueError with a message for the player."""
    if not GOOGLE_CLIENT_ID:
        raise ValueError("Google sign-in isn't switched on yet")
    cred = str(credential or "")
    if not 20 < len(cred) < 4096 or not re.match(r"^[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+$", cred):
        raise ValueError("bad Google credential")
    from urllib.parse import urlencode
    try:
        with urllib.request.urlopen(GOOGLE_TOKENINFO + "?" + urlencode({"id_token": cred}), timeout=10) as r:
            info = json.load(r)
    except urllib.error.HTTPError:
        raise ValueError("Google didn't accept that sign-in, try again")
    except Exception:
        raise ValueError("couldn't reach Google, try again in a minute")
    if info.get("aud") != GOOGLE_CLIENT_ID or info.get("iss") not in ("accounts.google.com", "https://accounts.google.com"):
        raise ValueError("that Google sign-in wasn't for Pitwall")
    if str(info.get("email_verified")).lower() != "true" or not info.get("sub"):
        raise ValueError("that Google account has no verified email")
    try:
        if int(info.get("exp", 0)) < time.time():
            raise ValueError("that Google sign-in expired, try again")
    except (TypeError, ValueError) as e:
        raise ValueError(str(e) if "expired" in str(e) else "bad Google credential")
    return google_gid(str(info["sub"]))


def google_owner(gid):
    """The account a Google identity verifies, or None."""
    for u, acc in ACCOUNTS.items():
        if acc.get("google") == gid:
            return u
    return None


def new_session(user):
    tok = secrets.token_urlsafe(32)
    with SESS_LOCK:
        SESSIONS[hashlib.sha256(tok.encode()).hexdigest()] = user
        save_json(SESSIONS_FILE, SESSIONS)
    return {"token": tok, "user": user, "admin": bool(ACCOUNTS[user].get("admin")), "verified": verified(user)}


def session_user(handler):
    auth = handler.headers.get("Authorization", "")
    tok = auth[7:].strip() if auth.startswith("Bearer ") else ""
    if not tok:
        return None
    with SESS_LOCK:
        return SESSIONS.get(hashlib.sha256(tok.encode()).hexdigest())


def bot_path(user):
    return os.path.join(BOT_DIR, user + ".py")


# ---------------- liveries: a PNG painted onto the car body (see static/js/three/livery.js for the layout)
LIVERY_DIR = os.path.join(DATA_DIR, "liveries")
LIVERY_MAX = 256 * 1024
LIVERY_SIZES = ((1024, 1024), (512, 512))
PNG_SIG = b"\x89PNG\r\n\x1a\n"
LIVERY_LAST = {}


def livery_path(user):
    return os.path.join(LIVERY_DIR, user + ".png")


def clean_png(raw, sizes=LIVERY_SIZES):
    """-> (png, None) or (None, error). Pure stdlib, no image library: checks the signature, every chunk's CRC, the
    header, and that the pixel data inflates to exactly what the header promises (so no decompression bombs). The PNG
    that comes back keeps only the image chunks (IHDR, PLTE, tRNS, IDAT, IEND): no text, EXIF or anything else."""
    if len(raw) > LIVERY_MAX:
        return None, "image too large (256 KB max)"
    if raw[:8] != PNG_SIG:
        return None, "not a PNG file"
    i, keep, idat, hdr, end, has_plte = 8, [], [], None, False, False
    while i + 12 <= len(raw):
        n, typ = struct.unpack(">I4s", raw[i:i + 8])
        if i + 12 + n > len(raw):
            return None, "truncated PNG"
        body = raw[i + 8:i + 8 + n]
        if zlib.crc32(typ + body) & 0xFFFFFFFF != struct.unpack(">I", raw[i + 8 + n:i + 12 + n])[0]:
            return None, "corrupt PNG (bad checksum)"
        chunk = raw[i:i + 12 + n]
        i += 12 + n
        if hdr is None and typ != b"IHDR":
            return None, "corrupt PNG (no header)"
        if typ == b"IHDR":
            if hdr is not None or n != 13:
                return None, "corrupt PNG header"
            hdr = struct.unpack(">IIBBBBB", body)
        elif typ == b"IDAT":
            idat.append(body)
        elif typ == b"PLTE":
            has_plte = True
        elif typ == b"IEND":
            keep.append(chunk)
            end = True
            break
        elif typ != b"tRNS":
            if not typ[0] & 0x20:   # an unknown critical chunk: a decoder can't show the image
                return None, "unsupported PNG"
            continue                # ancillary (text, EXIF, colour profile...): dropped
        keep.append(chunk)
    if not end:
        return None, "truncated PNG"
    w, h, depth, ctype, comp, filt, inter = hdr
    if (w, h) not in sizes:
        return None, "a livery is 1024 x 1024 pixels (or 512 x 512); this one is %d x %d" % (w, h)
    chans = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}.get(ctype)
    if chans is None or comp or filt or inter or not (depth in (1, 2, 4, 8) if ctype == 3 else depth == 8):
        return None, "use an 8-bit, non-interlaced PNG"
    if ctype == 3 and not has_plte:
        return None, "corrupt PNG (no palette)"
    row = 1 + (w * chans * depth + 7) // 8
    d = zlib.decompressobj()
    try:
        px = d.decompress(b"".join(idat), h * row + 1)
    except zlib.error:
        return None, "corrupt PNG pixel data"
    if len(px) != h * row or any(px[r * row] > 4 for r in range(h)):
        return None, "corrupt PNG pixel data"
    return PNG_SIG + b"".join(keep), None


# ---------------- markets: prediction markets on fake coins, priced by the win-probability model
# (markets/engine.py: trades, wallets, settlement; markets/winprob.py: the model, also run in the browser).
# Per race: "Who wins?" (every car) opens at the track reveal and closes at the chequered flag; "Who takes
# pole?" (each team's #1 car) opens at the reveal and closes when qualifying ends.
from markets import engine as MKE, winprob as WP
import analytics as ANL
ANALYTICS = ANL.Analytics(os.path.join(DATA_DIR, "analytics"))   # what people do on the site (static/js/track.js)

BETS_FILE = os.path.join(DATA_DIR, "bets.json")             # the v1 pool: archived on the first markets boot
MODEL_FILE = os.path.join(ROOT, "static", "models", "winprob.json")
MARKETS = MKE.Markets(os.path.join(DATA_DIR, "markets"), clock=time.time, save=lambda p, o: save_json(p, o))
MK_STALE_S = 3 * 3600          # a closed market with no result this long after closing is void (refunds)


def mk_ratings():
    d = SIM.director
    res = sorted(d.store.results(), key=lambda r: r["race_id"]) if d is not None else []
    return WP.team_form(res)


def mk_entries(pole):
    """Cars in the race weekend right now (incl. #2/#3 cars waiting in the garage during qualifying)."""
    d = SIM.director
    with SIM.lock:
        cars = list(SIM.cars.values()) + (list(d.garage.values()) if d is not None else [])
    seen, out = set(), []
    for c in sorted(cars, key=lambda c: (c.owner, c.num)):
        if c.name in seen or (pole and c.num != 1):
            continue
        seen.add(c.name)
        out.append({"car": c.name, "owner": c.owner, "color": c.color, "api": c.api})
    return out


def mk_probs(m, snap=None):
    """The model's odds for market m from the sim as it is now."""
    snap = snap if snap is not None else SIM.snapshot()
    phase = (snap.get("race") or {}).get("phase")
    entries = [{"name": o["car"], "owner": o["owner"], "api": o.get("api")} for o in m["outcomes"].values()]
    return WP.market_probs(WP.load(MODEL_FILE), m["kind"], phase, snap, entries, m["info"].get("ratings"),
                           m["info"].get("L") or L)


def mk_rename(store):
    """Markets keep their track's current name (the venue names changed on 2026-12-03)."""
    changed = False
    with MARKETS.lock:
        for m in MARKETS.markets.values():
            meta = store.load_race(m.get("race_id", ""), "meta") or {}
            name, info = meta.get("name"), m.get("info") or {}
            if name and name != "Classic" and info.get("track") != name:
                info["track"] = name
                m["info"] = info
                m["title"] = ("Who wins Race B at %s?" if m["kind"] == "race_b" else "Who wins %s?" if m["kind"] == "race"
                              else "Who takes pole at %s?") % name
                changed = True
    if changed:
        MARKETS.save()


def mk_tick():
    """Open, price, close and settle markets as the race weekend moves on (every few seconds)."""
    d = SIM.director
    if d is None:
        return
    phase, slot = d.phase, d.slot
    rid = slot["race_id"] if slot and d.revealed == slot["race_id"] else None
    live = {"race": ("break", "quali", "grid", "race"), "pole": ("break", "quali")}
    if rid and phase in live["race"]:
        meta = d.next_meta if d.next_meta and d.next_meta.get("race_id") == rid else (d.store.load_race(rid, "meta") or {})
        name = meta.get("name") or "the next race"
        ratings = None
        for kind, title in (("race", "Who wins %s?" % name), ("pole", "Who takes pole at %s?" % name)):
            mid = "%s-%s" % (rid, "win" if kind == "race" else "pole")
            if (mid not in MARKETS.markets and phase in live[kind] and not (kind == "race" and d.flag_t is not None)
                    and d.store.load_race(rid, "results" if kind == "race" else "quali") is None):   # not already decided
                ratings = ratings if ratings is not None else mk_ratings()
                m = {"kind": kind, "outcomes": {o["car"]: o for o in mk_entries(kind == "pole")},
                     "info": {"ratings": ratings, "L": L}}
                MARKETS.open(mid, kind, rid, title, list(m["outcomes"].values()), mk_probs(m),
                             info={"ratings": ratings, "L": L, "track": name, "type": slot.get("type"),
                                   "laps": d.laps_total})
                event("info", "MARKETS: \"%s\" is open" % title)
    rb_markets()
    snap = None
    for m in list(MARKETS.markets.values()):
        mid = m["id"]
        if m["kind"] == "race_b":
            continue                      # rb_markets runs those
        if m["status"] == "open":
            if m["race_id"] == rid and phase in live[m["kind"]] and not (m["kind"] == "race" and d.flag_t is not None):
                MARKETS.set_outcomes(mid, mk_entries(m["kind"] == "pole"))
                m["info"]["L"] = L
                snap = snap if snap is not None else SIM.snapshot()
                MARKETS.update(mid, mk_probs(m, snap))      # the model only flags cars that are out
            else:
                MARKETS.close(mid)
        if m["status"] == "closed":
            stale = time.time() - (m["closed_at"] or m["opened_at"]) > MK_STALE_S
            if m["kind"] == "pole":
                q = d.store.load_race(m["race_id"], "quali")
                if q and q.get("grid"):
                    if q.get("times"):
                        win = q["grid"][0]["owner"] + "#1"
                        MARKETS.settle(mid, win)
                        mk_announce(m, win)
                    else:
                        MARKETS.void(mid, "nobody set a qualifying time")
                elif stale:
                    MARKETS.void(mid, "qualifying didn't finish")
            else:
                res = d.store.load_race(m["race_id"], "results")
                if res and (res.get("void") or res.get("abandoned")):
                    MARKETS.void(mid, "the race was abandoned")
                elif res and res.get("rows"):
                    top = [r for r in res["rows"] if r.get("pos") == 1]
                    if top:
                        MARKETS.settle(mid, top[0]["car"])
                        mk_announce(m, top[0]["car"])
                    else:
                        MARKETS.void(mid, "no winner")
                elif stale:
                    MARKETS.void(mid, "no result")
    if MARKETS._dirty:
        MARKETS.save()


def rb_snapshot():
    got = support_get("/api/snapshot", timeout=3)
    if not got or got[0] != 200:
        return None
    try:
        return json.loads(got[2])
    except ValueError:
        return None


def rb_markets():
    """Race B has its own "who wins" market: opens when its grid forms, trades through the race like the Grand
    Prix's, closes at its flag, settles on its result. Same LMSR market maker, so the house risk per market is the same."""
    if not SUPPORT_ON:
        return
    if not RB_LIVE.get("at"):
        return                            # no word from the Race B server yet (just restarted): change nothing
    rid, ph = RB_LIVE.get("race_id"), RB_LIVE.get("phase")
    live = rid and ph in ("grid", "race") and not RB_LIVE.get("flag")
    snap = None
    mid = "%s-b" % rid if rid else None
    if live and mid not in MARKETS.markets and support_store().load_race(rid, "results") is None:
        snap = rb_snapshot()
        if snap and snap.get("cars"):
            meta = (snap.get("race") or {})
            name = meta.get("track") or "the track"
            ents = rb_entries(snap)
            m = {"kind": "race", "outcomes": {o["car"]: o for o in ents}, "info": {"ratings": mk_ratings(), "L": L}}
            title = "Who wins Race B at %s?" % name
            MARKETS.open(mid, "race_b", rid, title, ents, mk_probs(m, snap),
                         info={"ratings": m["info"]["ratings"], "L": L, "track": name, "type": (meta.get("type")),
                               "laps": meta.get("laps_total"), "race_b": True})
            event("info", "MARKETS: \"%s\" is open" % title)
    for m in list(MARKETS.markets.values()):
        if m["kind"] != "race_b":
            continue
        if m["status"] == "open":
            if live and m["race_id"] == rid:
                snap = snap or rb_snapshot()
                if snap and snap.get("cars"):
                    MARKETS.set_outcomes(m["id"], rb_entries(snap))
                    mm = dict(m, kind="race")
                    MARKETS.update(m["id"], mk_probs(mm, snap))
            else:
                MARKETS.close(m["id"])
        if m["status"] == "closed":
            res = support_store().load_race(m["race_id"], "results")
            stale = time.time() - (m["closed_at"] or m["opened_at"]) > MK_STALE_S
            if res and (res.get("void") or res.get("abandoned")):
                MARKETS.void(m["id"], "the race was abandoned")
            elif res and res.get("rows"):
                top = [r for r in res["rows"] if r.get("pos") == 1]
                if top:
                    MARKETS.settle(m["id"], top[0]["car"])
                    mk_announce(m, top[0]["car"])
                else:
                    MARKETS.void(m["id"], "no winner")
            elif stale:
                MARKETS.void(m["id"], "no result")


def rb_entries(snap):
    seen, out = set(), []
    for c in sorted(snap.get("cars") or [], key=lambda c: (c["owner"], c["num"])):
        if c["name"] in seen:
            continue
        seen.add(c["name"])
        out.append({"car": c["name"], "owner": c["owner"], "color": c.get("color"), "api": c.get("api")})
    return out


def mk_announce(m, win):
    pnl = m.get("pnl") or {}
    winners = sorted(((u, v) for u, v in pnl.items() if v > 0), key=lambda x: -x[1])
    if winners:
        event("info", "MARKETS: %s %s. %s" % (win, "wins" if m["kind"] in ("race", "race_b") else "takes pole",
                                               ", ".join("%s +%d" % (u, v) for u, v in winners[:5])))


def mk_loop():
    while True:
        time.sleep(3)
        try:
            mk_tick()
        except Exception:
            traceback.print_exc()


def mk_list(user):
    """GET /api/markets: live and recent markets, your wallet, the leaderboard, recent trades."""
    d = SIM.director
    with MARKETS.lock:
        ms = sorted(MARKETS.markets.values(), key=lambda m: m["kind"] != "race")        # newest race first, "who wins" on top
        ms = sorted(ms, key=lambda m: m["race_id"], reverse=True)
        live = [MARKETS.public(m, user) for m in ms if m["status"] in ("open", "closed")]
        done = [MARKETS.public(m, user) for m in ms if m["status"] in ("settled", "void")][:6]
        recent = list(reversed(MARKETS.recent[-25:]))
    nxt = d.schedule.next_slot(SIM.clock()) if d is not None else None
    meta = d.next_meta if d is not None and d.next_meta and nxt and d.next_meta.get("race_id") == nxt["race_id"] else {}
    return {"markets": live, "settled": done, "recent": recent,
            "wallet": MARKETS.portfolio(user) if user else None,
            "leaderboard": MARKETS.leaderboard(sorted(set(ACCOUNTS) | set(MARKETS.wallets))),
            "next": {"race_id": nxt["race_id"], "quali_at": nxt["quali_at"], "reveal_at": nxt.get("reveal_at"),
                     "type": nxt.get("type"), "name": (meta or {}).get("name")} if nxt else None,
            "phase": d.phase if d is not None else None, "now": SIM.clock(),
            "start": MKE.START, "reset_to": MKE.RESET_TO, "liquidity": MKE.LIQUIDITY}


def mk_trade(user, data):
    mid = str(data.get("market", ""))
    car = str(data.get("car", ""))
    side = str(data.get("side", ""))
    num = lambda k: (lambda v: None if v in (None, "") else (v if v == "all" else float(v)))(data.get(k))  # noqa: E731
    try:
        coins, shares, limit = num("coins"), num("shares"), num("limit")
    except (TypeError, ValueError):
        raise MKE.TradeError("amounts must be numbers")
    with MARKETS.lock:
        m = MARKETS.markets.get(mid)
        if not m:
            raise MKE.TradeError("no such market", 404)
        if m["status"] == "open" and m["kind"] != "race_b":   # Race B: rb_markets keeps it current
            MARKETS.update(mid, mk_probs(m))        # only flags cars that are out; trading sets the prices
        rec = MARKETS.trade(user, mid, car, side, coins=coins, shares=shares, limit=limit)
    return rec


def set_livery(user, png):
    """Store (png bytes) or remove (None) a player's livery; returns the new version tag (None when removed)."""
    fp = livery_path(user)
    ver = None
    if png is None:
        try:
            os.remove(fp)
        except OSError:
            pass
    else:
        ver = hashlib.sha256(png).hexdigest()[:12]
        os.makedirs(LIVERY_DIR, exist_ok=True)
        with open(fp + ".tmp", "wb") as f:
            f.write(png)
        os.replace(fp + ".tmp", fp)
    with ACC_LOCK:
        if user in ACCOUNTS:
            ACCOUNTS[user]["livery"] = ver
            save_json(ACCOUNTS_FILE, ACCOUNTS)
    return ver


def archive_script(user, code):
    """Keep every distinct version of a player's script (data/scripts/<user>/<utc>-<hash>.py)."""
    try:
        raw = code.encode() if isinstance(code, str) else code
        h = hashlib.sha256(raw).hexdigest()[:10]
        d = os.path.join(SCRIPT_ARCHIVE, user)
        os.makedirs(d, exist_ok=True)
        if any(f.endswith("-%s.py" % h) for f in os.listdir(d)):
            return
        with open(os.path.join(d, "%s-%s.py" % (time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()), h)), "wb") as f:
            f.write(raw)
    except Exception:
        traceback.print_exc()


def _sig_lines(code):
    return {l.strip() for l in code.splitlines() if len(l.strip()) > 8 and not l.strip().startswith("#")}


def copied_from(user, code):
    """Another player whose current script this mostly is (ignoring the starter template), or None."""
    try:
        with open(TEMPLATE_FILE) as f:
            base = _sig_lines(f.read())
    except OSError:
        base = set()
    new = _sig_lines(code) - base
    if len(new) < 40:
        return None
    for name in ACCOUNTS:
        p = bot_path(name)
        if name == user or not os.path.exists(p):
            continue
        with open(p, encoding="utf-8", errors="replace") as f:
            other = _sig_lines(f.read()) - base
        if len(new & other) / len(new) >= 0.8:
            return name
    return None


def kick_player(user):
    """Remove a player completely, live: cars off the track, account, script, boxes, sessions."""
    d = SIM.director
    with SIM.lock:
        team = SIM.team(user)
        if d is not None:     # the #2 cars waiting in the garage (qualifying, or a team that didn't qualify)
            team += [d.garage.pop(n) for n in [n for n, c in d.garage.items() if c.owner == user]]
            d.pending.pop(user, None)
        for c in team:
            SIM.cars.pop(c.name, None)
            SLOTS.pop(c.name, None)
    for c in team:
        try:
            c.worker.stop()
        except Exception:
            pass
    with ACC_LOCK:
        ACCOUNTS.pop(user, None)
        save_json(ACCOUNTS_FILE, ACCOUNTS)
        banned = load_json(BANNED_FILE, [])
        if user not in banned:
            save_json(BANNED_FILE, banned + [user])   # a removed name can't simply be signed up again
    with SESS_LOCK:
        for k in [k for k, v in SESSIONS.items() if v == user]:
            SESSIONS.pop(k)
        save_json(SESSIONS_FILE, SESSIONS)
    save_json(SLOTS_FILE, SLOTS)
    for fp in (bot_path(user), livery_path(user), os.path.join(PRACTICE_BOTS, user + ".py"), queued_path(user),
               os.path.join(SUPPORT_BOTS, user + ".py")):
        try:
            os.remove(fp)
        except OSError:
            pass
    event("info", "Race control: %s removed" % user)


def queued_path(user):
    return os.path.join(QUEUE_DIR, user + ".py")


def queue_script(user, code):
    """Uploaded during a session: kept (latest wins) until uploads open again, then deployed (apply_queued)."""
    archive_script(user, code)
    os.makedirs(QUEUE_DIR, exist_ok=True)
    tmp = queued_path(user) + ".tmp"
    with open(tmp, "w") as f:
        f.write(code)
    os.replace(tmp, queued_path(user))


def apply_queued():
    """Break (or overnight): deploy every script queued during the session that just ended."""
    d = SIM.director
    if (d is not None and not d.uploads_open()) or not os.path.isdir(QUEUE_DIR):
        return []
    done = []
    for fn in sorted(os.listdir(QUEUE_DIR)):
        user = fn[:-3]
        if not fn.endswith(".py") or user not in ACCOUNTS or benched(user):
            continue                   # a benched player's queued script waits until they verify
        qp = os.path.join(QUEUE_DIR, fn)
        with open(qp) as f:
            code = f.read()
        os.remove(qp)                  # once only, even if deploying it fails
        deploy_script(user, code)
        event("reload", "%s: the script queued during the session is now live" % user)
        done.append(user)
    return done


def deploy_script(user, code):
    """Write the user's script and swap it into their car immediately (first upload creates the car)."""
    try:
        os.remove(queued_path(user))   # a newer upload replaces anything still queued
    except OSError:
        pass
    archive_script(user, code)
    fp = bot_path(user)
    with open(fp, "w") as f:
        f.write(code)
    if SIM.team(user):
        SIM.reload_team(user)
    SIM.add_team(user, fp)   # tops the team up to CARS_PER_PLAYER (no-op once they have all of them)


SWAP_TRIAL_S = 8.0     # a mid-session deploy gets this long to load and drive one tick of the live race
SWAP_BUSY = set()      # players whose new script is being tried right now (one at a time each)
SWAP_LOCK = threading.Lock()


class SwapRejected(Exception):
    """The new script failed its trial (didn't load, or crashed on the live race): the old one keeps driving."""


def hot_swap(user, code):
    """Deploy mid-session without stopping anyone's car. The new script loads in a fresh sandboxed process next
    to the running one and drives one tick of the live world. Only if both work does it take over the team's
    cars, between two control ticks, with every bit of car state (position, tyres, battery, penalties) kept.
    Returns False if the player has no running bot to swap (the caller queues it). Raises SwapRejected."""
    with HOSTS_LOCK:
        host = HOSTS.get((user, bot_path(user)))
    if host is None or not host.workers:
        return False
    with SWAP_LOCK:
        if user in SWAP_BUSY:
            raise SwapRejected("your previous deploy is still being tested: try again in a few seconds")
        SWAP_BUSY.add(user)
    proc = None
    try:
        with SIM.lock:
            ids = set(host.workers)
            init = host.init_msg()
            init.pop("setup_ctx", None)        # setups are locked in a session: the car keeps the one it has
            init["code"] = code                # the trial never reads the bot file (it's only written on success)
            line = SIM.world_line(list(SIM.cars.values()))
        try:
            proc = popen_bot(bot_path(user))
            proc.stdin.write(json.dumps(init) + "\n" + line)
            proc.stdin.flush()
        except Exception as e:
            raise SwapRejected("couldn't start your new script: %s" % e)
        out_q, err_q = queue.Queue(), queue.Queue()
        threading.Thread(target=_pump, args=(proc.stdout, out_q), daemon=True).start()
        threading.Thread(target=_pump, args=(proc.stderr, err_q), daemon=True).start()
        api, log, deadline = 1, [], time.time() + SWAP_TRIAL_S
        while True:
            try:
                raw = out_q.get(timeout=max(0.05, deadline - time.time()))
            except queue.Empty:
                raise SwapRejected("your new script took over %.0f s to load and drive one tick" % SWAP_TRIAL_S)
            if raw is None:
                tail = []
                while not err_q.empty():
                    tail.append(err_q.get() or "")
                raise SwapRejected("your new script's process exited while loading\n" + "".join(tail)[-1500:])
            try:
                msg = json.loads(raw)
            except Exception:
                continue
            if msg.get("type") == "fatal":
                raise SwapRejected("your new script failed to load:\n" + str(msg.get("error", ""))[-1500:])
            if msg.get("type") == "ready":
                api = msg.get("api", 1) if msg.get("api") in (1, 2) else 1
                log += [l for l in (msg.get("log") or "").rstrip("\n").split("\n") if l]
                continue
            if "r" not in msg:
                continue
            for r in (msg.get("r") or {}).values():
                if r.get("error"):
                    raise SwapRejected("your new script crashed on the live race:\n" + str(r["error"])[-1500:])
            break
        with SIM.lock:
            with HOSTS_LOCK:
                same = HOSTS.get((user, bot_path(user))) is host and set(host.workers) == ids
            if not same:   # the team changed while we tested (a car went to the garage...): plain restart instead
                deploy_script(user, code)
                return True
            try:
                os.remove(queued_path(user))
            except OSError:
                pass
            archive_script(user, code)
            fp = bot_path(user)
            with open(fp, "w") as f:
                f.write(code)
            for w in list(host.workers.values()):
                w.car.mtime = os.path.getmtime(fp)
            host.adopt(proc, out_q, err_q, api, ["[deploy] new script live at %s" % time.strftime("%H:%M:%S")] + log)
            proc = None    # the host owns it now
        n = len(ids)
        event("reload", "%s: new script swapped in mid-session (%d car%s)" % (user, n, "" if n == 1 else "s"))
        return True
    finally:
        if proc is not None:
            try:
                proc.kill()
                proc.wait(timeout=2)
            except Exception:
                pass
        with SWAP_LOCK:
            SWAP_BUSY.discard(user)


# ---------------- recorder (everything needed to replay a race later) ----------------
FRAME_FIELDS = ["id", "x", "y", "h", "v", "s", "lat", "laps", "pos", "st", "tyre", "wear", "dmg", "drs",
                "thr", "brk", "str", "slide", "lt", "last", "best", "stops", "pitreq", "next", "bat", "ers", "pen"]


def build_frame():
    """One 10 Hz telemetry frame of every car (+ identities), for replays."""
    with SIM.lock:
        rows, idn = [], {}
        SIM.rank()
        for c in sorted(SIM.cars.values(), key=lambda c: c.id):
            idn[c.id] = (c.name, c.owner, c.num, c.color, c.slot)
            rows.append([c.id, round(c.x, 2), round(c.y, 2), round(c.h, 3), round(c.speed, 2), round(c.s, 1),
                         round(c.lat, 2), c.laps, getattr(c, "position", None), c.status, c.compound,
                         round(c.wear, 4), round(c.damage, 3), round(c.drs, 2), round(c.throttle, 2),
                         round(c.brake, 2), round(c.steer, 3), c.sliding,
                         round(SIM.t - c.lap_start, 2) if c.lap_start is not None else None,
                         c.last_lap and round(c.last_lap, 3), c.best_lap and round(c.best_lap, 3),
                         c.pit_stops, c.pit_req, c.next_tyre,
                         round(c.soc / c.ers_cap, 3) if c.ers_cap else None, round(c.ers_now / 1e3), c.penalty])
        frame = {"w": round(time.time(), 2), "t": round(SIM.t, 2), "ph": SIM.phase,
                 "paused": SIM.paused, "speed": SIM.speed, "c": rows}
        if SIM.weather is not None:     # [rain, track wetness], as the live state has them (the market models' inputs)
            frame["wx"] = [round(SIM.weather.rain(SIM.weather.t), 2), round(SIM.weather.w, 3)]
    return frame, idn


def team_colours(tab):
    """Standings tables + each team's colour and bot API version (for the site's team chips)."""
    tab = dict(tab)
    live = {c.owner: c.api for c in list(SIM.cars.values())}
    for key in ("drivers", "constructors"):
        rows = []
        for r in tab.get(key, []):
            owner = r["name"].split("#")[0]
            rows.append(dict(r, owner=owner, color=(ACCOUNTS.get(owner) or {}).get("color"), api=live.get(owner)))
        tab[key] = rows
    return tab


class RaceRecorder:
    """Per-race replay: DATA_DIR/races/<id>/replay/<n>.jsonl.gz, one chunk per 60 s of sim time, each starting
    with {"fields", "cars"} so it can be played on its own; index.json lists the chunks; events.jsonl the race
    events. Written while a session is on (quali, grid, race, results)."""
    CHUNK_S = 60.0

    def __init__(self):
        self.rid = None
        self.buf, self.t0, self.n, self.cars = [], None, 0, {}

    def _dir(self):
        return os.path.join(SIM.director.store.race_dir(self.rid), "replay")

    def add(self, frame, idn):
        d = SIM.director
        rid = d.slot["race_id"] if d is not None and d.slot and d.phase in ("quali", "grid", "race", "results") else None
        if rid != self.rid:
            self.flush()
            self.rid, self.buf, self.t0, self.n = rid, [], None, 0
            if rid and os.path.exists(os.path.join(self._dir(), "index.json")):
                self.n = len(load_json(os.path.join(self._dir(), "index.json"), {}).get("chunks", []))
        if not rid:
            return
        self.cars = {i: dict(zip(("name", "owner", "num", "color", "slot"), v)) for i, v in idn.items()}
        frame = dict(frame, ph=d.phase)
        if self.t0 is None:
            self.t0 = frame["t"]
        self.buf.append(frame)
        if frame["t"] - self.t0 >= self.CHUNK_S:
            self.flush()

    def flush(self):
        if not self.rid or not self.buf:
            return
        import gzip
        os.makedirs(self._dir(), exist_ok=True)
        head = json.dumps({"fields": FRAME_FIELDS, "cars": self.cars})
        body = "\n".join([head] + [json.dumps(f, separators=(",", ":")) for f in self.buf]) + "\n"
        with open(os.path.join(self._dir(), "%d.jsonl.gz" % self.n), "wb") as f:
            f.write(gzip.compress(body.encode(), 6))
        ip = os.path.join(self._dir(), "index.json")
        idx = load_json(ip, {"race_id": self.rid, "chunks": []})
        idx["chunks"].append({"i": self.n, "t0": self.buf[0]["t"], "t1": self.buf[-1]["t"], "w0": self.buf[0]["w"]})
        save_json(ip, idx)
        self.n += 1
        self.buf, self.t0 = [], None

    def events(self, evs):
        if self.rid and evs:
            os.makedirs(self._dir(), exist_ok=True)
            with open(os.path.join(self._dir(), "events.jsonl"), "a") as f:
                f.write("".join(json.dumps(e) + "\n" for e in evs))


race_rec = RaceRecorder()

REPLAY_DAYS = float(os.environ.get("PITWALL_REPLAY_DAYS", "7"))   # full replays kept this long; results forever


def prune_replays(now=None):
    """Delete replay telemetry older than REPLAY_DAYS: each race's 60 s chunks (its index stays, marked expired;
    results, quali, events and track stay forever) and the old v1 daily firehose files in replay/."""
    cut = (now or time.time()) - REPLAY_DAYS * 86400
    freed = 0
    races = os.path.join(DATA_DIR, "races")
    for rid in sorted(os.listdir(races)) if os.path.isdir(races) else []:
        rdir = os.path.join(races, rid, "replay")
        chunks = [os.path.join(rdir, f) for f in (os.listdir(rdir) if os.path.isdir(rdir) else ()) if f.endswith(".jsonl.gz")]
        old = [fp for fp in chunks if os.path.getmtime(fp) < cut]
        for fp in old:
            freed += os.path.getsize(fp)
            os.remove(fp)
        if old and len(old) == len(chunks):
            ip = os.path.join(rdir, "index.json")
            idx = load_json(ip, None)
            if idx is not None and not idx.get("expired"):
                save_json(ip, dict(idx, expired=True))
    for f in os.listdir(REPLAY_DIR) if os.path.isdir(REPLAY_DIR) else ():
        fp = os.path.join(REPLAY_DIR, f)
        if f.startswith("frames-") and f.endswith(".jsonl.gz") and os.path.getmtime(fp) < cut:
            freed += os.path.getsize(fp)
            os.remove(fp)
    if freed:
        print("replays: freed %.0f MB (keeping %g days)" % (freed / 1e6, REPLAY_DAYS), flush=True)
    return freed


def evict_file_cache(root=None):
    """Ask the kernel to drop cached pages of every file on the volume. The host bills the container's memory
    including the page cache, so replays written (and backups read) would otherwise sit there as billed RAM."""
    if not hasattr(os, "posix_fadvise"):
        return 0
    n = 0
    for d, _, files in os.walk(root or DATA_DIR):
        for f in files:
            try:
                fd = os.open(os.path.join(d, f), os.O_RDONLY)
            except OSError:
                continue
            try:
                os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
                n += 1
            except OSError:
                pass
            finally:
                os.close(fd)
    return n


def housekeeping():
    """Every 10 min drop the volume's page cache; every 6 h age out old replays so the volume never fills."""
    k = 0
    while True:
        try:
            if k % 36 == 0:
                prune_replays()
                ANALYTICS.prune()
            evict_file_cache()
        except Exception:
            traceback.print_exc()
        k += 1
        time.sleep(600)


def recorder():
    """10 Hz telemetry of every car + the race events, into the per-race replay (RaceRecorder) while a session
    is on. replay/cars.jsonl logs car identity changes; replay/track.json is the track at boot."""
    os.makedirs(REPLAY_DIR, exist_ok=True)
    try:
        save_json(os.path.join(REPLAY_DIR, "track.json"), GEOM)
    except Exception:
        traceback.print_exc()
    ident = {}
    while True:
        try:
            time.sleep(0.1)
            if FROZEN.is_set():
                continue
            with SIM.lock:
                if len(SIM.sparks) > 200:   # nobody watching: don't let unsent sparks pile up
                    del SIM.sparks[:-200]
            d = SIM.director
            if d is not None and d.phase in ("break", "overnight") and race_rec.rid is None:
                with EV_LOCK:       # nothing is recorded between sessions: skip the 10 Hz frame
                    del EV_LOG[:]
                continue
            frame, idn = build_frame()
            if idn != ident:
                with open(os.path.join(REPLAY_DIR, "cars.jsonl"), "a") as f:
                    f.write(json.dumps({"w": frame["w"], "cars": {i: dict(zip(("name", "owner", "num", "color", "slot"), v))
                                                                  for i, v in idn.items()}}) + "\n")
                ident = idn
            race_rec.add(frame, idn)
            with EV_LOCK:
                evs = EV_LOG[:]
                del EV_LOG[:]
            race_rec.events(evs)
        except Exception:
            traceback.print_exc()
            time.sleep(1)


# ---------------- bot folder watcher (also picks up local edits to data/bots/<user>.py) ----------------
def scan_bots():
    os.makedirs(BOT_DIR, exist_ok=True)
    while True:
        try:
            apply_queued()
            for name in ACCOUNTS:
                path = bot_path(name)
                if not os.path.exists(path):
                    continue
                team = SIM.team(name)
                if len(team) < CARS_PER_PLAYER:
                    SIM.add_team(name, path)
                elif os.path.getmtime(path) != team[0].mtime:
                    with open(path, "rb") as f:
                        archive_script(name, f.read())
                    SIM.reload_team(name)
        except Exception:
            traceback.print_exc()
        time.sleep(0.5)


# ---------------- practice ----------------
def drop_team(owner):
    """Practice server: take a player's car off (their script is gone)."""
    with SIM.lock:
        team = SIM.team(owner)
        for c in team:
            SIM.cars.pop(c.name, None)
    for c in team:
        try:
            c.worker.stop()
        except Exception:
            pass
    if team:
        event("info", "%s left practice" % owner)


def scan_practice():
    """Practice server: run every script the race server put in bots/ (one car each, hot-reloaded when it
    changes) and drop cars whose script was removed. Accounts are re-read now and then for colours and liveries."""
    os.makedirs(BOT_DIR, exist_ok=True)
    acc_at = 0.0
    while True:
        try:
            if time.time() - acc_at > 10:
                acc_at = time.time()
                acc = load_json(ACCOUNTS_FILE, None)
                if isinstance(acc, dict):
                    ACCOUNTS.update(acc)
            names = {fn[:-3] for fn in os.listdir(BOT_DIR) if fn.endswith(".py") and NAME_RE.match(fn[:-3])}
            for name in sorted(names):
                path = bot_path(name)
                team = SIM.team(name)
                if not team:
                    SIM.add_team(name, path)
                elif os.path.getmtime(path) != team[0].mtime:
                    SIM.reload_team(name)
            for owner in {c.owner for c in list(SIM.cars.values())} - names:
                drop_team(owner)
            practice_load_track()
            practice_setups()
        except Exception:
            traceback.print_exc()
        time.sleep(0.5)


def practice_supervisor():
    """Race server: keep the practice server running (restart it if it dies) and retire stale practice cars."""
    os.makedirs(PRACTICE_BOTS, exist_ok=True)
    fails = 0
    while True:
        p = PRACTICE_PROC[0]
        if p is None or p.poll() is not None:
            if p is not None:
                fails += 1
                print("practice server exited (%s); restarting" % p.returncode, flush=True)
            env = {k: v for k, v in os.environ.items()
                   if not any(x in k for x in ("TOKEN", "SECRET", "LAUNCH_AT", "NONSTOP", "GRID_START", "QUALI", "DIST_FIX", "DEMO", "WEBHOOK"))}
            env.update(PITWALL_PRACTICE_MODE="1", PITWALL_DATA=PRACTICE_DIR, PITWALL_V2="0", PITWALL_CARS="1",
                       PORT=str(PRACTICE_PORT), HOST="127.0.0.1", PITWALL_ACCOUNTS_FILE=ACCOUNTS_FILE,
                       PITWALL_PRACTICE_KEY=PRACTICE_KEY, PITWALL_PRACTICE_SETUPS=os.path.join(DATA_DIR, "setups"))
            try:
                PRACTICE_PROC[0] = subprocess.Popen([sys.executable, os.path.abspath(__file__)], cwd=ROOT, env=env)
            except Exception:
                traceback.print_exc()
            time.sleep(min(60, 5 * fails))
        try:
            for fn in os.listdir(PRACTICE_BOTS):
                fp = os.path.join(PRACTICE_BOTS, fn)
                if fn.endswith(".py") and time.time() - os.path.getmtime(fp) > PRACTICE_TTL:
                    os.remove(fp)
        except OSError:
            pass
        try:
            practice_track_sync()
        except Exception:
            traceback.print_exc()
        time.sleep(5)


PRACTICE_TRACK_AT = [None]


def practice_track_sync():
    """Race server: practice drives the next Grand Prix's track (announced at reveal time, before qualifying),
    else the one racing now. Written to practice/track.json when it changes; the practice server switches to it."""
    d = SIM.director
    nxt = getattr(d, "_next", None) if d is not None else None
    t = nxt[1] if nxt else WORLD
    rid = nxt[0] if nxt else (d.slot or {}).get("race_id") if d is not None and d.slot else None
    key = (rid, t.id)
    if key == PRACTICE_TRACK_AT[0]:
        return
    classic = t.meta.get("type") == "classic" or t.id == "classic"
    save_json(os.path.join(PRACTICE_DIR, PRACTICE_TRACK),
              {"race_id": rid, "id": t.id, "name": t.meta.get("name") or "Classic",
               "pts": None if classic else t.pts, "meta": t.meta})
    PRACTICE_TRACK_AT[0] = key


def practice_ctx():
    """Practice server: what an API v2 bot's setup(ctx) gets (as in a race weekend's break)."""
    return {"race_id": PRACTICE_ON_TRACK.get("race_id"), "type": "practice", "laps": None, "track": GEOM, "budget": 60}


PRACTICE_ON_TRACK = {}   # practice server: the track.json it is driving


def practice_load_track():
    """Practice server: switch to the track the race server put in track.json (if it changed). Every car goes back
    to its box on the new track, lap times start over and the bots restart with it (and choose a new setup)."""
    fp = os.path.join(DATA_DIR, PRACTICE_TRACK)
    try:
        mt = os.path.getmtime(fp)
    except OSError:
        return
    if PRACTICE_ON_TRACK.get("_mt") == mt:
        return
    j = load_json(fp, None)
    PRACTICE_ON_TRACK["_mt"] = mt
    if not isinstance(j, dict) or (j.get("id"), j.get("race_id")) == (PRACTICE_ON_TRACK.get("id"), PRACTICE_ON_TRACK.get("race_id")):
        return
    try:
        t = Track(j["pts"], tuple(j["pts"][0]), j.get("meta"), dense=True) if j.get("pts") else Track()
    except Exception:
        traceback.print_exc()
        return
    with SIM.lock:
        set_world(t)
        SIM.timing = Timing(L)
        for c in list(SIM.cars.values()):
            c.put_in_box(first=True, wait=0.0)
            c.laps, c.best_lap, c.last_lap = 0, None, None
            c.tyre_laps0 = 0
            c.damage = 0.0
            c.ers_cap = 0.0          # a fresh setup (and battery) once the bot has chosen one for this track
            c.setup = None
    with HOSTS_LOCK:
        hosts = [h for h in HOSTS.values() if h.workers]
    for h in hosts:
        h.setups = {}
        h.dirty = True
    PRACTICE_ON_TRACK.update({k: j.get(k) for k in ("id", "race_id", "name")})
    event("track", "PRACTICE: now on %s, the next Grand Prix's track" % (j.get("name") or "the Classic")
          if j.get("pts") else "PRACTICE: now on the Classic track")


def practice_setups():
    """Practice server: API v2 cars run the setup a race would give them: the locked manual setup (Car setup on the
    site), else what the bot's setup(ctx) returned for this track, else neutral. The battery fills when it changes."""
    for c in list(SIM.cars.values()):
        if c.api != 2:
            continue
        manual = load_json(os.path.join(PRACTICE_SETUPS, "%s.json" % c.owner), {}) if PRACTICE_SETUPS else {}
        want = manual.get("levels") if isinstance(manual, dict) and manual.get("locked") else None
        if want is None:
            want = (getattr(c.worker.host, "setups", None) or {}).get(c.name) if getattr(c.worker, "host", None) else None
            if want is None:
                want = getattr(c.worker, "setup_reply", None)
        lv, err = SETUP.validate(want) if want is not None else (None, "none")
        lv = lv or SETUP.NEUTRAL
        if c.ers_cap <= 0.0 or c.setup != lv:
            with SIM.lock:
                c.apply_setup(lv)


def practice_running():
    try:
        return sorted(fn[:-3] for fn in os.listdir(PRACTICE_BOTS) if fn.endswith(".py"))
    except OSError:
        return []


def practice_get(path, timeout=5.0):
    """Race server -> practice server GET; returns (status, content type, body) or None if it is down."""
    req = urllib.request.Request("http://127.0.0.1:%d%s" % (PRACTICE_PORT, path), headers={"X-Practice-Key": PRACTICE_KEY})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.headers.get("Content-Type", "application/json"), r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("Content-Type", "application/json"), e.read()
    except Exception:
        return None


def write_practice_script(user, code):
    os.makedirs(PRACTICE_BOTS, exist_ok=True)
    fp = os.path.join(PRACTICE_BOTS, user + ".py")
    tmp = fp + ".tmp"
    with open(tmp, "w") as f:
        f.write(code)
    os.replace(tmp, fp)


# ---------------- Race B (race/support.py) ----------------
def support_supervisor():
    """Race server: keep the Race B server running (restart it if it dies)."""
    os.makedirs(SUPPORT_BOTS, exist_ok=True)
    fails = 0
    while True:
        p = SUPPORT_PROC[0]
        if p is None or p.poll() is not None:
            if p is not None:
                fails += 1
                print("Race B server exited (%s); restarting" % p.returncode, flush=True)
            env = {k: v for k, v in os.environ.items()
                   if not any(x in k for x in ("TOKEN", "SECRET", "LAUNCH_AT", "NONSTOP", "GRID_START", "QUALI", "DIST_FIX", "DEMO", "WEBHOOK", "SHIFT"))}
            env.update(PITWALL_SUPPORT_MODE="1", PITWALL_DATA=SUPPORT_DIR, PITWALL_MAIN_DATA=DATA_DIR, PITWALL_PRACTICE="0",
                       PORT=str(SUPPORT_PORT), HOST="127.0.0.1", PITWALL_ACCOUNTS_FILE=ACCOUNTS_FILE,
                       PITWALL_PRACTICE_KEY=PRACTICE_KEY)
            try:
                SUPPORT_PROC[0] = subprocess.Popen([sys.executable, os.path.abspath(__file__)], cwd=ROOT, env=env)
            except Exception:
                traceback.print_exc()
            time.sleep(min(60, 5 * fails))
        time.sleep(5)


def support_get(path, timeout=5.0):
    """Race server -> Race B server GET; (status, content type, body) or None if it is down."""
    req = urllib.request.Request("http://127.0.0.1:%d%s" % (SUPPORT_PORT, path), headers={"X-Practice-Key": PRACTICE_KEY})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.headers.get("Content-Type", "application/json"), r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("Content-Type", "application/json"), e.read()
    except Exception:
        return None


def support_store():
    from race.store import Store
    return Store(SUPPORT_DIR)


def rb_start(out, cars):
    """Race server, form_grid: the teams outside the top RACE_TEAMS race Race B, lights out with the Grand Prix."""
    from race import support as RB
    d = SIM.director
    if not SUPPORT_ON or d is None or len(out) < RB.MIN_TEAMS:
        return
    os.makedirs(SUPPORT_BOTS, exist_ok=True)
    lineup = []
    for owner in out:                       # `out` is in qualifying order
        src = bot_path(owner)
        if not os.path.exists(src):
            continue
        with open(src) as f:
            code = f.read()
        fp = os.path.join(SUPPORT_BOTS, owner + ".py")
        with open(fp + ".tmp", "w") as f:
            f.write(code)
        os.replace(fp + ".tmp", fp)
        lineup.append(owner)
    if len(lineup) < RB.MIN_TEAMS:
        return
    wx = SIM.weather
    meta = {k: v for k, v in (getattr(d, "meta", None) or {}).items() if k != "outline"}
    job = {"id": "%s-%d" % (d.slot["race_id"], int(time.time())), "slot": d.slot, "laps": d.laps_total,
           "start_at": SIM.start_at, "lineup": lineup, "meta": meta,
           "quali": {k: v for k, v in d.quali.items() if k.split("#")[0] in lineup},
           "setups": {c.name: c.setup for c in cars if c.setup},
           "weather": {"seed": wx.seed, "cells": wx.cells, "t": wx.t, "w": wx.w} if wx is not None else None,
           "created": time.time()}
    save_json(os.path.join(SUPPORT_DIR, RB.JOB), job)
    RB_LIVE.update(race_id=d.slot["race_id"], lineup=lineup, phase="grid", at=time.time())
    event("info", "RACE B: %s race each other on the same track, lights out with the Grand Prix" % ", ".join(lineup))


def rb_teams():
    """Teams racing Race B right now (their uploads go there)."""
    if RB_LIVE.get("phase") in ("grid", "race"):
        return set(RB_LIVE.get("lineup") or ())
    return set()


def rb_poll():
    """Race server: keep RB_LIVE (shown in the race's live state, used by the markets) up to date."""
    while True:
        try:
            got = support_get("/api/internal/race", timeout=3)
            if got and got[0] == 200:
                st = json.loads(got[2])
                RB_LIVE.update(st, at=time.time())
            elif RB_LIVE.get("phase") in ("grid", "race") and time.time() - RB_LIVE.get("at", 0) > 120:
                RB_LIVE["phase"] = "break"
        except Exception:
            traceback.print_exc()
        time.sleep(2)


def scan_support():
    """Race B server: start each new job; put the line-up's scripts on track, reload them when they change."""
    from race import support as RB
    os.makedirs(BOT_DIR, exist_ok=True)
    d = SIM.director
    acc_at = 0.0
    while True:
        try:
            if time.time() - acc_at > 10:
                acc_at = time.time()
                acc = load_json(ACCOUNTS_FILE, None)
                if isinstance(acc, dict):
                    ACCOUNTS.update(acc)
            job = load_json(os.path.join(DATA_DIR, RB.JOB), None)
            if job and job.get("id") != (d.job or {}).get("id") and time.time() - job.get("created", 0) < 1800:
                if d.phase == "race":          # still racing the last one (it ran long): classify it as it stands
                    event("flag", "CHEQUERED FLAG: Race B is called, the next grid is forming")
                    d.results()
                d.start_job(job)
            if d.phase in ("grid", "race"):
                for owner in list(d.lineup) + sorted(getattr(d, "rejoin", ()) or ()):
                    path = bot_path(owner)
                    if not os.path.exists(path):
                        continue
                    team = SIM.team(owner)
                    if not team:
                        d.late_join(owner, path)
                    elif os.path.getmtime(path) != team[0].mtime:
                        SIM.reload_team(owner)
        except Exception:
            traceback.print_exc()
        time.sleep(0.5)


def support_main():
    """Race B server: a director that only runs the races the race server hands it; localhost only."""
    from race import support as RB
    os.makedirs(BOT_DIR, exist_ok=True)
    if _linux_bot_user():
        os.chmod(DATA_DIR, 0o700)
    ACCOUNTS.update(load_json(ACCOUNTS_FILE, {}))
    STATS.update(load_json(STATS_FILE, {}))
    SLOTS.update(load_json(SLOTS_FILE, {}))
    live = load_json(LIVE_FILE, {})
    if time.time() - live.get("saved_at", 0) < 600:
        LIVE.update(live.get("cars", {}))
        SIM.start_at = float(live.get("start_at", 0) or 0)
    signal.signal(signal.SIGTERM, lambda *a: (_ for _ in ()).throw(KeyboardInterrupt()))
    SIM.director = RB.SupportDirector(sys.modules[__name__], DATA_DIR, os.environ.get("PITWALL_MAIN_DATA") or DATA_DIR,
                                      laps_total=int(os.environ.get("PITWALL_LAPS", "50")),
                                      results_s=float(os.environ.get("PITWALL_RESULTS_S", "120")))
    SIM.phase = "break"
    SIM.director.restore(load_json(os.path.join(DATA_DIR, "director.json"), {}), load_json(os.path.join(DATA_DIR, RB.JOB), None))
    threading.Thread(target=SIM.run, daemon=True).start()
    threading.Thread(target=scan_support, daemon=True).start()
    threading.Thread(target=stats_saver, daemon=True).start()
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    srv.daemon_threads = True
    print("PITWALL Race B server on 127.0.0.1:%d" % PORT, flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        save_stats()
        save_live()
        SIM.director.save()
        for c in list(SIM.cars.values()):
            c.worker.stop()


# ---------------- HTTP ----------------
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

    def _send(self, code, body, ctype="application/json"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode()
        elif isinstance(body, str):
            body = body.encode()
        gz = len(body) > 1200 and "gzip" in self.headers.get("Accept-Encoding", "")
        if gz:
            body = gzip.compress(body, 6)
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if gz:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        self.send_header("Cache-Control", "no-store")
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _json(self):
        n = int(self.headers.get("Content-Length", 0) or 0)
        if n > MAX_CODE + 10_000:
            raise ValueError("request too large")
        raw = self.rfile.read(n).decode("utf-8", "replace") if n else ""
        return json.loads(raw or "{}")

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header("Access-Control-Max-Age", "7200")   # one preflight per 2 h, not one per request
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/":
            path = "/index.html"
        if path == "/api/track":
            return self._send(200, GEOM)
        if (path.startswith("/practice/api/") or path == "/api/practice/me") and not PRACTICE and not PRACTICE_ON:
            return self._send(404, {"error": "practice is closed"})
        if path.startswith("/practice/api/") and not PRACTICE:   # the practice track's live feed, from the practice server
            sub = path[len("/practice"):]
            if sub == "/api/ws":
                return self._practice_ws()
            if sub not in ("/api/track", "/api/snapshot", "/api/params"):
                return self._send(404, {"error": "not found"})
            qs = urlparse(self.path).query
            got = practice_get(sub + ("?" + qs if qs else ""))
            if got is None:
                return self._send(503, {"error": "the practice server is starting, try again in a few seconds"})
            code, ctype, body = got
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self._cors()
            self.end_headers()
            self.wfile.write(body)
            return
        if path.startswith("/race-b/api/") and not PRACTICE and not SUPPORT:   # Race B's live feed, from its server
            if not SUPPORT_ON:
                return self._send(404, {"error": "Race B is off"})
            sub = path[len("/race-b"):]
            if sub == "/api/ws":
                return self._child_ws(SUPPORT_PORT, SUPPORT_VIEWERS, "Race B")
            if sub not in ("/api/track", "/api/snapshot", "/api/params"):
                return self._send(404, {"error": "not found"})
            qs = urlparse(self.path).query
            got = support_get(sub + ("?" + qs if qs else ""))
            if got is None:
                return self._send(503, {"error": "the Race B server is starting, try again in a few seconds"})
            code, ctype, body = got
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self._cors()
            self.end_headers()
            self.wfile.write(body)
            return
        if SUPPORT and path == "/api/internal/race":   # race server only (shared key): where Race B is
            if not hmac.compare_digest(self.headers.get("X-Practice-Key", "").encode(), PRACTICE_KEY.encode()):
                return self._send(403, {"error": "forbidden"})
            dd = SIM.director
            snap = dd.snapshot()
            return self._send(200, {"race_id": snap.get("race_id"), "phase": dd.phase, "lineup": list(dd.lineup),
                                    "lap": snap.get("lap"), "laps_total": snap.get("laps_total"), "flag": snap.get("flag"),
                                    "lights_out_at": snap.get("lights_out_at"), "cars": len(SIM.cars),
                                    "leader": next((c.name for c in SIM.rank()[:1]), None) if dd.phase == "race" else None})
        if path.startswith("/api/race-b/") and not PRACTICE and not SUPPORT:   # Race B results + standings (files)
            from race import schedule as SCHED
            st = support_store()
            q = parse_qs(urlparse(self.path).query)
            if path == "/api/race-b/standings":
                season = (q.get("season") or [SCHED.season_id(SCHED.race_id(SCHED.local_date(SIM.clock()), 0))])[0]
                if season == "all":
                    return self._send(200, team_colours(st.alltime()))
                if not re.match(r"^\d{4}-\d{2}$", season):
                    return self._send(400, {"error": "season is YYYY-MM or 'all'"})
                return self._send(200, team_colours(st.season(season)))
            if path == "/api/race-b/races":
                return self._send(200, {"races": st.race_ids()})
            if path == "/api/race-b/results":
                rid = (q.get("race") or [""])[0]
                if not re.match(r"^\d{4}-\d{2}-\d{2}-\d{4}$", rid):
                    return self._send(400, {"error": "race=YYYY-MM-DD-HHMM"})
                return self._send(200, {"results": st.load_race(rid, "results"), "quali": st.load_race(rid, "quali")})
            if path == "/api/race-b/live":
                return self._send(200, dict(RB_LIVE, on=SUPPORT_ON))
            return self._send(404, {"error": "not found"})
        if PRACTICE and path == "/api/internal/status":   # race server only (shared key): one player's practice car
            if not hmac.compare_digest(self.headers.get("X-Practice-Key", "").encode(), PRACTICE_KEY.encode()):
                return self._send(403, {"error": "forbidden"})
            who = (parse_qs(urlparse(self.path).query).get("user") or [""])[0]
            out = None
            for car in SIM.team(who):
                w = car.worker
                with w.lock:
                    out = {"err": w.error, "log": list(w.log), "ms": w.ms, "alive": w.alive, "laps": car.laps,
                           "best": car.best_lap, "last": car.last_lap, "api": car.api, "status": car.status}
            return self._send(200, {"car": out})
        if path == "/api/practice/me" and not PRACTICE:
            user = session_user(self)
            if not user:
                return self._send(401, {"error": "log in first"})
            fp = os.path.join(PRACTICE_BOTS, user + ".py")
            try:
                with open(fp) as f:
                    code = f.read()
                until_t = os.path.getmtime(fp) + PRACTICE_TTL
            except OSError:
                code = until_t = None
            car = None
            if code is not None:
                got = practice_get("/api/internal/status?user=" + user, timeout=3)
                if got and got[0] == 200:
                    car = json.loads(got[2]).get("car")
            return self._send(200, {"running": code is not None, "code": code, "car": car, "until": until_t,
                                    "cars": len(practice_running()), "max": PRACTICE_MAX,
                                    "track": (load_json(os.path.join(PRACTICE_DIR, PRACTICE_TRACK), {}) or {}).get("name") or "Classic",
                                    "has_race_bot": os.path.exists(bot_path(user))})
        q = parse_qs(urlparse(self.path).query)
        d = SIM.director
        if path == "/api/schedule":   # today's races: types only; a track itself is only public once revealed
            from race import schedule as SCHED
            now = SIM.clock()
            sch = d.schedule if d is not None and hasattr(d.schedule, "day") else None
            rows = list(sch.day(SCHED.local_date(now)) if sch else SCHED.day(SCHED.local_date(now)))
            nxt = sch.next_slot(now) if sch is not None and hasattr(sch, "next_slot") else None
            if nxt and all(r["race_id"] != nxt["race_id"] for r in rows):
                rows.append(nxt)             # late evening: tomorrow's first race is the next one
            out = []
            for sl in rows:
                row = {k: sl[k] for k in ("race_id", "quali_at", "reveal_at", "type")}
                meta = d.store.load_race(sl["race_id"], "meta") if d is not None else None
                if meta:   # revealed: name, length and corners are public now
                    row.update({k: meta[k] for k in ("name", "length_km", "turns", "outline") if k in meta})
                out.append(row)
            return self._send(200, {"now": now, "races": out, "phase": d.phase if d else None,
                                    "revealed": d.revealed if d else None})
        if path == "/api/standings" and d is not None:
            from race import schedule as SCHED
            season = (q.get("season") or [SCHED.season_id(SCHED.race_id(SCHED.local_date(SIM.clock()), 0))])[0]
            if season == "all":
                return self._send(200, team_colours(d.store.alltime()))
            if not re.match(r"^\d{4}-\d{2}$", season):
                return self._send(400, {"error": "season is YYYY-MM or 'all'"})
            return self._send(200, team_colours(d.store.season(season)))
        m = re.match(r"^/api/replay/(\d{4}-\d{2}-\d{2}-\d{4})(?:/(\w+))?$", path)
        if m and d is not None:   # public race replays: index, track, events, then 60 s gzip chunks
            rdir = os.path.join(d.store.race_dir(m.group(1)), "replay")
            what = m.group(2)
            if what is None:
                idx = load_json(os.path.join(rdir, "index.json"), None)
                return self._send(200, idx) if idx else self._send(404, {"error": "no replay for that race"})
            if what == "track":
                tr = d.store.load_race(m.group(1), "track")
                return self._send(200, tr) if tr else self._send(404, {"error": "no track"})
            if what == "events":
                try:
                    evs = []
                    with open(os.path.join(rdir, "events.jsonl")) as f:
                        for x in f:
                            try:
                                evs.append(json.loads(x)) if x.strip() else None
                            except ValueError:   # a line cut short (a restart mid-write): skip it
                                pass
                    return self._send(200, {"events": evs})
                except OSError:
                    return self._send(200, {"events": []})
            if what.isdigit():
                fp = os.path.join(rdir, "%d.jsonl.gz" % int(what))
                if not os.path.exists(fp):
                    if load_json(os.path.join(rdir, "index.json"), {}).get("expired"):
                        return self._send(410, {"error": "replays are kept for %g days" % REPLAY_DAYS})
                    return self._send(404, {"error": "no such chunk"})
                with open(fp, "rb") as f:
                    body = f.read()
                self.send_response(200)
                self.send_header("Content-Type", "application/gzip")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "public, max-age=31536000, immutable")
                self._cors()
                self.end_headers()
                self.wfile.write(body)
                return
            return self._send(404, {"error": "not found"})
        if path == "/api/races" and d is not None:
            return self._send(200, {"races": d.store.race_ids()})
        if path == "/api/results" and d is not None:
            rid = (q.get("race") or [""])[0]
            if not re.match(r"^\d{4}-\d{2}-\d{2}-\d{4}$", rid):
                return self._send(400, {"error": "race=YYYY-MM-DD-HHMM"})
            st = support_store()
            return self._send(200, {"results": d.store.load_race(rid, "results"), "quali": d.store.load_race(rid, "quali"),
                                    "race_b": st.load_race(rid, "results"), "race_b_quali": st.load_race(rid, "quali")})
        if path == "/api/admin/export":
            return self._export()
        if path == "/api/admin/analytics":   # ?day=YYYY-MM-DD[&off=<bytes you have>]: that day's events; no day: the days
            want = os.environ.get("PITWALL_EXPORT_TOKEN", "")
            if not want or not hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + want):
                return self._send(404, {"error": "not found"})
            q = parse_qs(urlparse(self.path).query)
            day = q.get("day", [""])[0]
            if not day:
                return self._send(200, {"days": ANALYTICS.days()})
            try:
                data, nxt = ANALYTICS.read(day, int(num(q.get("off", ["0"])[0])))
            except ValueError as e:
                return self._send(400, {"error": str(e)})
            return self._send(200, {"day": day, "next": nxt, "events": data.decode("utf-8", "replace")})
        if path == "/api/admin/events":   # Discord poster: only the events it hasn't seen (?off=<bytes it has>)
            want = os.environ.get("PITWALL_EXPORT_TOKEN", "")
            if not want or not hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + want):
                return self._send(404, {"error": "not found"})
            off = int(num(parse_qs(urlparse(self.path).query).get("off", ["0"])[0]))
            out = {"size": 0, "events": "", "cars": ""}
            try:
                with open(os.path.join(REPLAY_DIR, "events.jsonl"), "rb") as f:
                    f.seek(0, 2)
                    out["size"] = f.tell()
                    if off > out["size"]:   # file was replaced: start over
                        off, out["reset"] = 0, True
                    f.seek(off)
                    data = f.read(8_000_000)
                    data = data[:data.rfind(b"\n") + 1]   # whole lines only
                    out["events"], out["size"] = data.decode("utf-8", "replace"), off + len(data)
                with open(os.path.join(REPLAY_DIR, "cars.jsonl")) as f:
                    out["cars"] = f.read()
            except FileNotFoundError:
                pass
            return self._send(200, out)
        if path == "/api/params":
            return self._send(200, {"params": P, "tyres": TYRES})
        if path == "/api/stream":
            return self.stream()
        if path == "/api/ws":
            return self.websocket()
        if path == "/api/snapshot":   # polling fallback: ?since=<last event id>
            q = parse_qs(urlparse(self.path).query)
            since = int(num(q.get("since", ["0"])[0]))
            snap, _ = live_payload(since if since > 0 else max(0, EV_ID[0] - 30))
            prof = viewer_profile(q)   # opted in (&view=map&q=low&snd=0): only what that view draws, compact JSON
            if prof:
                return self._send(200, json.dumps(lean_state(snap, feed_plan(prof)["drop"]), separators=(",", ":")))
            return self._send(200, snap)
        if path == "/api/auth/config":   # what the log-in box offers
            return self._send(200, {"google_client_id": GOOGLE_CLIENT_ID or None,
                                    "google_signup_only": bool(GOOGLE_CLIENT_ID and GOOGLE_SIGNUP_ONLY),
                                    "verify_by": VERIFY_BY if GOOGLE_CLIENT_ID and VERIFY_BY else None})
        if path == "/api/template":
            with open(TEMPLATE_FILE) as f:
                return self._send(200, {"code": f.read()})
        if path == "/api/me":
            user = session_user(self)
            return self._send(200, {"user": user, "admin": bool(user and ACCOUNTS.get(user, {}).get("admin")),
                                    "verified": verified(user) if user else False, "benched": benched(user) if user else False,
                                    "has_bot": bool(user and os.path.exists(bot_path(user))),
                                    "livery": (ACCOUNTS.get(user) or {}).get("livery") if user else None})
        if path == "/api/markets":
            return self._send(200, mk_list(session_user(self)))
        if path == "/api/book":            # the hall of fame and the house's running total
            return self._send(200, MARKETS.board())
        if path.startswith("/api/markets/"):
            m = MARKETS.markets.get(path[len("/api/markets/"):])
            if not m:
                return self._send(404, {"error": "no such market"})
            user = session_user(self)
            with MARKETS.lock:
                out = MARKETS.public(m, user, hist=True)
                out["recent"] = [t for t in reversed(MARKETS.recent) if t["market"] == m["id"]][:25]
            return self._send(200, out)
        if path == "/api/portfolio":
            user = session_user(self)
            if not user:
                return self._send(401, {"error": "log in first"})
            return self._send(200, MARKETS.portfolio(user))
        if path.startswith("/api/livery/"):   # /api/livery/<user>.png?v=<version>: the version makes it cacheable forever
            m = re.match(r"^/api/livery/([a-z][a-z0-9_]{2,15})\.png$", path)
            fp = livery_path(m.group(1)) if m else None
            if not fp or not os.path.isfile(fp):
                return self._send(404, {"error": "no livery"})
            with open(fp, "rb") as f:
                body = f.read()
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Security-Policy", "default-src 'none'")
            self.send_header("Cache-Control", "public, max-age=31536000, immutable" if q.get("v") else "no-cache")
            self._cors()
            self.end_headers()
            self.wfile.write(body)
            return
        if path in ("/api/my/bot", "/api/my/status"):
            user = session_user(self)
            if not user:
                return self._send(401, {"error": "log in first"})
            if path == "/api/my/bot":
                fp, qp = bot_path(user), queued_path(user)
                queued = open(qp).read() if os.path.exists(qp) else None
                code = open(fp).read() if os.path.exists(fp) else None
                return self._send(200, {"code": queued or code, "queued": queued is not None})
            out = {}
            for car in SIM.team(user):
                w = car.worker
                with w.lock:
                    out[car.name] = {"err": w.error, "log": list(w.log), "ms": w.ms, "alive": w.alive}
            return self._send(200, {"running": bool(out), "cars": out})
        if any(part.startswith(".") for part in path.split("/")):
            return self._send(404, {"error": "not found"})
        if path == "/config.js" and (os.environ.get("PITWALL_SAME_ORIGIN") == "1" or not os.path.exists(os.path.join(STATIC, "config.js"))):
            return self._send(200, 'window.PITWALL_API = "";\n', "application/javascript")
        fp = os.path.normpath(os.path.join(STATIC, path.lstrip("/")))
        if os.path.isdir(fp) and os.path.isfile(os.path.join(fp, "index.html")):
            fp = os.path.join(fp, "index.html")              # /design/ -> design/index.html
        elif not os.path.isfile(fp) and "." not in path.rsplit("/", 1)[-1] and not path.startswith("/api/"):
            fp = os.path.join(STATIC, "index.html")          # site routes (/schedule, /race/ID, ...): the app (as on Vercel)
        if fp.startswith(STATIC) and os.path.isfile(fp):
            ctype = {"html": "text/html", "js": "application/javascript", "css": "text/css", "json": "application/json",
                     "svg": "image/svg+xml", "png": "image/png", "jpg": "image/jpeg", "glb": "model/gltf-binary",
                     "webp": "image/webp"}.get(fp.rsplit(".", 1)[-1], "application/octet-stream")
            with open(fp, "rb") as f:
                return self._send(200, f.read(), ctype + ("; charset=utf-8" if ctype.startswith(("text", "application/j")) else ""))
        self._send(404, {"error": "not found"})

    def _export(self):
        """Stream a tar of the race recording, script archive and stats (never accounts/sessions).
        Only works when PITWALL_EXPORT_TOKEN is set; send it as 'Authorization: Bearer <token>'."""
        import tarfile
        want = os.environ.get("PITWALL_EXPORT_TOKEN", "")
        auth = self.headers.get("Authorization", "")
        if not want or not hmac.compare_digest(auth, "Bearer " + want):
            return self._send(404, {"error": "not found"})
        self.send_response(200)
        self.send_header("Content-Type", "application/x-tar")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        try:
            with tarfile.open(fileobj=self.wfile, mode="w|") as tar:
                for name in ("replay", "scripts", "bots", "stats.json", "live.json", "slots.json"):
                    fp = os.path.join(DATA_DIR, name)
                    if os.path.exists(fp):
                        tar.add(fp, arcname=name)
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:   # don't keep what we just read as (billed) page cache
            threading.Thread(target=evict_file_cache, daemon=True).start()

    def _analytics(self):
        """POST /api/t: a batch of site analytics events (analytics.py). The login token, if sent, only names
        the user; it isn't stored."""
        n = int(self.headers.get("Content-Length", 0) or 0)
        if n <= 0 or n > ANL.MAX_BODY:
            return self._send(413, {"error": "batch too large"})
        try:
            body = json.loads(self.rfile.read(n).decode("utf-8", "replace"))
            tok = body.get("tok") if isinstance(body, dict) else None
            user = None
            if isinstance(tok, str) and tok:
                with SESS_LOCK:
                    user = SESSIONS.get(hashlib.sha256(tok.encode()).hexdigest())
            ip = (self.headers.get("X-Forwarded-For") or self.client_address[0]).split(",")[0].strip()
            kept = ANALYTICS.ingest(body, user=user, ip=ip, ua=self.headers.get("User-Agent", ""))
        except PermissionError:
            return self._send(429, {"error": "slow down"})
        except ValueError:      # bad JSON / not a batch
            return self._send(400, {"error": "bad batch"})
        return self._send(200, {"ok": kept})

    def _import(self):
        """One-time move of a whole PITWALL data folder onto this server (e.g. Mac -> Railway).
        Only works when PITWALL_IMPORT_TOKEN is set in this server's environment."""
        want = os.environ.get("PITWALL_IMPORT_TOKEN", "")
        got = self.headers.get("X-Import-Token", "")
        if len(want) < 24 or not hmac.compare_digest(want, got):
            return self._send(403, {"error": "import disabled"})
        n = int(self.headers.get("Content-Length", 0) or 0)
        if n > 20_000_000:
            return self._send(413, {"error": "too large"})
        try:
            files = json.loads(self.rfile.read(n).decode())["files"]
            ok = {}
            for name, b64 in files.items():
                if not (name in ("accounts.json", "sessions.json", "stats.json", "live.json")
                        or (name.startswith("bots/") and name.count("/") == 1 and name.endswith(".py")
                            and all(ch.isalnum() or ch in "_-." for ch in name[5:]))):
                    return self._send(400, {"error": "unexpected file %s" % name})
                ok[name] = base64.b64decode(b64)
        except Exception as e:
            return self._send(400, {"error": "bad import: %s" % e})
        FROZEN.set()
        time.sleep(0.3)   # let any in-flight save finish
        for name, raw in ok.items():
            fp = os.path.join(DATA_DIR, name)
            os.makedirs(os.path.dirname(fp), exist_ok=True)
            with open(fp + ".tmp", "wb") as f:
                f.write(raw)
            os.replace(fp + ".tmp", fp)
        self._send(200, {"ok": True, "files": sorted(ok), "restarting": True})
        print("import: %d files written, restarting" % len(ok), flush=True)
        threading.Timer(0.5, lambda: os._exit(3)).start()   # the host restarts us and we load the new data

    def _livery(self):
        """POST a PNG body (Content-Type: image/png) to paint your cars. Any time, races included: it's only paint."""
        user = session_user(self)
        if not user:
            return self._send(401, {"error": "log in first"})
        n = int(self.headers.get("Content-Length", 0) or 0)
        if n > LIVERY_MAX:
            self.close_connection = True
            return self._send(413, {"error": "image too large (256 KB max)"})
        raw = self.rfile.read(n) if n > 0 else b""
        now = time.time()
        if now - LIVERY_LAST.get(user, 0) < 3:
            return self._send(429, {"error": "one livery upload every few seconds"})
        LIVERY_LAST[user] = now
        png, err = clean_png(raw)
        if err:
            return self._send(400, {"error": err})
        ver = set_livery(user, png)
        event("info", "%s has a new livery" % user)
        return self._send(200, {"ok": True, "livery": ver})

    def do_POST(self):
        path = urlparse(self.path).path
        if PRACTICE or SUPPORT:   # these take no writes: the race server manages their scripts
            return self._send(404, {"error": "not found"})
        if path == "/api/admin/import":
            return self._import()
        if path == "/api/my/livery":
            return self._livery()
        if path == "/api/t":
            return self._analytics()
        try:
            data = self._json()
        except Exception as e:
            return self._send(400, {"error": "bad request: %s" % e})
        if path == "/api/login":
            user = str(data.get("user", "")).strip().lower()
            now = time.time()
            fails = [t for t in FAILS.get(user, []) if now - t < 60]
            if len(fails) >= 8:
                return self._send(429, {"error": "too many attempts, wait a minute"})
            if not check_pw(user, str(data.get("password", ""))):
                FAILS[user] = fails + [now]
                return self._send(401, {"error": "wrong username or password"})
            return self._send(200, new_session(user))
        if path == "/api/admin/results":   # {race_id, results}: replace one race's results (repairs), then rebuild standings
            want = os.environ.get("PITWALL_EXPORT_TOKEN", "")
            got = self.headers.get("Authorization", "")[7:].strip()
            if not want or not hmac.compare_digest(got.encode(), want.encode()):
                return self._send(403, {"error": "forbidden"})
            dd = SIM.director
            rid, res = str(data.get("race_id", "")), data.get("results")
            if dd is None or not re.match(r"^\d{4}-\d{2}-\d{2}-\d{4}$", rid) or not isinstance(res, dict) or res.get("race_id") != rid \
                    or not os.path.isdir(dd.store.race_dir(rid)) or not isinstance(res.get("rows"), list):
                return self._send(400, {"error": "need race_id of an existing race and results {race_id, rows: [...]}"})
            old = dd.store.load_race(rid, "results")
            if old is not None:
                dd.store.save_race(rid, "results.replaced-%d" % int(time.time()), old)
            dd.store.save_race(rid, "results", res)
            from race import schedule as SCHED
            tab = dd.store.rebuild(SCHED.season_id(rid))
            event("info", "Race control: results for %s corrected" % rid)
            return self._send(200, {"ok": True, "season_races": tab["races"]})
        if path in ("/api/admin/color", "/api/admin/livery"):
            want = os.environ.get("PITWALL_EXPORT_TOKEN", "")
            got = self.headers.get("Authorization", "")[7:].strip()
            if not want or not hmac.compare_digest(got.encode(), want.encode()):
                return self._send(403, {"error": "forbidden"})
            if path == "/api/admin/livery":   # {user}: take a player's livery down
                who = str(data.get("user", "")).strip().lower()
                if who not in ACCOUNTS:
                    return self._send(404, {"error": "no such player"})
                set_livery(who, None)
                event("info", "Race control: %s's livery removed" % who)
                return self._send(200, {"ok": True})
            if path == "/api/admin/color":   # {user, color: "#rrggbb"}: recolour a player's cars live
                who, col = str(data.get("user", "")).strip().lower(), str(data.get("color", "")).strip().lower()
                if who not in ACCOUNTS or not re.match(r"^#[0-9a-f]{6}$", col):
                    return self._send(400, {"error": "need an existing user and a #rrggbb colour"})
                with ACC_LOCK:
                    ACCOUNTS[who]["color"] = col
                    save_json(ACCOUNTS_FILE, ACCOUNTS)
                with SIM.lock:
                    for c in SIM.team(who):
                        c.color = col
                event("info", "%s has a new colour" % who)
                return self._send(200, {"ok": True})
        if path == "/api/admin/kick":
            want = os.environ.get("PITWALL_EXPORT_TOKEN", "")
            got = self.headers.get("Authorization", "")[7:].strip()
            if not want or not hmac.compare_digest(got.encode(), want.encode()):
                return self._send(403, {"error": "forbidden"})
            who = str(data.get("user", "")).strip().lower()
            if who not in ACCOUNTS or ACCOUNTS[who].get("admin"):
                return self._send(404, {"error": "no such player"})
            if trusted(who):
                return self._send(403, {"error": "%s is a trusted player (trusted.json / ALWAYS_TRUSTED): take them off that first" % who})
            kick_player(who)
            return self._send(200, {"ok": True, "removed": who})
        if path == "/api/admin/quali":   # skip the rest of the break: the next race's qualifying starts in a minute
            want = os.environ.get("PITWALL_EXPORT_TOKEN", "")
            got = self.headers.get("Authorization", "")[7:].strip()
            if not want or not hmac.compare_digest(got.encode(), want.encode()):
                return self._send(403, {"error": "forbidden"})
            dd = SIM.director
            if dd is None or dd.phase not in ("break", "overnight"):
                return self._send(409, {"error": "only in a break"})
            dd.quali_now = True                     # the director's own loop acts on it (race/director.py update)
            return self._send(200, {"ok": True})
        if path == "/api/admin/flag":   # end the race now: the flag falls and the next director tick classifies it
            want = os.environ.get("PITWALL_EXPORT_TOKEN", "")
            got = self.headers.get("Authorization", "")[7:].strip()
            if not want or not hmac.compare_digest(got.encode(), want.encode()):
                return self._send(403, {"error": "forbidden"})
            dd = SIM.director
            if dd is None or dd.phase != "race" or dd.race_t0 is None:
                return self._send(409, {"error": "no race is running"})
            from race.director import RACE_RUNOFF_S
            with SIM.lock:
                dd.flag_t = SIM.t - RACE_RUNOFF_S - 1   # past the run-off already: results on the next tick, in road order
            event("flag", "CHEQUERED FLAG: race control has ended the race")
            return self._send(200, {"ok": True, "race_id": (dd.slot or {}).get("race_id")})
        if path == "/api/login/google":   # {credential}: log in to the account this Google account verifies
            try:
                gid = google_identity(data.get("credential"))
            except ValueError as e:
                return self._send(400, {"error": str(e)})
            owner = google_owner(gid)
            if not owner:
                return self._send(404, {"error": "no Pitwall account uses that Google account yet", "need_signup": True})
            return self._send(200, new_session(owner))
        if path in ("/api/signup", "/api/signup/google"):   # google: {user, credential}, the account is verified from the start
            user = str(data.get("user", "")).strip().lower()
            pw = str(data.get("password", ""))
            with_google = path == "/api/signup/google"
            ip = (self.headers.get("X-Forwarded-For") or self.client_address[0]).split(",")[0].strip()
            now = time.time()
            gid = None
            if with_google:
                try:
                    gid = google_identity(data.get("credential"))
                except ValueError as e:
                    return self._send(400, {"error": str(e)})
                if google_owner(gid):
                    return self._send(409, {"error": "that Google account already has a Pitwall account: log in with Google instead"})
            elif GOOGLE_CLIENT_ID and GOOGLE_SIGNUP_ONLY:
                return self._send(403, {"error": "new accounts sign up with Google (one account per person)"})
            if user in set(load_json(BANNED_FILE, [])) and not trusted(user):
                return self._send(403, {"error": "that username isn't available"})
            recent = [t for t in SIGNUPS.get(ip, []) if now - t < 3600]
            if len(recent) >= 5:
                return self._send(429, {"error": "too many sign-ups from here, try again later"})
            if not NAME_RE.match(user) or user in RESERVED_NAMES:
                return self._send(400, {"error": "username: 3-16 characters, letters/numbers/_, starting with a letter"})
            if with_google:
                pw = secrets.token_urlsafe(32)   # nobody knows it: this account logs in with Google
            elif not 8 <= len(pw) <= 128:
                return self._send(400, {"error": "password must be at least 8 characters"})
            salt = secrets.token_hex(16)
            h = hash_pw(pw, salt)
            with ACC_LOCK:
                if user in ACCOUNTS:
                    return self._send(409, {"error": "that username is taken"})
                cap = track.max_boxes   # one pit box per team (qualifying decides who races)
                if len(ACCOUNTS) >= cap:
                    return self._send(403, {"error": "the grid is full (%d players), ask sid" % cap})
                if gid and google_owner(gid):
                    return self._send(409, {"error": "that Google account already has a Pitwall account: log in with Google instead"})
                ACCOUNTS[user] = {"admin": False, "color": None, "salt": salt, "hash": h, "created": round(now),
                                 "ip": ANALYTICS.ip_hash(ip)}   # salted, like the analytics: for spotting alts
                if gid:
                    ACCOUNTS[user].update(google=gid, verified_at=round(now))
                save_json(ACCOUNTS_FILE, ACCOUNTS)
            SIGNUPS[ip] = recent + [now]
            event("info", "%s signed up%s" % (user, " (verified with Google)" if gid else ""))
            return self._send(200, new_session(user))
        if path == "/api/logout":
            auth = self.headers.get("Authorization", "")
            if auth.startswith("Bearer "):
                with SESS_LOCK:
                    SESSIONS.pop(hashlib.sha256(auth[7:].strip().encode()).hexdigest(), None)
                    save_json(SESSIONS_FILE, SESSIONS)
            return self._send(200, {"ok": True})

        user = session_user(self)
        if not user:
            return self._send(401, {"error": "log in first"})
        if path.startswith("/api/practice/") and not PRACTICE_ON:
            return self._send(404, {"error": "practice is closed"})
        if path == "/api/practice/bot":   # {code} (or nothing: run my race script): put my car on the practice track
            code = data.get("code")
            if code is None:
                fp = bot_path(user)
                if not os.path.exists(fp):
                    return self._send(400, {"error": "you have no race script yet: paste one in"})
                with open(fp) as f:
                    code = f.read()
            if not isinstance(code, str) or not code.strip():
                return self._send(400, {"error": "empty script"})
            if len(code) > MAX_CODE:
                return self._send(400, {"error": "script too large (200 KB max)"})
            try:
                compile(code, user + ".py", "exec")
            except SyntaxError as e:
                return self._send(400, {"error": "SyntaxError line %s: %s" % (e.lineno, e.msg)})
            running = practice_running()
            if user not in running and len(running) >= PRACTICE_MAX:   # full: the car saved longest ago makes room
                def saved_at(u):
                    try:
                        return os.path.getmtime(os.path.join(PRACTICE_BOTS, u + ".py"))
                    except OSError:
                        return 0.0
                for u in sorted(running, key=saved_at)[:len(running) - PRACTICE_MAX + 1]:
                    try:
                        os.remove(os.path.join(PRACTICE_BOTS, u + ".py"))
                    except OSError:
                        pass
            write_practice_script(user, code)
            return self._send(200, {"ok": True})
        if path == "/api/practice/stop":
            try:
                os.remove(os.path.join(PRACTICE_BOTS, user + ".py"))
            except OSError:
                pass
            return self._send(200, {"ok": True})
        if path == "/api/my/bot" and benched(user):
            return self._send(403, {"error": "your team is benched: verify your account with Google (menu, top right) to race again"})
        if path == "/api/my/bot":
            d = SIM.director
            code = data.get("code", "")
            if not isinstance(code, str) or not code.strip():
                return self._send(400, {"error": "empty script"})
            if len(code) > MAX_CODE:
                return self._send(400, {"error": "script too large (200 KB max)"})
            try:
                compile(code, user + ".py", "exec")
            except SyntaxError as e:
                return self._send(400, {"error": "SyntaxError line %s: %s" % (e.lineno, e.msg)})
            twin = None if trusted(user) else copied_from(user, code)
            if twin:
                event("info", "%s tried to deploy a copy of %s's script (blocked)" % (user, twin))
                return self._send(403, {"error": "that script is a copy of another player's. Write your own: one account per person."})
            if user in rb_teams():   # racing Race B: the new script goes straight to the cars there
                fp = os.path.join(SUPPORT_BOTS, user + ".py")
                with open(fp + ".tmp", "w") as f:
                    f.write(code)
                os.replace(fp + ".tmp", fp)
                event("reload", "%s: new script loaded in Race B" % user)
                if d is not None and not d.uploads_open() and not SIM.team(user):   # no cars in the main race now:
                    queue_script(user, code)                                        # they get it at the break
                    return self._send(200, {"ok": True, "swapped": True, "race_b": True})
            if d is not None and not d.uploads_open():
                try:   # a session is on: swap it into the running cars right now (if it loads and drives)
                    if hot_swap(user, code):
                        return self._send(200, {"ok": True, "swapped": True})
                except SwapRejected as e:
                    return self._send(400, {"error": str(e), "kept_old": True})
                queue_script(user, code)   # a new team: its cars join at the next qualifying
                return self._send(200, {"ok": True, "queued": True})
            deploy_script(user, code)
            return self._send(200, {"ok": True})
        if path == "/api/markets/trade":   # {market, car, side: buy|sell, coins | shares, limit}
            if benched(user):
                return self._send(403, {"error": "verify your account with Google (menu, top right) to trade"})
            try:
                rec = mk_trade(user, data)
            except MKE.TradeError as e:
                return self._send(e.status, {"error": str(e)})
            return self._send(200, {"ok": True, "trade": rec, "wallet": MARKETS.portfolio(user)})
        if path == "/api/my/verify/google":   # {credential}: link a Google account, which verifies this account
            try:
                gid = google_identity(data.get("credential"))
            except ValueError as e:
                return self._send(400, {"error": str(e)})
            with ACC_LOCK:
                owner = google_owner(gid)
                if owner and owner != user:
                    return self._send(409, {"error": "that Google account already verifies another Pitwall account (one account per person)"})
                if (ACCOUNTS.get(user) or {}).get("google") not in (None, gid):
                    return self._send(409, {"error": "this account is already verified with a different Google account"})
                ACCOUNTS[user].update(google=gid, verified_at=ACCOUNTS[user].get("verified_at") or round(time.time()))
                save_json(ACCOUNTS_FILE, ACCOUNTS)
            event("info", "%s verified their account" % user)
            if not SIM.team(user) and os.path.exists(bot_path(user)) and not os.path.exists(queued_path(user)):
                with open(bot_path(user)) as f:   # a benched team rejoins at the next qualifying
                    code = f.read()
                d = SIM.director
                if d is None or d.uploads_open():
                    deploy_script(user, code)
                else:
                    queue_script(user, code)
            return self._send(200, {"ok": True, "verified": True})
        if path == "/api/wallet/transfer":   # {to, coins}: send market coins to another player
            if GOOGLE_CLIENT_ID and not verified(user):
                return self._send(403, {"error": "verify your account with Google (menu, top right) to send coins"})
            try:
                with MARKETS.lock:
                    rec = MARKETS.transfer(user, data.get("to"), data.get("coins"), users=set(ACCOUNTS),
                                          since=(ACCOUNTS.get(user) or {}).get("created"), exempt=trusted(user))
            except MKE.TradeError as e:
                return self._send(e.status, {"error": str(e)})
            return self._send(200, {"ok": True, "transfer": rec, "wallet": MARKETS.portfolio(user)})
        if path == "/api/wallet/reset":    # back to 100 coins when you're under 100
            try:
                MARKETS.reset(user)
            except MKE.TradeError as e:
                return self._send(e.status, {"error": str(e)})
            return self._send(200, {"ok": True, "wallet": MARKETS.portfolio(user)})
        if path == "/api/my/livery/remove":
            set_livery(user, None)
            return self._send(200, {"ok": True, "livery": None})
        if path == "/api/my/setup":   # manual car setup (API v2 cars); "locked" overrides the bot's setup()
            dd = SIM.director
            if dd is not None and not dd.uploads_open():
                return self._send(409, {"error": "setups are locked during a session"})
            lv, err = SETUP.validate(data.get("levels"))
            if err:
                return self._send(400, {"error": err})
            os.makedirs(os.path.join(DATA_DIR, "setups"), exist_ok=True)
            save_json(os.path.join(DATA_DIR, "setups", "%s.json" % user), {"levels": lv, "locked": bool(data.get("locked", True))})
            return self._send(200, {"ok": True, "levels": lv, "cost": SETUP.cost(lv)})
        if path == "/api/my/box":
            for car in SIM.team(user):
                if data.get("id") in (None, car.id):
                    with SIM.lock:
                        car.put_in_box(wait=2.0)
                    event("tow", "%s reset to pit box" % car.name, car=car.id)
            return self._send(200, {"ok": True})
        if path == "/api/control":
            if not ACCOUNTS.get(user, {}).get("admin"):
                return self._send(403, {"error": "admin only"})
            act = data.get("action")
            if act == "livery_reset":   # {user}: take a player's livery down
                who = str(data.get("user", "")).strip().lower()
                if who not in ACCOUNTS:
                    return self._send(404, {"error": "no such player"})
                set_livery(who, None)
                event("info", "Race control: %s's livery removed" % who)
                return self._send(200, {"ok": True})
            with SIM.lock:
                if act == "pause":
                    SIM.paused = True
                elif act == "resume":
                    SIM.paused = False
                elif act == "speed":
                    SIM.speed = clamp(num(data.get("value", 1), 1), MIN_SPEED, MAX_SPEED)
                elif act == "box":
                    car = next((c for c in SIM.cars.values() if c.id == data.get("id")), None)
                    if car:
                        car.put_in_box(wait=2.0)
                        event("tow", "%s reset to pit box" % car.name, car=car.id)
                elif act == "rebox_all":
                    for c in SIM.cars.values():
                        c.put_in_box(wait=1.0 + 0.8 * c.slot)
                    event("reset", "Race control: all cars back to the pits")
            return self._send(200, {"ok": True})
        self._send(404, {"error": "not found"})

    def _practice_ws(self):
        return self._child_ws(PRACTICE_PORT, PRACTICE_VIEWERS, "practice")

    def _child_ws(self, port, viewers, what):
        """Relay a viewer's WebSocket to the practice / Race B server, byte for byte (it does the handshake itself)."""
        PRACTICE_PORT, PRACTICE_VIEWERS = port, viewers
        if PRACTICE_VIEWERS[0] >= 300:
            return self._send(503, {"error": "too many viewers"})
        try:
            up = socket.create_connection(("127.0.0.1", PRACTICE_PORT), timeout=5)
        except OSError:
            return self._send(503, {"error": "the %s server is starting, try again in a few seconds" % what})
        qs = urlparse(self.path).query
        head = "GET /api/ws%s HTTP/1.1\r\n" % ("?" + qs if qs else "")
        for k, v in self.headers.items():
            if k.lower() == "host":
                v = "127.0.0.1:%d" % PRACTICE_PORT
            head += "%s: %s\r\n" % (k, v)
        self.close_connection = True
        cl = self.connection
        PRACTICE_VIEWERS[0] += 1
        try:
            up.sendall((head + "\r\n").encode("latin-1"))
            up.settimeout(None)
            cl.settimeout(None)

            def pump(a, b):
                try:
                    while True:
                        data = a.recv(65536)
                        if not data:
                            break
                        b.sendall(data)
                except OSError:
                    pass
                finally:
                    for x in (a, b):
                        try:
                            x.shutdown(socket.SHUT_RDWR)
                        except OSError:
                            pass
            t = threading.Thread(target=pump, args=(up, cl), daemon=True)
            t.start()
            pump(cl, up)
            t.join(5)
        finally:
            PRACTICE_VIEWERS[0] -= 1
            up.close()

    def websocket(self):
        """Minimal send-only WebSocket (RFC 6455). Works through Cloudflare quick tunnels, unlike SSE."""
        key = self.headers.get("Sec-WebSocket-Key")
        if not key or "websocket" not in self.headers.get("Upgrade", "").lower():
            return self._send(400, {"error": "websocket upgrade required"})
        accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        self.send_response(101, "Switching Protocols")
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", accept)
        self.end_headers()
        self.close_connection = True
        sock = self.connection
        sock.settimeout(None)
        closed = threading.Event()

        def reader():   # drain client frames; answer pings, stop on close
            try:
                while not closed.is_set():
                    hdr = self.rfile.read(2)
                    if len(hdr) < 2:
                        break
                    op, ln = hdr[0] & 0x0F, hdr[1] & 0x7F
                    if ln == 126:
                        ln = int.from_bytes(self.rfile.read(2), "big")
                    elif ln == 127:
                        ln = int.from_bytes(self.rfile.read(8), "big")
                    mask = self.rfile.read(4) if hdr[1] & 0x80 else b"\0\0\0\0"
                    data = bytes(b ^ mask[i % 4] for i, b in enumerate(self.rfile.read(ln)))
                    if op == 0x8:
                        break
                    if op == 0x9:
                        send(data, 0xA)
                    elif op == 0x1 and ln < 2048:
                        ws_input(data, who)
            except Exception:
                pass
            closed.set()

        lock = threading.Lock()

        def send(payload, op=0x1):
            n = len(payload)
            head = bytes([0x80 | op]) + (bytes([n]) if n < 126 else bytes([126]) + n.to_bytes(2, "big") if n < 65536
                                          else bytes([127]) + n.to_bytes(8, "big"))
            with lock:
                sock.sendall(head + payload)

        q = urlparse(self.path).query or ""
        m = re.search(r"(?:^|&)v=(\d)", q)
        ver = int(m.group(1)) if m else 1
        # sel: the car this viewer wants lidar for. prof: what it shows (viewer_profile; None = the full feed, as before).
        # Only v4+ sockets may opt in; wake cuts the wait short when the viewer switches views.
        who = {"sel": None, "prof": viewer_profile(parse_qs(q)) if ver >= 4 else None, "lean_ok": ver >= 4,
               "wake": threading.Event()}
        threading.Thread(target=reader, daemon=True).start()
        last_ev = max(0, EV_ID[0] - 30)
        try:
            if ver < 2:   # a stale cached page: plain JSON, 2x/s, until it reloads
                while not closed.is_set():
                    snap, last_ev = live_payload(last_ev)
                    send(json.dumps(snap, separators=(",", ":")).encode())
                    time.sleep(0.5)
            # v4: positions 5x/s (the client interpolates along each car's velocity), and the 1 Hz state through
            # one deflate stream per socket, so each state compresses against the previous ones (~7x smaller)
            z = zlib.compressobj(6, zlib.DEFLATED, -15) if ver >= 4 else None
            hz = FAST_HZ_V4 if ver >= 4 else FAST_HZ
            seq, prof = SPARK_SEQ[0], who["prof"]
            next_slow = next_fast = 0.0
            last_slow, pending = -PROFILE_GAP, False
            while not closed.is_set():
                if who["prof"] != prof:   # the viewer switched views or quality: a state for it soon, but at most one
                    pending = True        # per PROFILE_GAP however often it switches (each costs a full state)
                    next_slow = min(next_slow, last_slow + PROFILE_GAP)
                prof = who["prof"]
                plan = feed_plan(prof) if prof else None
                now = time.monotonic()
                fast_due = now >= next_fast
                if now + 0.005 >= next_slow and (fast_due or pending):   # (5 ms: float sums of 1/hz never skip a tick)
                    body, last_ev = slow_frame(last_ev, z, plan)
                    send(body, 0x2)
                    last_slow, pending = now, False
                    next_slow = now + (plan["slow"] if plan else SLOW_DT)
                if fast_due:   # positions keep their own pace: a wake never adds a frame inside the 1/hz interval
                    if plan:
                        tail, seq = fast_tail(seq, who["sel"] if plan["lidar"] else None, plan["sparks"])
                        send(fast_frame(ver, plan["lean"]) + tail, 0x2)
                    else:
                        tail, seq = fast_tail(seq, who["sel"])
                        send(fast_frame(ver) + tail, 0x2)
                    next_fast = now + 1.0 / (plan["hz"] if plan else hz)
                wait = (min(next_fast, next_slow) if pending else next_fast) - time.monotonic()
                if wait > 0:
                    who["wake"].wait(wait)
                    who["wake"].clear()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        closed.set()

    def stream(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache, no-transform")   # no-transform: proxies must not gzip/buffer
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Transfer-Encoding", "chunked")
        self._cors()
        self.end_headers()
        with EV_LOCK:
            last_ev = max(0, EV_ID[0] - 30)
        try:
            n = 0
            while True:
                snap = SIM.snapshot()
                with EV_LOCK:
                    evs = [e for e in EVENTS if e["id"] > last_ev]
                    if evs:
                        last_ev = evs[-1]["id"]
                snap["events"] = evs
                chunk = ("data: " + json.dumps(snap, separators=(",", ":")) + "\n\n").encode()
                self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
                self.wfile.flush()
                n += 1
                time.sleep(0.5)
        except (BrokenPipeError, ConnectionResetError, OSError):
            return


def ws_input(data, who):
    """Client -> server over the live socket: {"sel": car id or null}, the car whose lidar this viewer draws, and
    (v4+ sockets) {"view": ..., "q": ..., "snd": ...}, what it shows now (viewer_profile)."""
    try:
        msg = json.loads(data)
    except Exception:
        return
    if not isinstance(msg, dict):
        return
    if "sel" in msg:
        who["sel"] = int(msg["sel"]) if isinstance(msg["sel"], (int, float)) else None
    if who.get("lean_ok"):
        prof = viewer_profile(msg, who["prof"])
        if prof is not who["prof"]:
            who["prof"] = prof
            who["wake"].set()


# ---------------- viewer profiles: lean feeds for the 2D map and for bad connections ----------------
# A viewer may say what it shows: on the socket URL (?v=4&view=map&q=low&snd=0), later as a socket message, or on
# /api/snapshot. It then gets only what that view draws. Nobody who doesn't ask gets anything different (bots never
# read this feed: they get the world from step()). Only what is SENT changes; the simulation is the same for all.
VIEWS = ("3d", "map", "none")
NO_READER_KEYS = ("glat", "glong", "grip", "slip", "mass", "tl", "pitreq", "stops", "gap")   # no page draws these (pen: the tower does)
SCENE_KEYS = ("liv", "next", "surf", "dist", "str")   # only the 3D scene (livery, pit crews, smoke, steering) and sound
SOUND_KEYS = ("surf",)   # of those, the engines on the map need only the surface (kerb rumble, gravel); ERS comes with the state


def viewer_profile(src, prof=None):
    """{"view": "3d"|"map"|"none", "q": "high"|"low", "snd": bool} from a socket message (dict) or query args
    (parse_qs lists), merged over prof. Returns prof itself (None = never asked: the full feed) when src says nothing new."""
    def get(k):
        v = src.get(k)
        return v[0] if isinstance(v, list) and v else v
    if not any(k in src for k in ("view", "q", "snd")):
        return prof
    p = dict(prof or {"view": "3d", "q": "high", "snd": True})
    if get("view") in VIEWS:
        p["view"] = get("view")
    if get("q") in ("high", "low"):
        p["q"] = get("q")
    if "snd" in src:
        p["snd"] = str(get("snd")).lower() not in ("0", "false", "no", "none", "")
    return p if p != prof else prof


def feed_plan(prof):
    """What an opted-in viewer gets. The 3D view needs the scene detail and the full (type 3) position records; the map
    gets the lean ones (type 5) and, while its sound plays, only the one scene key the engines read; a bad connection
    gets fewer frames of either."""
    low, scene = prof["q"] == "low", prof["view"] == "3d"
    keep = SOUND_KEYS if prof["snd"] else ()
    return {"hz": FAST_HZ_IDLE if prof["view"] == "none" else FAST_HZ_LOW if low else FAST_HZ_V4,
            "slow": SLOW_DT_LOW if low else SLOW_DT,
            "lean": not scene,                                   # type 5 position records instead of type 3
            "sparks": 0 if prof["view"] == "none" and not prof["snd"] else 12 if low else 40,   # per frame; the map, the 3D effects and the sound all use them
            "lidar": prof["view"] == "map" and not low,          # only the map draws it
            "drop": NO_READER_KEYS + (() if scene else tuple(k for k in SCENE_KEYS if k not in keep))}


def lean_state(snap, drop):
    """The state without the car keys in `drop`, nor the top-level sparks list (always empty: sparks ride the fast frames)."""
    snap["cars"] = [{k: v for k, v in c.items() if k not in drop} for c in snap["cars"]]
    snap.pop("sparks", None)
    return snap


# ---------------- compact live stream (v2) ----------------
# Bandwidth is what costs money on the host, so the browser gets:
#   type 1 (binary, FAST_HZ): t + per car id/x/y/heading/speed/pedals/steer, new sparks, lidar of the ONE car it is looking at
#   type 2 (binary, 1 Hz):    deflate-raw JSON of the full snapshot + new events
#   type 5 (binary, opted-in map viewers only): type 1 header, then per car <HhhHhbBB> 13 bytes: id, x/y in decimetres,
#                             heading, speed, throttle, brake, v3 flags. Sent as type 3 when a car doesn't fit that.
FAST_CAR = struct.Struct("<IffHhbBb")       # 19 bytes per car
FAST_CAR3 = struct.Struct("<BbB")           # v3 extra: battery, ERS power, flags
FAST_CAR5 = struct.Struct("<HhhHhbBB")      # 13 bytes per car
FAST_HEAD = struct.Struct("<BdH")
SPARKS = collections.deque(maxlen=400)       # (seq, x, y, p)
SPARK_SEQ = [0]
_FAST = [0.0, b"", b"", b""]                 # built at, type 1, type 3, type 5 (b"" when a car doesn't fit it)
_FAST_LOCK = threading.Lock()
_HIT = {"edge": "e", "wall": "w", "car": "c"}


def _q(v, k, lo, hi):
    return max(lo, min(hi, int(round(v * k))))


def car_flags(c):
    """v3 per-car flag bits: 1 DRS open, 2 deploying, 4 harvesting, 8 in the pit lane, 16 retired, 32 penalty owed,
    64 serving a penalty in the box right now."""
    return ((c.drs > 0.5) | (c.ers_now > 1.0) << 1 | (c.ers_now < -1.0) << 2 | (c.status in ("pit_in", "boxed", "pit_out")) << 3
            | (c.status == "retired") << 4 | (c.penalty > 0) << 5 | (c.pen_left > 0) << 6)


def fast_frame(ver=2, lean=False):
    """Shared by every viewer: rebuilt at most 40x/s however many sockets are open.
    v2: type 1, 19 bytes/car. v3: type 3, + battery u8, ERS kW int8 (/150*127), flags u8 = 22 bytes/car.
    lean (opted-in map viewers): type 5, 13 bytes/car, or type 3 when a car doesn't fit type 5."""
    now = time.perf_counter()
    pick = lambda: _FAST[3] if lean and _FAST[3] else _FAST[1] if ver == 2 else _FAST[2]
    with _FAST_LOCK:
        if now - _FAST[0] < 1 / 40:
            return pick()
        with SIM.lock:
            cars = SIM.rank()
            new, SIM.sparks = SIM.sparks, []
            parts = [FAST_HEAD.pack(1, SIM.t, len(cars))]
            parts3 = [FAST_HEAD.pack(3, SIM.t, len(cars))]
            parts5 = [FAST_HEAD.pack(5, SIM.t, len(cars))]
            for c in cars:
                h, v = int((c.h % TAU) / TAU * 65536) & 0xFFFF, _q(c.speed, 100, -32768, 32767)
                thr, brk = _q(c.throttle, 127, -127, 127), _q(c.brake, 255, 0, 255)
                base = FAST_CAR.pack(c.id, c.x, c.y, h, v, thr, brk, _q(c.steer, 127, -127, 127))
                parts.append(base)
                fl = car_flags(c)
                parts3.append(base + FAST_CAR3.pack(_q(c.soc / c.ers_cap if c.ers_cap else 0.0, 255, 0, 255),
                                                    _q(c.ers_now / 150e3, 127, -127, 127), fl))
                if parts5 and c.id <= 0xFFFF and abs(c.x) < 3276.7 and abs(c.y) < 3276.7:
                    parts5.append(FAST_CAR5.pack(c.id, round(c.x * 10), round(c.y * 10), h, v, thr, brk, fl))
                else:
                    parts5 = None
        for sp in new:
            SPARK_SEQ[0] += 1
            SPARKS.append((SPARK_SEQ[0], sp["x"], sp["y"], sp["p"]))
        _FAST[0], _FAST[1], _FAST[2], _FAST[3] = now, b"".join(parts), b"".join(parts3), b"".join(parts5) if parts5 else b""
        return pick()


def fast_tail(seq, sel, max_sparks=40):
    """Per viewer: sparks it hasn't seen yet (at most max_sparks; 0 = none, skipping them) + lidar for the car it
    has selected (sel = car id or None)."""
    sps = [sp for sp in list(SPARKS) if sp[0] > seq]
    if sps:
        seq = sps[-1][0]
    sps = sps[-max_sparks:] if max_sparks else []
    out = [struct.pack("<B", len(sps))] + [struct.pack("<ffB", x, y, _q(p, 255, 0, 255)) for _, x, y, p in sps]
    car = None
    if sel:
        now = time.perf_counter()
        with SIM.lock:
            cars = list(SIM.cars.values())
            car = next((c for c in cars if c.id == sel), None)
            if car and now - getattr(car, "lidar_at", 0) > 0.1:
                car.lidar_at = now
                lidar_scan(car, cars)
    if car:
        out.append(struct.pack("<I", car.id))
        out.append(struct.pack("<%dH" % LIDAR_RAYS, *[_q(d, 10, 0, 65535) for d in car.lidar]))
        out.append("".join(_HIT.get(k, "-") for k in car.lidar_hit).encode())
    else:
        out.append(struct.pack("<I", 0))
    return b"".join(out), seq


FAST_KEYS = ("x", "y", "h", "v", "thr", "brk", "str")   # every fast frame carries these: v4 states leave them out


def slow_frame(last_ev, z=None, plan=None):
    """type 2: the full state as its own deflate-raw blob. type 4 (z = the socket's compressor): the state minus
    the fast-frame keys (and, for an opted-in viewer, what its view doesn't draw: feed_plan), newline-terminated,
    sync-flushed into the socket's one deflate stream."""
    snap, last_ev = live_payload(last_ev)
    if z is None:
        z = zlib.compressobj(6, zlib.DEFLATED, -15)
        return b"\x02" + z.compress(json.dumps(snap, separators=(",", ":")).encode()) + z.flush(), last_ev
    if plan:
        lean_state(snap, FAST_KEYS + plan["drop"])
    else:
        snap["cars"] = [{k: v for k, v in c.items() if k not in FAST_KEYS} for c in snap["cars"]]
    body = json.dumps(snap, separators=(",", ":")).encode() + b"\n"
    return b"\x04" + z.compress(body) + z.flush(zlib.Z_SYNC_FLUSH), last_ev


def live_payload(last_ev):
    snap = SIM.snapshot()
    with EV_LOCK:
        evs = [e for e in EVENTS if e["id"] > last_ev]
        if evs:
            last_ev = evs[-1]["id"]
    snap["events"] = evs
    snap["ev"] = last_ev
    return snap, last_ev


ACCOUNTS = {}
SESSIONS = {}
LIVE = {}
SLOTS = {}


def parse_when(v):
    v = str(v).strip()
    try:
        return float(v)
    except ValueError:
        import datetime
        return datetime.datetime.fromisoformat(v.replace("Z", "+00:00")).timestamp()


def practice_main():
    """The practice server: the Classic track, practice rules, one car per script in DATA_DIR/bots, no race
    director, no recorder; listens on localhost only (the race server relays viewers to it)."""
    os.makedirs(BOT_DIR, exist_ok=True)
    if _linux_bot_user():
        os.chmod(DATA_DIR, 0o700)
    ACCOUNTS.update(load_json(ACCOUNTS_FILE, {}))
    STATS.update(load_json(STATS_FILE, {}))
    SLOTS.update(load_json(SLOTS_FILE, {}))
    signal.signal(signal.SIGTERM, lambda *a: (_ for _ in ()).throw(KeyboardInterrupt()))
    threading.Thread(target=SIM.run, daemon=True).start()
    threading.Thread(target=scan_practice, daemon=True).start()
    threading.Thread(target=stats_saver, daemon=True).start()
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    srv.daemon_threads = True
    print("PITWALL practice server on 127.0.0.1:%d" % PORT, flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        save_stats()
        for c in list(SIM.cars.values()):
            c.worker.stop()


def main():
    if PRACTICE:
        return practice_main()
    if SUPPORT:
        return support_main()
    os.makedirs(BOT_DIR, exist_ok=True)
    if _linux_bot_user():
        os.chmod(DATA_DIR, 0o700)   # bots run as another user and must not read this
    ACCOUNTS.update(load_json(ACCOUNTS_FILE, {}))
    STATS.update(load_json(STATS_FILE, {}))
    for k in [k for k in STATS if "#" not in k]:          # stats from the one-car-per-player days -> car #1
        STATS.setdefault(k + "#1", STATS[k])
        del STATS[k]
    SLOTS.update(load_json(SLOTS_FILE, {}))
    extra = [k for k in SLOTS if "#" in k and k.rsplit("#", 1)[1].isdigit() and int(k.rsplit("#", 1)[1]) > 1]
    if extra:   # one pit box per team now (the #1 car's): free the boxes the other cars had
        for k in extra:
            SLOTS.pop(k)
        save_json(SLOTS_FILE, SLOTS)
    live = load_json(LIVE_FILE, {})
    SIM.start_at = float(live.get("start_at", 0) or 0)
    if time.time() - live.get("saved_at", 0) < 600:        # only resume positions after a quick restart
        LIVE.update(live.get("cars", {}))
        SIM.speed = clamp(num(live.get("speed", 1.0), 1.0), MIN_SPEED, MAX_SPEED)
        SIM.paused = bool(live.get("paused", False))
    signal.signal(signal.SIGTERM, lambda *a: (_ for _ in ()).throw(KeyboardInterrupt()))
    v2 = os.environ.get("PITWALL_V2", "1") == "1"
    if v2:   # the race director runs the day (scheduled races); the old endless-race triggers below are off
        from race.director import Director
        from race import schedule as SCHED
        demo = os.environ.get("PITWALL_DEMO") == "1"   # local preview: a race every few minutes
        SIM.director = Director(sys.modules[__name__], DATA_DIR,
                                laps_total=int(os.environ.get("PITWALL_LAPS", "5" if demo else "50")),
                                quali_s=float(os.environ.get("PITWALL_QUALI_S", "180" if demo else "900")),
                                grid_s=30.0 if demo else 180.0, results_s=60.0 if demo else 120.0,
                                schedule=SCHED.DemoSchedule(time.time() + 60, float(os.environ.get("PITWALL_DEMO_EVERY", "900")))
                                if demo else (SCHED.LaunchSchedule(parse_when(os.environ["PITWALL_LAUNCH_AT"]),
                                                                    parse_when(os.environ["PITWALL_NONSTOP_UNTIL"]) if os.environ.get("PITWALL_NONSTOP_UNTIL") else None)
                                              if os.environ.get("PITWALL_LAUNCH_AT") else None),
                                weather_cells=[(20.0, 6000.0, float(os.environ["PITWALL_DEMO_RAIN"]))]
                                if demo and os.environ.get("PITWALL_DEMO_RAIN") else None)
        SIM.director.on_dnq = rb_start      # the teams outside the top RACE_TEAMS race Race B
        from trackgen import track_name
        renamed = SIM.director.store.rename_tracks(track_name)   # venue names changed 2026-12-03: past races too
        if renamed:
            print("tracks: %d past races renamed" % renamed, flush=True)
        if not demo:
            if os.environ.get("PITWALL_SHIFT_FROM") and os.environ.get("PITWALL_SHIFT_MIN"):   # race control delay
                SIM.director.schedule = SCHED.ShiftedSchedule(SIM.director.schedule, parse_when(os.environ["PITWALL_SHIFT_FROM"]),
                                                              60.0 * float(os.environ["PITWALL_SHIFT_MIN"]))
            if os.environ.get("PITWALL_BREAKS", "0") != "1" and not demo:   # sessions run back to back, no breaks
                SIM.director.schedule = SCHED.BackToBack(SIM.director.schedule, SIM.director)
            SIM.director.restore(load_json(os.path.join(DATA_DIR, "director.json"), {}))
        today = SCHED.local_date(time.time())
        for d in (today, today + __import__("datetime").timedelta(days=1)):
            SIM.director.pregen(d)
    if not ACCOUNTS:
        print("No accounts yet. Run:  python3 manage.py init", flush=True)
    SESSIONS.update({k: v for k, v in load_json(SESSIONS_FILE, {}).items() if v in ACCOUNTS})
    threading.Thread(target=SIM.run, daemon=True).start()
    MARKETS.load(users=list(ACCOUNTS), legacy_bets=BETS_FILE)
    if SIM.director is not None:
        mk_rename(SIM.director.store)
    threading.Thread(target=mk_loop, daemon=True).start()
    threading.Thread(target=scan_bots, daemon=True).start()
    threading.Thread(target=recorder, daemon=True).start()
    threading.Thread(target=housekeeping, daemon=True).start()
    for fn in (os.listdir(BOT_DIR) if os.path.isdir(BOT_DIR) else []):   # current scripts are version 1 of the archive
        if fn.endswith(".py"):
            with open(os.path.join(BOT_DIR, fn), "rb") as f:
                archive_script(fn[:-3], f.read())
    threading.Thread(target=stats_saver, daemon=True).start()
    if v2 and PRACTICE_ON:
        threading.Thread(target=practice_supervisor, daemon=True).start()
    if v2 and SUPPORT_ON:
        threading.Thread(target=support_supervisor, daemon=True).start()
        threading.Thread(target=rb_poll, daemon=True).start()
    host = os.environ.get("HOST", "127.0.0.1")
    srv = ThreadingHTTPServer((host, PORT), Handler)
    srv.daemon_threads = True
    print("PITWALL running on http://localhost:%d" % PORT, flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        save_stats()
        save_live()
        if SIM.director is not None:
            SIM.director.save()
        for pr in (PRACTICE_PROC[0], SUPPORT_PROC[0]):
            if pr is not None:
                try:
                    pr.terminate()
                    pr.wait(5)
                except Exception:
                    pass
        for c in list(SIM.cars.values()):
            c.worker.stop()


if __name__ == "__main__":
    main()
