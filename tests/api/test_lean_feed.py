"""Low-bandwidth viewers: a viewer that says what it shows (map / 3D / nothing moving, High / Low quality, sound)
gets only what that view draws. Everyone who doesn't ask (old pages, v2/v3 sockets, polling, bots) gets exactly
what they got before. Runs the real Handler in-process over a frozen 22-car field."""
import base64
import json
import os
import socket
import struct
import threading
import time
import urllib.request
import zlib
from http.server import ThreadingHTTPServer

import pytest

import server as S
from tests.sim.race_tools import grid, run_until

N_CARS = 22
SCENE = {"liv", "next", "surf", "dist", "str"}
SOUND_NEEDS = {"id", "st", "slide", "surf", "ers", "bat"}   # state keys js/sound reads (x/y/h/v/thr/brk/flags: the fast frames)
NO_READER = {"glat", "glong", "grip", "slip", "mass", "tl", "pitreq", "stops", "gap"}
MAP_NEEDS = {"id", "name", "owner", "color", "slot", "pos", "tyre", "drs", "slide", "ghost", "st", "bat", "ers", "laps",
             "best", "last", "int", "lead", "wear", "age", "setup", "dmg", "err", "ms", "alive", "api", "s"}


@pytest.fixture(scope="module")
def field():
    bots = ["apex", "blaze", "comet", "nova", "v2_template"]
    cars = grid(S, [(bots[k % 5], "team%02d" % k) for k in range(N_CARS)])
    run_until(S, lambda: False, 14.0 + N_CARS)   # everyone out of the box and lapping
    S.SIM._snap = None
    S._FAST[0] = 0.0
    yield cars


@pytest.fixture(scope="module")
def http(field):
    srv = ThreadingHTTPServer(("127.0.0.1", 0), S.Handler)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield "127.0.0.1", srv.server_address[1]
    srv.shutdown()
    srv.server_close()


# ---------------------------------------------------------------- helpers
def ws_open(addr, query):
    s = socket.create_connection(addr, timeout=5)
    key = base64.b64encode(os.urandom(16)).decode()
    s.sendall(("GET /api/ws?%s HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
               "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n" % (query, key)).encode())
    f = s.makefile("rb")
    assert b"101" in f.readline()
    while f.readline() not in (b"\r\n", b""):
        pass
    return s, f


def ws_send(s, obj):
    pl, m = json.dumps(obj).encode(), os.urandom(4)
    s.sendall(bytes([0x81, 0x80 | len(pl)]) + m + bytes(b ^ m[i % 4] for i, b in enumerate(pl)))


def ws_read(f, secs):
    """[(opcode, payload, wire bytes)] for `secs` seconds."""
    out, end = [], time.time() + secs
    while time.time() < end:
        h = f.read(2)
        n, hl = h[1] & 0x7F, 2
        if n == 126:
            n, hl = int.from_bytes(f.read(2), "big"), 4
        elif n == 127:
            n, hl = int.from_bytes(f.read(8), "big"), 10
        out.append((h[0] & 0x0F, f.read(n), n + hl))
    return out


def frames(addr, query, secs, after=None):
    s, f = ws_open(addr, query)
    try:
        if after:
            out = ws_read(f, after[0])
            ws_send(s, after[1])
            return out, ws_read(f, secs)
        return ws_read(f, secs)
    finally:
        s.close()


def states(fr, z=None):
    """Decode type 2 / type 4 states from binary frames (z: the socket's one inflater for type 4)."""
    z = z or zlib.decompressobj(-15)
    out = []
    for op, p, _ in fr:
        if op != 2:
            continue
        if p[0] == 2:
            out.append(json.loads(zlib.decompress(p[1:], -15)))
        elif p[0] == 4:
            out += [json.loads(x) for x in z.decompress(p[1:]).split(b"\n") if x]
    return out


def decode_fast(buf):
    """Python copy of the client's position-frame decoder (types 1, 3, 5) -> (type, t, cars, sparks, lidar id)."""
    typ, t, n = struct.unpack_from("<BdH", buf, 0)
    rec = {1: 19, 3: 22, 5: 13}[typ]
    off, cars = 11, []
    for _ in range(n):
        if typ == 5:
            cid, x, y, h, v, thr, brk, fl = struct.unpack_from("<HhhHhbBB", buf, off)
            cars.append({"id": cid, "x": x / 10, "y": y / 10, "v": v / 100, "flags": fl})
        else:
            cid, x, y, h, v, thr, brk, st = struct.unpack_from("<IffHhbBb", buf, off)
            c = {"id": cid, "x": x, "y": y, "v": v / 100}
            if typ == 3:
                c["flags"] = buf[off + 21]
            cars.append(c)
        off += rec
    k = buf[off]
    sparks = [struct.unpack_from("<ffB", buf, off + 1 + 9 * i) for i in range(k)]
    off += 1 + 9 * k
    lid = struct.unpack_from("<I", buf, off)[0]
    return typ, t, cars, sparks, lid


