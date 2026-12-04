// Win-probability model: the browser's copy of markets/winprob.py. Same features, same weights
// (models/winprob.json), same snapshot input, so the chance you see is the price the server trades at.
// tests/unit/test_winprob_parity.py runs this file through node against the Python version.

export const TYPES = ["classic", "power", "technical", "street", "flowing", "mixed"];
export const TYRES = ["soft", "medium", "hard", "inter", "wet"];
const PIT = new Set(["pit_in", "boxed", "pit_out"]);

export const RACE_FEATURES = [
  "gap_laps", "gap_per_lap_left", "rank_frac", "is_leader", "ahead_m", "behind_m",
  "laps_left_frac", "laps_left_log", "s_frac",
  "pace_best", "pace_last", "has_best", "quali_gap", "has_quali",
  "wear", "dmg", "age", "stops", "pitreq", "pen", "in_pit",
  "api2", "bat", "rain", "wet", "n_cars", "form",
  ...TYRES.map((t) => "tyre_" + t), ...TYPES.map((t) => "type_" + t),
];
export const POLE_FEATURES = [
  "q_gap", "q_has_time", "q_rank_frac", "q_best_gap", "q_has_best", "q_time_left", "q_on_track",
  "api2", "rain", "wet", "n_cars", "form",
  ...TYPES.map((t) => "type_" + t),
];

function num(v, d = 0) {               // python's _f: a finite float, else the default
  if (v === null || v === undefined || v === "") return d;
  const x = typeof v === "boolean" ? (v ? 1 : 0) : Number(v);
  return Number.isFinite(x) ? x : d;
}
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const pymod = (a, b) => ((a % b) + b) % b;   // python's % (sign of the divisor)
const team = (name) => String(name).split("#")[0];

function median(xs) {
  xs = [...xs].sort((a, b) => a - b);
  const n = xs.length;
  if (!n) return null;
  return n % 2 ? xs[(n - 1) / 2] : 0.5 * (xs[n / 2 - 1] + xs[n / 2]);
}

function teamQuali(snap) {
  const out = {};
  for (const [name, t0] of Object.entries(snap.quali || {})) {
    const t = num(t0, null);
    if (t === null || t <= 0) continue;
    const k = team(name);
    out[k] = Math.min(t, k in out ? out[k] : 1e9);
  }
  return out;
}

function form(snap, c) {
  const r = (snap.ratings || {})[String(c.owner || team(c.name || ""))];
  return num(r, 0.5);
}

function context(snap) {
  const race = snap.race || {};
  const wx = snap.weather || {};
  const typ = race.type || "classic";
  return { rain: num(wx.rain), wet: num(wx.wetness), type: TYPES.includes(typ) ? typ : "mixed" };
}

/** Before lights out: every entered car on the grid at lap 0 in quali order (then form). */
export function preRaceSnap(entries, snap, L) {
  const tq = teamQuali(snap);
  const rat = snap.ratings || {};
  const key = (e) => {
    const t = tq[e.owner];
    const n = String(e.name).includes("#") ? parseInt(String(e.name).split("#").pop(), 10) : 1;
    return [t ? 0 : 1, t || 0, -num(rat[e.owner], 0.5), e.owner, n];
  };
  const cmp = (a, b) => {
    const ka = key(a), kb = key(b);
    for (let i = 0; i < ka.length; i++) {
      if (ka[i] < kb[i]) return -1;
      if (ka[i] > kb[i]) return 1;
    }
    return 0;
  };
  const grid = [...entries].sort(cmp);
  const cars = grid.map((e, i) => ({
    name: e.name, owner: e.owner, laps: 0, s: -(14.0 + 9.0 * i), st: "track", tyre: "medium", wear: 0, dmg: 0,
    age: 0, stops: 0, pen: 0, bat: e.api === 2 ? 1.0 : null, last: null, best: null,
  }));
  return { ...snap, cars };
}

