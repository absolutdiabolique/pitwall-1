"""PITWALL Rally: a separate division. Point-to-point stages through forests, with jumps, crests, narrow gaps
between trees and changing surfaces. Cars have four-wheel suspension and a full 3-D rigid body, so they can get
airborne, land, roll over and slide sideways (drift) on loose surfaces.

  rally/stage.py    stage generator + terrain / surface / tree queries + pace notes
  rally/car.py      the car: 3-D rigid body, suspension, tyres per surface, engine + gearbox, damage
  rally/sim.py      the event: start list, stage clock, splits, recoveries, penalties, standings
  rally/bots.py     bot processes (one per team, the same JSON-lines protocol as the Grand Prix)
  rally/botview.py  each bot's state (built inside the bot process)
  rally/runner.py   the bot process
  rally/server.py   the rally server (localhost; the main server relays /rally/api/* to it)
"""
