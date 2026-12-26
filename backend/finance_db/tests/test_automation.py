from io import BytesIO
from openpyxl import load_workbook
import pytest
from backend.finance_db import excel_roundtrip as x
from backend.finance_db.automation import execute, snapshot
from backend.finance_db.tests.test_ledger_service import context, add_account


def test_cycle(context):
    engine, scope = context
    add_account(engine, scope, name="Карта", opening=100000)
    def run(action, book=None, **kw):
        return execute(engine, scope, dict(action=action, **kw), book)
    args = {"from":"2026-01-01","to":"2027-01-01"}
    original = x.encode(*run("export", **args))
    assert all(c["status"] == "same" for c in run("preview", x.decode(original))["changes"])
    book = load_workbook(BytesIO(original))
    book[x.OPS].append(["23.12.2026","Расход","Карта","-399,01",None,"Музыка"])
    out = BytesIO()
    book.save(out)
    upload = x.decode(out.getvalue())
    preview = run("preview", upload)
    ids = [i for i,c in enumerate(preview["changes"]) if c["status"] == "new"]
    assert len(ids) == 1
    confirm = dict(selected=ids, revision=preview["revision"], preview=preview["preview"])
    reply = run("apply", upload, **confirm)
    assert run("apply", upload, **confirm) == reply
    assert all(c["status"] == "same" for c in run("preview", upload)["changes"])
    assert [e["data"]["balance_minor"] for e in snapshot(engine, scope)[1].values()
            if e["kind"] == "account"] == [60099]
    assert all(c["status"] == "same" for c in run("preview", x.decode(x.encode(*run("export", **args))))["changes"])

    add_account(engine,scope,name="Отдельный",opening=700)
    history=run("uploadHistory")
    params=dict(id=reply["upload"], revision=history["revision"], etag=history["etag"])
    check=run("uploadCheck",**params)
    assert check["balances"][0]["delta"]==39901
    with pytest.raises(ValueError):
        run("uploadUndo",token="wrong",**params)
    result=run("uploadUndo",token=check["token"],**params)
    assert run("uploadUndo",token=check["token"],**params)==result
    repeat=run("preview", upload)
    assert repeat["changes"][ids[0]]["status"]=="duplicate"
    assert sorted(e["data"]["balance_minor"] for e in snapshot(engine,scope)[1].values()
                  if e["kind"]=="account")==[700,100000]


def test_precision():
    assert x.number("1 500,09") == 150009
    with pytest.raises(ValueError):
        x.number("1.009")


def test_split_and_rollback(context):
    from backend.finance_db.automation import Batch
    from backend.finance_db.db import finance_transaction
    from uuid import uuid4
    engine, scope = context
    add_account(engine, scope, name="Карта", opening=600000)
    revision, entities = snapshot(engine, scope)
    names = ["Дом", "Уход", "Еда"]
    ids = [str(uuid4()) for _ in names]
    with finance_transaction(engine, verified_user_id=scope.user_id, profile_id=scope.profile_id) as s:
        b = Batch(s, scope, revision, entities)
        for key, name in zip(ids, names):
            b.run("budget.category.create", dict(id=key, name=name))
        b.operation(dict(id=None, values=["2026-12-01","Расход","Карта",-500000,"","Маркет","", "", ""]))
    revision, entities = snapshot(engine, scope)
    tx = next(i for i,e in entities.items() if e["kind"] == "transaction" and e["data"]["kind"] == "expense")
    args = dict(action="categories", revision=revision, ids=[tx], parts=[
        dict(category=k,amount=v) for k,v in zip(ids,[350000,100000,50001])])
    with pytest.raises(ValueError):
        execute(engine,scope,args,None)
    args["parts"][-1]["amount"] -= 1
    execute(engine,scope,args,None)
    rev, updated = snapshot(engine,scope)
    assert [v for v in entities.values() if v["kind"]=="account"] == [
        v for v in updated.values() if v["kind"]=="account"]
    export = execute(engine,scope,{"action":"export","from":"2026-01-01","to":"2027-01-01"},None)
    assert len(export[1][x.PART]) == 3
    assert all(c["status"]=="same" for c in execute(engine,scope,{"action":"preview"},x.decode(x.encode(*export)))["changes"])
    with pytest.raises(KeyError):
        execute(engine,scope,dict(action="categories",ids=[str(uuid4())],revision=rev,category=ids[1]),None)
    assert snapshot(engine,scope)[0] == rev
    args.update(revision=rev,correct=510000)
    args["parts"][0]["amount"]+=10000
    execute(engine,scope,args,None)
    assert [e["data"]["balance_minor"] for e in snapshot(engine,scope)[1].values() if e["kind"]=="account"]==[90000]


