"""The rally server: runs the rally (rally/sim.py) in real time and serves it to viewers. The main server
(server.py) starts it as a child process on 127.0.0.1, proxies /rally/api/... to it, and writes the players'
scripts into DATA_DIR/bots/<user>.py; this process picks them up, hosts them (one sandboxed process per team,
as in the Grand Prix) and fills the field with house cars.

Run alone for development:  python -m rally.server   (PORT=18767, data in ./data/rally)
"""
import gzip
import json
import os
import re
import subprocess
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from rally.bots import Drivers                                           # noqa: E402
from rally.car import RP, SETUP_KEYS, TYRES, TYRE_WEAR, setup_effects    # noqa: E402
from rally.sim import CTRL_HZ, HOUSE, RallySim                           # noqa: E402
from rally.stage import SURFACES, THEMES                                 # noqa: E402
from rally import telemetry                                              # noqa: E402

DATA_DIR = os.environ.get("PITWALL_DATA") or os.path.join(ROOT, "data", "rally")
MAIN_DATA = os.environ.get("PITWALL_MAIN_DATA") or os.path.dirname(DATA_DIR)
BOTS = os.path.join(DATA_DIR, "bots")
HOUSE_DIR = os.path.join(DATA_DIR, "house")
MEM_DIR = os.path.join(DATA_DIR, "memory")
PORT = int(os.environ.get("PORT", "18767"))
KEY = os.environ.get("PITWALL_PRACTICE_KEY", "")
DEMO = os.environ.get("PITWALL_DEMO") == "1"
CARS = int(os.environ.get("PITWALL_RALLY_CARS", "1"))
FIELD = int(os.environ.get("PITWALL_RALLY_FIELD", "6"))
SANDBOX = os.path.join(ROOT, "sandbox.sb")
TEMPLATE = os.path.join(ROOT, "examples", "rally_template.py")
NAME_RE = re.compile(r"^[a-z0-9_\-]{1,32}$")

SIM = RallySim(DATA_DIR, demo=DEMO, cars_per_team=CARS, field=FIELD)
REPLAYS = os.path.join(DATA_DIR, "replays")       # telemetry: one replay file per stage (rally/telemetry.py)
SIM.recorder = telemetry.Recorder(REPLAYS, hz=float(os.environ.get("RALLY_TELEMETRY_HZ", "10")), ctrl_hz=CTRL_HZ)


# ---------------------------------------------------------------- bot processes (the Grand Prix's sandbox rules)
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
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_AS, (1536 << 20, 1536 << 20))
    os.setsid()


def bot_command(path):
    cmd = [sys.executable, "-u", os.path.join(ROOT, "rally", "runner.py"), path]
    if sys.platform == "darwin" and os.path.exists("/usr/bin/sandbox-exec") and os.environ.get("PITWALL_NO_SANDBOX") != "1":
        home = os.path.expanduser("~")
        return ["/usr/bin/sandbox-exec", "-f", SANDBOX, "-D", "HOME=" + home, "-D", "PYHOME=" + sys.base_prefix,
                "-D", "PYHOME2=" + sys.prefix, "-D", "APPDIR=" + ROOT, "-D", "DATADIR=" + MAIN_DATA,
                "-D", "BOTFILE=" + path] + cmd
    return cmd


def popen_bot(path):
    u = _linux_bot_user()
    extra = {"user": u.pw_uid, "group": u.pw_gid, "extra_groups": [], "preexec_fn": _bot_limits} if u else {}
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin") if sys.platform == "win32" else "/usr/bin:/bin",
           "PYTHONDONTWRITEBYTECODE": "1", "PYTHONUNBUFFERED": "1", "HOME": "/var/empty",
           "OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1", "PITWALL_GUARD": "1" if u else "0"}
    if sys.platform == "win32":
        env["SYSTEMROOT"] = os.environ.get("SYSTEMROOT", r"C:\Windows")
    return subprocess.Popen(bot_command(path), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            cwd=ROOT, text=True, bufsize=1, encoding="utf-8", env=env, **extra)


DRIVERS = Drivers(popen=popen_bot, mem_dir=MEM_DIR)
DRIVERS.send_code = bool(_linux_bot_user())     # the bot user can't read the data volume: send the code itself
SIM.drivers = DRIVERS


