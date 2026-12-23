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


def test_precision():
    assert x.number("1 500,09") == 150009
    with pytest.raises(ValueError):
        x.number("1.009")
