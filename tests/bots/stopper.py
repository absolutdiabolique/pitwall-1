"""Test bot: drives like the template until 40% into lap 2, then parks on the racing line (safety car bait)."""
import os as _os

_g = {"__name__": "template", "__file__": "template.py"}
exec(compile(open(_os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "..", "..", "examples", "template.py")).read(),
             "template.py", "exec"), _g)
init = _g["init"]


def drive(state):
    me = state["me"]
    out = _g["drive"](state)
    if me["laps"] >= 1 and me["lap_progress"] > 0.4 and me["status"] == "track":
        out.update(throttle=0, brake=1)       # keep steering, so it stops ON the track
    return out
