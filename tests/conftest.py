import os, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)
os.environ.setdefault("PITWALL_DATA", os.path.join(ROOT, "tests", ".data"))   # never touch the real data/
os.environ.setdefault("PITWALL_RALLY", "0")     # test servers don't start the rally server (tests/rally covers it)
