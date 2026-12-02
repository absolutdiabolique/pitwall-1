"""Lazy lidar must be indistinguishable from the old eager list for anything a bot can do with it."""
import copy
import json

import numpy as np

import server as S
from botview import TrackView, build_state, LazyRays, RAY_ANGLE_LIST, LIDAR_RAYS


def _state():
    S.set_world()
    from tests.sim.race_tools import grid, run_until
    cars = grid(S, [("template", "a"), ("template", "b")])
    run_until(S, lambda: cars[0].status == "track" and cars[1].status == "track" and S.SIM.t > 12, 60)
    world = json.loads(S.SIM.world_line(list(S.SIM.cars.values())))
    view = TrackView(S.GEOM)
    return view, world, cars[0].id


def test_lazy_equals_eager():
    view, world, cid = _state()
    st = build_state(view, world, cid)
    me, others = st["me"], st["cars"]
    dist, hit, ids = view.lidar(me["x"], me["y"], me["heading"], world["cars"][0]["_idx"] if world["cars"][0]["id"] == cid
                                else world["cars"][1]["_idx"], others)
    eager = [{"angle": RAY_ANGLE_LIST[i], "dist": dist[i], "hit": hit[i], "car_id": ids[i]} for i in range(LIDAR_RAYS)]
    lz = st["lidar"]
    assert isinstance(lz, list) and len(lz) == 36 and lz == eager and lz[5] == eager[5] and list(lz) == eager
    assert [r["dist"] for r in lz] == [r["dist"] for r in eager]
    assert copy.deepcopy(build_state(view, world, cid)["lidar"]) == eager
    assert json.loads(json.dumps(list(build_state(view, world, cid)["lidar"]))) == eager
    assert min(build_state(view, world, cid)["lidar"], key=lambda r: r["dist"]) == min(eager, key=lambda r: r["dist"])
    assert sorted(build_state(view, world, cid)["lidar"], key=lambda r: r["dist"])[0]["dist"] == min(dist)
