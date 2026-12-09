"""Race B: the teams that miss the top RACE_TEAMS in qualifying race each other instead of sitting out.

It runs in its own process (server.py in support mode, started and watched by the race server, like practice),
on the same track, with the same weather, at the same time as the Grand Prix: lights out on the same second.

    race server, form_grid: writes DATA_DIR/support/job.json (the line-up in qualifying order, their setups,
        lights-out time, weather) and copies each team's script to DATA_DIR/support/bots/<team>.py
    support server: sees the new job, loads the track, puts the teams on the grid, races, classifies,
        then empties the track and waits for the next job.

Results and standings go to DATA_DIR/support/{races,seasons,history}, the same files as the Grand Prix's, so the
race server serves them with a plain Store. A quick restart of either server mid-race carries on (live.json +
director.json, as for the Grand Prix).
"""
import os

from race.director import Director, LIGHTS_S

NAME = "Race B"
MIN_TEAMS = int(os.environ.get("PITWALL_SUPPORT_MIN", "2"))   # fewer non-qualifiers than this: no Support race
JOB = "job.json"


class NoSchedule:
    """Race B has no schedule of its own: the race server hands it each race."""
    def next_slot(self, now):
        return None

    def is_overnight(self, now):
        return False

    def day(self, date=None):
        return []


