"""Test bot: the v2 template, but it pits for hards once after lap 1."""
import os as _os

_g = {"__name__": "v2t", "__file__": "v2_template.py"}
exec(compile(open(_os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "..", "..", "examples", "v2_template.py")).read(),
             "v2_template.py", "exec"), _g)
API = 2
init = _g["init"]


def drive(state):
    out = _g["drive"](state)
    me = state["me"]
    out["pit"] = me["laps"] >= 1 and me["pit_stops"] == 0
    out["tyre"] = "hard"
    out["service"] = {"tyres": 4, "compound": "hard", "repair": True}
    return out