def fast_types(fr):
    return [p[0] for op, p, _ in fr if op == 2 and p[0] in (1, 3, 5)]


# ---------------------------------------------------------------- profiles and plans
def test_viewer_profile_is_opt_in_and_merges():
    assert S.viewer_profile({}) is None
    assert S.viewer_profile({"sel": 3}) is None
    assert S.viewer_profile({"v": ["4"], "since": ["9"]}) is None
    p = S.viewer_profile({"v": ["4"], "view": ["map"], "q": ["low"], "snd": ["0"]})
    assert p == {"view": "map", "q": "low", "snd": False}
    assert S.viewer_profile({"view": "map", "q": "low", "snd": 0}, p) is p          # nothing new: same object
    p2 = S.viewer_profile({"view": "3d"}, p)
    assert p2 == {"view": "3d", "q": "low", "snd": False} and p == {"view": "map", "q": "low", "snd": False}
    assert S.viewer_profile({"view": "video", "q": "ultra"}) == {"view": "3d", "q": "high", "snd": True}   # junk ignored
    assert S.viewer_profile({"snd": True}, p)["snd"] is True


def test_feed_plans():
    plan = lambda **k: S.feed_plan(dict({"view": "3d", "q": "high", "snd": False}, **k))
    full = plan()
    assert full["hz"] == S.FAST_HZ_V4 and full["slow"] == S.SLOW_DT and not full["lean"] and full["sparks"] == 40
    assert not full["lidar"] and not SCENE & set(full["drop"])
    m = plan(view="map")
    assert m["lean"] and m["sparks"] == 40 and m["lidar"] and SCENE <= set(m["drop"])   # the map draws sparks too
    ms = plan(view="map", snd=True)   # the sound plays on the map too: still the lean records, plus only the surface
    assert ms["lean"] and ms["sparks"] == 40 and ms["lidar"]
    assert set(ms["drop"]) == set(m["drop"]) - {"surf"} and "surf" not in ms["drop"]
    assert plan(view="map", q="low", snd=True)["lean"] and plan(snd=True) == full   # 3D: the sound changes nothing
    lo = plan(view="map", q="low")
    assert lo["hz"] == S.FAST_HZ_LOW < S.FAST_HZ_V4 and lo["slow"] > S.SLOW_DT and not lo["lidar"]
    assert plan(q="low")["sparks"] == 12 and lo["sparks"] == 12
    assert plan(view="none")["hz"] == S.FAST_HZ_IDLE and plan(view="none")["sparks"] == 0   # no cars on screen
    assert plan(view="none", snd=True)["sparks"] == 40                                        # but the sound hears them
    for p in (full, m, ms, lo):
        assert NO_READER <= set(p["drop"]) and not MAP_NEEDS & set(p["drop"])


# ---------------------------------------------------------------- frames (in-process)
def test_type5_matches_type3(field):
    S._FAST[0] = 0.0
    f3 = S.fast_frame(4)
    f5 = S.fast_frame(4, lean=True)
    tail, _ = S.fast_tail(S.SPARK_SEQ[0], None)
    _, t3, c3, _, _ = decode_fast(f3 + tail)
    typ, t5, c5, _, _ = decode_fast(f5 + tail)
    assert typ == 5 and t3 == t5 and len(c5) == len(c3) == N_CARS
    assert len(f5) == 11 + 13 * N_CARS < len(f3) == 11 + 22 * N_CARS
    for a, b in zip(c3, c5):
        assert a["id"] == b["id"] and a["flags"] == b["flags"] and a["v"] == b["v"]
        assert abs(a["x"] - b["x"]) <= 0.051 and abs(a["y"] - b["y"]) <= 0.051
    assert S.fast_frame(2)[0] == 1 and S.fast_frame(3)[0] == 3   # the shared v2/v3 frames are untouched


