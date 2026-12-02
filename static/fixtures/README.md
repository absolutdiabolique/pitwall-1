# PITWALL v2 frontend: fixtures and the data contract

The site renders from these files when the race server doesn't serve something yet, or when you open any page with `?fixtures` (add `&phase=race|sc|rain|quali|grid|break` to preview other race states). Pages that fall back to fixtures show a yellow "Sample data" tag.

Field names come from the backend session's contract (branch `v2`, 2026-12-01) and from `race/standings.py`, `race/schedule.py` and `race/director.py` on that branch. If the server changes a field, update it here and in the fixture.

## Live state: `/api/snapshot`, WS type-2 frames → `state.json`

v1 fields stay as they are: `t, paused, speed, rate, start_at, now, phase, cars_per_player, quali, qcur, qorder, qfly, sparks, events, ev`.

| Where | Fields the UI reads |
|---|---|
| per car (v1) | `id, name, owner, num, color, slot, pos, x, y, h, v, thr, brk, str, drs, laps, s, lt, last, best, tyre, wear, dmg, st, slide, surf, stops, err, ms, alive, human` |
| per car (v2) | `api` (1 or 2), `bat` (0..1, `null` for v1 cars), `ers` (kW, + deploy / − harvest), `age` (tyre laps), `pen` (s), `setup` (`{downforce, drag, battery, tyre, mass}` 0–10), `mass` (kg), `gap` (s to the car physically ahead), `int` (s to the car ahead in order), `lead` (s to the leader) |
| `race` | `phase` (`overnight, break, quali, grid, race, results`), `race_id`, `type`, `laps_total`, `lap`, `quali_ends_at`, `lights_out_at`, `flag` (chequered), `next{race_id, quali_at, type}`, `results` (in `results`/`break`) |
| `weather` | `{rain, wetness}` or `null` |
| `sc` | `{on, ending}` or `null` |
| `track_id` | when it changes, the client refetches `/api/track` |

On a v1 server, `js/store.js` estimates `int`/`lead` from track progress and treats `bat` as `null`.

## Live positions: `/api/ws?v=3`

- Type 3 is a v2 fast frame with 3 more bytes per car (22 B): `<BbB>` battery u8 (÷255), ERS int8 (×150/127 kW), and flags u8.
- Flags: 1 DRS open, 2 deploying, 4 harvesting, 8 in pit lane, 16 retired, 32 penalty.
- The client asks for `v=3`. If the first message is JSON text (the server doesn't know v3), it reconnects with `v=2`. If the socket fails, it falls back to polling `/api/snapshot`.

## Events (in snapshots, `/api/replay/ID/events`) → `events.json`, `events-<id>.json`

`{id, t, kind, text, car?, lap?}`. Banner mapping is in `js/ui/broadcast.js` (`bannerFor`). Kinds it styles:

- `overtake`
- `deploy` / `attack`
- `sc` (text with "IN THIS LAP" means the safety car is ending)
- `rain` / `weather`
- `fastest`
- `pit` (pit-stop time)
- `crash` / `contact`
- `retired`
- `penalty`
- `start`
- `flag`
- `results`
- `quali`
- `track`

Sending `car` (the car id) lets overtake and deploy banners take that team's colour.

## REST

| Endpoint | Fixture | Shape |
|---|---|---|
| `GET /api/schedule` | `schedule.json` | `{now, races:[{race_id, quali_at, reveal_at, type}], phase, revealed}` (fixture times are shifted to "now" on the 90-min grid) |
| `GET /api/standings?season=YYYY-MM` | `standings.json` | `{season, races:[ids], drivers:[row], constructors:[row]}`; row = `{name, pos, points, wins, podiums, starts, finishes:[pos or null], history:[{race_id, points, total}]}` |
| `GET /api/standings?season=all` | `standings-alltime.json` | `{races:n, drivers, constructors}` |
| `GET /api/races` | `races.json` | `{races:[ids]}` |
| `GET /api/results?race=ID` | `results/<ID>.json` | `{results:{race_id, type, laps, rows:[{car, owner, laps, time, penalty, progress, best, stops, api, pos, classified, points, fastest_lap}], fastest:{car, time}}, quali:{race_id, times, grid:[{pos, car, owner}]}}` |
| `GET /api/replay/ID/events` | `events-<ID>.json` | array of events (above) |
| `POST /api/my/setup` | — | `{levels:{downforce, drag, battery, tyres, weight}, locked}` |
| `GET /api/track` | `track.json` | Classic geometry, captured from a local server |

### Asks for the backend

These would let the UI drop its fallbacks:

- Add `color` (and `api`) per team to standings. Today the client takes colours from the live cars, or a stable palette.
- Add `length_km` and `turns` to results and schedule entries once tracks are revealed (shown on schedule cards).
- Add `lap` on events (used by the race-control timeline).