@pytest.mark.parametrize("manual", [True, False])
def test_bank_partial(context, manual):
    from backend.finance_db.tests.test_bank_import_candidate import request_for
    from backend.finance_db.tests.test_ledger_service import make_command, call
    from backend.finance_db.ledger_service import get_account_snapshot
    from backend.finance_db.bank_import_candidate import commit_bank_import_candidate
    from uuid import uuid4
    engine,scope=context
    account,_=add_account(engine,scope,opening=600000)
    day="2099-01-10"
    from backend.finance_db.automation import Batch
    from backend.finance_db.db import finance_transaction
    revision, entities = snapshot(engine,scope)
    with finance_transaction(engine,verified_user_id=scope.user_id,profile_id=scope.profile_id) as session:
        Batch(session,scope,revision,entities).plan([
            "Интернет",500000,day,"Расход","Связь","Ежемесячно",1,""])
    plan=next(k for k,e in snapshot(engine,scope)[1].items() if e["kind"]=="obligation")
    for amount in ([200000,300000] if manual else [200000]):
        before=get_account_snapshot(engine,scope=scope)
        tx=str(uuid4())
        pay=make_command(before.body["revision"],"settlement.payment.record",{
            "transaction_id":tx,"fact_id":str(uuid4()),"account_id":account,"obligation_id":plan,
            "amount_minor":amount,"paid_on":day,"occurrence_on":day,
        },{account:before.body["entities"][0]["entity_revision"],plan:1})
        call(engine,scope,pay,before.etag)
    after=get_account_snapshot(engine,scope=scope)
    request=request_for(scope,(account,{account:after.body["entities"][0]["entity_revision"]}),after.body["revision"])
    request["operations"][0].update(kind="expense",description="Интернет",occurred_on=day,amount_minor=300000,
        match={"payment":tx} if manual else {"plan":plan,"due":day},reviewed_transaction_ids=[tx] if manual else [])
    result=commit_bank_import_candidate(engine,scope=scope,request=request,if_match=after.etag,
                                       idempotency_key=request["client_mutation_id"])
    assert result.body["new_operations"] == int(not manual)
    assert get_account_snapshot(engine,scope=scope).body["entities"][0]["data"]["balance_minor"]==100000


def test_correct_and_stale(context):
    from fastapi import HTTPException
    engine,scope=context
    add_account(engine,scope,name="Карта",opening=100000)
    def export():
        return load_workbook(BytesIO(x.encode(*execute(engine,scope,
            {"action":"export","from":"2026-01-01","to":"2027-01-01"},None))))
    def prepare(book):
        out=BytesIO()
        book.save(out)
        rows=x.decode(out.getvalue())
        p=execute(engine,scope,dict(action="preview"),rows)
        ids=[i for i,c in enumerate(p["changes"]) if c["status"] in ("new","edit")]
        return dict(action="apply",revision=p["revision"],preview=p["preview"],selected=ids),rows
    b=export()
    b[x.OPS].append(["22.12.2026","Расход","Карта",-100,None,"Дом"])
    execute(engine,scope,*prepare(b))
    b=export()
    sheet=b[x.OPS]
    line=next(c.row for c in sheet["B"] if c.value=="Расход")
    sheet.cell(line,4,-150)
    selected,rows=prepare(b)
    sheet.cell(line,4,-170)
    other=prepare(b)
    edited=execute(engine,scope,selected,rows)
    with pytest.raises(HTTPException):
        execute(engine,scope,*other)
    _,entities=snapshot(engine,scope)
    assert [v["data"]["balance_minor"] for v in entities.values() if v["kind"]=="account"]==[85000]
    assert sum(v["kind"]=="transaction" and v["data"]["kind"]=="reversal" for v in entities.values())==1

    h=execute(engine,scope,dict(action="uploadHistory"),None)
    undo=dict(id=edited["upload"],revision=h["revision"],etag=h["etag"])
    preview=execute(engine,scope,dict(action="uploadCheck",**undo),None)
    assert preview["balances"][0]["delta"]==5000
    execute(engine,scope,dict(action="uploadUndo",token=preview["token"],**undo),None)
    assert [v["data"]["balance_minor"] for v in snapshot(engine,scope)[1].values() if v["kind"]=="account"]==[90000]