export function raceFeatures(snap, L) {
  L = Number(L);
  const race = snap.race || {};
  const total = Math.max(1, Math.trunc(num(race.laps_total, 50)));
  const cars = (snap.cars || []).filter((c) => c.st !== "retired");
  if (!cars.length) return [[], []];
  const prog = new Map(cars.map((c) => [c.name, num(c.laps) * L + num(c.s)]));
  // a lap-0 car in the pit lane is a pit-lane starter: behind everyone on track (see race_features)
  const onTrack = cars.filter((c) => !PIT.has(c.st)).map((c) => prog.get(c.name));
  if (onTrack.length) {
    const last = Math.min(...onTrack);
    for (const c of cars) if (PIT.has(c.st) && num(c.laps) === 0) prog.set(c.name, Math.min(prog.get(c.name), last - 1.0));
  }
  let lead = -Infinity;
  for (const v of prog.values()) lead = Math.max(lead, v);
  const left = Math.max(0, total * L - lead) / L;
  const order = cars.map((c, i) => [c, i]).sort((a, b) => (prog.get(b[0].name) - prog.get(a[0].name)) || (a[1] - b[1])).map((x) => x[0]);
  const rank = new Map(order.map((c, i) => [c.name, i]));
  const bests = cars.map((c) => num(c.best, null)).filter((b) => b && b > 0);
  const lasts = cars.map((c) => num(c.last, null)).filter((b) => b && b > 0);
  const mb = median(bests), ml = median(lasts);
  const tq = teamQuali(snap);
  const tqv = Object.values(tq);
  const pole = tqv.length ? Math.min(...tqv) : null;
  const ctx = context(snap);
  const n = cars.length;
  const rows = [];
  for (const c of cars) {
    const nm = c.name, i = rank.get(nm);
    const gap = (lead - prog.get(nm)) / L;
    const ahead = i > 0 ? prog.get(order[i - 1].name) - prog.get(nm) : 0;
    const behind = i + 1 < n ? prog.get(nm) - prog.get(order[i + 1].name) : 0;
    const best = num(c.best, null), last = num(c.last, null);
    const q = tq[String(c.owner || team(nm))];
    const bat = c.bat;
    const f = {
      gap_laps: Math.min(gap, 5),
      gap_per_lap_left: Math.min(gap / (left + 0.5), 5),
      rank_frac: i / Math.max(1, n - 1),
      is_leader: i === 0 ? 1 : 0,
      ahead_m: Math.min(ahead, 2000) / 1000,
      behind_m: Math.min(behind, 2000) / 1000,
      laps_left_frac: left / total,
      laps_left_log: Math.log1p(left),
      s_frac: pymod(num(c.s), L) / L,
      pace_best: best && mb ? clamp((best - mb) / mb, -0.2, 0.2) : 0,
      pace_last: last && ml ? clamp((last - ml) / ml, -0.2, 0.5) : 0,
      has_best: best ? 1 : 0,
      quali_gap: q && pole ? clamp((q - pole) / pole, 0, 0.2) : 0,
      has_quali: q ? 1 : 0,
      wear: num(c.wear),
      dmg: num(c.dmg),
      age: Math.min(num(c.age), 60) / 10,
      stops: Math.min(num(c.stops), 6),
      pitreq: c.pitreq ? 1 : 0,
      pen: Math.min(num(c.pen), 60) / 10,
      in_pit: PIT.has(c.st) ? 1 : 0,
      api2: bat === null || bat === undefined ? 0 : 1,
      bat: num(bat),
      rain: ctx.rain,
      wet: ctx.wet,
      n_cars: n / 20,
      form: form(snap, c),
    };
    for (const t of TYRES) f["tyre_" + t] = c.tyre === t ? 1 : 0;
    for (const t of TYPES) f["type_" + t] = ctx.type === t ? 1 : 0;
    rows.push(RACE_FEATURES.map((k) => f[k]));
  }
  return [cars.map((c) => c.name), rows];
}

