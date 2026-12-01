"""Test bot: kills its own process with os._exit() on the 10th call (can't be caught by the runner)."""
import os

N = 0


def drive(state):
    global N
    N += 1
    if N == 10:
        os._exit(3)
    return {"throttle": 0.3}
