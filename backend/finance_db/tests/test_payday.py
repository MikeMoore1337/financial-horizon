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
@pytest.mark.parametrize("start", ["2099-04-15","2099-05-15"])
def test_existing_plan_and_separate_goal_do_not_duplicate_one_commitment(context, linked_first, start):
    s = Scenario(context)
    s.send(s.book.request("quickSave", draft=dict(kind="goal",account=s.account,day="2100-01-11",
                                                 title="Отпуск",amount=5000000)))
    goal = s.options()["goals"][0]["id"]
    linked = dict(kind="rule", target=s.salary, goal=goal, **s.part, **s.pref)
    separate = dict(kind="contribution", id=s.salary[0], date=start,
                    goal=goal, amount=180000, **s.pref)
    a, b = (s.advance, linked), ([s.salary[0], start], separate)
    first, second = (a,b) if linked_first else (b,a)
    s.send(s.change(first[0], **first[1]))
    before = snapshot(*context)
    with pytest.raises(HTTPException):
        s.change(second[0], **second[1])
    assert snapshot(*context) == before

    if start == "2099-05-15" and not linked_first:
        s.send(s.change(s.advance, **linked, end="2099-05-01"))


def test_goal_completion_and_truncated_rule_protect_original_saving(context):
    from backend.finance_db.tests.test_goal_candidate import goal_cmd, send
    s = Scenario(context)
    s.send(s.book.request("quickSave", draft=dict(kind="goal", account=s.account,
            day="2100-01-11", title="Отпуск", amount=450000)))
    goal = s.options()["goals"][0]["id"]
    may = [s.salary[0], "2099-05-15"]
    advance = [s.advance[0], "2099-05-30"]
    def contribution(p, amount):
        return dict(kind="contribution", id=p[0], date=p[1], goal=goal, amount=amount, **s.pref)
    s.send(s.change(s.salary, **contribution(s.salary,300000)))
    s.send(s.change(advance, **contribution(advance,150000)))
    for p,n in [(may,300000),(advance,150000)]:
        s.send(s.cmd(p,kind="save",parts=[dict(id=goal,date=p[1],amount=n)], total=n))
    current = snapshot(*context)
    with pytest.raises(HTTPException):
        s.change(s.salary, **contribution(s.salary,200000), end="2099-05-01")
    assert snapshot(*context) == current
    today = datetime.now(timezone.utc).date().isoformat()
    send(*context, *goal_cmd(*context, goal,s.account,"complete",on=today))
    assert snapshot(*context)[1][goal]["data"]["saved_minor"] == 450000
    assert not s.options()["goals"]
    june = [s.salary[0],"2099-06-15"]
    with pytest.raises(HTTPException):
        s.send(s.cmd(june, kind="save", parts=[dict(id=goal,date=june[1],amount=1)], total=1))
    s.send(s.change(june, **contribution(june,300000), active=False))


def test_same_account_correction_preserves_earmarks_and_rolls_back_shortage(context):
    from backend.finance_db.ledger_service import FinanceCommandError
    s = Scenario(context)
    acc, _ = add_account(*context, opening=0)
    today = datetime.now(timezone.utc).date().isoformat()
    def receipt(amount, **fields):
        return s.send(s.cmd(s.salary, kind="receipt", account=acc, amount=amount,
                            paidOn=today, operation="correct" if fields else "record", **fields))
    def fact():
        return next(i for i,e in snapshot(*context)[1].items() if e["kind"]=="settlement"
                    and not e["data"].get("voided_at"))
    receipt(1300000)
    s.send(s.cmd(s.advance, **s.part, kind="configure", method="save",
                 account=acc, source=acc, receiving=acc))
    s.action("save",s.advance,100000)
    for n in (1400000, 110000):
        receipt(n,fact=fact())
        assert snapshot(*context)[1][acc]["data"]["available_minor"] == n-100000
    current = snapshot(*context)
    with pytest.raises((FinanceCommandError,HTTPException)):
        receipt(99000,fact=fact())
    assert snapshot(*context) == current