def test_type5_falls_back_to_type3_off_the_map(field):
    car = field[0]
    x0 = car.x
    try:
        car.x = 5000.0                     # beyond int16 decimetres
        S._FAST[0] = 0.0
        assert S.fast_frame(4, lean=True)[0] == 3
    finally:
        car.x = x0
        S._FAST[0] = 0.0


def test_fast_tail_sparks_cap_and_skip(field):
    S._FAST[0] = 0.0
    seq0 = S.SPARK_SEQ[0]
    with S.SIM.lock:
        S.SIM.sparks.extend({"x": float(i), "y": 1.0, "p": 0.5} for i in range(30))
    S.fast_frame(4)
    full, seq_a = S.fast_tail(seq0, None)
    low, seq_b = S.fast_tail(seq0, None, 12)
    none, seq_c = S.fast_tail(seq0, None, 0)
    assert seq_a == seq_b == seq_c == S.SPARK_SEQ[0]              # skipped sparks are never resent
    assert full[0] == 30 and low[0] == 12 and none[0] == 0
    assert len(none) == 1 + 4 and len(low) == 1 + 9 * 12 + 4


def test_state_contents_per_view(field):
    def one(plan):
        S.SIM._snap = None
        body, _ = S.slow_frame(0, zlib.compressobj(6, zlib.DEFLATED, -15), plan)
        return json.loads(zlib.decompressobj(-15).decompress(body[1:]))
    default = one(None)
    keys = set(default["cars"][0])
    assert "sparks" in default and NO_READER <= keys and not set(S.FAST_KEYS) & keys   # v4 as before
    plan = lambda **k: S.feed_plan(dict({"view": "3d", "q": "high", "snd": False}, **k))
    d3 = one(plan())
    k3 = set(d3["cars"][0])
    assert k3 == keys - NO_READER and "sparks" not in d3
    assert {"liv", "next", "surf", "dist"} <= k3
    mp = one(plan(view="map"))
    km = set(mp["cars"][0])
    assert km == keys - NO_READER - SCENE and MAP_NEEDS <= km
    ks = set(one(plan(view="map", snd=True))["cars"][0])
    assert ks == km | {"surf"} and SOUND_NEEDS <= ks   # map with the engines on: what they read, nothing more
    same = lambda d: {k: v for k, v in d.items() if k not in ("cars", "now")}
    assert same(mp) == same(d3)                       # race, sc, weather, events: every view gets them
    assert len(json.dumps(mp)) < 0.75 * len(json.dumps(default))


# ---------------------------------------------------------------- over the socket
def test_ws_v4_without_profile_is_unchanged(http):
    fr = frames(http, "v=4", 2.2)
    assert set(fast_types(fr)) == {3} and 9 <= len(fast_types(fr)) <= 13
    st = states(fr)
    assert len(st) >= 2 and "sparks" in st[0] and NO_READER <= set(st[0]["cars"][0])


def test_ws_v2_v3_ignore_profiles(http):
    for ver, typ in ((2, 1), (3, 3)):
        fr = frames(http, "v=%d&view=map&q=low&snd=0" % ver, 1.6, after=None)
        assert set(fast_types(fr)) == {typ} and len(fast_types(fr)) >= 12   # still 10 Hz
        st = states(fr)
        assert st and "liv" in st[0]["cars"][0] and "x" in st[0]["cars"][0]   # type 2: the full state
    fr = frames(http, "v=3", 0.5, after=(0.5, {"view": "map", "q": "low", "snd": 0}))
    assert set(fast_types(fr[1])) == {3} and len(fast_types(fr[1])) >= 3


def test_ws_v1_text_unchanged(http):
    s, f = ws_open(http, "view=map")
    try:
        op, p, _ = ws_read(f, 0.1)[0]
    finally:
        s.close()
    assert op == 1 and "liv" in json.loads(p)["cars"][0]


def test_ws_map_viewer_gets_the_lean_feed(http, field):
    fr = frames(http, "v=4&view=map&q=high&snd=0", 2.2)
    assert set(fast_types(fr)) == {5} and 9 <= len(fast_types(fr)) <= 13
    st = states(fr)
    km = set(st[0]["cars"][0])
    assert not SCENE & km and not NO_READER & km and MAP_NEEDS <= km


def test_ws_low_quality_sends_fewer_frames(http):
    fr = frames(http, "v=4&view=map&q=low&snd=0", 2.2)
    assert set(fast_types(fr)) == {5} and 4 <= len(fast_types(fr)) <= 6
    assert len(states(fr)) == 2                       # at 0 s and 2 s


