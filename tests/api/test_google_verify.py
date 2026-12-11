"""Sign in with Google: sign-up, log-in, verifying an old account, one Google account per Pitwall account, unverified
accounts can't send coins, and trusted players (drdre) are verified for good and can't be kicked."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import pytest

from tests.api.test_http import ROOT, free_port, get, post

CLIENT = "test-client.apps.googleusercontent.com"


def tok(sub):
    return "header0000000000.%s.signature000000000" % sub


def pw_account(salt, pw, created):
    import hashlib
    return {"admin": False, "color": None, "salt": salt, "created": created,
            "hash": hashlib.pbkdf2_hmac("sha256", pw.encode(), bytes.fromhex(salt), 200_000).hex()}


class FakeGoogle(BaseHTTPRequestHandler):
    """tokeninfo stand-in: tok(sub) is a valid sign-in by Google account <sub>; tok('bad') is rejected;
    tok('other-<sub>') is a valid token made for some other site."""
    def do_GET(self):
        tok = parse_qs(urlparse(self.path).query).get("id_token", [""])[0]
        sub = tok.split(".")[1] if tok.count(".") == 2 else "bad"
        if sub == "bad":
            self.send_response(400); self.end_headers(); self.wfile.write(b'{"error":"invalid_token"}'); return
        aud = "someone-else" if sub.startswith("other-") else CLIENT
        body = json.dumps({"aud": aud, "iss": "https://accounts.google.com", "sub": sub, "email_verified": "true",
                           "exp": str(int(time.time()) + 600)}).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(body)

    def log_message(self, *a):
        pass


@pytest.fixture(scope="module")
def server():
    yield from _server()


@pytest.fixture(scope="module")
def past_deadline():
    yield from _server(PITWALL_VERIFY_BY="2026-01-01T00:00:00Z")


def _server(**extra):
    g = ThreadingHTTPServer(("127.0.0.1", 0), FakeGoogle)
    threading.Thread(target=g.serve_forever, daemon=True).start()
    tmp = tempfile.mkdtemp()
    old = time.time() - 30 * 86400   # accounts from before Google sign-in: password only, unverified
    with open(os.path.join(tmp, "accounts.json"), "w") as f:
        json.dump({"oldie": pw_account("ab" * 16, "correct horse 42", old), "drdre": pw_account("cd" * 16, "dre password 1", old)}, f)
    port = free_port()
    env = dict(os.environ, PITWALL_DATA=tmp, PORT=str(port), PITWALL_CARS="3", PITWALL_NO_PREGEN="1", PITWALL_SAME_ORIGIN="1",
               PITWALL_PRACTICE="0", PITWALL_SUPPORT_PORT=str(free_port()), PITWALL_GOOGLE_CLIENT_ID=CLIENT, PITWALL_EXPORT_TOKEN="admintok",
               PITWALL_GOOGLE_TOKENINFO="http://127.0.0.1:%d/tokeninfo" % g.server_address[1], **extra)
    p = subprocess.Popen([sys.executable, "server.py"], cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    base = "http://127.0.0.1:%d" % port
    for _ in range(100):
        try:
            urllib.request.urlopen(base + "/api/track", timeout=1)
            break
        except Exception:
            time.sleep(0.1)
    yield base, tmp
    p.terminate()
    try:
        out = p.communicate(timeout=5)[0]
    except Exception:
        p.kill()
        out = ""
    g.shutdown()
    assert "Traceback" not in out, out[-3000:]
    shutil.rmtree(tmp, ignore_errors=True)


def admin_post(base, path, body):
    return post(base, path, body, token="admintok")


def test_google_signup_login_and_one_account_each(server):
    base, _ = server
    assert get(base, "/api/auth/config") == {"google_client_id": CLIENT, "google_signup_only": True, "verify_by": "2026-12-18T15:42:00Z"}
    code, r = post(base, "/api/signup", {"user": "pwonly", "password": "correct horse 42"})
    assert code == 403 and "Google" in r["error"]                       # password-only sign-ups are closed
    code, r = post(base, "/api/signup/google", {"user": "gina", "credential": tok("111")})
    assert code == 200 and r["user"] == "gina" and r["verified"], r
    assert get(base, "/api/me") is not None
    code, r = post(base, "/api/signup/google", {"user": "gina2", "credential": tok("111")})
    assert code == 409                                                  # same Google account: no second Pitwall account
    code, r = post(base, "/api/login/google", {"credential": tok("111")})
    assert code == 200 and r["user"] == "gina"
    code, r = post(base, "/api/login/google", {"credential": tok("222")})
    assert code == 404 and r.get("need_signup")
    assert post(base, "/api/login/google", {"credential": tok("bad")})[0] == 400
    assert post(base, "/api/login/google", {"credential": tok("other-1")})[0] == 400   # a token for another site
    code, r = post(base, "/api/login", {"user": "gina", "password": ""})
    assert code == 401                                                  # a Google account has no usable password




def login(base, user, pw):
    code, r = post(base, "/api/login", {"user": user, "password": pw})
    assert code == 200, r
    return r


def test_unverified_cant_send_and_verifying_fixes_it(server):
    base, _ = server
    r = login(base, "oldie", "correct horse 42")
    assert r["verified"] is False
    get(base, "/api/markets")                                           # wallets exist
    code, j = post(base, "/api/wallet/transfer", {"to": "drdre", "coins": 5}, token=r["token"])
    assert code == 403 and "verify" in j["error"]
    code, j = post(base, "/api/my/verify/google", {"credential": tok("111")}, token=r["token"])
    assert code == 409                                                  # gina's Google account can't verify oldie too
    code, j = post(base, "/api/my/verify/google", {"credential": tok("333")}, token=r["token"])
    assert code == 200 and j["verified"]
    code, j = post(base, "/api/my/verify/google", {"credential": tok("444")}, token=r["token"])
    assert code == 409                                                  # already verified with a different one
    code, j = post(base, "/api/wallet/transfer", {"to": "drdre", "coins": 5}, token=r["token"])
    assert code != 403 or "verify" not in j.get("error", ""), j         # past the Google gate (other guards may apply)
    assert post(base, "/api/login/google", {"credential": tok("333")})[1]["user"] == "oldie"


def test_trusted_player_is_verified_and_cant_be_kicked(server):
    base, tmp = server
    r = login(base, "drdre", "dre password 1")
    assert r["verified"] is True                                        # never linked Google, verified anyway
    code, j = post(base, "/api/wallet/transfer", {"to": "oldie", "coins": 5}, token=r["token"])
    assert code == 200, j                                               # no Google, age, reset or cap guards for drdre
    code, j = admin_post(base, "/api/admin/kick", {"user": "drdre"})
    assert code == 403 and "trusted" in j["error"]
    assert login(base, "drdre", "dre password 1")["user"] == "drdre"


def me(base, token):
    req = urllib.request.Request(base + "/api/me", headers={"Authorization": "Bearer " + token})
    return json.loads(urllib.request.urlopen(req, timeout=5).read())


def test_unverified_are_benched_after_the_deadline(past_deadline):
    base, _ = past_deadline
    r = login(base, "oldie", "correct horse 42")
    assert me(base, r["token"])["benched"] is True
    code, j = post(base, "/api/my/bot", {"code": "def drive(s):\n    return {}\n"}, token=r["token"])
    assert code == 403 and "benched" in j["error"]
    code, j = post(base, "/api/markets/trade", {"market": "x", "car": "y", "side": "buy", "coins": 1}, token=r["token"])
    assert code == 403 and "verify" in j["error"]
    dre = login(base, "drdre", "dre password 1")
    assert me(base, dre["token"])["benched"] is False                    # trusted: never benched
    assert post(base, "/api/my/verify/google", {"credential": tok("777")}, token=r["token"])[0] == 200
    assert me(base, r["token"])["benched"] is False                      # verifying lifts it
    code, j = post(base, "/api/my/bot", {"code": "def drive(s):\n    return {}\n"}, token=r["token"])
    assert code == 200, j
