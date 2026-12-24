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
    assert send(save)==saved and balance()==75000
    with pytest.raises(HTTPException):
        send(dict(save,draft=dict(draft,amount=30000)))
    assert send(dict(action="quickOptions",source=saved["target"]))["draft"]["amount"]==25000
    correction = dict(options(),action="quickSave",draft=dict(draft,edit=saved["target"],account=b,amount=18000))
    send(correction)
    assert balance()==100000
    with pytest.raises(HTTPException):
        send(dict(options(),action="quickUndo",original=save["token"]))
    undo = dict(options(),action="quickUndo",original=correction["token"])
    assert send(undo)==send(undo) and balance()==75000
    with pytest.raises(HTTPException):
        send(dict(options(),action="quickUndo",original=correction["token"]))
    transfer = dict(options(),action="quickSave",draft=dict(draft,kind="transfer",to=b))
    send(transfer)
    assert balance()==50000
    send(dict(options(),action="quickUndo",original=transfer["token"]))
    assert balance()==75000
    send(dict(options(),action="quickSave",draft=dict(draft,kind="goal",day="2030-01-01",title="Цель")))
