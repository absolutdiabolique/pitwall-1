"""A real server process on a temp data dir: v2 endpoints answer, uploads are gated, nothing crashes."""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


@pytest.fixture(scope="module")
def server():
    tmp = tempfile.mkdtemp()
    port = free_port()
    env = dict(os.environ, PITWALL_DATA=tmp, PORT=str(port), PITWALL_CARS="3", PITWALL_NO_PREGEN="1", PITWALL_SAME_ORIGIN="1",
               PITWALL_PRACTICE="1", PITWALL_PRACTICE_PORT=str(free_port()))
    p = subprocess.Popen([sys.executable, "server.py"], cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    base = "http://127.0.0.1:%d" % port
    for _ in range(100):
        try:
            urllib.request.urlopen(base + "/api/track", timeout=1)
            break
        except Exception:
            time.sleep(0.1)
    yield base, tmp
    p.terminate()
    try:
        out = p.communicate(timeout=5)[0]
    except Exception:
        p.kill()
        out = ""
    assert "Traceback" not in out, out[-3000:]
    shutil.rmtree(tmp, ignore_errors=True)


def get(base, path):
    with urllib.request.urlopen(base + path, timeout=5) as r:
        return json.loads(r.read())


def post(base, path, body, token=None):
    req = urllib.request.Request(base + path, data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json", **({"Authorization": "Bearer " + token} if token else {})})
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def test_v2_endpoints(server):
    base, _ = server
    sched = get(base, "/api/schedule")
    assert len(sched["races"]) in (9, 10) and sched["phase"]   # today's 9 (+ tomorrow's first once today's are done) in ("overnight", "break", "quali", "grid", "race", "results")
    assert "seed" not in json.dumps(sched["races"])                 # upcoming track seeds stay secret
    st = get(base, "/api/standings")
    assert "drivers" in st and "constructors" in st
    snap = get(base, "/api/snapshot")
    assert "race" in snap and snap["race"]["laps_total"] == 50
    assert get(base, "/api/track")["length"] > 3000


def test_signup_upload_and_setup(server):
    base, _ = server
    code, r = post(base, "/api/signup", {"user": "tester", "password": "correct horse 42"})
    assert code == 200, r
    tok = r["token"]
    src = open(os.path.join(ROOT, "examples", "v2_template.py")).read()
    code, r = post(base, "/api/my/bot", {"code": src}, tok)
    phase = get(base, "/api/schedule")["phase"]
    assert code == 200 and bool(r.get("queued")) == (phase not in ("overnight", "break")), (code, r, phase)   # queued in a session
    code, r = post(base, "/api/my/setup", {"levels": {"downforce": 10, "drag": 10}}, tok)
    assert code in (400, 409)
    if phase in ("overnight", "break"):
        code, r = post(base, "/api/my/setup", {"levels": {"downforce": 7, "drag": 3}}, tok)
        assert code == 200 and r["cost"] <= 60
    code, r = post(base, "/api/drive/start", {}, tok)   # hand driving is gone entirely
    assert code == 404


def _png(w, h, extra=b""):
    import struct
    import zlib

    def chunk(t, b):
        return struct.pack(">I", len(b)) + t + b + struct.pack(">I", zlib.crc32(t + b) & 0xFFFFFFFF)
    rows = b"".join(b"\x00" + bytes((200, 30, 30, 255)) * w for _ in range(h))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)) + extra
            + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))


