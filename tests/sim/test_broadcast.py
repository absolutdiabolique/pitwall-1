"""Broadcast data: WS v3 frames carry battery/ERS/flags; races are recorded as replayable chunks."""
import gzip
import json
import os
import struct

import server as S
from tests.sim.test_race_weekend import run_day


def decode_v3(buf):
    """Python copy of the client decoder for the v3 fast frame."""
    typ, t, n = struct.unpack_from("<BdH", buf, 0)
    assert typ == 3
    off, cars = 11, []
    for _ in range(n):
        cid, x, y, h, v, thr, brk, st = struct.unpack_from("<IffHhbBb", buf, off)
        bat, ers, fl = struct.unpack_from("<BbB", buf, off + 19)
        cars.append({"id": cid, "x": x, "y": y, "v": v / 100, "bat": bat / 255, "ers_kw": ers / 127 * 150, "flags": fl})
        off += 22
    return t, cars


def test_v3_frame_and_race_replay():
    rec = S.RaceRecorder()
    S.race_rec = rec
    orig = S.Sim.step
    state = {"next": 0.0, "frames": []}

    def step(self, dt):
        orig(self, dt)
        if self.t >= state["next"]:
            state["next"] = self.t + 0.1
            rec.add(*S.build_frame())
            with S.EV_LOCK:
                evs = S.EV_LOG[:]
            rec.events(evs[-3:])
            if self.phase == "race" and len(state["frames"]) < 3:
                S._FAST[0] = 0.0
                state["frames"].append(S.fast_frame(3))
    S.Sim.step = step
    try:
        d, seen, tmp = run_day([("v2_template", "x"), ("template", "y")], laps=2, quali_s=90.0)
    finally:
        S.Sim.step = orig
    rec.flush()
    # v3 frame decodes; v2 cars report a battery, v1 cars none
    t, cars = decode_v3(state["frames"][-1])
    by = {c["id"]: c for c in cars}
    for c in S.SIM.cars.values():
        if c.api == 2:
            assert 0.0 < by[c.id]["bat"] <= 1.0
        else:
            assert by[c.id]["bat"] == 0.0
    # replay index + chunks
    rdir = os.path.join(d.store.race_dir("2026-12-01-0800"), "replay")
    idx = json.load(open(os.path.join(rdir, "index.json")))
    assert len(idx["chunks"]) >= 3
    total = 0
    for ch in idx["chunks"]:
        lines = gzip.decompress(open(os.path.join(rdir, "%d.jsonl.gz" % ch["i"]), "rb").read()).decode().splitlines()
        head = json.loads(lines[0])
        assert head["fields"][:3] == ["id", "x", "y"] and head["cars"]
        frames = [json.loads(x) for x in lines[1:]]
        assert frames[0]["t"] == ch["t0"] and frames[-1]["t"] == ch["t1"]
        total += len(frames)
    assert total > 100
    assert d.store.load_race("2026-12-01-0800", "track")["length"] > 3000
    assert d.store.load_race("2026-12-01-0800", "meta")["name"]