class SupportDirector(Director):
    def __init__(self, S, data_dir, main_dir, **kw):
        super().__init__(S, data_dir, schedule=NoSchedule(), **kw)
        self.main_dir = main_dir           # the race server's data: pregenerated tracks, manual setups
        self.phase = "break"
        self.job = None                    # the race we are running (or ran last)
        self.lineup = []                   # teams in qualifying order

    # tracks and setups are the race server's
    def track_dir(self):
        return self.main_dir

    def can_join(self, owner=None):
        return owner is not None and (owner in self.lineup or owner in getattr(self, "rejoin", ())) \
            and self.phase in ("grid", "race")

    def apply_setup(self, c):
        """The setup the car qualified with in the Grand Prix session (setups are locked from qualifying on)."""
        from race import setup as SETUP
        if c.api != 2:
            return
        want = ((self.job or {}).get("setups") or {}).get(c.name)
        lv, err = SETUP.validate(want) if want is not None else (None, "none")
        c.apply_setup(lv or SETUP.NEUTRAL)

    def wake_bots(self):
        pass

    # ---------------- a new race ----------------
    def start_job(self, job):
        """The race server formed its grid: race the teams that didn't make it, now, on the same track."""
        S, sim = self.S, self.S.SIM
        now = sim.clock()
        self.job = job
        self.lineup = list(job["lineup"])
        slot = dict(job["slot"])
        self.slot = slot
        self.revealed = self.announced = slot["race_id"]
        self.laps_total = int(job.get("laps") or self.laps_total)
        self.meta = dict(job.get("meta") or {})
        self.store.save_race(slot["race_id"], "meta", self.meta)
        trk = self.make_track(slot)
        with sim.lock:
            for c in list(sim.cars.values()):       # anything left from before
                sim.cars.pop(c.name, None)
                try:
                    c.worker.stop()
                except Exception:
                    pass
            S.set_world(trk)
            sim.timing = S.Timing(S.L)
            sim.rules = "race"
            sim.phase = "grid"
            wx = job.get("weather")
            sim.weather = None
            if wx:
                from race.weather import Weather
                sim.weather = Weather(wx["seed"], cells=[tuple(c) for c in wx["cells"]])
                sim.weather.t, sim.weather.w = wx["t"], wx["w"]
            sim.sc_on, sim.sc, sim.spins, sim.sc_last_end_lap, sim.drs_from_lap = False, {}, [], -99, 0
            self.quali = dict(job.get("quali") or {})
            self.garage = {}
            self.phase = "grid"
            self.t_phase = now
            self.finish, self.finish_laps, self.flag_t, self.race_t0 = {}, {}, None, None
            self.fastest = (None, 1e9)
        added = []
        for owner in self.lineup:
            path = os.path.join(S.BOT_DIR, owner + ".py")
            if os.path.exists(path):
                added += S.SIM.add_team(owner, path)
        with sim.lock:
            order = []
            for owner in self.lineup:
                order += sim.team(owner)
            for c in order:
                self.apply_setup(c)
            sim.form_grid(order, order=order, times=self.quali)
            # lights out with the Grand Prix (a late start, e.g. after a restart, still gets a proper grid)
            sim.start_at = max(float(job.get("start_at") or 0), now + 20.0 + LIGHTS_S)
            for c in order:
                c.soc = c.ers_cap
                c.penalty = c.pen_left = c.pen_served = 0.0
                c.track_limits = 0
            self.seen_laps = {c.id: c.laps for c in sim.cars.values()}
        self.store.save_race(slot["race_id"], "quali", {
            "race_id": slot["race_id"], "times": self.quali,
            "grid": [{"pos": i + 1, "car": c.name, "owner": c.owner} for i, c in enumerate(order)]})
        S.event("grid", "%s %s: %d teams race alongside the Grand Prix" % (NAME.upper(), slot["race_id"], len(self.lineup)))
        self.save()

    def late_join(self, owner, path):
        """A team whose script showed up after the grid formed (or a restart): onto the back of the grid or the track."""
        sim = self.S.SIM
        cars = sim.add_team(owner, path)
        if not cars:
            return
        for c in cars:
            self.apply_setup(c)
        if self.phase == "grid":
            with sim.lock:
                order = sorted(sim.cars.values(), key=lambda c: (self.lineup.index(c.owner) if c.owner in self.lineup else 99, c.num))
                start = sim.start_at
                sim.form_grid(order, order=order, times=self.quali)
                sim.start_at = start
                for c in order:
                    c.soc = c.ers_cap
                self.seen_laps = {c.id: c.laps for c in sim.cars.values()}

    # ---------------- the clock ----------------
    def update(self):
        S, sim = self.S, self.S.SIM
        now = sim.clock()
        if self.phase in ("grid", "race"):
            for c in list(sim.cars.values()):
                if c.ers_cap <= 0.0 and c.api == 2:
                    self.apply_setup(c)
        if self.phase == "grid":
            if sim.phase == "race":
                self.phase = "race"
                self.race_t0 = sim.t
                self.t_phase = now
                self.save()
        elif self.phase == "race":
            from race.director import MAX_RACE_S, RACE_RUNOFF_S
            if self.flag_t is None and self.race_t0 is not None and sim.t - self.race_t0 > MAX_RACE_S + RACE_RUNOFF_S:
                self.flag_t = sim.t - RACE_RUNOFF_S - 1
                S.event("flag", "CHEQUERED FLAG: the race is over (time limit)")
            self.checkpoint()
            if self.flag_t is not None:
                live = [c for c in sim.cars.values() if c.name not in self.finish and c.status == "track"]
                if (sim.cars and not live) or sim.t - self.flag_t > RACE_RUNOFF_S:
                    self.results()
            elif not sim.cars and now - self.t_phase > 60:
                self.results()                   # nobody's left (every script gone)
        elif self.phase == "results":
            if now >= self.t_phase + self.results_s:
                self.to_break()

    def results(self):
        super().results()
        if self.last_results is not None:
            self.last_results["series"] = "race_b"
            self.store.save_race(self.last_results["race_id"], "results", self.last_results)

    def to_break(self):
        """Empty the track: the teams go back to the Grand Prix at the next qualifying."""
        S, sim = self.S, self.S.SIM
        with sim.lock:
            cars = list(sim.cars.values())
            sim.cars.clear()
        for c in cars:
            try:
                c.worker.stop()
            except Exception:
                pass
        with S.HOSTS_LOCK:
            hosts = list(S.HOSTS.items())
            S.HOSTS.clear()
        for _, h in hosts:
            try:
                h.kill()
            except Exception:
                pass
        for owner in self.lineup:
            try:
                os.remove(os.path.join(S.BOT_DIR, owner + ".py"))
            except OSError:
                pass
        self.phase = "break"
        self.t_phase = sim.clock()
        sim.phase = "break"
        sim.weather = None
        self.lineup = []
        self.rejoin = set()
        self.save()

    # ---------------- persistence + clients ----------------
    def state(self):
        st = super().state()
        st["job_id"] = (self.job or {}).get("id")
        return st

    def restore(self, st, job):
        """After a restart: the job we were on, if it is still this one."""
        if not st or not job or st.get("job_id") != job.get("id"):
            return
        self.job = job
        self.lineup = list(job.get("lineup") or [])
        self.meta = dict(job.get("meta") or {})
        if st.get("phase") == "grid":
            self.start_job(job)             # the grid again, lights out with the Grand Prix if it still can
            return
        super().restore(st)
        if self.phase != "race":            # abandoned or classified: nothing more to run for this job
            self.lineup = []
            self.phase = "break"
            self.S.SIM.phase = "break"

    def snapshot(self):
        out = super().snapshot()
        out["series"] = "race_b"
        out["name"] = NAME
        out["next"] = None
        out["track"] = (self.meta or {}).get("name") if getattr(self, "meta", None) else None
        out["teams"] = list(self.lineup)
        return out
