"""Opt-in Web Push. The auth database contains delivery metadata only."""
import asyncio
import hashlib
from email.utils import parsedate_to_datetime
import json
from .alert_queue import delivery
from .assistant_alerts import Settings, signals, message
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


    db.execute("""CREATE TABLE IF NOT EXISTS fh_alert_options(
        endpoint TEXT PRIMARY KEY REFERENCES fh_web_push(endpoint) ON DELETE CASCADE,
        options TEXT NOT NULL, seen TEXT NOT NULL DEFAULT '{}',pending TEXT NOT NULL DEFAULT '{}',
        checked TEXT NOT NULL DEFAULT '', weekly TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 1)""")


def dispatch(db, engine, store, send, entry, local, option):
    endpoint,sid,profile,zone,hour,_,actor=entry
    raw,seen,checked,weekly,version=option
    cfg=Settings.model_validate_json(raw)
    day=local.date()
    scheduled=str(cfg.scheduled_day(local,hour))
    regular=cfg.matches(local,hour) and checked<scheduled
    summary=("weekly" in cfg.types and cfg.scheduled_day(local,cfg.weeklyHour).weekday()==cfg.weekday and
             cfg.matches(local,cfg.weeklyHour) and weekly<str(day))
    record=db.execute("SELECT pending FROM fh_alert_options WHERE endpoint=?",(endpoint,)).fetchone()
    pending=json.loads(record[0]) if record else {}
    retry=pending.get("retry")
    if retry and pending.get("day")==str(day):
        if retry>int(store.now()) or cfg.effective(local.hour)!=local.hour:
            return
        regular,summary=pending["regular"],pending["summary"]
    else:
        retry=None
    if not regular and not summary:
        return
    p=UUID(profile)
    live=signals(engine,actor,p,day,cfg) if regular else {}
    if summary:
        live.update(signals(engine,actor,p,day,cfg,True))
    old=json.loads(seen)
    fresh={key:v for key,v in live.items() if key not in old}
    if retry:
        fresh={key:live[key] for key in pending["keys"] if key in live}
        if not fresh:
            db.execute("UPDATE fh_alert_options SET pending='{}' WHERE endpoint=? AND version=?",(endpoint,version))
            return
    kept={key:stamp for key,stamp in old.items()
          if (stamp=="episode" and (not regular or key in live))
          or (stamp!="episode" and stamp>=str(day-timedelta(days=35)))}
    for key,(kind,_) in live.items():
        if retry and key not in fresh:
            continue
        kept[key]="episode" if kind in ("account","gap") else str(day)
    until=int(store.now())+300
    batch=pending.get("batch",pending["keys"]) if retry else list(fresh)
    db.execute("BEGIN IMMEDIATE")
    try:
        changed=db.execute("""UPDATE fh_alert_options SET seen=?,checked=?,weekly=?,version=version+1
             WHERE endpoint=? AND version=? AND options=? AND EXISTS(
             SELECT 1 FROM fh_web_push w JOIN sessions s ON s.hash=w.session_hash JOIN users u ON u.id=s.user_id
             WHERE w.endpoint=? AND w.profile=? AND w.session_hash=? AND w.active=1 AND w.pending_until<=?
             AND s.revoked_at IS NULL AND s.expires_at>? AND u.disabled=0
             AND (u.verified_at IS NOT NULL OR EXISTS(SELECT 1 FROM oauth_identities o WHERE o.user_id=u.id)))""",
             (json.dumps(kept),scheduled if regular else checked,str(day) if summary else weekly,
              endpoint,version,raw,endpoint,profile,sid,int(store.now()),int(store.now())))
        if changed.rowcount!=1 or not fresh:
            db.commit()
            return
        db.execute("UPDATE fh_alert_options SET pending=? WHERE endpoint=?",
                   (json.dumps(dict(keys=list(fresh),batch=batch,retry=until+1,day=str(day),regular=regular,summary=summary)),endpoint))
        db.execute("UPDATE fh_web_push SET pending_until=? WHERE endpoint=?",(until,endpoint))
        db.commit()
    except Exception:
        db.rollback()
        raise
    result=delivery(engine,actor,p,endpoint,batch,day,send)
    if not result:
        # Terminal claim or ambiguous delivery: never re-arm or block another window.
        db.execute("UPDATE fh_alert_options SET pending='{}' WHERE endpoint=? AND version=?",(endpoint,version+1))
        db.execute("UPDATE fh_web_push SET pending_until=0 WHERE endpoint=? AND session_hash=? AND profile=? AND pending_until=?",
                   (endpoint,sid,profile,until))
        return
    status,delay=result
    if not delay:
        db.execute("UPDATE fh_alert_options SET pending=? WHERE endpoint=? AND version=?",
                   (json.dumps(dict(keys=list(fresh),day=str(day),regular=regular,summary=summary)),endpoint,version+1))
    if delay:
        retry_data=dict(keys=list(fresh),batch=batch,day=str(day),regular=regular,summary=summary,
                        retry=int(store.now())+delay+1)
        db.execute("UPDATE fh_alert_options SET pending=? WHERE endpoint=? AND version=?",
                   (json.dumps(retry_data),endpoint,version+1))
        db.execute("UPDATE fh_web_push SET pending_until=0 WHERE endpoint=? AND session_hash=? AND profile=?",
                   (endpoint,sid,profile))
    if status in (404,410):
        db.execute("DELETE FROM fh_web_push WHERE endpoint=? AND session_hash=?",(endpoint,sid))
    elif not 200<=status<300:
        LOG.warning("push delivery rejected status=%d",status)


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
    rules=session.execute(text("SELECT payload FROM planning_rules WHERE profile_id=:p"),{"p":profile}).scalar_one_or_none() or {}
    monthly={}
    for (oid,date),value in paid.items():
        key=oid,date.replace(day=1)
        monthly[key]=monthly.get(key,0)+value
    for oid, start, unit, every, amount in rows:
        if str(oid) in rules.get("mutedServices",[]):
            continue
        for delta in [0, *leads, -1]:
            day = today + timedelta(days=delta)
            if (_is_obligation_occurrence(start, unit, every, day)
                    and (paid.get((oid,day),0) if unit=="week" else monthly.get((oid,day.replace(day=1)),0)) < amount):
                return True
    return False


