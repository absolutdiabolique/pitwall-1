"""Real bot subprocesses (macOS sandbox-exec / Linux bot user): a bot that exits must not stay dead."""
import os
import time

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
BOTS = os.path.join(ROOT, "tests", "bots")


def drive_ticks(S, seconds):
    """Run the real sim loop for `seconds` of wall time so replies from the subprocess come back."""
    end = time.time() + seconds
    dt = 1.0 / S.PHYS_HZ
    while time.time() < end:
        S.SIM.step(dt)
        time.sleep(dt / 4)


def one_car(S, bot):
    S.SIM.__init__()
    S.SIM.cars = {}
    car = S.Car(1, "proc", 1, os.path.join(BOTS, bot), 0, "#fff")
    S.SIM.cars[car.name] = car
    car.worker.start()
    return car


@pytest.mark.process
def test_sys_exit_in_drive_is_an_error_not_a_dead_process():
    import server as S
    car = one_car(S, "exit_on_tick.py")
    try:
        drive_ticks(S, 0.4)                      # spawned and replying (it exits on its 20th call)
        h = car.worker.host
        gen0 = h.gen
        drive_ticks(S, 3.0)
        assert h.alive and h.gen == gen0, "process died on sys.exit() (it had to be restarted)"
        drive_ticks(S, 0.5)
        assert car.worker.error is None or "SystemExit" not in car.worker.error   # next ticks succeed again
    finally:
        car.worker.stop()


@pytest.mark.process
def test_process_that_dies_is_restarted_with_backoff():
    import server as S
    car = one_car(S, "hard_exit.py")
    try:
        drive_ticks(S, 2.0)                      # it dies on its 10th tick
        h = car.worker.host
        gen_dead = h.gen
        assert h.backoff >= 1.0
        drive_ticks(S, h.backoff + 1.5)          # ...and comes back after the backoff
        assert h.gen > gen_dead, "dead bot process was never restarted"
    finally:
        car.worker.stop()
