"""Synthetic real-PostgreSQL regressions for the approved payday rules."""
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import text

from backend.finance_db import payday
from backend.finance_db.automation import Batch, execute, handle, snapshot
from backend.finance_db.tests.test_expense_links import Book
from backend.finance_db.tests.test_ledger_service import context, add_account


class Scenario:
    def __init__(self, context):
        self.ctx = context
        self.book = Book(*context)
        self.account = self.book.account
        with self.book.session() as session:
            b = Batch(session, context[1], *snapshot(*context))
            def plan(title, amount, day, kind="Доход", tag="Аванс"):
                return b.plan([title, amount, day, kind, "", "Ежемесячно", 1, "Расчётный период: "+tag])
            self.advance = [plan("Аванс", 1200000, "2099-03-30"), "2099-03-30"]
            self.salary = [plan("Зарплата", 2000000, "2099-04-15", tag="Зарплата"), "2099-04-15"]
            self.bill = plan("Страхование", 180000, "2099-04-22", "Расход")
        self.pref = dict(method="save", source=self.account, receiving=self.account, account=self.account)
        self.part = dict(id=self.bill, date="2099-04-22")
        self.move = dict(kind="move", target=self.salary, **self.part)

    def send(self, a):
        return execute(*self.ctx, a, None, goals=True)

    def options(self):
        return self.send(dict(action="distributionOptions", schema=4))

    def cmd(self, pay, **data):
        o = self.options()
        return dict(action="distribution", schema=4, etag=o["etag"], revision=o["revision"],
                    token=str(uuid4()), payday=pay, **data)

    def change(self, pay, **data):
        cmd = self.cmd(pay, **data)
        result = self.send(dict(cmd, action="paydayPreview"))
        return dict(cmd, action="paydayChange", preview=result["preview"])

    def rows(self, ident=None):
        return snapshot(*self.ctx)[1][ident or self.bill]["data"]["payday"]

    def action(self, kind, pay, n):
        return self.send(self.cmd(pay, kind=kind, parts=[dict(self.part, amount=n)], total=n))


def test_preview_once_return_recurring_conflict_and_unknown_outcome(context):
    s = Scenario(context)
    ledger = s.book.ledger()
    revision = s.options()["revision"]
    a = s.change(s.advance, **s.move)
    assert revision == s.options()["revision"]
    with pytest.raises(HTTPException):
        s.send(dict(a, preview="stale"))
    with pytest.raises(HTTPException) as exc:
        handle(*context, json.dumps(a).encode())
    assert exc.value.status_code == 412
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(s.send, [a, a]))
    assert results[0] == results[1]
    assert len(s.rows()) == 1 and s.rows()[0]["remaining"] == 180000
    assert s.send(dict(action="distributionResolve", token=a["token"]))["committed"]
    with pytest.raises(HTTPException) as exc:
        s.send(dict(a, token=str(uuid4())))
    assert exc.value.status_code == 409
    s.send(s.change(s.salary, **s.part, kind="move", active=False))
    june = dict(id=s.bill,date="2099-06-22",kind="move",target=[s.salary[0],"2099-05-15"])
    s.send(s.change([s.advance[0],"2099-05-30"], **june))
    s.send(s.change(s.advance, **dict(s.move, kind="rule"), **s.pref))
    with s.book.session() as session:
        b = Batch(session, context[1], *snapshot(*context))
        data = b.entities[s.bill]["data"]
        assert payday.funding(b, data, "2099-04-22") == s.salary
        assert payday.funding(b, data, "2099-05-22") == [s.salary[0],"2099-05-15"]
        assert payday.funding(b, data, "2099-06-22") == june["target"]
    assert s.book.ledger() == ledger
    assert s.options()["revision"] == revision+4
    with pytest.raises(HTTPException):
        s.send({"action":"distributionOptions"})


