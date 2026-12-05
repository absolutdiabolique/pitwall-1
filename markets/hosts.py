"""Maker script processes (makerrunner.py), one per maker, run in the same sandbox as bots.

The server asks for quotes with ask(market, state); replies arrive on a reader thread and go straight to the
exchange (Markets.quote, or Markets.suspend on an error). A host that stops answering is restarted with backoff and
its books are pulled until it answers again.
"""
import json
import os
import subprocess
import threading
import time

HANG_S = 3.0        # no reply for this long = restart


class MakerHost:
    def __init__(self, user, path, markets, command, popen_extra, env, send_code, cwd):
        self.user, self.path = user, path
        self.markets = markets
        self.command, self.popen_extra, self.env, self.send_code, self.cwd = command, popen_extra, env, send_code, cwd
        self.proc = None
        self.gen = 0
        self.alive = False
        self.waiting = {}       # market -> time asked
        self.backoff = 0.0
        self.retry_at = 0.0     # start on the first ask()
        self.error = None
        self.log = []
        self.ms = None
        self.lock = threading.Lock()

    def spawn(self):
        self.kill()
        self.retry_at = None
        self.gen += 1
        gen = self.gen
        self.waiting = {}
        self.error = None
        try:
            self.proc = subprocess.Popen(self.command(self.path), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                         stderr=subprocess.PIPE, cwd=self.cwd, text=True, bufsize=1, env=self.env(),
                                         **self.popen_extra())
        except Exception as e:
            self.error = "failed to start: %s" % e
            return
        init = {"type": "init"}
        if self.send_code():
            try:
                with open(self.path) as f:
                    init["code"] = f.read()
            except OSError as e:
                init["code"] = "raise RuntimeError(%r)" % ("could not read script: %s" % e)
        try:
            self.proc.stdin.write(json.dumps(init) + "\n")
            self.proc.stdin.flush()
        except Exception as e:
            self.error = "init failed: %s" % e
            return
        self.alive = True
        threading.Thread(target=self._reader, args=(self.proc, gen), daemon=True).start()
        threading.Thread(target=self._stderr, args=(self.proc, gen), daemon=True).start()

    def _reader(self, proc, gen):
        for line in proc.stdout:
            if gen != self.gen:
                return
            try:
                msg = json.loads(line)
            except Exception:
                continue
            if msg.get("type") == "ready":
                self.backoff = 0.0
                if msg.get("log"):
                    self._note(msg["log"])
                continue
            if msg.get("type") == "fatal":
                self.error = msg.get("error", "script failed to load")
                continue
            mid = msg.get("market")
            self.waiting.pop(mid, None)
            if msg.get("error"):
                self.error = msg["error"]
                self.markets.suspend(mid, self.user, msg["error"][-300:])
            elif isinstance(msg.get("p"), dict):
                self.error = None
                self.ms = msg.get("ms")
                self.markets.quote(mid, self.user, msg["p"], msg.get("depth"))
        if gen == self.gen:
            self.alive = False
            self.backoff = min(60.0, self.backoff * 2 or 2.0)
            self.retry_at = time.time() + self.backoff

    def _stderr(self, proc, gen):
        for line in proc.stderr:
            if gen != self.gen:
                return
            self._note("[stderr] " + line.rstrip())

    def _note(self, text):
        with self.lock:
            self.log = (self.log + [x for x in str(text).splitlines() if x])[-20:]

    def ask(self, market, state):
        """Request a quote; skipped while the last request for this market is still out."""
        now = time.time()
        if not self.alive:
            if self.retry_at is not None and now >= self.retry_at:
                self.retry_at = None
                self.spawn()
            return
        if any(now - t > HANG_S for t in self.waiting.values()):
            self.error = "quote() didn't answer in %d s: restarted" % HANG_S
            for mid in list(self.waiting):
                self.markets.suspend(mid, self.user, self.error)
            self.spawn()
            return
        if market in self.waiting:
            return
        self.waiting[market] = now
        try:
            self.proc.stdin.write(json.dumps({"type": "quote", "market": market, "state": state}) + "\n")
            self.proc.stdin.flush()
        except Exception as e:
            self.alive = False
            self.error = "pipe broken: %s" % e
            self.retry_at = now + 2.0

    def status(self):
        with self.lock:
            return {"alive": self.alive, "error": self.error, "ms": self.ms, "log": list(self.log)}

    def kill(self):
        self.gen += 1
        self.alive = False
        if self.proc:
            try:
                self.proc.kill()
                self.proc.wait(timeout=2)
            except Exception:
                pass
            self.proc = None
