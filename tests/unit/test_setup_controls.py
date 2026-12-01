import math

import pytest

from botapi.controls import parse_v2
from race import setup as S


def test_neutral_setup_is_todays_car():
    e = S.effects(S.NEUTRAL)
    assert e["k_down"] == pytest.approx(1.0) and e["k_drag"] == pytest.approx(1.0) and e["wear"] == pytest.approx(1.0)
    assert e["mass"] == pytest.approx(809.0)            # 3.5 MJ battery weighs 9 kg
    assert S.cost(S.NEUTRAL) == pytest.approx(56.25)


@pytest.mark.parametrize("bad", [{"downforce": 11}, {"drag": -1}, {"weight": 5.5}, {"wings": 3}, {"battery": True},
                                 {"downforce": 10, "drag": 10}, "fast"])
def test_setup_validation_rejects(bad):
    lv, err = S.validate(bad)
    assert lv is None and err


def test_setup_cap_allows_one_maxed_stat():
    lv, err = S.validate({"downforce": 10, "drag": 3, "battery": 3, "tyres": 3, "weight": 4})
    assert err is None and S.cost(lv) <= S.CAP


def test_v2_controls_strict():
    c, w = parse_v2({"throttle": 1.5, "brake": "0.5", "steer": float("nan"), "drs": True, "ers": -2, "pit": "yes",
                     "tyre": "INTER", "service": {"tyres": 3, "repair": 1}, "release": "now", "turbo": 1})
    assert c == {"throttle": 1.0, "drs": 100.0, "ers": -1.0, "tyre": "inter", "service": {}}
    joined = " ".join(w)
    for word in ("brake", "steer", "pit", "service.tyres", "service.repair", "release", "turbo"):
        assert word in joined


def test_v2_controls_good_values_pass_through():
    c, w = parse_v2({"throttle": 0.5, "brake": 0, "steer": -0.2, "drs": 40, "pit": False, "release": "auto",
                     "service": {"tyres": 2, "compound": "soft", "repair": False}})
    assert not w and c["service"] == {"tyres": 2, "compound": "soft", "repair": False} and c["release"] == "auto"
