"""Bot host process: loads one bot script and calls its drive(state) every control tick.

Protocol (JSON lines over stdin/stdout):
  in : {"type":"init", "track":..., "params":..., ...}   once
  in : {"type":"tick", ...state...}                       every tick
  out: {"tick":n, "r": {"<car id>": {"controls":{...}, "log":"...", "ms":1.2} or {"error":"traceback"}, ...}}
One process runs all of a player's cars (init["cars"]); each car gets its own copy of the script's globals.
"""
import io
import json
import os
import sys
import time
import traceback

proto = sys.stdout
path = sys.argv[1]


def out(obj):
    proto.write(json.dumps(obj) + "\n")
    proto.flush()


_BLOCK = ("socket.", "subprocess.", "os.system", "os.exec", "os.spawn", "os.posix_spawn", "os.fork",
          "os.forkpty", "pty.", "ctypes.", "os.kill", "os.killpg", "signal.", "sys.addaudithook",
          "os.chmod", "os.chown", "os.remove", "os.rename", "os.rmdir", "os.mkdir", "os.symlink", "os.link",
          "os.truncate", "shutil.", "urllib.", "http.", "ftplib.", "smtplib.", "webbrowser.", "winreg.")
_WRITE = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_APPEND | os.O_TRUNC


def install_guard():
    """Linux sandbox layer 2 (layer 1: an unprivileged user that can't read app data, no file writes).
    Python audit hooks can't be removed once installed; this blocks network, processes and ctypes."""
    def hook(event, args):
        if event.startswith(_BLOCK):
            raise PermissionError("PITWALL sandbox: %s is not allowed in bot scripts" % event)
        if event == "open" and len(args) >= 3:
            mode, flags = args[1], args[2]
            if (isinstance(mode, str) and any(ch in mode for ch in "wax+")) or (isinstance(flags, int) and flags & _WRITE):
                if args[0] != "/dev/null":
                    raise PermissionError("PITWALL sandbox: writing files is not allowed")
    sys.addaudithook(hook)


def main():
    line = sys.stdin.readline()
    if not line:
        return
    init = json.loads(line)
    track = init["track"]
    params = init["params"]
    tyres = init.get("tyres")

    if os.environ.get("PITWALL_GUARD") == "1":
        import botview  # noqa: F401  (numpy etc. load before the guard goes up)
        install_guard()

    cars = init.get("cars") or [{"car_id": init["car_id"], "name": init.get("name")}]
    buf = io.StringIO()
    sys.stdout = buf
    spaces = {}   # car id -> that car's own globals (each car is an independent copy of the script)
    try:
        if "code" in init:
            src = init["code"]
        else:
            with open(path) as f:
                src = f.read()
        code = compile(src, path, "exec")
        for c in cars:
            g = {"__name__": "bot", "__file__": path}
            exec(code, g)
            if "drive" not in g:
                raise RuntimeError("your script must define a function drive(state) -> dict")
            if callable(g.get("init")):
                g["init"](track, params)
            spaces[c["car_id"]] = g
    except BaseException:
        sys.stdout = proto
        out({"type": "fatal", "error": traceback.format_exc(limit=6)})
        # keep draining so the server doesn't block; report the error each tick
        err = "script failed to load:\n" + traceback.format_exc(limit=0)
        for line in sys.stdin:
            out({"r": {str(c["car_id"]): {"error": err} for c in cars}})
        return
    sys.stdout = proto
    out({"type": "ready", "log": buf.getvalue()})

    from botview import TrackView, build_state
    view = TrackView(track)
    for line in sys.stdin:
        res_all = {}
        try:
            world = json.loads(line)
        except Exception:
            continue
        for cid, g in spaces.items():
            try:
                state = build_state(view, world, cid)   # world snapshot -> this car's view of it
            except Exception:
                res_all[str(cid)] = {"error": "state build failed:\n" + traceback.format_exc(limit=3)}
                continue
            if state is None:
                res_all[str(cid)] = {"controls": {}, "log": "", "ms": 0}
                continue
            state["track"] = track
            state["params"] = params
            state["tyres"] = tyres
            buf = io.StringIO()
            sys.stdout = buf
            t0 = time.perf_counter()
            try:
                res = g["drive"](state)
                if res is None:
                    res = {}
                if not isinstance(res, dict):
                    raise TypeError("drive() must return a dict, got %r" % type(res).__name__)
                ms = (time.perf_counter() - t0) * 1000
                sys.stdout = proto
                res_all[str(cid)] = {"controls": res, "log": buf.getvalue()[-2000:], "ms": ms}
            except BaseException:   # SystemExit / KeyboardInterrupt from a bot must not kill its teammates' process
                sys.stdout = proto
                res_all[str(cid)] = {"error": traceback.format_exc(limit=4), "log": buf.getvalue()[-2000:]}
        try:
            out({"tick": world.get("tick"), "r": res_all})
        except (TypeError, ValueError):   # a drive() returned something JSON can't carry
            out({"tick": world.get("tick"), "r": {k: ({"error": "drive() returned a value that isn't JSON-serialisable"} if "controls" in v else v)
                                                  for k, v in res_all.items()}})


if __name__ == "__main__":
    main()