# ---------------------------------------------------------------- the field
HOUSE_STYLE = {"Apex": 0.86, "Blaze": 0.90, "Comet": 0.80, "Nova": 0.84, "Dune": 0.76, "Frost": 0.82}


def house_script(name):
    """the house cars run the template, each a little braver or more careful"""
    os.makedirs(HOUSE_DIR, exist_ok=True)
    fp = os.path.join(HOUSE_DIR, name + ".py")
    with open(TEMPLATE, encoding="utf-8") as f:
        src = f.read()
    src = re.sub(r"^AGGRESSION = [0-9.]+", "AGGRESSION = %.2f" % HOUSE_STYLE.get(name, 0.8), src, count=1, flags=re.M)
    try:
        with open(fp, encoding="utf-8") as f:
            if f.read() == src:
                return fp
    except OSError:
        pass
    with open(fp, "w", encoding="utf-8") as f:
        f.write(src)
    return fp


MTIMES = {}


def scan():
    os.makedirs(BOTS, exist_ok=True)
    while True:
        try:
            users = {}
            for fn in os.listdir(BOTS):
                if fn.endswith(".py") and NAME_RE.match(fn[:-3]):
                    fp = os.path.join(BOTS, fn)
                    users[fn[:-3]] = (fp, os.path.getmtime(fp))
            with SIM.lock:
                for owner in [o for o, t in SIM.teams.items() if not t["house"] and o not in users]:
                    SIM.remove_team(owner, "script removed")
                    DRIVERS.drop(owner)
                    MTIMES.pop(owner, None)
                for owner, (fp, mt) in users.items():
                    if owner not in SIM.teams:
                        SIM.add_team(owner)
                        DRIVERS.set_team(SIM, owner, fp)
                        MTIMES[owner] = mt
                        if SIM.phase in ("service", "tyre_zone"):
                            DRIVERS.restart(SIM, owner)
                    elif MTIMES.get(owner) != mt:
                        MTIMES[owner] = mt
                        DRIVERS.set_team(SIM, owner, fp)
                        DRIVERS.restart(SIM, owner)
                        SIM.log("deploy", "%s deployed a new script" % owner, owner=owner)
                before = {o for o, t in SIM.teams.items() if t["house"]}
                SIM.sync_house(len(users))
                for o, t in SIM.teams.items():
                    if t["house"] and o not in before:
                        DRIVERS.set_team(SIM, o, house_script(o), house=True)
                        if SIM.phase in ("service", "tyre_zone"):
                            DRIVERS.restart(SIM, o)
                for o in before - set(SIM.teams):
                    DRIVERS.drop(o)
        except Exception:
            traceback.print_exc()
        time.sleep(1.0)


def run():
    period = 1.0 / CTRL_HZ
    nxt = time.perf_counter()
    while True:
        try:
            SIM.tick()
        except Exception:
            traceback.print_exc()
            time.sleep(1)
        nxt += period
        lag = nxt - time.perf_counter()
        if lag > 0:
            time.sleep(lag)
        elif lag < -1.0:
            nxt = time.perf_counter()          # fell behind (slow machine): don't try to catch up


# ---------------------------------------------------------------- HTTP
_STAGE = {"key": None, "viewer": None, "public": None}


def stage_bytes(kind):
    st = SIM.stage
    if st is None:
        return None
    key = st.seed
    if _STAGE["key"] != key:
        _STAGE.update(key=key, viewer=gzip.compress(json.dumps(st.viewer(), separators=(",", ":")).encode(), 6),
                      public=gzip.compress(json.dumps(st.public(), separators=(",", ":")).encode(), 6))
    return _STAGE[kind]