def test_ws_view_switch_upgrades_and_downgrades_without_reconnecting(http, field):
    s, f = ws_open(http, "v=4&view=map&q=high&snd=0")
    z = zlib.decompressobj(-15)
    try:
        a = ws_read(f, 0.5)
        assert set(fast_types(a)) == {5}
        ws_send(s, {"sel": field[0].id})
        ws_send(s, {"view": "3d", "snd": 1})
        t0 = time.time()
        b = ws_read(f, 0.6)
        sa, sb = states(a, z), states(b, z)
        assert sb and "liv" in sb[0]["cars"][0] and "surf" in sb[0]["cars"][0]   # a full-detail state at once...
        assert time.time() - t0 < 1.0 and fast_types(b)[-1] == 3                  # ...and type 3 positions
        assert all(decode_fast(p)[4] == 0 for op, p, _ in b if op == 2 and p[0] == 3)   # no lidar outside the map
        ws_send(s, {"view": "map", "snd": 0})
        c = ws_read(f, 0.6)
        sc = states(c, z)
        assert sc and "liv" not in sc[0]["cars"][0] and fast_types(c)[-1] == 5
        lids = [decode_fast(p)[4] for op, p, _ in c if op == 2 and p[0] == 5]
        assert lids[-1] == field[0].id                                             # the map's lidar is back
        assert sa
    finally:
        s.close()


def test_snapshot_default_unchanged_and_opt_in_lean(http):
    base = "http://%s:%d" % http
    raw = urllib.request.urlopen(base + "/api/snapshot", timeout=5).read()
    snap = json.loads(raw)
    S.SIM._snap = None
    ref, _ = S.live_payload(max(0, S.EV_ID[0] - 30))
    assert set(snap) == set(ref) and set(snap["cars"][0]) == set(ref["cars"][0])
    assert b'", "' in raw or b'": ' in raw            # same default json.dumps formatting as before
    raw2 = urllib.request.urlopen(base + "/api/snapshot?since=0&view=map&q=low&snd=0", timeout=5).read()
    lean = json.loads(raw2)
    kc = set(lean["cars"][0])
    assert {"x", "y", "h", "v", "thr", "brk"} <= kc and not SCENE & kc and not NO_READER & kc and "sparks" not in lean
    assert b'": ' not in raw2 and len(raw2) < 0.65 * len(raw)


def test_ws_map_viewer_gets_sparks(http, field):
    """The 2D map draws collision sparks (map2d.js drawSparks): a lean map feed must still carry them."""
    s, f = ws_open(http, "v=4&view=map&q=high&snd=0")
    try:
        ws_read(f, 0.3)
        with S.SIM.lock:
            S.SIM.sparks.extend({"x": 10.0 + i, "y": 2.0, "p": 0.8} for i in range(5))
        S._FAST[0] = 0.0
        got = [decode_fast(p) for op, p, _ in ws_read(f, 0.6) if op == 2 and p[0] in (1, 3, 5)]
        assert {t for t, *_ in got} == {5} and sum(len(sp) for _, _, _, sp, _ in got) == 5
    finally:
        s.close()


def test_ws_view_toggle_spam_is_rate_limited(http):
    """A socket that flips its view as fast as it can gets at most one extra state per PROFILE_GAP and positions at
    their normal rate, not a state + position frame per message."""
    s, f = ws_open(http, "v=4&view=map&q=high&snd=0")
    try:
        ws_read(f, 0.3)
        stop = threading.Event()

        def spam():
            k = 0
            while not stop.is_set() and k < 100:
                ws_send(s, {"view": "3d" if k % 2 == 0 else "map", "q": "low" if k % 3 == 0 else "high"})
                k += 1
                time.sleep(0.01)
        th = threading.Thread(target=spam)
        th.start()
        fr = ws_read(f, 1.2)
        stop.set()
        th.join()
        n_state = sum(1 for op, p, _ in fr if op == 2 and p[0] in (2, 4))
        n_fast = len(fast_types(fr))
        assert n_state <= 1.2 / S.PROFILE_GAP + 1, n_state
        assert n_fast <= 1.2 * S.FAST_HZ_V4 + 2, n_fast
        assert sum(b for *_, b in fr) < 40000
    finally:
        s.close()