def put_png(base, body, token=None):
    req = urllib.request.Request(base + "/api/my/livery", data=body, method="POST",
                                 headers={"Content-Type": "image/png", **({"Authorization": "Bearer " + token} if token else {})})
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def test_livery_upload_serve_remove(server):
    import struct
    import zlib
    base, tmp = server
    code, r = post(base, "/api/signup", {"user": "painter", "password": "correct horse 43"})
    assert code == 200, r
    tok = r["token"]
    assert put_png(base, _png(1024, 1024))[0] == 401                       # logged out
    assert put_png(base, _png(800, 600), tok)[0] == 400                    # wrong size
    time.sleep(3.1)
    text = struct.pack(">I", 9) + b"tEXt" + b"Author\x00me" + struct.pack(">I", zlib.crc32(b"tEXtAuthor\x00me") & 0xFFFFFFFF)
    code, r = put_png(base, _png(512, 512, extra=text), tok)
    assert code == 200 and len(r["livery"]) == 12, r
    ver = r["livery"]
    assert put_png(base, _png(1024, 1024), tok)[0] == 429                  # one upload every few seconds
    with urllib.request.urlopen(base + "/api/livery/painter.png?v=" + ver, timeout=5) as resp:
        body = resp.read()
        assert resp.headers["Content-Type"] == "image/png" and resp.headers["X-Content-Type-Options"] == "nosniff"
        assert "immutable" in resp.headers["Cache-Control"]
    assert body.startswith(b"\x89PNG") and b"tEXt" not in body           # metadata stripped
    me = json.loads(urllib.request.urlopen(urllib.request.Request(base + "/api/me", headers={"Authorization": "Bearer " + tok})).read())
    assert me["livery"] == ver
    time.sleep(3.1)
    big = b"\x89PNG\r\n\x1a\n" + os.urandom(300 * 1024)
    assert put_png(base, big, tok)[0] == 413
    code, r = post(base, "/api/my/livery/remove", {}, tok)
    assert code == 200 and r["livery"] is None
    with pytest.raises(urllib.error.HTTPError):
        urllib.request.urlopen(base + "/api/livery/painter.png", timeout=5)


def test_practice_track(server):
    """Practice: a script runs on its own server (Classic, one car), reachable only through the race server's
    relay; it never shows up in the race, and stopping it takes the car off."""
    base, tmp = server
    st, j = post(base, "/api/login", {"user": "painter", "password": "correct horse 43"})   # sign-ups are rate-limited
    assert st == 200, j
    tok = j["token"]
    st, j = post(base, "/api/practice/bot", {}, tok)
    assert st == 400 and "race script" in j["error"]                 # no race script to copy yet
    assert post(base, "/api/practice/bot", {"code": "def drive(:"}, tok)[0] == 400
    with open(os.path.join(ROOT, "examples", "template.py")) as f:
        code = f.read()
    st, j = post(base, "/api/practice/bot", {"code": code}, tok)
    assert st == 200, j
    car = None
    for _ in range(100):
        try:
            snap = get(base, "/practice/api/snapshot")
            car = next((c for c in snap["cars"] if c["owner"] == "painter"), None)
            if car and car["v"] > 5:
                break
        except Exception:
            pass
        time.sleep(0.2)
    assert car and car["v"] > 5, car                                    # it drives
    assert snap["race"] is None and get(base, "/practice/api/track")["length"] > 4000
    assert all(c["owner"] != "painter" for c in get(base, "/api/snapshot")["cars"])   # not in the race
    req = urllib.request.Request(base + "/api/practice/me", headers={"Authorization": "Bearer " + tok})
    me = json.loads(urllib.request.urlopen(req, timeout=5).read())
    assert me["running"] and me["car"] and me["car"]["alive"], me
    for path in ("/practice/api/internal/status?user=painter", "/practice/api/me"):
        try:
            urllib.request.urlopen(base + path, timeout=5)
            assert False, path
        except urllib.error.HTTPError as e:
            assert e.code == 404
    # v2: an API v2 bot gets its setup and a battery; practice follows the track the race server hands it
    with open(os.path.join(ROOT, "examples", "v2_template.py")) as f:
        assert post(base, "/api/practice/bot", {"code": f.read()}, tok)[0] == 200
    for _ in range(100):
        snap = get(base, "/practice/api/snapshot")
        car = next((c for c in snap["cars"] if c["owner"] == "painter"), None)
        if car and car["api"] == 2 and car["bat"] is not None and car["setup"]:
            break
        time.sleep(0.2)
    else:
        assert False, car
    from trackgen import generate
    t = generate(1234)
    t.meta["name"] = "Test Ring"
    with open(os.path.join(tmp, "practice", "track.json"), "w") as f:
        json.dump({"race_id": "2026-12-10-0900", "id": t.id, "name": "Test Ring", "pts": t.pts, "meta": t.meta}, f)
    for _ in range(100):
        snap = get(base, "/practice/api/snapshot")
        car = next((c for c in snap["cars"] if c["owner"] == "painter"), None)
        if snap.get("track_name") == "Test Ring" and car and car["v"] > 5 and car["bat"] is not None:
            break
        time.sleep(0.2)
    else:
        assert False, (snap.get("track_name"), car)
    assert abs(get(base, "/practice/api/track")["length"] - t.length) < 1
    assert post(base, "/api/practice/stop", {}, tok)[0] == 200
    for _ in range(50):
        if not any(c["owner"] == "painter" for c in get(base, "/practice/api/snapshot")["cars"]):
            break
        time.sleep(0.2)
    else:
        assert False, "practice car still on track after stop"