def test_delta_roundtrip_actual_rule_and_goal_versions(context):
    import subprocess
    from pathlib import Path
    from backend.finance_db.snapshot import get_finance_delta
    s = Scenario(context)
    s.send(s.book.request("quickSave", draft=dict(kind="goal", account=s.account, day="2100-01-11",
                                                 title="Отпуск", amount=5000000)))
    goal=s.options()["goals"][0]["id"]
    before, initial=snapshot(*context)
    s.send(s.change(s.advance, **s.move))
    s.send(s.change(s.salary, **s.part, kind="move",active=False))
    s.send(s.change(s.advance, **dict(s.move,kind="rule"), goal=goal, **s.pref))
    s.action("pay", s.salary, 100000)
    s.send(s.change(s.salary, kind="plan", id=s.salary[0],date=s.salary[1],
                    amount=1500000,expected=s.salary[1]))
    s.send(s.change(s.advance,kind="contribution",id=s.advance[0],date=s.advance[1],
                    amount=150000,goal=goal,**s.pref))
    save=s.cmd(s.advance,kind="save",parts=[dict(id=goal,date=s.advance[1],amount=150000)],total=150000)
    s.send(save)
    s.send(s.cmd(s.advance,kind="cancel",original=save["token"]))
    after, final=snapshot(*context)
    delta=get_finance_delta(context[0], scope=context[1], since_revision=before).body
    source="""
import {readFileSync} from 'node:fs';
import {deepStrictEqual} from 'node:assert';
import {applyFinanceDeltaCandidate} from './src/cloud/verified-delta-candidate.mjs';
const {profileId,actor,before,after,initial,delta,final}=JSON.parse(readFileSync(0,'utf8'));
const guard={scope:'account:'+actor,profileId,generation:1,epoch:'c'.repeat(32),signal:new AbortController().signal};
const local={...guard,revision:before,entities:initial,pending:[],conflicts:[]};
const applied=applyFinanceDeltaCandidate(local,delta,guard);
deepStrictEqual(applied.revision,after);
deepStrictEqual(Object.fromEntries(applied.entities.map(e=>[e.id,e])),final);
"""
    proof = dict(profileId=str(context[1].profile_id),actor=context[1].user_id,
                 before=before,after=after,initial=list(initial.values()),delta=delta,final=final)
    outcome = subprocess.run(["node","--input-type=module","-e",source],input=json.dumps(proof),
                             cwd=Path(__file__).resolve().parents[3],text=True,capture_output=True,timeout=12)
    assert not outcome.returncode, outcome.stderr[:650]


def test_commit_response_loss_resolves_original_receipt(context, monkeypatch):
    from sqlalchemy.exc import SQLAlchemyError
    from backend.finance_db import automation

    s = Scenario(context)
    cmd = s.cmd(s.salary, kind="receipt", operation="record", amount=1300000, account=s.account,
                paidOn=datetime.now(timezone.utc).date().isoformat())
    def disconnect(*args, **kwargs):
        execute(*args, **kwargs)
        raise SQLAlchemyError("lost confirmation after commit")

    with monkeypatch.context() as patch:
        patch.setattr(automation, "execute", disconnect)
        with pytest.raises(HTTPException) as exc:
            handle(*context, json.dumps(cmd).encode(), match=cmd["etag"], goals=True)
        assert exc.value.status_code == 503
    committed = snapshot(*context)
    assert s.send(dict(action="distributionResolve", token=cmd["token"]))["committed"]
    s.send(cmd)
    assert snapshot(*context) == committed
    assert len([e for e in committed[1].values() if e["kind"] == "settlement"]) == 1


def test_returned_override_does_not_permanently_block_archiving(context):
    from backend.finance_db.ledger_service import FinanceCommandError

    s = Scenario(context)
    def archive():
        with s.book.session() as session:
            b = Batch(session, s.book.scope, *snapshot(*context))
            b.run("planner.obligation.archive", dict(id=s.bill), s.bill)

    s.send(s.change(s.advance, **s.move))
    with pytest.raises((FinanceCommandError, HTTPException)):
        archive()
    s.send(s.change(s.salary, **s.part, kind="move", active=False))
    archive()
    assert snapshot(*context)[1][s.bill]["data"]["deleted_at"]


@pytest.mark.parametrize("linked_first", [False, True])
def test_exception_uses_real_destination_for_goal_overlap(context, linked_first):
    s = Scenario(context)
    s.send(s.book.request("quickSave", draft=dict(kind="goal",account=s.account,day="2100-01-11",
                                                 title="Отпуск",amount=5000000)))
    goal = s.options()["goals"][0]["id"]
    may = [s.salary[0], "2099-05-15"]
    original = [s.advance[0], "2099-04-30"]
    one = dict(kind="move",id=s.bill,date="2099-05-22")
    s.send(s.change(original, **one, target=may))
    linked = (s.advance,dict(kind="rule",target=s.advance,goal=goal,**s.part,**s.pref))
    separate = (may,dict(kind="contribution", id=may[0],date=may[1],goal=goal,
                         amount=180000, **s.pref))
    first, second = (linked,separate) if linked_first else (separate,linked)
    s.send(s.change(first[0], **first[1]))
    before = snapshot(*context)
    with pytest.raises(HTTPException):
        s.change(second[0], **second[1])
    assert snapshot(*context) == before
    # Returning the untouched exception makes the commitments independent again.
    s.send(s.change(may, **one, active=False))
    s.send(s.change(second[0], **second[1]))
    with s.book.session() as session:
        b = Batch(session, s.book.scope, *snapshot(*context))
        assert payday.funding(b, b.entities[s.bill]["data"], one["date"]) == original