def params():
    return {"car": RP, "tyres": TYRES, "tyre_wear": TYRE_WEAR, "surfaces": SURFACES, "themes": sorted(THEMES),
            "setup_keys": list(SETUP_KEYS), "setup_neutral": setup_effects({}), "rules": SIM.rules,
            "ctrl_hz": CTRL_HZ, "house": [h for h, _ in HOUSE], "cars_per_team": CARS}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype="application/json", gz=False):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, separators=(",", ":")).encode()
        if not gz and len(body) > 1200 and "gzip" in self.headers.get("Accept-Encoding", ""):
            body, gz = gzip.compress(body, 5), True
        elif gz and "gzip" not in self.headers.get("Accept-Encoding", ""):
            body, gz = gzip.decompress(body), False
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if gz:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urlparse(self.path)
        path, qs = u.path, parse_qs(u.query)
        if path == "/api/snapshot":
            return self._send(200, SIM.snapshot())
        if path == "/api/stage":
            b = stage_bytes("viewer")
            return self._send(200, b, gz=True) if b else self._send(503, {"error": "no stage yet"})
        if path == "/api/stage/full":
            b = stage_bytes("public")
            return self._send(200, b, gz=True) if b else self._send(503, {"error": "no stage yet"})
        if path == "/api/standings":
            return self._send(200, SIM.standings())
        if path == "/api/history":
            with SIM.lock:
                return self._send(200, {"events": SIM.history.get("events", [])[-30:][::-1], "championship": SIM.championship()})
        if path == "/api/params":
            return self._send(200, params())
        if path == "/api/replays":
            live = SIM.recorder.path if SIM.recorder and SIM.recorder.f is not None else None
            return self._send(200, {"format": telemetry.FORMAT, "version": telemetry.VERSION, "fields": list(telemetry.FIELDS),
                                    "replays": [dict(r, recording=os.path.join(REPLAYS, r["name"]) == live) for r in telemetry.listing(REPLAYS)]})
        if path == "/api/replay":
            name = (qs.get("name") or [""])[0]
            if not re.fullmatch(r"[A-Za-z0-9_-]+_ss\d+\.jsonl\.gz", name):
                return self._send(400, {"error": "bad replay name"})
            if SIM.recorder and SIM.recorder.f is not None and SIM.recorder.path == os.path.join(REPLAYS, name):
                return self._send(409, {"error": "still recording: this stage's replay is ready when the stage ends"})
            try:
                with open(os.path.join(REPLAYS, name), "rb") as f:
                    body = f.read()
            except OSError:
                return self._send(404, {"error": "no such replay"})
            return self._send(200, body, "application/x-ndjson", gz=True)
        if path == "/api/internal/status":
            if not KEY or self.headers.get("X-Practice-Key") != KEY:
                return self._send(403, {"error": "forbidden"})
            user = (qs.get("user") or [""])[0]
            with SIM.lock:
                cars = [{"id": e.id, "name": e.name, "status": e.status, "results": e.results, "damage": e.car.damage,
                         "reason": e.reason, "late": e.late, "setup": e.car.setup, "tyre": e.car.tyre,
                         "next_tyre": e.car.next_tyre}
                        for e in SIM.entries.values() if e.owner == user]
            return self._send(200, {"bot": DRIVERS.status(user), "cars": cars, "phase": SIM.phase})
        return self._send(404, {"error": "not found"})


def _alive(pid):
    if sys.platform == "win32":
        import ctypes
        k = ctypes.windll.kernel32
        h = k.OpenProcess(0x00100000, False, pid)          # SYNCHRONIZE
        if not h:
            return False
        try:
            return k.WaitForSingleObject(h, 0) != 0          # WAIT_OBJECT_0: it has exited
        finally:
            k.CloseHandle(h)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _parent_watch(pid):
    """started by server.py: when the race server goes (even killed), so do we"""
    while _alive(pid):
        time.sleep(2)
    os._exit(0)


def main():
    if os.environ.get("PITWALL_PARENT_PID", "").isdigit():
        threading.Thread(target=_parent_watch, args=(int(os.environ["PITWALL_PARENT_PID"]),), daemon=True).start()
    os.makedirs(BOTS, exist_ok=True)
    threading.Thread(target=scan, daemon=True).start()
    time.sleep(0.3)
    threading.Thread(target=run, daemon=True).start()
    srv = ThreadingHTTPServer((os.environ.get("HOST", "127.0.0.1"), PORT), Handler)
    srv.daemon_threads = True
    print("rally server on http://127.0.0.1:%d (%s)" % (PORT, "demo" if DEMO else "full"), flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
