"""Test bot: drives a little, then calls sys.exit() inside drive() on its 20th call."""
import sys

N = 0


def drive(state):
    global N
    N += 1
    if N == 20:
        sys.exit("bye")
    return {"throttle": 0.3}
