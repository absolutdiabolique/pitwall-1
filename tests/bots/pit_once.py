"""Test bot: drives like examples/template.py but asks for one pit stop (hards) after its first lap."""
import os as _os

_g = {"__name__": "template", "__file__": "template.py"}
exec(compile(open(_os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "..", "..", "examples", "template.py")).read(),
             "template.py", "exec"), _g)
if "init" in _g:
    init = _g["init"]


def drive(state):
    out = dict(_g["drive"](state) or {})
    me = state["me"]
    if me["laps"] >= 1 and me["pit_stops"] == 0:
        out["pit"] = True
        out["tyre"] = "hard"
    else:
        out["pit"] = False
    return out