def test_ws_v4_states_carry_the_server_clock(http):
    """js/quality.js measures the feed's queueing delay from the wall clock each state was made at (s.now)."""
    fr = frames(http, "v=4&view=map&q=high&snd=0", 1.2)
    st = states(fr)
    assert st and all(abs(x["now"] - time.time()) < 5 for x in st)


# ---------------------------------------------------------------- client: js/quality.js in node
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
QUALITY_JS = r"""
let nowMs = 0; const timers = [];
globalThis.performance = { now: () => nowMs };
globalThis.document = { hidden: false, addEventListener() {} };
globalThis.window = globalThis; globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.setInterval = (f, ms) => { timers.push({ f, ms, next: ms }); return timers.length; };
const root = process.argv[1];
const { S } = await import(root + "/static/js/store.js");
S.conn = "live";
let q, fresh = 0;
// One scenario: positions at HZ, a state every second, for `secs` of wall time. ratio(t): sim seconds per wall
// second the server achieves; queue(w): extra one-way delay (s) of whatever the server sends at wall time w;
// stall(w): true while the server's loop is stuck (nothing sent).
async function run({ secs, nominal = 1, ratio = () => 1, queue = () => 0, stall = () => false }) {
  timers.length = 0; nowMs = 0; S.clock.rate = nominal;
  q = await import(root + "/static/js/quality.js?" + ++fresh);   // a fresh module: nothing carried over
  q.setQualityPref("auto");
  const HZ = 5, epoch = 1.8e9, base = 0.05; let simT = 100, firstLow = null, maxD = 0;
  const msgs = [];   // [arrival s, kind, payload]
  for (let w = 0; w < secs; w += 1 / HZ) {
    simT += ratio(w) * nominal / HZ;
    if (stall(w)) continue;
    msgs.push([w + base + queue(w), "fast", simT]);
    if (Math.abs(w - Math.round(w)) < 1e-6) msgs.push([w + base + queue(w) + 0.001, "state", epoch + w]);
  }
  for (let w = 0; w < secs; w += 0.1) msgs.push([w, "tick", 0]);   // the clock runs on with nothing arriving
  msgs.sort((a, b) => a[0] - b[0]);
  for (const [at, kind, v] of msgs) {
    nowMs = at * 1000;
    for (const t of timers) while (nowMs >= t.next) { t.f(); t.next += t.ms; }
    if (kind === "fast") q.noteFrame(900, v, 1 / HZ); else if (kind === "state") q.noteState(at, v);
    maxD = Math.max(maxD, S.net.delay);
    if (S.quality === "low" && firstLow == null) firstLow = at;
  }
  return { quality: S.quality, firstLow, maxD };
}
// a 350 ms server stall (the physics loop holding the GIL): what it would have sent goes out late, all at once
const hiccup = (w) => { for (let s = 20; s < 600; s += 20) if (w >= s && w < s + 0.35) return s + 0.35 - w; return 0; };
const out = {
  slow_sim: await run({ secs: 120, ratio: () => 0.9 }),
  slow_sim_97: await run({ secs: 120, ratio: () => 0.97 }),
  sped_up_lagging: await run({ secs: 60, nominal: 8, ratio: () => 3.7 / 8 }),
  periodic_lag: await run({ secs: 600, ratio: (w) => (w % 60 < 1 ? 0.6 : 1) }),
  hiccups: await run({ secs: 600, queue: hiccup, ratio: (w) => (hiccup(w) ? 0 : 1) }),
  slow_link: await run({ secs: 30, queue: (w) => (w > 5 ? (w - 5) * 0.4 : 0) }),
  dead_link: await run({ secs: 30, stall: (w) => w > 5 }),
};
console.log(JSON.stringify(out));
"""


def test_quality_auto_ignores_server_lag_but_catches_slow_links():
    """Auto must judge the LINK: a server whose sim falls behind its speed (rate < speed), periodic lag or
    physics stalls on a perfect network keep High; a growing queue or a dead feed go Low within seconds."""
    import shutil
    import subprocess
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is not installed")
    r = subprocess.run([node, "--input-type=module", "-e", QUALITY_JS, ROOT], capture_output=True, text=True,
                       timeout=120, cwd=ROOT)
    assert r.returncode == 0, r.stderr
    out = json.loads(r.stdout.strip().splitlines()[-1])
    for k in ("slow_sim", "slow_sim_97", "sped_up_lagging", "periodic_lag", "hiccups"):
        assert out[k]["quality"] == "high" and out[k]["firstLow"] is None and out[k]["maxD"] < 0.5, (k, out[k])
    assert out["hiccups"]["maxD"] > 0.2                # the stalls were seen, and forgotten
    assert out["slow_link"]["quality"] == "low" and 7 < out["slow_link"]["firstLow"] < 15, out["slow_link"]
    assert out["dead_link"]["quality"] == "low" and 8 < out["dead_link"]["firstLow"] < 15, out["dead_link"]


