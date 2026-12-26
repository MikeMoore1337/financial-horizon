from uuid import uuid4

import pytest
from fastapi import HTTPException

from backend.finance_db.automation import Batch, execute, snapshot
from backend.finance_db.db import finance_transaction
from backend.finance_db.family_service import manage_family, issue_invitation, resolve_invitation
from backend.finance_db.family_shares import split
from backend.finance_db.ledger_service import VerifiedFinanceScope
from backend.finance_db.tests.test_ledger_service import context, add_account


def test_remainder():
    assert split(10000,dict(c=1,b=1,a=1))==dict(a=3334,b=3333,c=3333)
    assert split(10000000,dict(a=6000,b=4000))==dict(a=6000000,b=4000000)
    for n in range(1,101):
        assert sum(split(n,dict(a=1,b=2,c=3)).values())==n


def test_family(context):
    engine, personal = context
    owner = personal.user_id
    profile = manage_family(engine,actor=owner,action="create",name="Test")
    scope = VerifiedFinanceScope(user_id=owner,profile_id=profile)
    viewer=uuid4().hex
    invite, secret = issue_invitation(engine, actor=owner, profile_id=profile, recipient=viewer, role="viewer")
    resolve_invitation(engine,actor=viewer,profile_id=profile,invitation_id=invite,action="accept",secret=secret)
    read = VerifiedFinanceScope(user_id=viewer,profile_id=profile)
    add_account(engine,scope,name="Card",opening=10000000)
    revision,entities=snapshot(engine,scope)
    with finance_transaction(engine,verified_user_id=owner,profile_id=profile) as s:
        b=Batch(s,scope,revision,entities)
        ids=[b.operation(dict(id=None,values=["2026-12-01","Расход","Card",-n,"","Shop","", "", ""]))
             for n in (5500000,2500000)]
    initial=snapshot(engine,scope)
    args=dict(action="familyActivity",month="2026-12")
    with pytest.raises(HTTPException):
        execute(engine,personal,args,None)
    data=execute(engine,read,args,None)
    assert execute(engine,read,dict(action="uploadHistory"),None)["rows"]==[]
    assert not data["writable"] and data["pending"]==8000000
    for ident,payer in zip(ids,[owner,viewer]):
        save=dict(action="shareSave",id=ident,month="2026-12",payer=payer,weights={owner:1,viewer:1},
                  mode="equal",revision=data["revision"],etag=data["etag"])
        with pytest.raises(HTTPException):
            execute(engine,read,save,None)
        assert execute(engine,scope,save,None)==execute(engine,scope,save,None)
    result=execute(engine,scope,args,None)
    assert result["pending"]==0
    assert {t["name"]:t["paid"]-t["part"] for t in result["totals"]}=={"Вы":1500000,"Участник "+str(sorted([owner,viewer]).index(viewer)+1):-1500000}
    assert snapshot(engine,scope)==initial

    revision,entities=initial
    with finance_transaction(engine,verified_user_id=owner,profile_id=profile) as s:
        b=Batch(s,scope,revision,entities)
        b.operation(dict(id=ids[0],now=["2026-12-01","Расход","Card",-5500000,"","","Shop"],
                         values=["2026-12-01","Расход","Card",-5500001,"","Shop",""]))
        income=b.operation(dict(id=None,values=["2027-01-03","Доход","Card",100001,"","Refund",""]))
    changed=execute(engine,scope,args,None)
    assert sum(t["part"] for t in changed["totals"])==8000001
    original=next(t["id"] for t in changed["items"] if t.get("amount")==5500001)
    link=dict(action="shareSave",id=income,refundOf=original,month="2027-01",
              revision=changed["revision"],etag=changed["etag"])
    execute(engine,scope,link,None)
    credit=execute(engine,scope,dict(action="familyActivity",month="2027-01"),None)
    assert sum(t["part"] for t in credit["totals"])==-100001
    assert sum(t["part"]-t["paid"] for t in credit["totals"])==0
    assert sum(t["part"] for t in execute(engine,scope,args,None)["totals"])==8000001

    from backend.finance_db.ledger_service import FinanceCommandError
    def reverse(key):
        rev,items=snapshot(engine,scope)
        with finance_transaction(engine,verified_user_id=owner,profile_id=profile) as s:
            batch=Batch(s,scope,rev,items)
            account=items[key]["data"]["postings"][0]["account_id"]
            batch.run("transaction.reverse",dict(transaction_id=key,reason="Test"),key,account)
    rev,items=snapshot(engine,scope)
    with finance_transaction(engine,verified_user_id=owner,profile_id=profile) as s:
        batch=Batch(s,scope,rev,items)
        other=batch.operation(dict(id=None,values=["2027-01-04","Доход","Card",100,"","Second",""]))
    state=execute(engine,scope,args,None)
    execute(engine,scope,dict(link,id=other,revision=state["revision"],etag=state["etag"]),None)
    reverse(income)
    with pytest.raises(FinanceCommandError):
        reverse(original)
    reverse(other)
    reverse(original)

from backend.finance_db.tests.test_reserve_v2_candidate import financial_context, reserve_input, submit


def test_intermediate_debit_blocks_whole_undo(financial_context):
    from backend.finance_db import excel_roundtrip as x
    from io import BytesIO
    from openpyxl import load_workbook
    engine,scope,account,obligation=financial_context
    def run(action,book=None,**args):
        return execute(engine,scope,dict(action=action,**args),book)
    book=load_workbook(BytesIO(x.encode(*run("export",**{"from":"2026-01-01","to":"2026-12-31"}))))
    for kind,amount in [("Расход",-80),("Доход",80)]:
        book[x.OPS].append(["22.12.2026",kind,"Тестовый счёт",amount,None,"Synthetic"])
    out=BytesIO()
    book.save(out)
    upload=x.decode(out.getvalue())
    preview=run("preview",upload)
    indices=[i for i,c in enumerate(preview["changes"]) if c["status"]=="new"]
    assert len(indices)==2
    reply=run("apply",upload,preview=preview["preview"],selected=indices,revision=preview["revision"])
    assert submit(engine,scope,"reserve.create",reserve_input(account,obligation),[account,obligation]).status==201
    history=run("uploadHistory")
    initial=snapshot(engine,scope)
    with pytest.raises(HTTPException) as error:
        run("uploadCheck",id=reply["upload"],revision=history["revision"],etag=history["etag"])
    assert error.value.status_code==409 and "зарезервированные" in error.value.detail
    assert snapshot(engine,scope)==initial
