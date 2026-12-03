"""Test bot: the v2 template, but it slams the brakes as soon as it leaves its box and keeps asking to pit
(a real bot did this and blocked the whole pit lane for a session)."""
import os as _os

_g = {"__name__": "v2t", "__file__": "v2_template.py"}
exec(compile(open(_os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "..", "..", "examples", "v2_template.py")).read(),
             "v2_template.py", "exec"), _g)
API = 2
init = _g["init"]


def drive(state):
    out = _g["drive"](state)
    if state["me"].get("pit") and state["me"]["pit"]["state"] in ("pit_out", "pit_in"):
        out["throttle"], out["brake"], out["pit"] = 0.0, 1.0, True
    return out