def node_js(script, timeout=120):
    import shutil
    import subprocess
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is not installed")
    r = subprocess.run([node, "--input-type=module", "-e", script, ROOT], capture_output=True, text=True,
                       timeout=timeout, cwd=ROOT)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout.strip().splitlines()[-1])


# A link of CAP B/s (one FIFO queue, 40 ms base latency) in front of the server, which sends what the client's quality
# asks for: High = 505 B positions 5x/s + a 660 B state every 1 s, Low = 507 B 2x/s + 700 B every 2 s (the measured
# 3D averages). Between ~1.4 KB/s (Low fits) and ~3.1 KB/s (High fits), Auto used to flip once a minute.
OSC_JS = r"""
let nowMs = 0; const timers = [];
globalThis.performance = { now: () => nowMs };
globalThis.document = { hidden: false, addEventListener() {} };
globalThis.window = globalThis; globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.setInterval = (f, ms) => { timers.push({ f, ms, next: ms }); return timers.length; };
const root = process.argv[1];
const { S } = await import(root + "/static/js/store.js");
let fresh = 0;
async function run(CAP, SECS) {
  timers.length = 0; nowMs = 0;
  const q = await import(root + "/static/js/quality.js?" + ++fresh);
  S.conn = "live"; S.clock.rate = 1; q.setQualityPref("auto");
  let linkFree = 0, nextFast = 0, nextState = 0, srvQ = S.quality, cliQ = S.quality, wantAt = null, maxQ = 0;
  const pend = [], ups = [], switches = [];
  for (let ms = 0; ms < SECS * 1000; ms += 5) {
    nowMs = ms;
    if (wantAt != null && ms >= wantAt) { srvQ = cliQ; wantAt = null; }
    const hi = srvQ === "high";
    if (ms >= nextFast) {
      if (ms >= nextState) {
        const b = hi ? 660 : 700; linkFree = Math.max(ms + 40, linkFree) + b / CAP * 1000;
        pend.push({ at: linkFree, kind: "state", now: 1.8e9 + ms / 1000, b });
        nextState = ms + (hi ? 1000 : 2000);
      }
      const b = hi ? 505 : 507; linkFree = Math.max(ms + 40, linkFree) + b / CAP * 1000;
      pend.push({ at: linkFree, kind: "fast", t: ms / 1000, b });
      nextFast = ms + (hi ? 200 : 500);
    }
    while (pend.length && pend[0].at <= ms) {
      const a = pend.shift();
      if (a.kind === "state") { q.noteFrame(a.b, null); q.noteState(a.at / 1000, a.now); }
      else q.noteFrame(a.b, a.t, S.quality === "low" ? 0.5 : 0.2);
    }
    for (const t of timers) while (nowMs >= t.next) { t.f(); t.next += t.ms; }
    if (S.quality !== cliQ) { switches.push(ms / 1000); if (S.quality === "high") ups.push(ms / 1000); cliQ = S.quality; wantAt = ms + 40; }
    if (ms > 120000) maxQ = Math.max(maxQ, (linkFree - ms) / 1000);
  }
  return { switches: switches.length, ups, final: S.quality };
}
const out = {};
for (const cap of [1800, 2600, 3000, 3300, 6000]) out[cap] = await run(cap, 1800);
console.log(JSON.stringify(out));
"""


def test_quality_auto_backs_off_instead_of_flapping():
    """A link that carries Low but not High: Auto still tries High now and then, but each failed try doubles the
    wait (1, 2, 4, 8 min...), so in 30 minutes it switches a handful of times, not ~55. A link that carries High
    never leaves it."""
    out = node_js(OSC_JS, timeout=300)
    for cap in ("1800", "2600", "3000"):
        r = out[cap]
        assert r["switches"] <= 9 and r["final"] == "low", (cap, r)
        gaps = [b - a for a, b in zip(r["ups"], r["ups"][1:])]
        assert len(r["ups"]) >= 2 and all(g2 > 1.7 * g1 for g1, g2 in zip(gaps, gaps[1:])), (cap, r)   # growing waits
    for cap in ("3300", "6000"):
        assert out[cap]["switches"] == 0 and out[cap]["final"] == "high", (cap, out[cap])


