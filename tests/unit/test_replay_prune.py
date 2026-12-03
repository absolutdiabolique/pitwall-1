"""Replay retention: old telemetry chunks and v1 firehose files go; results, events, track and the index stay."""
import json
import os
import time

import server as S


def _touch(p, age_days, data=b"x" * 1000):
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "wb") as f:
        f.write(data)
    t = time.time() - age_days * 86400
    os.utime(p, (t, t))


def test_prune_keeps_results_and_recent_replays(tmp_path, monkeypatch):
    monkeypatch.setattr(S, "DATA_DIR", str(tmp_path))
    monkeypatch.setattr(S, "REPLAY_DIR", str(tmp_path / "replay"))
    monkeypatch.setattr(S, "REPLAY_DAYS", 7.0)
    old, new = tmp_path / "races" / "2026-11-01-0800", tmp_path / "races" / "2026-12-02-2100"
    for r, age in ((old, 30), (new, 1)):
        for n in range(3):
            _touch(str(r / "replay" / ("%d.jsonl.gz" % n)), age)
        (r / "replay" / "index.json").write_text(json.dumps({"race_id": r.name, "chunks": [{"i": 0}]}))
        (r / "replay" / "events.jsonl").write_text("{}\n")
        (r / "results.json").write_text("[]")
    _touch(str(tmp_path / "replay" / "frames-20261101.jsonl.gz"), 30)
    _touch(str(tmp_path / "replay" / "frames-20261202.jsonl.gz"), 1)
    _touch(str(tmp_path / "replay" / "cars.jsonl"), 30)

    assert S.prune_replays() == 4000
    assert not any(f.endswith(".gz") for f in os.listdir(old / "replay"))
    assert json.loads((old / "replay" / "index.json").read_text())["expired"] is True
    assert (old / "replay" / "events.jsonl").exists() and (old / "results.json").exists()
    assert len([f for f in os.listdir(new / "replay") if f.endswith(".gz")]) == 3
    assert "expired" not in json.loads((new / "replay" / "index.json").read_text())
    assert sorted(os.listdir(tmp_path / "replay")) == ["cars.jsonl", "frames-20261202.jsonl.gz"]
    assert S.prune_replays() == 0
