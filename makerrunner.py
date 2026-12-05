"""Market-maker host process: loads one maker script and calls its quote(state) for each market.

Protocol (JSON lines over stdin/stdout):
  in : {"type":"init", "code":"..."}                                      once (Linux: the code itself)
  in : {"type":"quote", "market":id, "state":{...}}                       whenever the server wants prices
  out: {"type":"ready", "log":"..."} | {"type":"fatal", "error":"..."}     after loading
  out: {"market":id, "p":{car: chance}, "depth":b|None, "ms":1.2} | {"market":id, "error":"..."}
Same sandbox as bots (runner.py's audit-hook guard; sandbox.sb on macOS; an unprivileged user on Linux).
A script defines quote(state) -> {car: chance}, and may define depth(state) -> b (how far a coin moves its price).
"""
import io
import json
import math
import sys
import time
import traceback

proto = sys.stdout
BUDGET_MS = 100.0       # a quote slower than this is thrown away (the book is pulled until the next one)


def out(obj):
    proto.write(json.dumps(obj) + "\n")
    proto.flush()


def clean(p, cars):
    if not isinstance(p, dict):
        raise ValueError("quote() must return a dict {car: chance}")
    res = {}
    for c in cars:
        v = p.get(c)
        if v is None:
            continue
        v = float(v)
        if not math.isfinite(v) or v < 0:
            raise ValueError("bad chance for %s: %r" % (c, v))
        res[c] = v
    if not res or sum(res.values()) <= 0:
        raise ValueError("quote() gave no positive chances for the cars in this market")
    return res


def main():
    line = sys.stdin.readline()
    if not line:
        return
    init = json.loads(line)
    import os
    import numpy  # noqa: F401  (importable before the guard goes up)
    from markets import winprob  # noqa: F401
    if os.environ.get("PITWALL_GUARD") == "1":
        from runner import install_guard
        install_guard()
    buf = io.StringIO()
    sys.stdout = buf
    g = {"__name__": "maker"}
    try:
        if "code" in init:
            src = init["code"]
        else:
            with open(sys.argv[1]) as f:
                src = f.read()
        exec(compile(src, "maker.py", "exec"), g)
        if not callable(g.get("quote")):
            raise ValueError("a maker script needs a quote(state) function")
    except BaseException:
        sys.stdout = proto
        out({"type": "fatal", "error": traceback.format_exc(limit=4)})
        err = "script failed to load"
        for line in sys.stdin:
            try:
                out({"market": json.loads(line).get("market"), "error": err})
            except Exception:
                pass
        return
    sys.stdout = proto
    out({"type": "ready", "log": buf.getvalue()[-2000:]})
    for line in sys.stdin:
        try:
            req = json.loads(line)
        except Exception:
            continue
        mid = req.get("market")
        state = req.get("state") or {}
        cars = [c["car"] for c in state.get("cars", [])]
        t0 = time.perf_counter()
        sys.stdout = buf
        try:
            p = clean(g["quote"](state), cars)
            depth = g["depth"](state) if callable(g.get("depth")) else None
            depth = float(depth) if depth is not None else None
            ms = (time.perf_counter() - t0) * 1000
            sys.stdout = proto
            if ms > BUDGET_MS:
                out({"market": mid, "error": "quote() took %.0f ms (limit %d)" % (ms, BUDGET_MS)})
            else:
                out({"market": mid, "p": p, "depth": depth, "ms": round(ms, 2)})
        except BaseException:
            sys.stdout = proto
            out({"market": mid, "error": traceback.format_exc(limit=3)[-1500:]})
        buf.seek(0)
        buf.truncate()


if __name__ == "__main__":
    main()
