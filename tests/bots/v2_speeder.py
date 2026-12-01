"""Test bot: the v2 template, but it floors it through the pit lane (should get speeding penalties)."""
import os as _os

_g = {"__name__": "v2t", "__file__": "v2_template.py"}
exec(compile(open(_os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "..", "..", "examples", "v2_template.py")).read(),
             "v2_template.py", "exec"), _g)
API = 2
init = _g["init"]


def drive(state):
    out = _g["drive"](state)
    if state["me"].get("pit") and state["me"]["pit"]["state"] == "pit_out":
        out["throttle"], out["brake"] = 1.0, 0.0
    return out