def test_group_atomic_selection_and_invalid_cell():
    from backend.finance_db.automation import Batch
    b = object.__new__(Batch)
    b.entities = {s: dict(kind="budget_category",data={"name":s}) for s in ["Дом","Еда","Уход"]}
    current={x.OPS:{"t":{"v":["","","",-50000,"","","","","A"],"write":True}},
             x.PART:{"t:0":{"v":["Дом",30000,"A"]},"t:1":{"v":["Еда",20000,"A"]}}}
    changes=[dict(sheet=x.PART,id="t:0",values=["Дом",25000,"A"],status="edit"),
             dict(sheet=x.PART,id=None,values=["Уход",5000,"A"],status="duplicate")]
    b.validate(changes,{},current)
    assert [r["status"] for r in changes]==["duplicate","duplicate"]
    changes[1].update(status="error",before=[],reason="Неверная сумма")
    b.validate(changes,{},current)
    assert [r["status"] for r in changes]==["error","error"]


def test_reorder_columns_sheets_identical_rows_formula_and_wrong_id():
    rows={s:{} for s in x.FIELDS}
    rows[x.OPS]["x"]=dict(v=["2026-01-01","Расход","Карта",-100,"","=текст","","",""],rev=1,write=True)
    b=load_workbook(BytesIO(x.encode({"format":"FH/2"},rows)))
    sheet=b[x.OPS]
    assert sheet["F2"].data_type == "s"
    b.move_sheet(sheet,2)
    for r in [1,2]:
        sheet.cell(r,1).value,sheet.cell(r,3).value=sheet.cell(r,3).value,sheet.cell(r,1).value
    def compare():
        out=BytesIO()
        b.save(out)
        return x.compare(rows,rows,x.decode(out.getvalue())[1],{})
    assert compare()[0]["status"]=="same"
    for _ in range(2):
        sheet.append(["Карта","Расход","02.01.2026",-200,"","Кофе"])
    assert [c["status"] for c in compare()]==["same","new","duplicate"]
    sheet["D3"]="=1+1"
    assert compare()[1]["status"]=="error"
    sheet["J2"]="unknown"
    with pytest.raises(ValueError):
        compare()


def test_renamed_subscription_cannot_be_accepted_twice(context):
    from backend.finance_db.automation import Batch
    from backend.finance_db.daily import daily_data
    from backend.finance_db.db import finance_transaction
    engine, scope = context
    add_account(engine,scope,opening=999000,name="Карта")
    revision, entities = snapshot(engine,scope)
    with finance_transaction(engine,verified_user_id=scope.user_id,profile_id=scope.profile_id) as session:
        b=Batch(session,scope,revision,entities)
        for day in ("2026-10-10","2026-11-10","2026-12-10"):
            b.operation(dict(id=None,values=[day,"Расход","Карта",-39900,"","YM Music","","",""]))
    revision, entities=snapshot(engine,scope)
    series=next(k for k,e in entities.items() if e["kind"]=="transaction" and e["data"]["occurred_on"]==day)
    args=dict(action="regular",revision=revision,series=series,
              values=["Музыка",39900,"2099-01-10","Расход","Сервисы","Ежемесячно",1,""])
    result=execute(engine,scope,args,None)
    assert series in daily_data(engine,scope)["dismissed"]
    args["revision"]=result["revision"]
    args["values"][0]="YM Music"
    with pytest.raises(ValueError,match="серии"):
        execute(engine,scope,args,None)
    assert sum(e["kind"]=="obligation" for e in snapshot(engine,scope)[1].values())==1
