"""Test a rally bot at home, headless and faster than real time:

    python -m rally.local examples/rally_template.py [more_bots.py ...] [--stages 3] [--laps 25] [--seed 7]
                                                     [--theme forest] [--length 2000] [--verbose]
                                                     [--replays DIR] [--telemetry-hz 10]

Each script drives one car; they race each other (a grid, then --laps laps of each loop). You get the results,
lap times, recoveries, damage and your bot's log. Use --laps 3 for a quick check. --replays DIR writes each stage's
telemetry (the same replay files the server keeps, see rally/telemetry.py) for building replays.
(Scripts run in this process, without the server's sandbox: only run code you trust.)
"""
import argparse
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from rally.bots import Drivers          # noqa: E402
from rally.sim import RallySim, fmt     # noqa: E402
from rally.stage import THEMES          # noqa: E402
from rally import telemetry             # noqa: E402


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("scripts", nargs="+")
    ap.add_argument("--stages", type=int, default=3)
    ap.add_argument("--laps", type=int, default=25)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--theme", choices=sorted(THEMES))
    ap.add_argument("--length", type=float)
    ap.add_argument("--verbose", "-v", action="store_true")
    ap.add_argument("--replays", help="write each stage's telemetry here (gzipped JSON lines)")
    ap.add_argument("--telemetry-hz", type=float, default=10.0)
    a = ap.parse_args(argv)
    sim = RallySim(None, demo=True, seed=a.seed, field=0, save=False)
    sim.rules.update(stages_per_event=a.stages, laps=a.laps, countdown_s=2.0, service_s=0.1, tyre_zone_s=0.1,
                     stage_results_s=0.1)
    drv = Drivers()
    sim.drivers = drv
    if a.replays:
        from rally.sim import CTRL_HZ
        sim.recorder = telemetry.Recorder(os.path.abspath(a.replays), hz=a.telemetry_hz, ctrl_hz=CTRL_HZ)
    for k, path in enumerate(a.scripts):
        owner = os.path.splitext(os.path.basename(path))[0] + ("" if a.scripts.count(path) == 1 else str(k))
        sim.add_team(owner)
        drv.set_team(sim, owner, os.path.abspath(path), house=True)
    sim.new_event()
    if a.theme or a.length:
        for sp in sim.event["stages"]:
            sp["theme"] = a.theme or sp["theme"]
            sp["length"] = a.length or sp["length"]
        sim.begin_service()
    t0 = time.perf_counter()
    last_stage = -1
    while sim.phase != "event_results":
        sim.tick()
        if sim.stage_no != last_stage and sim.phase == "stage":
            last_stage = sim.stage_no
            st = sim.stage
            print("SS%d %s: %s, %d laps of %.2f km, %d jumps, %d crests" % (sim.stage_no + 1, st.name, st.theme, a.laps,
                                                                            st.length / 1000, len(st.jumps), len(st.crests)))
        if sim.phase == "stage_results" and sim.stage_no == last_stage and last_stage >= 0 and not getattr(sim, "_printed", None) == last_stage:
            sim._printed = last_stage
            for r in sim.last_stage_results:
                tail = (fmt(r["time"]) + (" (+%d lap%s)" % (r["laps_down"], "s" if r["laps_down"] > 1 else "") if r["laps_down"] else "")
                        if r["status"] == "finished" else "DNF " + str(r["reason"]))
                print("   %2d %-24s %-22s best lap %s" % (r["pos"], r["name"], tail, fmt(r["best_lap"])))
    print()
    for d in sim.final:
        e = sim.entries.get(d["id"])
        print("%2d %-24s %10s  stages %s" % (d["pos"], d["name"], fmt(d["time"]),
                                              "  ".join("%s%s" % (fmt(r["time"]), "" if r["status"] == "finished" else " DNF(%s)" % r["reason"])
                                                        for r in (e.results if e else []))))
    print("\nevents:")
    for ev in sim.events:
        if ev["kind"] in ("recover", "dnf", "finish", "flag", "fastest", "result"):
            print("  %7.1f  %s" % (ev["t"], ev["text"]))
    for owner in list(drv.teams):
        st = drv.status(owner)
        if st and (st["fatal"] or st["errors"] or a.verbose):
            print("\n[%s log]\n  " % owner + "\n  ".join(st["log"][-20:]))
    print("\n(simulated %.0f s in %.1f s)" % (sim.clock, time.perf_counter() - t0))
    if a.replays:
        print("replays in %s" % os.path.abspath(a.replays))


if __name__ == "__main__":
    main()
