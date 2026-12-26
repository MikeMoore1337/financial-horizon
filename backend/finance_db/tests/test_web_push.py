"""Synthetic endpoints only. No external delivery."""
from contextlib import contextmanager
from datetime import datetime, date, timezone
import sqlite3

import pytest
from backend.finance_db import web_push as push


def test_vapid_empty_delivery(monkeypatch):
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    pem = ec.generate_private_key(ec.SECP256R1()).private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
    public, send = push.sender(pem, "https://example.test")
    requests = []

    def accept(self, request):
        requests.append(request)
        return push.httpx.Response(201)

    monkeypatch.setattr(push.httpx.HTTPTransport, "handle_request", accept)
    for endpoint in ("https://example.test/123456789", "http://fcm.googleapis.com/123456789",
                     "https://web.push.apple.com.example.test/123456789"):
        with pytest.raises(ValueError):
            send(endpoint)
    assert send("https://web.push.apple.com/QWERTY123") == 201
    assert len(requests) == 1 and not requests[0].content
    assert requests[0].headers["authorization"].endswith("k=" + public)


def test_dispatch_scoped_session_and_dedup(monkeypatch):
    db = sqlite3.connect(":memory:", isolation_level=None)
    db.executescript("""
        CREATE TABLE users(id,disabled,verified_at);
        CREATE TABLE oauth_identities(user_id);
        CREATE TABLE sessions(hash TEXT PRIMARY KEY,user_id,revoked_at,expires_at);
        INSERT INTO users VALUES('actor',0,1);
        INSERT INTO sessions VALUES('s','actor',NULL,2100000000);
    """)
    push.initialize(db)
    db.execute("""INSERT INTO fh_web_push(endpoint,session_hash,profile,zone,hour)
        VALUES('synthetic','s','10000000-0000-4000-8000-000000000001','Europe/Moscow',9)""")
    now = datetime(2026, 12, 21, 6, tzinfo=timezone.utc)

    class Store:
        @contextmanager
        def _db(self):
            yield db

        def now(self):
            return now.timestamp()

    class Session:
        allowed = True

        def execute(self, *args):
            return self

        def scalar(self):
            return self.allowed

    @contextmanager
    def transaction(engine, verified_user_id, profile_id):
        assert verified_user_id == "actor"
        yield Session()

    monkeypatch.setattr(push, "finance_transaction", transaction)
    monkeypatch.setattr(push, "due", lambda *args: True)
    sent = []

    def dispatch(instant):
        push.tick(Store(), None, lambda target: sent.append(target) or 201, instant)

    dispatch(now.replace(hour=5))
    assert not sent
    dispatch(now)
    dispatch(now)
    assert sent == ["synthetic"]
    Session.allowed = False
    dispatch(now.replace(day=22))
    assert not db.execute("SELECT * FROM fh_web_push").fetchall()
    db.execute("""INSERT INTO fh_web_push(endpoint,session_hash,profile,zone,hour)
        VALUES('synthetic','s','10000000-0000-4000-8000-000000000001','Europe/Moscow',9)""")
    Session.allowed = True
    db.execute("UPDATE sessions SET revoked_at=1")
    dispatch(now.replace(day=23))
    assert sent == ["synthetic"]
    db.close()


@pytest.mark.parametrize("offset,paid,enabled,expected", [
    (1, 0, True, True), (2, 0, True, False), (1, 100, True, False),
    (-1, 50, True, True), (0, 0, False, False), (0, 50, True, True),
])
def test_calendar(offset, paid, enabled, expected):
    today = date(2026, 12, 10)
    event = today + push.timedelta(days=offset)

    class Session:
        def execute(self, query, params):
            if "settlements" in str(query):
                return [(1, event, paid)]
            return self

        def scalar_one_or_none(self):
            return {"enabled": enabled, "daysBefore": [1]}

        def all(self):
            return [(1, event, "none", 1, 100)]
    assert push.due(Session(), None, today) is expected


def test_subscription_and_display(tmp_path, monkeypatch):
    from fastapi import FastAPI, APIRouter
    from fastapi.testclient import TestClient
    from types import SimpleNamespace
    from uuid import uuid4
    from backend.fh_email_auth.security import token_hash

    clock = 1800000000
    profile = uuid4()
    endpoint = "https://web.push.apple.com/synthetic"
    db = sqlite3.connect(":memory:", isolation_level=None, check_same_thread=False)
    db.execute("CREATE TABLE sessions(hash TEXT PRIMARY KEY, expires_at, revoked_at, user_id)")
    for sid in ("one", "two"):
        db.execute("INSERT INTO sessions VALUES(?,?,NULL,'a')", (token_hash(sid), clock+100))

    class Store:
        @contextmanager
        def _db(self):
            yield db

        def now(self):
            return clock

        def current(self, value):
            return {"id": "a"} if value == "one" else None

    @contextmanager
    def transaction(*args, **kwargs):
        yield None

    def noop(*args):
        return None

    monkeypatch.setenv("FH_WEB_PUSH", "on")
    monkeypatch.setenv("FH_VAPID_KEY_FILE", __file__)
    monkeypatch.setattr(push, "sender", lambda *_: ("public", noop))
    monkeypatch.setattr(push, "tick", noop)
    monkeypatch.setattr(push, "finance_transaction", transaction)
    monkeypatch.setattr(push, "due", lambda *_: True)
    app = FastAPI()
    router = APIRouter()
    push.mount(app, router, Store(), None, "https://example.test",
               lambda _: SimpleNamespace(profile_id=profile, user_id="a"), noop, noop, "session")
    app.include_router(router)
    with TestClient(app) as client:
        def post(action, sid="one"):
            return client.post("/reminders", headers={"cookie": "session="+sid,
                               "x-fh-expected-actor": "a", "x-fh-expected-profile": str(profile)},
                               json={"action": action, "endpoint": endpoint, "hour": 9, "zone": "UTC"})
        assert post("on").json()["enabled"]
        assert post("on", "two").status_code == 409
        db.execute("UPDATE fh_web_push SET pending_until=?,last_day='2026-12-01'", (clock+5,))
        assert not post("display", "two").json()["show"]
        assert post("display").json()["show"]
        assert not post("display").json()["show"]
        db.execute("UPDATE fh_web_push SET pending_until=?", (clock+5,))
        assert not post("off").json()["enabled"]
        assert not post("display").json()["show"]
        assert post("on").json()["enabled"]
        assert db.execute("SELECT last_day FROM fh_web_push").fetchone()[0] == "2026-12-01"
    db.close()