def test_previous_contribution_use_cannot_release_another_bills_coverage(context):
    from backend.finance_db.tests.test_goal_candidate import goal_cmd, send
    s = Scenario(context)
    s.send(s.book.request("quickSave", draft=dict(kind="goal",account=s.account,day="2100-01-11",
                                                 title="Отпуск",amount=5000000)))
    goal = s.options()["goals"][0]["id"]
    s.send(s.change(s.salary, kind="contribution", id=s.salary[0],date=s.salary[1],
                    goal=goal,amount=180000,**s.pref))
    part = dict(id=goal, date=s.salary[1], amount=180000)
    save = s.cmd(s.salary,kind="save",parts=[part],total=180000)
    s.send(save)
    today = datetime.now(timezone.utc).date().isoformat()
    send(*context,*goal_cmd(*context, goal,s.account,"use",on=today,
                            amountCents=180000,usage="virtual-release"))
    s.send(s.cmd(s.advance, **s.part,kind="configure",goal=goal,**s.pref))
    s.action("save",s.advance,180000)
    before = snapshot(*context)
    assert before[1][s.bill]["data"]["goal_coverage"][0]["saved"] == 180000
    for cmd in (dict(kind="release",parts=[part],total=180000),
                dict(kind="cancel",original=save["token"])):
        with pytest.raises(HTTPException):
            s.send(s.cmd(s.salary,**cmd))
        assert snapshot(*context) == before


def test_oversize_goal_contribution_does_not_consume_other_transfer_capacity(context):
    s = Scenario(context)
    card,_ = add_account(*context,opening=180000)
    s.send(s.book.request("quickSave", draft=dict(kind="goal",account=card,day="2100-01-11",
                                                 title="Отпуск",amount=280000)))
    goal = s.options()["goals"][0]["id"]
    for p in (s.salary,s.advance):
        s.send(s.change(p, kind="contribution",id=p[0],date=p[1],goal=goal,amount=180000,
                        method="save",account=card,source=card,receiving=card))
    s.send(s.cmd(s.salary,kind="save",parts=[dict(id=goal,date=s.salary[1],amount=180000)],total=180000))
    s.send(s.cmd(s.advance,kind="receipt",operation="record",account=card,amount=180000,
                 paidOn=datetime.now(timezone.utc).date().isoformat()))
    s.send(s.cmd(s.advance,kind="configure",**s.part,method="transfer",
                 source=card,receiving=card,account=s.account))
    s.action("transfer",s.advance,180000)
    assert snapshot(*context)[1][card]["data"]["available_minor"] == 0


def test_split_after_payment_reversal_can_cover_both_parts_without_a_duplicate_debit(context):
    s = Scenario(context)
    s.send(s.book.request("quickSave", draft=dict(kind="goal",account=s.account,day="2100-01-11",
                                                 title="Отпуск",amount=5000000)))
    goal = s.options()["goals"][0]["id"]
    s.send(s.cmd(s.advance, **s.part,kind="configure",**s.pref))
    pay = s.cmd(s.advance,kind="pay",parts=[dict(s.part,amount=50000)],total=50000)
    s.send(pay)
    s.send(s.change(s.advance, **s.move))
    s.send(s.cmd(s.advance,kind="cancel",original=pay["token"]))
    for p,n in [(s.advance,50000),(s.salary,130000)]:
        s.send(s.cmd(p, **s.part,kind="configure",goal=goal,**s.pref))
        s.action("save",p,n)
    state = snapshot(*context)[1]
    assert [r["saved"] for r in state[s.bill]["data"]["goal_coverage"]] == [50000,130000]
    assert state[goal]["data"]["saved_minor"] == 180000
    assert state[s.account]["data"]["balance_minor"] == 5000000
    assert state[s.account]["data"]["available_minor"] == 4820000


def test_goal_links_use_both_parts_of_an_existing_exception(context):
    """The forecast replaces one recommendation for the entire due date."""
    s = Scenario(context)
    s.send(s.book.request("quickSave", draft=dict(kind="goal",account=s.account,day="2100-01-11",
                                                 title="Отпуск",amount=5000000)))
    goal = s.options()["goals"][0]["id"]
    may = [s.salary[0], "2099-05-15"]
    original = [s.advance[0], "2099-04-30"]
    part = dict(id=s.bill,date="2099-05-22")
    def configure(pair, goal_id):
        s.send(s.cmd(pair, **part,kind="configure",goal=goal_id,**s.pref))
    def links():
        data = snapshot(*context)[1][s.bill]["data"]
        inherited = payday.effective(data,"rule",part["date"])
        override = [r["goal"] for r in data.get("goal_links",[]) if r["date"] == part["date"]]
        return override or [inherited["goal"]]

    configure(original, None)
    pay = s.cmd(original,kind="pay",parts=[dict(part,amount=50000)],total=50000)
    s.send(pay)
    s.send(s.change(original,kind="move",target=may,**part))
    s.send(s.cmd(original,kind="cancel",original=pay["token"]))
    configure(may, goal)
    assert links() == [goal]
    s.send(s.change(s.advance,kind="rule",target=s.advance,goal=goal,**s.part,**s.pref))
    assert links() == [goal]
    configure(may, None)
    assert links() == [None]
    configure(original, goal)
    assert links() == [goal]
    configure(may, goal)
    assert links() == [goal]