def test_partial_split_independent_coverage_and_no_balance_entry(context):
    s = Scenario(context)
    s.send(s.cmd(s.advance, **s.part, kind="configure", **s.pref))
    s.action("pay", s.advance, 50000)
    s.action("save", s.advance, 30000)
    before = s.book.ledger()
    with pytest.raises(HTTPException):
        s.change(s.advance, **dict(s.move,kind="rule"))
    s.send(s.change(s.advance, **s.move))
    assert s.book.ledger() == before
    assert (s.rows()[0]["fixed"], s.rows()[0]["remaining"]) == (80000,100000)
    with pytest.raises(HTTPException):
        s.action("pay", s.salary, 100001)
    s.action("save", s.salary, 100000)
    assert len({c["reserve"] for c in s.options()["configs"]}) == 2
    s.action("pay", s.salary, 100000)
    with pytest.raises(HTTPException):
        s.action("pay", s.salary, 1)
    s.action("pay", s.advance, 30000)
    assert snapshot(*context)[1][s.account]["data"]["balance_minor"] == 5000000-180000


def test_late_once_and_closed_assignment(context):
    s = Scenario(context)
    late = dict(s.move,target=[s.advance[0],"2099-04-30"])
    with pytest.raises(HTTPException):
        s.change(s.advance, **dict(late,kind="rule"))
    cmd = s.change(s.advance, **late)
    with pytest.raises(HTTPException):
        s.send(cmd)
    s.send(dict(cmd,acceptLate=True))
    assert s.rows()[0]["late"]
    s.send(s.cmd(late["target"], **s.part, kind="configure", **s.pref))
    s.action("save", late["target"], 180000)
    with pytest.raises(HTTPException):
        s.change(late["target"], kind="move", active=False, **s.part)


def test_income_correction_and_atomic_failure(context):
    s = Scenario(context)
    today = datetime.now(timezone.utc).date().isoformat()
    def receive(amount, **edits):
        a = dict(kind="receipt", operation="record", amount=amount, paidOn=today, account=s.account)
        return s.cmd(s.salary, **dict(a, **edits))
    a = receive(1300000)
    assert s.send(a) == s.send(a)
    s.send(receive(700000))
    def total():
        items = snapshot(*context)[1]
        facts = {i:x["data"]["amount_minor"] for i,x in items.items() if x["kind"]=="settlement"
                 and not x["data"]["voided_at"]}
        assert items[s.account]["data"]["balance_minor"] == 5000000 + sum(facts.values())
        return facts
    assert sorted(total().values()) == [700000,1300000]
    fact = next(i for i, n in total().items() if n == 700000)
    with pytest.raises(HTTPException):
        s.send(receive(900000, operation="correct", fact=fact, paidOn="2100-01-01"))
    assert total()[fact] == 700000
    s.send(receive(900000, operation="correct", fact=fact))
    assert sum(total().values()) == 2200000
    before = s.book.ledger()
    s.send(s.change(s.salary, kind="plan", id=s.salary[0], date=s.salary[1],
                    amount=1300000, expected="2099-04-24"))
    assert s.book.ledger() == before and sum(total().values()) == 2200000
    s.send(receive(0, operation="void", fact=next(i for i,n in total().items() if n == 900000)))
    assert sum(total().values()) == 1300000


def test_two_goal_sources_one_goal_disable_and_reactivate(context):
    s = Scenario(context)
    s.send(s.book.request("quickSave", draft=dict(kind="goal",account=s.account,day="2100-01-11",
                                                 title="Отпуск",amount=5000000)))
    goal = s.options()["goals"][0]["id"]
    def configure(pay, amount, active=True):
        s.send(s.change(pay, kind="contribution", id=pay[0], date=pay[1], goal=goal,
                        amount=amount, active=active, **s.pref))
    advance = [s.advance[0],"2099-04-30"]
    configure(s.salary,300000)
    configure(advance,150000)
    def saved():
        return snapshot(*context)[1][goal]["data"]["saved_minor"]
    assert saved() == 0
    for p,n,expected in [(s.salary,300000,300000),(advance,150000,450000)]:
        cmd = s.cmd(p,kind="save",parts=[dict(id=goal,date=p[1],amount=n)], total=n)
        s.send(cmd)
        assert s.send(cmd) and saved()==expected
        with pytest.raises(HTTPException):
            s.send(s.cmd(p,kind="save",parts=cmd["parts"],total=n))
    configure([advance[0],"2099-05-30"],150000,False)
    configure([advance[0],"2099-06-30"],150000)
    assert saved()==450000 and len(s.options()["goals"])==1
    d = snapshot(*context)[1][advance[0]]["data"]
    assert not payday.effective(d,"contribution","2099-05-30",goal)
    assert payday.effective(d,"contribution","2099-06-30",goal)["amount"]==150000


