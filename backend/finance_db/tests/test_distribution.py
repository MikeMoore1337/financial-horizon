from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from fastapi import HTTPException

from backend.finance_db.automation import Batch, snapshot
from backend.finance_db.tests.test_expense_links import Book
from backend.finance_db.tests.test_ledger_service import add_account, context


def setup(context):
    engine, scope = context
    book = Book(engine, scope)
    dest, _ = add_account(engine, scope, name="Для платежей", opening=600000)
    tag = "Расчётный период: Аванс"
    with book.session() as session:
        b = Batch(session, scope, *snapshot(engine, scope))
        day = "2099-12-30"
        income = b.plan(["Аванс", 2000000, day, "Доход", "", "Разово", 1, tag])
        parts = []
        for title, amount, date in [("Интернет", 240000, "2100-01-10"), ("ЖКХ", 360000, "2100-01-11")]:
            ident = b.plan([title, amount, date, "Расход", "", "Разово", 1, tag])
            parts.append({"id": ident, "date": date, "amount": amount})

    def request(kind, **kwargs):
        o = book.send({"action": "distributionOptions"})
        return dict(
            action="distribution",
            revision=o["revision"],
            etag=o["etag"],
            token=str(uuid4()),
            payday=[income, day],
            kind=kind,
            **kwargs,
        )

    for part in parts:
        book.send(
            request(
                "configure",
                **part,
                account=dest,
                source=book.account,
                receiving=book.account,
                method="transfer",
            )
        )
    parts[0]["amount"] = 120000
    book.send(request("here", parts=parts[:1], total=120000))
    return book, request, parts, dest


def test_distribution(context):
    book, request, parts, dest = setup(context)

    def verify(balance, reserved, paid):
        _, es = snapshot(*context)
        assert es[dest]["data"]["balance_minor"] == balance
        assert es[book.account]["data"]["balance_minor"] + balance == 5600000 - paid
        for e in es.values():
            if e["kind"] == "transaction" and e["data"]["kind"] == "transfer":
                assert sum(p["signed_minor"] for p in e["data"]["postings"]) == 0
        assert es[dest]["data"]["available_minor"] == balance - reserved
        assert sum(e["data"]["allocated_minor"] for e in es.values() if e["kind"] == "reserve") == reserved
        assert (
            sum(
                e["data"]["amount_minor"]
                for e in es.values()
                if e["kind"] == "settlement" and not e["data"]["voided_at"]
            )
            == paid
        )

    verify(600000, 120000, 0)
    transfer = request("transfer", parts=parts, total=480000)
    with ThreadPoolExecutor(2) as pool:
        a, b = pool.map(book.send, [transfer, transfer])
    assert a == b and a["revision"] == transfer["revision"] + 1
    verify(1080000, 600000, 0)
    payment = request("pay", parts=[dict(parts[0], amount=90000)], total=90000)
    book.send(payment)
    verify(990000, 510000, 90000)
    with pytest.raises(HTTPException):
        book.send(request("cancel", original=transfer["token"]))
    verify(990000, 510000, 90000)
    book.send(request("cancel", original=payment["token"]))
    verify(1080000, 600000, 0)
    book.send(request("cancel", original=transfer["token"]))
    verify(600000, 120000, 0)


def test_immediate_partial_payment_and_partial_transfer(context):
    book, request, parts, dest = setup(context)
    book.send(
        request("configure", **parts[1], method="pay", account=dest, source=dest, receiving=dest)
    )
    payment = request("pay", parts=[dict(parts[1], amount=90001)], total=90001)
    book.send(payment)
    after = snapshot(*context)[1][dest]["data"]
    assert after["balance_minor"] == 509999 and after["reserved_minor"] == 120000
    book.send(request("cancel", original=payment["token"]))
    partial = request("transfer", parts=[dict(parts[0], amount=1)], total=1)
    book.send(partial)
    after = snapshot(*context)[1][dest]["data"]
    assert after["balance_minor"] == 600001 and after["reserved_minor"] == 120001
    book.send(request("cancel", original=partial["token"], keepTransfer=True))
    after = snapshot(*context)[1][dest]["data"]
    assert after["balance_minor"] == 600001 and after["reserved_minor"] == 120000


