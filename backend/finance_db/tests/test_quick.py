from uuid import uuid4

import pytest
from fastapi import HTTPException
from backend.finance_db.automation import execute, snapshot
from backend.finance_db.tests.test_ledger_service import context, add_account


def test_daily_flow(context):
    engine, scope = context
    a, _ = add_account(engine,scope,opening=100000)
    b, _ = add_account(engine,scope,name="Второй")

    def send(args):
        return execute(engine,scope,args,None,goals=True)

    def options():
        o = send(dict(action="quickOptions"))
        return dict(revision=o["revision"],etag=o["etag"],token=str(uuid4()))

    def balance():
        return snapshot(engine,scope)[1][a]["data"]["balance_minor"]

    draft = dict(kind="expense",account=a,amount=25000,day="2026-03-01",note="Кофе")
    save = dict(options(),action="quickSave",draft=draft)
    saved = send(save)
    assert send(save)["target"] == saved["target"] and balance()==75000
    with pytest.raises(HTTPException):
        send(dict(save,draft=dict(draft,amount=30000)))
    assert send(dict(action="quickOptions",source=saved["target"]))["draft"]["amount"]==25000
    correction = dict(options(),action="quickSave",draft=dict(draft,edit=saved["target"],account=b,amount=18000))
    send(correction)
    assert balance()==100000
    with pytest.raises(HTTPException):
        send(dict(options(),action="quickUndo",original=save["token"]))
    undo = dict(options(),action="quickUndo",original=correction["token"])
    assert send(undo)["revision"] == send(undo)["revision"] and balance()==75000
    with pytest.raises(HTTPException):
        send(dict(options(),action="quickUndo",original=correction["token"]))
    transfer = dict(options(),action="quickSave",draft=dict(draft,kind="transfer",to=b))
    send(transfer)
    assert balance()==50000
    send(dict(options(),action="quickUndo",original=transfer["token"]))
    assert balance()==75000
    send(dict(options(),action="quickSave",draft=dict(draft,kind="goal",day="2030-01-01",title="Цель")))


@pytest.mark.parametrize("direction",["Доход","Расход"])
def test_period_and_partial_payment(context, direction):
    from backend.finance_db.automation import Batch
    from backend.finance_db.db import finance_transaction
    engine, scope = context
    a, _ = add_account(engine,scope,opening=100000)
    revision, entities = snapshot(engine,scope)
    with finance_transaction(engine,verified_user_id=scope.user_id,profile_id=scope.profile_id) as session:
        plan=Batch(session,scope,revision,entities).plan([
            "Связь",50000,"2099-01-31",direction,"Связь","Ежемесячно",1,""])

    def options():
        return execute(engine,scope,dict(action="quickOptions",today="2099-02-02"),None)

    for amount in (12000,38000):
        data=options()
        assert data["plans"][0]["day"]=="2099-02-28"
        assert data["plans"][0]["remaining"]==(50000 if amount==12000 else amount)
        payload=dict(action="quickSave",token=str(uuid4()),revision=data["revision"],etag=data["etag"],
                     draft=dict(account=a,day="2099-02-28",plan=plan,occurrence="2099-02-28",
                                kind="income" if direction=="Доход" else "payment",amount=amount))
        assert not execute(engine,scope,payload,None)["undo"]
    assert options()["plans"]==[]


def test_expired_ticket(context):
    from backend.finance_db.automation import Batch
    from backend.finance_db.db import finance_transaction
    from backend.finance_db.quick import key
    engine, scope = context
    a,_=add_account(engine,scope)
    o=execute(engine,scope,dict(action="quickOptions"),None)
    token=str(uuid4())
    args=dict(action="quickSave",token=token,revision=o["revision"],etag=o["etag"],
              draft=dict(kind="income",account=a,amount=10,day="2026-03-01",note=""))
    saved=execute(engine,scope,args,None)
    revision, entities=snapshot(engine,scope)
    with finance_transaction(engine,verified_user_id=scope.user_id,profile_id=scope.profile_id) as session:
        b=Batch(session,scope,revision,entities)
        k=key(b,token)
        b.put(k,dict(b.get(k),until=0))
    assert not execute(engine,scope,args,None)["undo"]
    with pytest.raises(HTTPException) as error:
        execute(engine,scope,dict(action="quickUndo",token=str(uuid4()),original=token,
                revision=revision,etag=saved["etag"]),None)
    assert error.value.status_code==409
    assert snapshot(engine,scope)[0]==revision


def test_split_atomicity_repeat_and_rollback(context):
    from backend.finance_db.automation import Batch
    from backend.finance_db.db import finance_transaction
    engine, scope = context
    a, _ = add_account(engine,scope,opening=100000)
    revision, entities = snapshot(engine,scope)
    ids=[str(uuid4()),str(uuid4())]
    with finance_transaction(engine,verified_user_id=scope.user_id,profile_id=scope.profile_id) as s:
        b=Batch(s,scope,revision,entities)
        for key, name in zip(ids,["Кафе","Дом"]):
            b.run("budget.category.create",dict(id=key,name=name))

    def submit(**kw):
        return execute(engine,scope,kw,None)

    o=submit(action="quickOptions")
    parts=[dict(category=k,amount=100) for k in ids]
    draft=dict(kind="expense",account=a,amount=201,day="2026-03-01",note="A",parts=parts)
    payload=dict(action="quickSave",draft=draft,revision=o["revision"],etag=o["etag"],token=str(uuid4()))
    with pytest.raises(ValueError):
        submit(**payload)
    assert snapshot(engine,scope)[0]==o["revision"]
    draft["amount"]=200
    reply=submit(**payload)
    current=submit(action="quickOptions",source=reply["target"])
    assert current["draft"]["parts"]==parts
    submit(action="quickUndo",revision=current["revision"],etag=current["etag"],
           original=payload["token"],token=str(uuid4()))
    assert snapshot(engine,scope)[1][a]["data"]["balance_minor"]==100000