export function poleFeatures(snap) {
  const race = snap.race || {};
  const cars = (snap.cars || []).filter((c) => Math.trunc(num(c.num, 1)) === 1 || String(c.name || "").endsWith("#1"));
  if (!cars.length) return [[], []];
  const q = {};
  for (const [k, v] of Object.entries(snap.quali || {})) q[k] = num(v, null);
  const times = new Map(cars.map((c) => [c.name, q[c.name] ?? null]));
  const valid = [...times.values()].filter((t) => t).sort((a, b) => a - b);
  const pole = valid.length ? valid[0] : null;
  const bests = cars.map((c) => num(c.best, null)).filter((b) => b && b > 0);
  const mb = bests.length ? Math.min(...bests) : null;
  const ends = num(race.quali_ends_at, null), now = num(snap.now, null);
  const tl = ends && now ? clamp((ends - now) / 900, 0, 1) : 1;
  const ctx = context(snap);
  const n = cars.length;
  const rows = [];
  for (const c of cars) {
    const t = times.get(c.name);
    const b = num(c.best, null);
    const f = {
      q_gap: t && pole ? clamp((t - pole) / pole, 0, 0.2) : 0.2,
      q_has_time: t ? 1 : 0,
      q_rank_frac: t ? valid.indexOf(t) / Math.max(1, n - 1) : 1,
      q_best_gap: b && mb ? clamp((b - mb) / mb, 0, 0.2) : 0.2,
      q_has_best: b ? 1 : 0,
      q_time_left: tl,
      q_on_track: c.st === "track" ? 1 : 0,
      api2: c.bat === null || c.bat === undefined ? 0 : 1,
      rain: ctx.rain,
      wet: ctx.wet,
      n_cars: n / 20,
      form: form(snap, c),
    };
    for (const t of TYPES) f["type_" + t] = ctx.type === t ? 1 : 0;
    rows.push(POLE_FEATURES.map((k) => f[k]));
  }
  return [cars.map((c) => c.name), rows];
}

export function scores(model, rows) {
  const { mu, sd, layers } = model;
  return rows.map((r) => {
    let h = r.map((x, i) => (x - mu[i]) / sd[i]);
    layers.forEach(([W, b], li) => {
      h = W.map((row, j) => { let s = 0; for (let k = 0; k < row.length; k++) s += row[k] * h[k]; return s + b[j]; });
      if (li < layers.length - 1) h = h.map(Math.tanh);
    });
    return h[0];
  });
}

export function softmax(zs) {
  if (!zs.length) return [];
  const m = Math.max(...zs);
  const e = zs.map((z) => Math.exp(z - m));
  const tot = e.reduce((a, b) => a + b, 0);
  return e.map((v) => v / tot);
}

/** -> {car name: probability} for kind "race" or "pole"; retired cars are absent (0). */
export function predict(models, kind, snap, L) {
  const model = models ? models[kind] : null;
  const [names, rows] = kind === "race" ? raceFeatures(snap, L) : poleFeatures(snap);
  if (!names.length) return {};
  if (!model) return Object.fromEntries(names.map((n) => [n, 1 / names.length]));
  const p = softmax(scores(model, rows));
  return Object.fromEntries(names.map((n, i) => [n, p[i]]));
}

/** The odds of a market right now (see market_probs in markets/winprob.py). */
export function marketProbs(models, kind, phase, snap, entries, ratings, L) {
  snap = { ...snap, ratings: ratings || {} };
  if (kind === "race") {
    if (phase === "race") return predict(models, "race", snap, L);
    const q = phase === "quali" || phase === "grid" ? snap.quali : {};
    return predict(models, "race", preRaceSnap(entries, { ...snap, quali: q || {} }, L), L);
  }
  if (phase === "quali") return predict(models, "pole", snap, L);
  const cars = entries.map((e) => ({ name: e.name, owner: e.owner, num: 1, st: "boxed", best: null, bat: e.api === 2 ? 1.0 : null }));
  return predict(models, "pole", { ...snap, cars, quali: {}, race: { ...(snap.race || {}), quali_ends_at: null } }, L);
}

let cached = null;
/** The weights, fetched once (the file only changes with a deploy). */
export function loadModels() {
  if (!cached) cached = fetch("/models/winprob.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
  return cached;
}
