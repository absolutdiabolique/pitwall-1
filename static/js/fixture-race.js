// Fake race for ?fixtures: moves the fixture cars round the fixture track and replays fixture events.
// ?fixtures&phase=race|sc|rain|quali|grid|break previews the other race states.
export class FixtureRace {
  constructor(track, state, events, phase = "race") {
    this.T = track; this.base = JSON.parse(JSON.stringify(state));
    const shift = Math.round((Date.now() / 1000 - (state.now || Date.now() / 1000)) / 5400) * 5400;   // fixture times are relative to "now"
    if (this.base.race && this.base.race.next) this.base.race.next.quali_at += shift; this.events = events; this.phase = phase;
    this.t = 1200; this.full = 0; this.evAt = 3; this.evI = 0; this.evId = 1;
    const n = track.centerline.length, L = track.length;
    // curvature-limited speed profile, smoothed backwards for braking and forwards for traction
    const v = track.curvature.map((k) => Math.min(88, Math.sqrt(32 / Math.max(1e-4, Math.abs(k)))));
    for (let pass = 0; pass < 3; pass++) {
      for (let i = n - 1; i >= 0; i--) { const j = (i + 1) % n, ds = L / n; v[i] = Math.min(v[i], Math.sqrt(v[j] ** 2 + 2 * 38 * ds)); }
      for (let i = 0; i < n; i++) { const j = (i + n - 1) % n, ds = L / n; v[i] = Math.min(v[i], Math.sqrt(v[j] ** 2 + 2 * 11 * ds)); }
    }
    this.v = v;
    this.cars = state.cars.map((c, i) => Object.assign({}, c, { s: ((L - i * 38) % L + L) % L, laps: 22 - Math.floor(i / 21), k: 1 - i * 0.0011, lat: ((i % 3) - 1) * 2.2 }));
  }
  at(s) {
    const T = this.T, n = T.centerline.length, L = T.length, f = ((s % L) + L) % L / L * n, i = Math.floor(f) % n, j = (i + 1) % n, u = f - Math.floor(f);
    const a = T.centerline[i], b = T.centerline[j];
    return { x: a[0] + (b[0] - a[0]) * u, y: a[1] + (b[1] - a[1]) * u, h: T.heading[i], v: this.v[i] + (this.v[j] - this.v[i]) * u, k: T.curvature[i] };
  }
  step(dt) {
    this.t += dt;
    const L = this.T.length, sc = this.phase === "sc", moving = !["grid", "break"].includes(this.phase);
    const cars = this.cars.map((c) => {
      const p = this.at(c.s);
      const v = moving ? (sc ? Math.min(p.v, 42) : p.v) * c.k : 0;
      const ds = v * dt;
      if (moving) { c.s += ds; if (c.s >= L) { c.s -= L; c.laps++; } }
      const q = this.at(c.s);
      const nx = -Math.sin(q.h), ny = Math.cos(q.h);
      const straight = Math.abs(q.k) < 0.002;
      if (c.bat != null) c.bat = Math.max(0.05, Math.min(1, c.bat + (straight ? -0.012 : 0.009) * dt * 3));
      return Object.assign({}, c, {
        x: q.x + nx * c.lat, y: q.y + ny * c.lat, h: q.h, v,
        thr: straight ? 1 : 0.35, brk: Math.abs(q.k) > 0.01 && v > 50 ? 0.7 : 0, str: Math.max(-1, Math.min(1, q.k * 18)),
        ers: c.bat == null ? 0 : straight ? 120 : -60, deploying: c.bat != null && straight, harvesting: c.bat != null && !straight,
        lt: (this.t % 57.2), s: c.s,
      });
    });
    const prog = (c) => c.laps * L + c.s;
    const ranked = cars.slice().sort((a, b) => prog(b) - prog(a));
    ranked.forEach((c, i) => {
      c.pos = i + 1;
      if (i === 0) { c.int = null; c.lead = null; c.lapsDown = 0; } else {
        const vv = Math.max(30, c.v || 30), lead = ranked[0];
        c.int = (prog(ranked[i - 1]) - prog(c)) / vv; c.lead = (prog(lead) - prog(c)) / vv; c.lapsDown = Math.floor((prog(lead) - prog(c)) / L);
      }
      c.gap = c.int;
      c.drsOpen = !sc && i > 0 && c.int < 1 && Math.abs(this.at(c.s).k) < 0.002 && c.api === 2;
      c.drs = c.drsOpen ? 100 : 0;
    });
    const lap = ranked[0].laps + 1;
    const out = Object.assign({}, this.base, { t: this.t, now: Date.now() / 1000, cars: ranked, sparks: [], events: [] });
    out.race = Object.assign({}, this.base.race, { lap: Math.min(50, lap) });
    if (this.phase === "sc") out.sc = { on: true, ending: false };
    if (this.phase === "rain") out.weather = { rain: 0.6, wetness: 0.34 };
    if (this.phase === "quali" || this.phase === "grid" || this.phase === "break") {
      out.race.phase = this.phase; out.phase = this.phase === "break" ? "race" : this.phase;
      if (this.phase === "grid") out.race.lights_out_at = Date.now() / 1000 + 25 - (this.t % 30);
      if (this.phase === "quali") out.race.quali_ends_at = Date.now() / 1000 + 600;
      if (this.phase === "break") out.race.next = Object.assign({}, out.race.next, { quali_at: Date.now() / 1000 + 1798 });
    }
    // replay fixture events every few seconds so the banners have something to show
    if (moving && this.t - 1200 > this.evAt && this.events.length) {
      const e = Object.assign({}, this.events[this.evI++ % this.events.length], { id: this.evId++, t: this.t });
      out.events = [e]; this.evAt += 7;
    }
    out._fullTick = Math.floor(this.t) !== this.full; this.full = Math.floor(this.t);
    return out;
  }
}
