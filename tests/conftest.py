import os, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)
os.environ.setdefault("PITWALL_DATA", os.path.join(ROOT, "tests", ".data"))   # never touch the real data/