class DeliveryStatus(int):
    delay=0


def response_status(code, header):
    result=DeliveryStatus(code)
    if code in (429,503) and header:
        try:
            delay=int(header) if header.isdecimal() else int(parsedate_to_datetime(header).timestamp()-time.time())+1
            result.delay=min(86400,max(0,delay))
        except (ValueError,TypeError,OverflowError,OSError):
            pass
    return result


def devices(db, user, profile, sid, now, remove=None):
    rows=db.execute("""SELECT w.endpoint,w.session_hash,w.zone,w.hour FROM fh_web_push w
        JOIN sessions s ON s.hash=w.session_hash WHERE w.profile=? AND s.user_id=? AND w.active=1
        AND s.revoked_at IS NULL AND s.expires_at>? AND w.session_hash<>?""",(profile,user,now,sid)).fetchall()
    result=[]
    for endpoint,session,zone,hour in rows:
        key=hashlib.sha256((user+profile+session+endpoint).encode()).hexdigest()[:24]
        if remove==key:
            db.execute("""UPDATE fh_web_push SET active=0,pending_until=0 WHERE endpoint=? AND session_hash=?
                AND profile=? AND EXISTS (SELECT 1 FROM sessions WHERE hash=? AND user_id=?)""",
                (endpoint,session,profile,session,user))
        else:
            result.append(dict(id=key,zone=zone,hour=hour))
    return result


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
            return response_status(response.status_code,response.headers.get("Retry-After"))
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
                option=db.execute("SELECT options,seen,checked,weekly,version FROM fh_alert_options WHERE endpoint=?",(endpoint,)).fetchone()
                if option:
                    dispatch(db,engine,store,send,(endpoint,sid,profile,zone,hour,last,actor),local,option)
                    continue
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


