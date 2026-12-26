"""Synthetic notification tests. No real subscription or network."""
from datetime import datetime, timezone
import sqlite3
from types import SimpleNamespace

import pytest
from backend.finance_db import web_push as push
from backend.finance_db.assistant_alerts import Settings, message


def options():
    return Settings(types=["gap","payment"],quiet=True,start=22,end=8,lead=1,
                    amounts=False,percent=85,weekday=0,weeklyHour=9)


def test_quiet_and_privacy():
    cfg=options()
    assert [cfg.effective(h) for h in (21,22,0,7,8)]==[21,8,8,8,8]
    assert "123" not in message({"id":("gap",12300)},False)
    assert "123,00" in message({"id":("gap",12300)},True)
    with pytest.raises(ValueError):
        Settings.model_validate({**cfg.model_dump(),"types":["marketing"]})


def test_episode(monkeypatch):
    db=sqlite3.connect(":memory:",isolation_level=None)
    db.executescript("""
      CREATE TABLE users(id,disabled,verified_at);
      CREATE TABLE oauth_identities(user_id);
      CREATE TABLE sessions(hash TEXT PRIMARY KEY,user_id,revoked_at,expires_at);
      INSERT INTO users VALUES('actor',0,1);
      INSERT INTO sessions VALUES('s','actor',NULL,2100000000);
    """)
    push.initialize(db)
    p='10000000-0000-4000-8000-000000000001'
    db.execute("INSERT INTO fh_web_push(endpoint,session_hash,profile,zone,hour) VALUES('demo','s',?,'UTC',9)",(p,))
    db.execute("INSERT INTO fh_alert_options(endpoint,options) VALUES('demo',?)",(options().model_dump_json(),))
    sent=[]
    monkeypatch.setattr(push,"delivery",lambda engine,actor,p,endpoint,keys,day,send:(send(endpoint),0))
    current={"example":("gap",12300)}
    monkeypatch.setattr(push,"signals",lambda *a:current.copy())
    for day in [1,1,2,3,4]:
        if day==3:
            current.clear()
        if day==4:
            current["example"]=("gap",12300)
        now=datetime(2027,1,day,9,tzinfo=timezone.utc)
        option=db.execute("SELECT options,seen,checked,weekly,version FROM fh_alert_options").fetchone()
        push.dispatch(db,None,SimpleNamespace(now=now.timestamp),lambda endpoint:sent.append(day) or 201,
                      ("demo","s",p,"UTC",9,"","actor"),now,option)
    assert sent==[1,4]
    db.close()


def test_monday_quiet_is_delivered_on_tuesday():
    cfg=options()
    tuesday=datetime(2027,1,5,8,tzinfo=timezone.utc)
    assert cfg.scheduled_day(tuesday,23).weekday()==0
    assert cfg.scheduled_day(tuesday,7).weekday()==1


def test_weekly_anchors():
    from datetime import date
    starts=date(2026,12,25)
    for n in (1,8,15,22,29):
        assert push._is_obligation_occurrence(starts,"week",1,date(2027,1,n))
    assert not push._is_obligation_occurrence(starts,"week",2,date(2027,1,1))


def test_postponement_and_retry_header():
    from zoneinfo import ZoneInfo
    cfg=options()
    local=datetime(2027,3,28,3,tzinfo=ZoneInfo("Europe/Berlin"))
    cfg.quiet=False
    assert cfg.matches(local,2)
    assert push.response_status(429,"320").delay==320
    assert push.response_status(503,"invalid").delay==0


def test_revoke_only_another_own_device():
    db=sqlite3.connect(":memory:")
    db.executescript("""
      CREATE TABLE sessions(hash TEXT PRIMARY KEY,user_id,revoked_at,expires_at);
      INSERT INTO sessions VALUES('a','1',NULL,100),('b','1',NULL,100),('c','2',NULL,100);
    """)
    push.initialize(db)
    for sid in "abc":
        db.execute("INSERT INTO fh_web_push(endpoint,session_hash,profile,zone,hour) VALUES(?,?,'p','UTC',9)",("secret"+sid,sid))
    other=push.devices(db,"1","p","a",1)
    assert len(other)==1 and "secret" not in str(other)
    push.devices(db,"2","p","c",1,other[0]["id"])
    assert db.execute("SELECT sum(active) FROM fh_web_push").fetchone()[0]==3
    push.devices(db,"1","p","a",1,other[0]["id"])
    assert db.execute("SELECT session_hash FROM fh_web_push WHERE active=0").fetchall()==[("b",)]
    db.close()


@pytest.mark.parametrize("unit,muted,expected",[("month",False,False),("week",False,True),("week",True,False)])
def test_legacy_paid_month_and_muted_service(unit,muted,expected):
    today=datetime(2027,1,15).date()
    class Session:
        def execute(self,sql,params):
            if "settlements" in str(sql):
                return [(1,today.replace(day=1),100)]
            return self
        def scalar_one_or_none(self):
            return {"enabled":True,"daysBefore":[],"mutedServices":["1"] if muted else []}
        def all(self):
            return [(1,today,unit,1,100)]
    assert push.due(Session(),None,today) is expected
