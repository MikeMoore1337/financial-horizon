"""Opt-in Web Push. The auth database contains delivery metadata only."""
import asyncio
import base64
import logging
import os
import re
import time
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse
from sqlalchemy import text


from .db import finance_transaction
from .ledger_service import _is_obligation_occurrence

LOG = logging.getLogger(__name__)
# No arbitrary origins, redirects, proxy environment or URL credentials.
TARGET = re.compile(
    r"https://(?:web\.push\.apple\.com|(?:[a-z0-9-]+\.)?push\.apple\.com|"
    r"fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com)"
    r"/[A-Za-z0-9_:.~%/-]{8,2048}"
)


def initialize(db):
    db.execute("""CREATE TABLE IF NOT EXISTS fh_web_push(
        endpoint TEXT PRIMARY KEY, session_hash TEXT NOT NULL REFERENCES sessions(hash) ON DELETE CASCADE,
        profile TEXT NOT NULL, zone TEXT NOT NULL, hour INTEGER NOT NULL,
        last_day TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1,
        pending_until INTEGER NOT NULL DEFAULT 0, UNIQUE(session_hash,profile))""")


def due(session, profile, today):
    prefs = session.execute(text(
        "SELECT payment_reminders FROM planner_preferences WHERE profile_id=:p"
    ), {"p": profile}).scalar_one_or_none()
    if prefs is not None and not prefs.get("enabled"):
        return False
    leads = (prefs or {}).get("daysBefore", [1, 3, 7])
    rows = session.execute(text("""
        SELECT id,starts_on,recurrence_unit,recurrence_every,amount_minor
        FROM obligations WHERE profile_id=:p AND deleted_at IS NULL
          AND direction='expense' AND starts_on<=:last
    """), {"p": profile, "last": today + timedelta(days=7)}).all()
    if not rows:
        return False
    paid = {(oid, day): amount for oid, day, amount in session.execute(text("""
        SELECT obligation_id,occurrence_on,sum(amount_minor)
        FROM settlements WHERE profile_id=:p AND voided_at IS NULL GROUP BY 1,2
    """), {"p": profile})}
    for oid, start, unit, every, amount in rows:
        for delta in [0, *leads, -1]:
            day = today + timedelta(days=delta)
            if (_is_obligation_occurrence(start, unit, every, day)
                    and paid.get((oid, day), 0) < amount):
                return True
    return False


def sender(pem, subject):
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from joserfc import jwt
    from joserfc.jwk import ECKey
    private = serialization.load_pem_private_key(pem, password=None)
    if not isinstance(private, ec.EllipticCurvePrivateKey) or not isinstance(private.curve, ec.SECP256R1):
        raise ValueError("Expected VAPID P-256")
    raw = private.public_key().public_bytes(serialization.Encoding.X962,
                                           serialization.PublicFormat.UncompressedPoint)
    public = base64.urlsafe_b64encode(raw).decode().rstrip("=")
    key = ECKey.import_key(pem)

    def send(endpoint):
        if not TARGET.fullmatch(endpoint):
            raise ValueError("Unsupported push service")
        token = jwt.encode({"alg": "ES256", "typ": "JWT"}, {
            "aud": "https://" + urlsplit(endpoint).netloc,
            "exp": int(time.time()) + 3600, "sub": subject,
        }, key)
        # Empty push: all visible strings are local to the service worker.
        # Direct transport avoids httpx INFO logging of the private endpoint URL.
        with httpx.HTTPTransport(trust_env=False) as client:
            request = httpx.Request("POST", endpoint, content=b"", headers={
                "Authorization": f"vapid t={token}, k={public}", "TTL": "300",
                "Topic": "fh-reminder",
            }, extensions={"timeout": httpx.Timeout(5).as_dict()})
            response = client.handle_request(request)
            response.close()
            return response.status_code
    return public, send


def tick(store, engine, send, now):
    with store._db() as db:
        db.execute("""DELETE FROM fh_web_push WHERE NOT EXISTS (
            SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id
            WHERE s.hash=fh_web_push.session_hash AND s.revoked_at IS NULL
            AND s.expires_at>? AND u.disabled=0)""", (int(now.timestamp()),))
        entries = db.execute("""SELECT endpoint,session_hash,profile,zone,hour,last_day,user_id
            FROM fh_web_push JOIN sessions ON sessions.hash=session_hash WHERE active=1""").fetchall()
        for endpoint, sid, profile, zone, hour, last, actor in entries:
            try:
                local = now.astimezone(ZoneInfo(zone))
                day = local.date().isoformat()
                if local.hour != hour or last >= day:
                    continue
                p = UUID(profile)
                with finance_transaction(engine, verified_user_id=actor, profile_id=p) as session:
                    # Same forced RLS as the financial journal, including revoked membership.
                    if not session.execute(text("SELECT 1 FROM finance_profiles WHERE id=:p"),
                                           {"p": p}).scalar():
                        db.execute("DELETE FROM fh_web_push WHERE endpoint=? AND session_hash=?", (endpoint, sid))
                        continue
                    if not due(session, p, local.date()):
                        continue
                # One device-level summary per local day across concurrent workers.
                claim = db.execute("""UPDATE fh_web_push SET last_day=?,pending_until=? WHERE active=1 AND endpoint=?
                    AND session_hash=? AND profile=? AND zone=? AND hour=? AND last_day<?
                    AND EXISTS(SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id
                        WHERE s.hash=? AND s.revoked_at IS NULL AND s.expires_at>? AND u.disabled=0
                        AND (u.verified_at IS NOT NULL OR EXISTS(
                            SELECT 1 FROM oauth_identities o WHERE o.user_id=u.id)))""",
                                   (day, int(store.now()) + 300, endpoint, sid, profile, zone, hour, day, sid, int(store.now())))
                if claim.rowcount == 1:
                    status = send(endpoint)
                    if status in (404, 410):
                        db.execute("DELETE FROM fh_web_push WHERE endpoint=? AND session_hash=?", (endpoint, sid))
                    elif not 200 <= status < 300:
                        LOG.warning("push delivery rejected status=%d", status)
            except Exception:
                LOG.warning("push delivery unavailable")