def allow_display(store, engine, cookie_value, endpoint, *, opening=False, visible=False):
    from backend.fh_email_auth.security import token_hash
    user = store.current(cookie_value)
    if not user or not isinstance(endpoint, str) or not TARGET.fullmatch(endpoint):
        return False
    sid = token_hash(cookie_value)
    with store._db() as db:
        row = db.execute("""SELECT profile,zone,pending_until FROM fh_web_push
            WHERE session_hash=? AND endpoint=? AND active=1 AND pending_until>?""",
                         (sid, endpoint, -1 if opening else int(store.now()))).fetchone()
        if not row:
            return False
        profile = UUID(row[0])
        day = datetime.now(ZoneInfo(row[1])).date()
        option=db.execute("SELECT options,pending,version FROM fh_alert_options WHERE endpoint=?",(endpoint,)).fetchone()
        body=None
        route="payments"
        if option:
            cfg=Settings.model_validate_json(option[0])
            pending=json.loads(option[1])
            local=datetime.now(ZoneInfo(row[1]))
            if pending.get("day")!=str(day) or cfg.effective(local.hour)!=local.hour:
                return False
            if pending.get("test"):
                with finance_transaction(engine,verified_user_id=user["id"],profile_id=profile) as session:
                    if not session.execute(text("SELECT 1 FROM finance_profiles WHERE id=:p"),{"p":profile}).scalar():
                        return False
                body="Проверочное уведомление."
            else:
                live={}
                for flag in ("regular","summary"):
                    if pending.get(flag):
                        live.update(signals(engine,user["id"],profile,day,cfg,flag=="summary"))
                valid={k:live[k] for k in pending.get("keys",[]) if k in live}
                if not valid:
                    return False
                body=message(valid,cfg.amounts and visible)
                kind=next(iter(valid.values()))[0] if len(valid)==1 else "weekly"
                route={"payment":"payments","late":"payments","income":"payments","renewal":"payments",
                       "category":"budgets","budget":"budgets","goal":"goals","gap":"cashflow","account":"cashflow"}.get(kind,"overview")
            if db.execute("SELECT version FROM fh_alert_options WHERE endpoint=?",(endpoint,)).fetchone()[0]!=option[2]:
                return False
        else:
            with finance_transaction(engine, verified_user_id=user["id"], profile_id=profile) as session:
                if not due(session, profile, day):
                    return False
        if opening:
            return route
        claimed=db.execute("""UPDATE fh_web_push SET pending_until=0 WHERE session_hash=? AND endpoint=?
            AND profile=? AND active=1 AND pending_until>? AND EXISTS (
            SELECT 1 FROM sessions WHERE hash=? AND revoked_at IS NULL AND expires_at>?)""",
                          (sid, endpoint, row[0], int(store.now()), sid, int(store.now()))).rowcount == 1


    return (body or True) if claimed else False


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
        if body.get("action")=="open":
            route=enabled and allow_display(store,engine,request.cookies.get(cookie),body.get("endpoint"),opening=True)
            return JSONResponse({"route":route or "overview"},headers={"Cache-Control":"private, no-store"})
        if body.get("action") == "display":
            show = enabled and allow_display(store, engine, request.cookies.get(cookie), body.get("endpoint"),visible=body.get("visible") is True)
            return JSONResponse({"show": bool(show), **({"body":show} if isinstance(show,str) else {})}, headers={"Cache-Control": "private, no-store"})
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
                if op=="disconnect":
                    if not isinstance(body.get("device"),str):
                        raise HTTPException(422)
                    devices(db,verified.user_id,profile,sid,int(store.now()),body["device"])
                elif op == "off":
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
                    cfg=None
                    if "options" in body:
                        try:
                            cfg=Settings.model_validate(body["options"])
                            if cfg.quiet and cfg.start==cfg.end:
                                raise ValueError()
                        except ValueError:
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
                    db.execute("""DELETE FROM fh_alert_options WHERE endpoint=? AND NOT EXISTS
                         (SELECT 1 FROM fh_web_push WHERE endpoint=? AND session_hash=? AND profile=?)""",(endpoint,endpoint,sid,profile))
                    db.execute("""INSERT INTO fh_web_push(endpoint,session_hash,profile,zone,hour)
                        VALUES(?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET
                        session_hash=excluded.session_hash,profile=excluded.profile,
                        zone=excluded.zone,hour=excluded.hour,active=1,pending_until=0,
                        last_day=CASE WHEN profile=excluded.profile THEN last_day ELSE '' END""", (endpoint, sid, profile, zone, hour))
                    if cfg:
                        db.execute("""INSERT INTO fh_alert_options(endpoint,options) VALUES(?,?)
                            ON CONFLICT(endpoint) DO UPDATE SET options=excluded.options,
                            pending='{}',version=version+1""",(endpoint,cfg.model_dump_json()))
                    db.commit()
                elif op=="test":
                    endpoint=body.get("endpoint")
                    row=db.execute("""SELECT w.zone,o.options FROM fh_web_push w JOIN fh_alert_options o USING(endpoint)
                        WHERE w.session_hash=? AND w.profile=? AND w.active=1 AND w.endpoint=? AND w.pending_until<=?""",
                        (sid,profile,endpoint,int(store.now()))).fetchone()
                    if not row:
                        raise HTTPException(409)
                    now=datetime.now(ZoneInfo(row[0]))
                    if Settings.model_validate_json(row[1]).effective(now.hour)!=now.hour:
                        raise HTTPException(422)
                    if db.execute("""UPDATE fh_web_push SET pending_until=? WHERE endpoint=? AND active=1
                        AND session_hash=? AND profile=? AND pending_until<=?""",
                        (int(store.now())+300,endpoint,sid,profile,int(store.now()))).rowcount!=1:
                        raise HTTPException(409)
                    db.execute("UPDATE fh_alert_options SET pending=?,version=version+1 WHERE endpoint=?",
                               (json.dumps(dict(day=str(now.date()),test=True)),endpoint))
                    db.commit()
                    if not 200<=send(endpoint)<300:
                        raise HTTPException(502)
                elif op != "status":
                    raise HTTPException(422)
                result["devices"]=devices(db,verified.user_id,profile,sid,int(store.now()))
                row = db.execute("SELECT zone,hour,endpoint FROM fh_web_push WHERE active=1 AND session_hash=? AND profile=?",
                                 (sid, profile)).fetchone()
                if row and row[2] == body.get("endpoint"):
                    result.update(enabled=True, zone=row[0], hour=row[1])
                    opt=db.execute("SELECT options FROM fh_alert_options WHERE endpoint=?",(row[2],)).fetchone()
                    if opt:
                        result["options"]=json.loads(opt[0])
        return JSONResponse(result, headers={"Cache-Control": "private, no-store"})
