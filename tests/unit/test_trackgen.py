import hashlib
import json
import math

import numpy as np
import pytest

from trackgen.generator import TYPES, candidate, check, generate


@pytest.mark.parametrize("ttype", sorted(TYPES))
def test_every_type_generates_valid_tracks(ttype):
    for seed in range(12):
        t = generate(10_000 + seed * 97, ttype)
        assert t.id != "classic", "fell back to the Classic"
        ok, why, stats = check(t, ttype)
        assert ok, why
        lo, hi = TYPES[ttype][2]
        assert lo * 1000 <= t.length <= hi * 1000


def test_generation_is_deterministic_and_seeds_differ():
    h = lambda t: hashlib.sha256(json.dumps(t.geometry(), sort_keys=True).encode()).hexdigest()
    assert h(generate(42, "mixed")) == h(generate(42, "mixed"))
    assert h(generate(42, "mixed")) != h(generate(43, "mixed"))


def test_no_self_intersection():
    for seed in range(8):
        t = generate(300 + seed, "technical")
        P = np.array(t.pts)
        n = len(P)
        A, B = P, np.roll(P, -1, 0)
        for i in range(0, n, 3):
            for j in range(i + 3, n - (1 if i == 0 else 0), 3):
                p, r = A[i], B[i] - A[i]
                q, s_ = A[j], B[j] - A[j]
                den = r[0] * s_[1] - r[1] * s_[0]
                if abs(den) < 1e-9:
                    continue
                u = ((q - p)[0] * s_[1] - (q - p)[1] * s_[0]) / den
                v = ((q - p)[0] * r[1] - (q - p)[1] * r[0]) / den
                assert not (0 < u < 1 and 0 < v < 1), "track crosses itself"


def test_classic_track_unchanged_by_generator_code():
    from track import Track
    g = Track().geometry()
    assert "id" not in g and len(g["centerline"]) == 1183