def allow_display(store, engine, cookie_value, endpoint):
    from backend.fh_email_auth.security import token_hash
    user = store.current(cookie_value)
    if not user or not isinstance(endpoint, str) or not TARGET.fullmatch(endpoint):
        return False
    sid = token_hash(cookie_value)
    with store._db() as db:
        row = db.execute("""SELECT profile,zone FROM fh_web_push
            WHERE session_hash=? AND endpoint=? AND active=1 AND pending_until>?""",
                         (sid, endpoint, int(store.now()))).fetchone()
        if not row:
            return False
        profile = UUID(row[0])
        day = datetime.now(ZoneInfo(row[1])).date()
        with finance_transaction(engine, verified_user_id=user["id"], profile_id=profile) as session:
            if not due(session, profile, day):
                return False
        return db.execute("""UPDATE fh_web_push SET pending_until=0 WHERE session_hash=? AND endpoint=?
            AND profile=? AND active=1 AND pending_until>? AND EXISTS (
            SELECT 1 FROM sessions WHERE hash=? AND revoked_at IS NULL AND expires_at>?)""",
                          (sid, endpoint, row[0], int(store.now()), sid, int(store.now()))).rowcount == 1


def mount(app, router, store, engine, origin, scope, guard, rate, cookie):
    enabled = os.getenv("FH_WEB_PUSH") == "on"
    public = None
    if enabled:
        public, send = sender(Path(os.environ["FH_VAPID_KEY_FILE"]).read_bytes(), origin)
        previous = app.router.lifespan_context

        @asynccontextmanager
        async def lifespan(application):
            async with previous(application) as state:
                with store._db() as db:
                    initialize(db)
                stop = asyncio.Event()

                async def run():
                    while not stop.is_set():
                        try:
                            await asyncio.to_thread(tick, store, engine, send, datetime.now(timezone.utc))
                        except Exception:
                            LOG.warning("push dispatcher unavailable")
                        try:
                            await asyncio.wait_for(stop.wait(), 60)
                        except asyncio.TimeoutError:
                            continue
                task = asyncio.create_task(run())
                try:
                    yield state
                finally:
                    stop.set()
                    await task
        app.router.lifespan_context = lifespan

    @router.post("/reminders")
    def preferences(request: Request, body: dict):
        guard(request, origin)
        rate(request, "finance-write")
        if body.get("action") == "display":
            show = enabled and allow_display(store, engine, request.cookies.get(cookie), body.get("endpoint"))
            return JSONResponse({"show": show}, headers={"Cache-Control": "private, no-store"})
        verified = scope(request)
        profile = str(verified.profile_id)
        if (request.headers.getlist("x-fh-expected-actor") != [verified.user_id] or
                request.headers.getlist("x-fh-expected-profile") != [profile]):
            raise HTTPException(403)
        result = {"publicKey": public, "enabled": False}
        if enabled:
            from backend.fh_email_auth.security import token_hash
            sid = token_hash(request.cookies[cookie])
            op = body.get("action")
            with store._db() as db:
                if op == "off":
                    db.execute("UPDATE fh_web_push SET active=0,pending_until=0 WHERE session_hash=? AND profile=?", (sid, profile))
                elif op == "on":
                    endpoint, zone, hour = body.get("endpoint"), body.get("zone"), body.get("hour")
                    if (not isinstance(endpoint, str) or not TARGET.fullmatch(endpoint)
                            or type(hour) is not int or not 0 <= hour <= 23
                            or not isinstance(zone, str) or len(zone) > 80):
                        raise HTTPException(422)
                    try:
                        ZoneInfo(zone)
                    except (ZoneInfoNotFoundError, ValueError):
                        raise HTTPException(422) from None
                    db.execute("BEGIN IMMEDIATE")
                    db.execute("""DELETE FROM fh_web_push WHERE endpoint=? AND NOT EXISTS (
                        SELECT 1 FROM sessions WHERE hash=fh_web_push.session_hash
                        AND revoked_at IS NULL AND expires_at>?)""", (endpoint, int(store.now())))
                    if db.execute("""SELECT 1 FROM fh_web_push WHERE endpoint=? AND active=1
                        AND (session_hash<>? OR profile<>?)""", (endpoint, sid, profile)).fetchone():
                        db.rollback()
                        raise HTTPException(409)
                    db.execute("DELETE FROM fh_web_push WHERE session_hash=? AND profile=? AND endpoint<>?",
                               (sid, profile, endpoint))
                    db.execute("""INSERT INTO fh_web_push(endpoint,session_hash,profile,zone,hour)
                        VALUES(?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET
                        session_hash=excluded.session_hash,profile=excluded.profile,
                        zone=excluded.zone,hour=excluded.hour,active=1,pending_until=0,
                        last_day=CASE WHEN profile=excluded.profile THEN last_day ELSE '' END""", (endpoint, sid, profile, zone, hour))
                    db.commit()
                elif op != "status":
                    raise HTTPException(422)
                row = db.execute("SELECT zone,hour,endpoint FROM fh_web_push WHERE active=1 AND session_hash=? AND profile=?",
                                 (sid, profile)).fetchone()
                if row and row[2] == body.get("endpoint"):
                    result.update(enabled=True, zone=row[0], hour=row[1])
        return JSONResponse(result, headers={"Cache-Control": "private, no-store"})
