"""Site analytics: what people do on the site (sessions, pages, clicks, camera / car choices, errors).

The browser batches events (static/js/track.js) and POSTs them to /api/t as text/plain JSON (a "simple"
request: no CORS preflight, and navigator.sendBeacon works on the way out):

    {"tok": <login token or absent>, "sid": <tab session id>, "vid": <visitor id, kept in localStorage>,
     "ev": [{"k": kind, "t": client ms, "p": path, ...}, ...]}

Each event becomes one JSON line in DATA_DIR/analytics/YYYY-MM-DD.jsonl (UTC day), with the server's time,
the logged-in user the token belongs to (the token itself is never stored) and a salted hash of the IP
(never the raw address). Nothing anyone types is sent: the client describes inputs by type/name only.
"""
import datetime
import hashlib
import json
import math
import os
import re
import secrets
import threading
import time

KINDS = {"start", "load", "page", "seen", "click", "key", "act", "vis", "beat", "conn", "err", "end"}
MAX_BODY = 64_000          # bytes per batch
MAX_EVENTS = 200           # events per batch
MAX_LINE = 4_000           # bytes per stored event
PER_MIN = 30               # batches per minute from one address
DAY_CAP = 200_000_000      # stop writing a day's file past this (the volume is shared with the replays)
KEEP_DAYS = 90
ID = re.compile(r"^[A-Za-z0-9_-]{6,40}$")
DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")
SERVER_KEYS = ("ts", "u", "ip", "sid", "vid", "ua")


def _clean(v, depth=0):
    """A JSON-safe, size-capped copy of a client value (None if it can't be kept)."""
    if v is None or isinstance(v, bool):
        return v
    if isinstance(v, int):
        return v if abs(v) < 1e15 else None
    if isinstance(v, float):
        return round(v, 4) if math.isfinite(v) else None
    if isinstance(v, str):
        return v[:300]
    if isinstance(v, list) and depth < 2:
        return [x for x in (_clean(x, depth + 1) for x in v[:20]) if x is not None]
    if isinstance(v, dict) and depth < 2:
        out = {}
        for k, x in list(v.items())[:30]:
            if isinstance(k, str) and len(k) <= 24:
                x = _clean(x, depth + 1)
                if x is not None:
                    out[k] = x
        return out
    return None


class Analytics:
    def __init__(self, folder, clock=time.time):
        self.dir = folder
        self.clock = clock
        self.lock = threading.Lock()
        self.recent = {}        # ip hash -> batch times in the last minute
        self._salt = None

    def salt(self):
        if self._salt is None:
            os.makedirs(self.dir, exist_ok=True)
            fp = os.path.join(self.dir, ".salt")
            try:
                with open(fp) as f:
                    self._salt = f.read().strip()
            except FileNotFoundError:
                self._salt = secrets.token_hex(16)
                with open(fp, "w") as f:
                    f.write(self._salt)
        return self._salt

    def ip_hash(self, ip):
        return hashlib.sha256((self.salt() + "|" + (ip or "")).encode()).hexdigest()[:12]

    def path(self, day):
        return os.path.join(self.dir, day + ".jsonl")

    def ingest(self, body, user=None, ip="", ua=""):
        """Store one batch. -> number of events kept (raises ValueError on a malformed batch, PermissionError
        when this address sends too fast)."""
        if not isinstance(body, dict) or not isinstance(body.get("ev"), list):
            raise ValueError("need {ev: [...]}")
        now = self.clock()
        iph = self.ip_hash(ip)
        with self.lock:
            ts = [t for t in self.recent.get(iph, []) if now - t < 60]
            if len(ts) >= PER_MIN:
                raise PermissionError("slow down")
            ts.append(now)
            self.recent[iph] = ts
            if len(self.recent) > 5000:   # forget quiet addresses
                self.recent = {k: v for k, v in self.recent.items() if v and now - v[-1] < 60}
        sid = body.get("sid") if isinstance(body.get("sid"), str) and ID.match(body["sid"]) else None
        vid = body.get("vid") if isinstance(body.get("vid"), str) and ID.match(body["vid"]) else None
        lines = []
        for e in body["ev"][:MAX_EVENTS]:
            e = _clean(e)
            if not isinstance(e, dict) or e.get("k") not in KINDS or not isinstance(e.get("t"), (int, float)):
                continue
            for k in SERVER_KEYS:
                e.pop(k, None)
            rec = {"ts": round(now, 3), "u": user, "ip": iph, "sid": sid, "vid": vid}
            if e["k"] == "start":
                rec["ua"] = (ua or "")[:300]
            rec.update(e)
            line = json.dumps(rec, separators=(",", ":"))
            if len(line) <= MAX_LINE:
                lines.append(line)
        if not lines:
            return 0
        day = datetime.datetime.fromtimestamp(now, datetime.timezone.utc).strftime("%Y-%m-%d")
        fp = self.path(day)
        with self.lock:
            os.makedirs(self.dir, exist_ok=True)
            try:
                if os.path.getsize(fp) > DAY_CAP:
                    return 0
            except FileNotFoundError:
                pass
            with open(fp, "a") as f:
                f.write("\n".join(lines) + "\n")
        return len(lines)

    def days(self):
        """-> {day: bytes} for every stored day."""
        try:
            names = os.listdir(self.dir)
        except FileNotFoundError:
            return {}
        return {n[:-6]: os.path.getsize(os.path.join(self.dir, n)) for n in sorted(names)
                if n.endswith(".jsonl") and DAY.match(n[:-6])}

    def read(self, day, off=0, limit=16_000_000):
        """-> (whole lines of one day's file from byte `off`, the offset to ask for next time)."""
        if not DAY.match(day or ""):
            raise ValueError("day=YYYY-MM-DD")
        try:
            with open(self.path(day), "rb") as f:
                f.seek(0, 2)
                size = f.tell()
                off = max(0, min(int(off), size))
                f.seek(off)
                data = f.read(limit)
        except FileNotFoundError:
            return b"", 0
        if len(data) == limit:
            data = data[:data.rfind(b"\n") + 1]
        return data, off + len(data)

    def prune(self, keep_days=KEEP_DAYS):
        cut = datetime.datetime.fromtimestamp(self.clock() - keep_days * 86400, datetime.timezone.utc).strftime("%Y-%m-%d")
        gone = 0
        for day in self.days():
            if day < cut:
                try:
                    os.remove(self.path(day))
                    gone += 1
                except OSError:
                    pass
        return gone