def test_cash_reversal_survives_later_preparation(context):
    book, request, parts, dest = setup(context)
    payment = request("pay", parts=[dict(parts[1], amount=90000)], total=90000)
    book.send(payment)
    held = request("here", parts=[dict(parts[1], amount=270000)], total=270000)
    book.send(held)
    book.send(request("cancel", original=held["token"]))
    book.send(request("cancel", original=payment["token"]))
    assert snapshot(*context)[1][dest]["data"]["balance_minor"] == 600000
    book.send(request("here", parts=parts[1:], total=360000))
    row = snapshot(*context)[1][dest]["data"]
    assert row["reserved_minor"] == 480000


def test_planner_keeps_active_coverage_and_drops_archived_neighbour(context):
    from backend.finance_db.ledger_service import FinanceCommandError

    book, request, parts, _ = setup(context)
    def archive(ident):
        with book.session() as session:
            b = Batch(session, book.scope, *snapshot(*context))
            b.run("planner.obligation.archive", dict(id=ident), ident)

    for target in [parts[0]["id"], request("transfer")["payday"][0]]:
        with pytest.raises((FinanceCommandError, HTTPException)):
            archive(target)
    archive(parts[1]["id"])
    book.send(request("transfer", parts=parts[:1], total=120000))
    assert len(book.send({"action":"distributionOptions"})["configs"]) == 1


def test_periodic_contribution_cannot_be_voided_outside_distribution(context, monkeypatch):
    from backend.finance_db.tests.test_reserve_v2_candidate import reserve_input, submit
    from backend.finance_db.ledger_service import FinanceCommandError

    book, request, parts, dest = setup(context)
    init = Batch.__init__
    def fixed(self, *args):
        init(self,*args)
        self.today = "2099-12-30"
    monkeypatch.setattr(Batch,"__init__",fixed)
    plan = reserve_input(dest,parts[1]["id"],opening=0)
    plan.update(opened_on="2099-01-11",first_due_on=parts[1]["date"],due_day=11,target_minor=360000)
    rid = plan["id"]
    assert submit(*context,"reserve.create",plan,[dest,parts[1]["id"]]).status == 201
    held = request("transfer",parts=parts[1:],total=360000)
    book.send(held)
    before=snapshot(*context)
    event = before[1][rid]["data"]["event_log"][0]
    with pytest.raises(FinanceCommandError):
        submit(*context,"reserve.event.void",dict(reserve_id=rid,account_id=dest,
            target_event_id=event["id"],occurred_on="2099-12-31",reason="Отмена"),[dest,rid])
    assert snapshot(*context) == before
    book.send(request("cancel",original=held["token"]))
    assert snapshot(*context)[1][rid]["data"]["allocated_minor"]==0


def test_cash_reversal_with_empty_reserve_and_changed_account(context):
    book, request, parts, dest = setup(context)
    here=request("here",parts=parts[1:],total=360000)
    book.send(here)
    book.send(request("cancel",original=here["token"]))
    pay=request("pay",parts=[dict(parts[1],amount=90000)],total=90000)
    book.send(pay)
    book.send(request("configure",**parts[1],method="pay",account=book.account,
                      source=book.account,receiving=book.account))
    book.send(request("cancel",original=pay["token"]))
    assert snapshot(*context)[1][dest]["data"]["balance_minor"]==600000


def test_cash_reversal_ignores_later_periodic_plan(context):
    from backend.finance_db.tests.test_reserve_v2_candidate import reserve_input, submit

    book, request, parts, dest = setup(context)
    pay=request("pay",parts=[dict(parts[1],amount=90000)],total=90000)
    book.send(pay)
    plan=reserve_input(dest,parts[1]["id"],opening=0)
    plan.update(opened_on="2099-02-11",first_due_on="2100-01-12",due_day=12,target_minor=360000)
    assert submit(*context,"reserve.create",plan,[dest,parts[1]["id"]]).status==201
    before=snapshot(*context)[1][plan["id"]]
    book.send(request("cancel",original=pay["token"]))
    after=snapshot(*context)[1]
    assert after[plan["id"]]==before
    assert after[dest]["data"]["balance_minor"]==600000


def test_new_income_must_not_steal_prepared_item(context):
    from backend.finance_db.ledger_service import FinanceCommandError

    book, request, parts, _ = setup(context)
    before=snapshot(*context)
    with pytest.raises(FinanceCommandError), book.session() as session:
        b=Batch(session,book.scope,*before)
        b.plan(["Аванс",10000,"2100-01-05","Доход","","Разово",1,"Расчётный период: Аванс"])
    assert snapshot(*context)==before
    book.send(request("transfer",parts=parts[:1],total=120000))