def _ws_frames(base, ver, secs):
    """Open /api/ws?v=<ver>, read binary frames for `secs` seconds: [(type byte, payload)]."""
    import base64
    host, port = base.replace("http://", "").split(":")
    s = socket.create_connection((host, int(port)), timeout=5)
    key = base64.b64encode(os.urandom(16)).decode()
    s.sendall(("GET /api/ws?v=%d HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
               "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n" % (ver, key)).encode())
    f = s.makefile("rb")
    while f.readline() not in (b"\r\n", b""):
        pass
    out, end = [], time.time() + secs
    while time.time() < end:
        h = f.read(2)
        n = h[1] & 0x7F
        if n == 126:
            n = int.from_bytes(f.read(2), "big")
        elif n == 127:
            n = int.from_bytes(f.read(8), "big")
        data = f.read(n)
        if h[0] & 0x0F == 0x2:
            out.append((data[0], data[1:]))
    s.close()
    return out


def test_live_socket_v4_streams_less_and_decodes(server):
    """v4: one deflate stream per socket (each state newline-terminated), positions 5x/s; v3 is unchanged."""
    import zlib
    base, _ = server
    v4 = _ws_frames(base, 4, 3.2)
    states = [p for t, p in v4 if t == 4]
    fast = [p for t, p in v4 if t == 3]
    assert len(states) >= 3 and 12 <= len(fast) <= 18, (len(states), len(fast))
    d = zlib.decompressobj(-15)
    buf = b"".join(d.decompress(p) for p in states)
    msgs = [json.loads(x) for x in buf.split(b"\n") if x]
    assert len(msgs) == len(states) and all("cars" in m and "race" in m for m in msgs)
    assert all("x" not in c and "id" in c for m in msgs for c in m["cars"])
    v3 = _ws_frames(base, 3, 2.1)
    assert sum(t == 2 for t, _ in v3) >= 2 and sum(t == 3 for t, _ in v3) >= 15
    full = json.loads(zlib.decompress([p for t, p in v3 if t == 2][0], -15))
    assert "cars" in full


def test_upload_during_a_session_is_queued_then_goes_live(tmp_path, monkeypatch):
    """Deploying while a session is on queues the script; it goes live as soon as uploads open."""
    import server as S

    class Closed:
        phase = "race"
        def uploads_open(self):
            return self.phase in ("overnight", "break")
    monkeypatch.setattr(S, "QUEUE_DIR", str(tmp_path / "queued"))
    monkeypatch.setattr(S, "BOT_DIR", str(tmp_path / "bots"))
    monkeypatch.setattr(S, "SCRIPT_ARCHIVE", str(tmp_path / "scripts"))
    deployed = []
    monkeypatch.setattr(S, "deploy_script", lambda u, c: deployed.append((u, c)))
    monkeypatch.setitem(S.ACCOUNTS, "qtest", {})
    d = Closed()
    monkeypatch.setattr(S.SIM, "director", d)
    S.queue_script("qtest", "def drive(s):\n    return {}\n")
    S.queue_script("qtest", "def drive(s):\n    return {'throttle': 1}\n")      # latest wins
    assert S.apply_queued() == [] and not deployed                               # still racing
    d.phase = "break"
    assert S.apply_queued() == ["qtest"] and deployed == [("qtest", "def drive(s):\n    return {'throttle': 1}\n")]


