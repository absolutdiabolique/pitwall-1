"""Breaks: bot processes are stopped once the results are in, and restart shortly before qualifying."""
import server as S
from race import director as D
from tests.sim.test_race_weekend import run_day


class FakeHost:
    def __init__(self):
        self.workers, self.alive, self.dirty, self.setups, self.kills = {1: object()}, True, False, {}, 0

    def kill(self):
        self.alive, self.kills = False, self.kills + 1


def test_bots_parked_in_the_break_and_woken_before_quali():
    d, seen, _ = run_day([("template", "a")], laps=2, quali_s=120.0, until=("results",))
    host = FakeHost()
    S.HOSTS[("zz", "/x.py")] = host
    try:
        clock = S.SIM.clock
        while d.phase == "results":
            clock.t += 1.0
            d.update()
        assert d.phase == "break" and d.parked and not host.alive and not host.dirty
        snap = S.SIM.snapshot()
        assert all(c["alive"] in (None, True) for c in snap["cars"])
        while d.slot is None:                                 # the next track is revealed during the break
            clock.t = max(clock.t + 1.0, d.next_event_at())
            d.update()
        assert d.phase == "break" and d.parked and not host.alive and not host.dirty
        clock.t = d.slot["quali_at"] - D.BOT_WAKE_S - 5
        d.update()
        assert d.parked and not host.dirty                    # still parked
        clock.t = d.slot["quali_at"] - D.BOT_WAKE_S + 1
        d.update()
        assert not d.parked and host.dirty                    # the loop spawns it now, setup(ctx) runs in the break
        clock.t = d.slot["quali_at"] + 1
        d.update()
        assert d.phase == "quali"
    finally:
        S.HOSTS.pop(("zz", "/x.py"), None)



def test_bots_a_restart_loads_in_the_break_are_parked_too():
    """Deploys restart the server in a break: every team's bot comes back up, and must be parked again."""
    d, seen, _ = run_day([("template", "a")], laps=2, quali_s=120.0, until=("results",))
    clock = S.SIM.clock
    while d.phase == "results":
        clock.t += 1.0
        d.update()
    host = FakeHost()
    S.HOSTS[("zz", "/x.py")] = host
    try:
        d.parked, d.boot_park_at = False, None                # as after a restart: bots running, not parked
        d.update()
        assert host.alive and not d.parked                    # the boot loads the teams first
        clock.t += D.BOOT_PARK_S + 1
        d.update()
        assert d.parked and not host.alive
        while d.slot is None:
            clock.t = max(clock.t + 1.0, d.next_event_at())
            d.update()
        clock.t = d.slot["quali_at"] - D.BOT_WAKE_S + 1
        d.update()
        assert not d.parked and host.dirty                    # woken before qualifying as usual
        host.alive = True
        d.parked, d.boot_park_at = False, None                # a restart this close to qualifying leaves them running
        d.update()
        clock.t += D.BOOT_PARK_S + 1
        d.update()
        assert not d.parked and host.alive
    finally:
        S.HOSTS.pop(("zz", "/x.py"), None)