@pytest.mark.parametrize("due,amount",[("2100-01-12",360000),("2100-01-11",410000)])
def test_periodic_mismatch_blocks_second_reserve(context,due,amount):
    from backend.finance_db.tests.test_reserve_v2_candidate import reserve_input, submit

    book, request, parts, dest = setup(context)
    plan=reserve_input(dest,parts[1]["id"],opening=0)
    plan.update(opened_on="2099-02-11",first_due_on=due,due_day=int(due[-2:]),target_minor=amount)
    assert submit(*context,"reserve.create",plan,[dest,parts[1]["id"]]).status==201
    before=snapshot(*context)
    with pytest.raises(HTTPException):
        book.send(request("transfer",parts=parts[1:],total=360000))
    assert snapshot(*context)==before
    book.send(request("transfer",parts=parts[:1],total=120000))


def test_atomic_rollback(context, monkeypatch):
    from backend.finance_db.distribution import Posting

    book, request, parts, dest = setup(context)
    before = snapshot(*context)
    original = Posting.allocate

    def fail(self, row, amount):
        original(self, row, amount)
        raise RuntimeError("synthetic")

    monkeypatch.setattr(Posting, "allocate", fail)
    with pytest.raises(RuntimeError, match="synthetic"):
        book.send(request("transfer", parts=parts, total=480000))
    assert snapshot(*context) == before
    with pytest.raises(HTTPException):
        book.send(request("transfer", parts=parts, total=480001))


def test_distinct_tokens_race_and_unknown_outcome(context):
    book, request, parts, dest = setup(context)
    args = request("transfer", parts=parts, total=480000)

    def submit(data):
        try:
            return book.send(data)["token"]
        except HTTPException as error:
            assert error.status_code == 409
            return None

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(submit, [args, dict(args, token=str(uuid4()))]))
    assert results.count(None) == 1
    assert book.send({"action": "distributionResolve", "token": next(filter(bool, results))})["committed"]
    later = request("pay", parts=[dict(parts[0], amount=1)], total=1)
    assert not book.send({"action": "distributionResolve", "token": later["token"]})["committed"]
    assert submit(later) is None
    assert snapshot(*context)[1][dest]["data"]["balance_minor"] == 1080000


def test_reconcile_and_unlink(context):
    book, request, parts, dest = setup(context)
    for kind, draft in [
        ("transfer", {"kind": "transfer", "account": book.account, "to": dest, "amount": 120000}),
        ("pay", {"kind": "expense", "account": dest, "amount": 120000, "note": "Интернет"}),
    ]:
        tx = book.send(book.request("quickSave", draft=dict(draft, day="2099-12-30")))["target"]
        ledger = book.ledger()
        args = request(kind, parts=parts[:1], total=120000, match=tx)
        book.send(args)
        assert ledger == book.ledger()
        book.send(request("cancel", original=args["token"]))
        assert ledger == book.ledger()
        assert snapshot(*context)[1][dest]["data"]["reserved_minor"] == 120000


def test_goal_use_and_cancel(context):
    from backend.finance_db.automation import execute

    book, request, parts, dest = setup(context)

    def send(args):
        return execute(*context, args, None, goals=True)

    send(
        book.request(
            "quickSave",
            draft={
                "kind": "goal",
                "account": dest,
                "day": "2100-01-11",
                "title": "Страховка",
                "amount": 360000,
            },
        )
    )
    goal = send({"action": "distributionOptions"})["goals"][0]["id"]
    send(
        request(
            "configure", **parts[1], method="save", account=dest, source=dest, receiving=dest, goal=goal
        )
    )
    saved = request("save", parts=parts[1:], total=360000)
    send(saved)
    payment = request("pay", parts=[dict(parts[1], amount=90000)], total=90000)
    send(payment)
    assert snapshot(*context)[1][goal]["data"]["saved_minor"] == 270000
    send(request("cancel", original=payment["token"]))
    send(request("cancel", original=saved["token"]))
    assert snapshot(*context)[1][goal]["data"]["saved_minor"] == 0


