"""Real market-maker subprocesses (makerrunner.py): quotes reach the exchange; broken scripts pull the book."""
import os
import time

import pytest

from markets import engine as E
from markets import hosts as H

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
CARS = [{"car": "a#1", "owner": "a"}, {"car": "b#1", "owner": "b"}, {"car": "c#1", "owner": "c"}]
P = {"a#1": 0.5, "b#1": 0.3, "c#1": 0.2}


def setup(tmp_path, code):
    import server as S
    mk = E.Markets(str(tmp_path / "m"))
    mk.load(users=["sid"])
    mk.wallet("logan")["cash"] = 20000
    mk.bond("logan", 20000)
    mk.makers["logan"]["script"] = "now"
    mk.set_maker("logan", take=0.0)
    mk.open("r-win", "race", "r", "?", CARS, P)
    path = tmp_path / "maker.py"
    path.write_text(code)
    host = H.MakerHost(
        "logan", str(path), mk, command=lambda p: S.bot_command(p, "makerrunner.py"), popen_extra=S.bot_popen_extra,
        send_code=lambda: bool(S._linux_bot_user()), cwd=ROOT,
        env=lambda: {"PATH": "/usr/bin:/bin", "PYTHONUNBUFFERED": "1", "HOME": "/var/empty",
                     "PITWALL_GUARD": "1"})
    state = {"market": "r-win", "kind": "race", "phase": "race", "house": P,
             "cars": [{"car": c["car"], "owner": c["owner"], "out": False} for c in CARS], "snap": {}, "ratings": {}}
    return mk, host, state


def pump(host, state, cond, seconds=8.0):
    end = time.time() + seconds
    while time.time() < end:
        host.ask("r-win", state)
        if cond():
            return True
        time.sleep(0.05)
    return False


@pytest.mark.process
def test_the_template_maker_quotes_the_market(tmp_path):
    with open(os.path.join(ROOT, "examples", "maker_template.py")) as f:
        mk, host, state = setup(tmp_path, f.read())
    try:
        bk = mk.markets["r-win"]["books"]["logan"]
        assert pump(host, state, lambda: bk["live"]), host.status()
        assert bk["p"]["a#1"] < 0.5 and bk["b"] == 800              # flattened, thinner book in the race
        rec = mk.trade("sid", "r-win", "b#1", "buy", coins=50)
        assert "logan" in rec["makers"]
    finally:
        host.kill()


@pytest.mark.process
def test_a_crashing_or_sneaky_maker_is_pulled(tmp_path):
    code = "import socket\ndef quote(state):\n    socket.socket()\n    return {}\n"
    mk, host, state = setup(tmp_path, code)
    try:
        bk = mk.markets["r-win"]["books"]["logan"]
        assert pump(host, state, lambda: bk.get("error"))
        assert not bk["live"] and "not allowed" in bk["error"]
    finally:
        host.kill()