def test_markets_api(server):
    base, tmp = server
    lst = get(base, "/api/markets")
    assert lst["start"] == 10000 and lst["reset_to"] == 100 and lst["wallet"] is None and "leaderboard" in lst
    code, r = post(base, "/api/markets/trade", {"market": "x", "car": "a#1", "side": "buy", "coins": 10})
    assert code == 401
    code, r = post(base, "/api/signup", {"user": "trader", "password": "correct horse 42"})
    tok = r["token"]
    code, r = post(base, "/api/markets/trade", {"market": "nope", "car": "a#1", "side": "buy", "coins": 10}, tok)
    assert code == 404, r
    code, r = post(base, "/api/markets/trade", {"market": "nope", "car": "a#1", "side": "buy", "coins": "lots"}, tok)
    assert code == 400, r
    code, r = post(base, "/api/wallet/reset", {}, tok)
    assert code == 409, r                                       # 10,000 coins: nothing to reset
    req = urllib.request.Request(base + "/api/portfolio", headers={"Authorization": "Bearer " + tok})
    with urllib.request.urlopen(req, timeout=5) as resp:
        port = json.loads(resp.read())
    assert port["cash"] == 10000 and port["open"] == [] and not port["can_reset"]
    live = [m for m in lst["markets"] if m["status"] == "open"]
    if live:                                                    # a market is open right now: trade on it
        m = live[0]
        car = m["outcomes"][0]["car"]
        code, r = post(base, "/api/markets/trade", {"market": m["id"], "car": car, "side": "buy", "coins": 25, "limit": 1.0}, tok)
        assert code == 200 and r["wallet"]["cash"] == 9975, r
        assert get(base, "/api/markets/" + m["id"])["hist"]["t"]
    with pytest.raises(urllib.error.HTTPError):
        get(base, "/api/bets")                                  # the v1 pool is gone


def test_wallet_transfer_api(server):
    base, tmp = server
    assert get(base, "/api/book")["season"] == 2
    code, r = post(base, "/api/wallet/transfer", {"to": "x", "coins": 10})
    assert code == 401
    code, a = post(base, "/api/signup", {"user": "giver", "password": "correct horse 42"})
    code, r = post(base, "/api/wallet/transfer", {"to": "nobody", "coins": 10}, a["token"])
    assert code == 404
    code, r = post(base, "/api/wallet/transfer", {"to": "trader", "coins": 250}, a["token"])
    assert code == 403 and "days old" in r["error"]   # a brand-new account can't send (anti-alt); trader signed up in test_markets_api


def test_site_analytics_intake(server):
    base, tmp = server
    code, r = post(base, "/api/signup", {"user": "watcher", "password": "correct horse 42"})
    tok = r["token"]
    body = {"tok": tok, "sid": "tab0000001", "vid": "browser001",
            "ev": [{"k": "start", "t": 1, "p": "/"}, {"k": "click", "t": 2, "p": "/", "el": "button", "txt": "Chase"}]}
    req = urllib.request.Request(base + "/api/t", data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "text/plain", "User-Agent": "pytest-agent"})
    with urllib.request.urlopen(req, timeout=5) as resp:
        assert json.loads(resp.read())["ok"] == 2
    day = [f for f in os.listdir(os.path.join(tmp, "analytics")) if f.endswith(".jsonl")]
    rows = [json.loads(x) for x in open(os.path.join(tmp, "analytics", day[0]))]
    assert [r["u"] for r in rows] == ["watcher", "watcher"] and rows[0]["ua"] == "pytest-agent" and rows[1]["txt"] == "Chase"
    assert tok not in open(os.path.join(tmp, "analytics", day[0])).read()
    code, r = post(base, "/api/t", {"ev": "x"})
    assert code == 400
    with pytest.raises(urllib.error.HTTPError):
        get(base, "/api/admin/analytics")                         # no export token: nothing to see



def test_removed_names_cant_sign_up_again(server):
    base, tmp = server
    with open(os.path.join(tmp, "banned.json"), "w") as f:
        json.dump(["oldalt"], f)
    code, r = post(base, "/api/signup", {"user": "oldalt", "password": "correct horse 42"})
    assert code == 403 and "isn't available" in r["error"]
