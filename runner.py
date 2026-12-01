"""Bot host process: loads one bot script and calls its drive(state) every control tick.

Protocol (JSON lines over stdin/stdout):
  in : {"type":"init", "track":..., "params":..., "cars":[...], "mem":{...}, "team":{...}}   once
  in : {"type":"tick", ...world...}                                                          every tick
  out: {"type":"ready", "api":1|2, "log":"..."}                                             after loading
  out: {"tick":n, "r": {"<car id>": {"controls":{...}, "log":"...", "ms":1.2} or {"error":"traceback"}, ...}}
  out: {"type":"mem", "mem":{...}, "team":{...}, "errors":{...}}                             API 2, when it changes
One process runs all of a player's cars (init["cars"]); each car gets its own copy of the script's globals.
The per-tick logic lives in runner_core.py (shared with the tests).
"""
import io
import json
import os
import sys
import traceback

proto = sys.stdout
path = sys.argv[1]
MEM_EVERY = 40          # ticks between memory reports (2 s at 20 Hz)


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

    # everything the bot API needs is imported before the guard goes up (numpy etc.)
    import runner_core
    import botapi.v2, botapi.autodrive  # noqa: F401,E401
    if os.environ.get("PITWALL_GUARD") == "1":
        install_guard()

    cars = init.get("cars") or [{"car_id": init["car_id"], "name": init.get("name")}]
    buf = io.StringIO()
    sys.stdout = buf
    try:
        if "code" in init:
            src = init["code"]
        else:
            with open(path) as f:
                src = f.read()
        bots = runner_core.BotSpaces(src, path, cars, init["track"], init["params"], init.get("tyres"),
                                     mem=init.get("mem"), team=init.get("team"))
    except BaseException:
        sys.stdout = proto
        out({"type": "fatal", "error": traceback.format_exc(limit=6)})
        # keep draining so the server doesn't block; report the error each tick
        err = "script failed to load:\n" + traceback.format_exc(limit=0)
        for line in sys.stdin:
            out({"r": {str(c["car_id"]): {"error": err} for c in cars}})
        return
    sys.stdout = proto
    out({"type": "ready", "api": bots.api, "log": buf.getvalue()})
    if init.get("setup_ctx") and bots.api == 2:      # the break before a race: choose a setup for this track
        try:
            out({"type": "setup", "cars": bots.run_setup(init["setup_ctx"])})
        except (TypeError, ValueError):
            out({"type": "setup", "cars": {}})

    n = 0
    for line in sys.stdin:
        try:
            world = json.loads(line)
        except Exception:
            continue
        active = world.get("active")
        res_all = bots.tick(world, set(active) if isinstance(active, list) else None)
        try:
            out({"tick": world.get("tick"), "r": res_all})
        except (TypeError, ValueError):   # a drive() returned something JSON can't carry
            out({"tick": world.get("tick"), "r": {k: ({"error": "drive() returned a value that isn't JSON-serialisable"} if "controls" in v else v)
                                                  for k, v in res_all.items()}})
        n += 1
        if n % MEM_EVERY == 0:
            rep = bots.mem_report()
            if rep:
                out({"type": "mem", **rep})


if __name__ == "__main__":
    main()
