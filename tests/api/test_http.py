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
    assert (code == 200) == (phase in ("overnight", "break")), (code, r, phase)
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
    st, j = post(base, "/api/signup", {"user": "practiser", "password": "practice-pass-1"})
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
            car = next((c for c in snap["cars"] if c["owner"] == "practiser"), None)
            if car and car["v"] > 5:
                break
        except Exception:
            pass
        time.sleep(0.2)
    assert car and car["v"] > 5, car                                    # it drives
    assert snap["race"] is None and get(base, "/practice/api/track")["length"] > 4000
    assert all(c["owner"] != "practiser" for c in get(base, "/api/snapshot")["cars"])   # not in the race
    req = urllib.request.Request(base + "/api/practice/me", headers={"Authorization": "Bearer " + tok})
    me = json.loads(urllib.request.urlopen(req, timeout=5).read())
    assert me["running"] and me["car"] and me["car"]["alive"], me
    for path in ("/practice/api/internal/status?user=practiser", "/practice/api/me"):
        try:
            urllib.request.urlopen(base + path, timeout=5)
            assert False, path
        except urllib.error.HTTPError as e:
            assert e.code == 404
    assert post(base, "/api/practice/stop", {}, tok)[0] == 200
    for _ in range(50):
        if not any(c["owner"] == "practiser" for c in get(base, "/practice/api/snapshot")["cars"]):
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
