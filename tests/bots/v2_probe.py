"""Test bot: the v2 template, keeping the last state it saw in LAST (for sensor tests)."""
import os as _os

_g = {"__name__": "v2t", "__file__": "v2_template.py"}
exec(compile(open(_os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "..", "..", "examples", "v2_template.py")).read(),
             "v2_template.py", "exec"), _g)
API = 2
init = _g["init"]
LAST = None


def drive(state):
    global LAST
    LAST = state
    state["mem"]["ticks"] = state["mem"].get("ticks", 0) + 1
    return _g["drive"](state)
