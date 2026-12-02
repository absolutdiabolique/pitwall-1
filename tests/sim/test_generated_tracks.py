"""Bots (v1 template and v2 template, and every example bot) can race on generated tracks."""
import os

import pytest

from trackgen.drivability import drive
from trackgen.generator import TYPES, generate

EXAMPLES = ["examples/template.py", "examples/apex.py", "examples/blaze.py", "examples/comet.py", "examples/nova.py",
            "examples/v2_template.py"]


@pytest.mark.parametrize("ttype", sorted(TYPES))
def test_reference_bots_drive_clean_laps(ttype):
    t = generate(777 + len(ttype), ttype)
    for bot in ("examples/template.py", "examples/v2_template.py"):
        r = drive(t, bot, laps=2)
        assert r["ok"], (ttype, bot, r)


@pytest.mark.parametrize("bot", EXAMPLES)
def test_every_example_bot_completes_laps_on_generated_tracks(bot):
    for i, ttype in enumerate(("street", "power")):
        t = generate(4242 + i, ttype)
        r = drive(t, bot, laps=2, max_t=400)
        assert r["laps"] >= 2, (bot, ttype, r)     # v1 compatibility: old bots still get round
