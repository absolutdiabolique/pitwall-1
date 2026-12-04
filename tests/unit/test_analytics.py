"""Site analytics storage (analytics.py): what's kept, what never is, and the limits."""
import datetime
import json

import pytest

import analytics as A


class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t


@pytest.fixture
def an(tmp_path):
    return A.Analytics(str(tmp_path / "analytics"), clock=Clock(datetime.datetime(2026, 12, 3, 20, 0, tzinfo=datetime.timezone.utc).timestamp()))


def lines(an, day="2026-12-03"):
    data, _ = an.read(day)
    return [json.loads(x) for x in data.decode().splitlines()]


def test_events_are_stored_with_user_session_and_hashed_ip(an):
    body = {"tok": "secret-token", "sid": "tab123456", "vid": "visitor99",
            "ev": [{"k": "start", "t": 1, "p": "/", "vw": 390}, {"k": "click", "t": 2, "p": "/markets", "txt": "Buy 21¢", "x": 10.5}]}
    assert an.ingest(body, user="sid", ip="1.2.3.4", ua="Mozilla/5.0 test") == 2
    rows = lines(an)
    assert [r["k"] for r in rows] == ["start", "click"]
    assert all(r["u"] == "sid" and r["sid"] == "tab123456" and r["vid"] == "visitor99" for r in rows)
    assert rows[0]["ua"] == "Mozilla/5.0 test" and "ua" not in rows[1]
    raw = an.read("2026-12-03")[0].decode()
    assert "secret-token" not in raw and "1.2.3.4" not in raw          # neither the token nor the address is kept
    assert rows[0]["ip"] == an.ip_hash("1.2.3.4") != an.ip_hash("1.2.3.5")


def test_bad_events_are_dropped_and_server_fields_cant_be_forged(an):
    body = {"sid": "x", "ev": [{"k": "nope", "t": 1}, {"k": "click"}, "junk", {"k": "page", "t": 3, "u": "admin", "ts": 0,
                                                                              "big": "y" * 1000, "nan": float("nan")}]}
    assert an.ingest(body, user=None, ip="9.9.9.9") == 1
    r = lines(an)[0]
    assert r["u"] is None and r["sid"] is None and r["ts"] > 0 and len(r["big"]) == 300 and "nan" not in r
    with pytest.raises(ValueError):
        an.ingest({"ev": "no"}, ip="9.9.9.9")


def test_rate_limit_per_address(an):
    for _ in range(A.PER_MIN):
        an.ingest({"ev": [{"k": "beat", "t": 1}]}, ip="5.5.5.5")
    with pytest.raises(PermissionError):
        an.ingest({"ev": [{"k": "beat", "t": 1}]}, ip="5.5.5.5")
    assert an.ingest({"ev": [{"k": "beat", "t": 1}]}, ip="6.6.6.6") == 1     # someone else is fine
    an.clock.t += 61
    assert an.ingest({"ev": [{"k": "beat", "t": 1}]}, ip="5.5.5.5") == 1


def test_read_from_an_offset_and_prune_old_days(an):
    an.ingest({"ev": [{"k": "beat", "t": 1}]}, ip="a")
    data, nxt = an.read("2026-12-03")
    an.ingest({"ev": [{"k": "beat", "t": 2}, {"k": "beat", "t": 3}]}, ip="a")
    more, nxt2 = an.read("2026-12-03", nxt)
    assert len(more.decode().splitlines()) == 2 and nxt2 > nxt
    assert an.read("2026-01-01") == (b"", 0)
    with pytest.raises(ValueError):
        an.read("../../accounts")
    assert list(an.days()) == ["2026-12-03"]
    an.clock.t += 91 * 86400
    assert an.prune() == 1 and an.days() == {}