def test_loan_preparation_does_not_pay(context, monkeypatch):
    from sqlalchemy import text

    book, request, parts, dest = setup(context)
    loan = str(uuid4())
    with book.session() as session:
        session.execute(
            text("""
            INSERT INTO loans(profile_id,id,title,opening_minor,payment_minor,apr_basis_points,
              term_months,due_day,as_of_date,note)
            VALUES (:p,:id,'Ипотека',500000,100000,1200,24,15,'2100-01-01','Расчётный период: Аванс')
        """),
            {"p": book.scope.profile_id, "id": loan},
        )
    init = Batch.__init__

    def fixed(self, *args):
        init(self, *args)
        self.today = "2100-01-15"

    monkeypatch.setattr(Batch, "__init__", fixed)
    part = {"id": loan, "date": "2100-01-15", "amount": 100000}
    book.send(
        request(
            "configure",
            **part,
            method="transfer",
            account=dest,
            source=book.account,
            receiving=book.account,
        )
    )
    book.send(request("transfer", parts=[part], total=100000))
    assert not any(e["kind"] == "loan_payment" for e in snapshot(*context)[1].values())
    pay = request("pay", parts=[part], total=100000)
    book.send(pay)
    book.send(request("cancel", original=pay["token"]))
    assert snapshot(*context)[1][dest]["data"]["reserved_minor"] == 220000
    with book.session() as session:
        b = Batch(session, book.scope, *snapshot(*context))
        b.run("loan.payment.record", dict(transaction_id=str(uuid4()),fact_id=str(uuid4()),account_id=dest, loan_id=loan, amount_minor=10000,
              paid_on="2100-02-15", strategy="term"),dest,loan)
    book.send(request("release",parts=[part],total=100000))
    assert snapshot(*context)[1][dest]["data"]["reserved_minor"] == 120000


def test_overdue_loan_limit_matches_ui():
    from types import SimpleNamespace
    from datetime import date
    from backend.finance_db.distribution_loan import limit

    loan=dict(as_of_date="2026-01-01", calculation_version=1, due_day=15,
              opening_minor=100000,payment_minor=200000,apr_basis_points=1200)
    batch=SimpleNamespace(entities={"loan":{"kind":"loan","data":loan}})
    assert limit(batch,"loan",date(2026,3,15))==101000


def test_family_readonly_and_profile_fence(context):
    from backend.finance_db.family_service import manage_family, issue_invitation, resolve_invitation
    from backend.finance_db.ledger_service import VerifiedFinanceScope, FinanceCommandError

    engine, personal = context
    owner = personal.user_id
    profile = manage_family(engine, actor=owner, action="create", name="Семья")
    family = VerifiedFinanceScope(user_id=owner, profile_id=profile)
    book, request, parts, _ = setup((engine, family))
    viewer = uuid4().hex
    invite, secret = issue_invitation(
        engine, actor=owner, profile_id=profile, recipient=viewer, role="viewer"
    )
    resolve_invitation(
        engine, actor=viewer, profile_id=profile, invitation_id=invite, action="accept", secret=secret
    )
    read = VerifiedFinanceScope(user_id=viewer, profile_id=profile)
    args = request("transfer", parts=parts, total=480000)
    assert not book.send({"action": "distributionOptions"}, read)["writable"]
    before = snapshot(engine, family)
    for scope in (read, personal):
        with pytest.raises((HTTPException, FinanceCommandError)):
            book.send(args, scope)
    assert snapshot(engine, family) == before


def test_preconditions_and_server_recalculation(context):
    import json
    from backend.finance_db.automation import handle
    from backend.finance_db.ledger_service import FinanceCommandError

    book, request, parts, dest = setup(context)
    before = snapshot(*context)
    args = request("transfer", parts=parts, total=480000)
    with pytest.raises(HTTPException) as exc:
        handle(*context, json.dumps(args), match=None)
    assert exc.value.status_code == 412
    for invalid in [
        dict(args, parts=parts[:1] * 2, total=240000),
        dict(args, parts=[dict(parts[0], amount=120001)], total=120001),
        dict(args, parts=[dict(parts[0], date="2100-01-11")], total=120000),
        dict(args, parts=[dict(parts[0], amount=True)], total=1),
        request(
            "configure", **parts[1], method="transfer", source=dest, receiving=book.account, account=dest
        ),
    ]:
        with pytest.raises((HTTPException, FinanceCommandError)):
            book.send(invalid)
    assert snapshot(*context) == before
    response = handle(*context, json.dumps(args), match=args["etag"])
    assert response.status_code == 200 and response.headers["cache-control"] == "private, no-store"
    with pytest.raises(HTTPException):
        book.send(dict(args, total=1))