INTERP_JS = r"""
globalThis.performance = { now: () => 0 };
globalThis.window = globalThis; globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
const { S, interpCars } = await import(process.argv[1] + "/static/js/store.js");
const out = [];
// [frame gap s, speed m/s, how far the car really moved (m): a teleport when it's not v * gap]
for (const [dt, v, moved] of [[0.2, 90, 18], [0.5, 70, 35], [0.5, 100, 50], [0.5, 106, 53], [0.6, 110, 66],
                              [0.2, 100, 60], [0.5, 100, 200], [0.5, 0, 45]]) {
  S.snaps = [{ t: 10, cars: [{ id: 1, x: 0, y: 0, h: 0, v }] }, { t: 10 + dt, cars: [{ id: 1, x: moved, y: 0, h: 0, v }] }];
  out.push({ dt, v, moved, xs: [0.25, 0.5, 0.75].map((u) => interpCars(10 + u * dt)[0].x) });
}
console.log(JSON.stringify(out));
"""


def test_interp_follows_fast_cars_at_low_frame_rates():
    """Low quality sends positions 0.5 s apart: a car at 100+ m/s moves 50+ m between frames and must glide, not
    hop twice a second. A real teleport (pit box, respawn) still snaps."""
    for r in node_js(INTERP_JS):
        drove = abs(r["moved"] - r["v"] * r["dt"]) < 1e-6
        want = [u * r["moved"] for u in (0.25, 0.5, 0.75)] if drove else [r["moved"]] * 3
        assert all(abs(a - b) < 0.05 for a, b in zip(r["xs"], want)), r


SPIN_JS = r"""
globalThis.performance = { now: () => 0 };
globalThis.window = globalThis; globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
const { S, interpCars } = await import(process.argv[1] + "/static/js/store.js");
const out = [];
// a car sliding straight down the grass at 40 m/s while a collision spins it (its nose turns 4 rad/s, its path does not)
for (const dt of [0.1, 0.2, 0.5]) {
  S.snaps = [];
  for (let k = 0; k < 8; k++) { const t = 10 + k * dt; S.snaps.push({ t, cars: [{ id: 1, x: 40 * (t - 10), y: 0, h: 4 * (t - 10), v: 40, slide: true }] }); }
  let off = 0;   // furthest the interpolated car gets from its real line, away from the ends of the buffer
  for (let rt = 10 + 2 * dt; rt < 10 + 5 * dt; rt += dt / 20) { const c = interpCars(rt)[0]; off = Math.max(off, Math.abs(c.y), Math.abs(c.x - 40 * (rt - 10))); }
  out.push({ dt, off });
}
console.log(JSON.stringify(out));
"""


def test_interp_keeps_a_spinning_car_on_its_real_path():
    """After a collision a car faces one way and travels another. The curve between frames must follow where the car
    goes, not where its nose points: pointing it along the nose made every frame interval bulge sideways (up to 1.4 m
    at 5 frames/s, 3 m on Low), which the skid marks drew as a zigzag."""
    for r in node_js(SPIN_JS):
        assert r["off"] < 0.05, r


def test_ws_map_viewer_with_sound_stays_lean(http, field):
    """The engines play on the map too: they need the surface (kerbs, gravel) and nothing else the map lacks, so a
    map viewer with the sound on still gets type 5 records and a state without liv/next/dist/str."""
    fr = frames(http, "v=4&view=map&q=high&snd=1", 2.2)
    assert set(fast_types(fr)) == {5} and 9 <= len(fast_types(fr)) <= 13
    ks = set(states(fr)[0]["cars"][0])
    assert ks & SCENE == {"surf"} and SOUND_NEEDS <= ks and MAP_NEEDS <= ks and not NO_READER & ks
    fr = frames(http, "v=4&view=map&q=low&snd=1", 2.2)
    assert set(fast_types(fr)) == {5} and 4 <= len(fast_types(fr)) <= 6
    fr = frames(http, "v=4&view=3d&q=high&snd=1", 1.2)   # 3D: full records and the whole scene, as before
    assert set(fast_types(fr)) == {3} and SCENE - {"str"} <= set(states(fr)[0]["cars"][0])