def test_read_contract_rejects_writes_and_fenced_tokens(context):
    s = Scenario(context)
    cmd = s.change(s.advance, **s.move)
    raw = json.dumps(cmd).encode()
    before = snapshot(*context)
    for action in ("paydayChange", "distribution", "distributionResolve", "quickSave"):
        with pytest.raises(HTTPException) as error:
            handle(*context, json.dumps(dict(cmd, action=action)).encode(),
                   match=cmd["etag"], payday_read=True)
        assert error.value.status_code == 422
    with pytest.raises(HTTPException):
        handle(*context, b'{"action":"distributionOptions","file":"a"}', payday_read=True)
    assert not s.send(dict(action="distributionResolve", token=cmd["token"]))["committed"]
    with pytest.raises(HTTPException):
        handle(*context, raw, match=cmd["etag"])
    assert snapshot(*context) == before
    attempt = s.change(s.advance, **s.move)
    conflict = s.change(s.advance, **dict(s.move, kind="rule"))
    def submit(request):
        try:
            return handle(*context, json.dumps(request).encode(), match=cmd["etag"]).status_code
        except HTTPException as error:
            return error.status_code
    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(submit, [attempt, conflict])) == [200, 409]
    assert len(s.rows()) == 1


def test_family_viewer_and_foreign_budget_cannot_move_or_receive(context):
    from backend.finance_db.family_service import manage_family, issue_invitation, resolve_invitation
    from backend.finance_db.ledger_service import VerifiedFinanceScope, FinanceCommandError

    engine, personal = context
    owner = personal.user_id
    profile = manage_family(engine, actor=owner, action="create", name="Семья")
    family = VerifiedFinanceScope(user_id=owner, profile_id=profile)
    s = Scenario((engine, family))
    viewer = uuid4().hex
    invite, secret = issue_invitation(
        engine, actor=owner, profile_id=profile, recipient=viewer, role="viewer")
    resolve_invitation(engine, actor=viewer, profile_id=profile,
                       invitation_id=invite, action="accept", secret=secret)
    read = VerifiedFinanceScope(user_id=viewer, profile_id=profile)
    assert not execute(engine, read, {"action":"distributionOptions","schema":4}, None)["writable"]
    move = s.change(s.advance, **s.move)
    credit = s.cmd(s.salary, kind="receipt", operation="record", amount=17000,
                   paidOn="2026-03-30", account=s.account)
    before = snapshot(engine, family)
    for scope in (read, personal):
        for command in [move, dict(move, action="paydayPreview"), credit]:
            with pytest.raises((HTTPException, FinanceCommandError)):
                execute(engine, scope, command, None)
    assert snapshot(engine, family) == before


def test_weekly_uses_last_anchored_salary_before_each_deadline(context):
    s = Scenario(context)
    with s.book.session() as session:
        b = Batch(session, context[1], *snapshot(*context))
        rule = {"date":"2099-04-22", "target":s.salary, "weekly_lag":0}
        for day in ("2099-04-22", "2099-04-29", "2099-05-06", "2099-05-13"):
            assert payday.target(b, rule, day) == s.salary
        assert payday.target(b, rule, "2099-05-20") == [s.salary[0], "2099-05-15"]


@pytest.mark.parametrize("linked_first", [False, True])
def test_existing_plan_and_separate_goal_do_not_duplicate_one_commitment(context, linked_first):
    s = Scenario(context)
    s.send(s.book.request("quickSave", draft=dict(kind="goal",account=s.account,day="2100-01-11",
                                                 title="Отпуск",amount=5000000)))
    goal = s.options()["goals"][0]["id"]
    linked = dict(kind="rule", target=s.salary, goal=goal, **s.part, **s.pref)
    separate = dict(kind="contribution", id=s.salary[0], date=s.salary[1],
                    goal=goal, amount=180000, **s.pref)
    a, b = (s.advance, linked), (s.salary, separate)
    first, second = (a,b) if linked_first else (b,a)
    s.send(s.change(first[0], **first[1]))
    before = snapshot(*context)
    with pytest.raises(HTTPException):
        s.change(second[0], **second[1])
    assert snapshot(*context) == before
