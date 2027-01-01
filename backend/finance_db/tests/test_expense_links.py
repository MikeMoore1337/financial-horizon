"""Fixed synthetic amounts, actual runtime role and PostgreSQL transactions."""
import json
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import text

from backend.finance_db import excel_roundtrip as excel
from backend.finance_db.automation import Batch, execute, handle, snapshot
from backend.finance_db.db import finance_transaction
from backend.finance_db.family_service import manage_family, issue_invitation, resolve_invitation
from backend.finance_db.ledger_service import FinanceCommandError, VerifiedFinanceScope
from backend.finance_db.snapshot import get_finance_delta
from backend.finance_db.tests.test_ledger_service import context, add_account


DAY = "2099-12-30"
NEXT = "2100-01-06"
RENT = 3_000_000


class Book:
    def __init__(self, engine, scope):
        self.engine, self.scope = engine, scope
        self.account, _ = add_account(engine, scope, opening=5_000_000)
        self.category = str(uuid4())
        with self.session() as s:
            b = Batch(s, scope, *snapshot(engine, scope))
            b.run("budget.category.create", dict(id=self.category, name="Жильё"))
            self.rent = b.plan(["Аренда", RENT, DAY, "Расход", "Жильё", "Еженедельно", 1, ""])
            self.internet = b.plan(["Интернет", 75000, "2099-12-31", "Расход", "", "Разово", 1, ""])

    def session(self):
        return finance_transaction(self.engine, verified_user_id=self.scope.user_id, profile_id=self.scope.profile_id)

    def send(self, data, scope=None):
        return execute(self.engine, scope or self.scope, data, None)

    def request(self, action, **data):
        options = self.send(dict(action="paymentOptions"))
        return dict(action=action, revision=options["revision"], etag=options["etag"], token=str(uuid4()), **data)

    def expense(self, **edits):
        draft = dict(kind="expense", account=self.account, amount=RENT, day=DAY, note="Аренда", category=self.category)
        return self.request("quickSave", draft={**draft, **edits})

    def link(self, tx, expected=None, day=DAY):
        return self.request("expenseLink", transaction=tx, expected=expected,
                            plan=self.rent if day else None, occurrence=day)

    def ledger(self):
        with self.session() as s:
            return (s.execute(text("SELECT * FROM ledger_transactions ORDER BY id")).all(),
                    s.execute(text("SELECT * FROM ledger_postings ORDER BY transaction_id,account_id")).all())

    def check(self, tx, amount, paid, day=DAY):
        _, items = snapshot(self.engine, self.scope)
        assert items[self.account]["data"]["balance_minor"] == 5_000_000 - amount
        assert items[tx]["data"]["occurred_on"] == DAY and items[tx]["data"]["note"] == "Аренда"
        assert items[tx]["data"]["postings"] == [dict(account_id=self.account, signed_minor=-amount)]
        assignment, = [e["data"] for e in items.values() if e["kind"] == "budget_assignment"]
        assert assignment["category_id"] == self.category and assignment["transaction_id"] == tx
        active = [e for e in items.values() if e["kind"] == "settlement" and not e["data"]["voided_at"]]
        assert len(active) == int(bool(paid))
        rows = excel.project(items, {}, DAY, NEXT, DAY)
        assert rows[excel.OPS][tx]["write"] == (not paid)
        if paid:
            fact, = active
            assert fact["data"] == dict(expense_transaction_id=tx, obligation_id=self.rent,
                                        occurrence_on=day, paid_on=DAY, amount_minor=paid, voided_at=None)
            return fact["id"]

    def delta(self, since, kinds):
        delta = get_finance_delta(self.engine, scope=self.scope, since_revision=since, page_revisions=1).body
        assert not delta["has_more"] and delta["next_since_revision"] == since + 1
        images = [c["payload"]["entity"] for c in delta["changes"]]
        assert [i["kind"] for i in images] == kinds
        _, items = snapshot(self.engine, self.scope)
        for image in images:
            assert items[image["id"]] == image


def test_attach_move_unlink_preserve_all_rows_and_audit(context):
    b = Book(*context)
    tx = b.send(b.expense())["target"]
    original = b.ledger()
    assert [len(rows) for rows in original] == [1, 1]
    b.check(tx, RENT, 0)
    args = b.link(tx)
    saved = b.send(args)
    assert b.send(args)["revision"] == saved["revision"]
    b.delta(args["revision"], ["settlement"])
    first = b.check(tx, RENT, RENT)
    assert b.ledger() == original
    for bad in [b.link(tx, first, "2099-12-31"), dict(b.link(tx, first, "2099-12-31"), plan=b.internet),
                b.link(tx), b.expense(edit=tx), b.expense(plan=b.rent, occurrence=DAY)]:
        with pytest.raises((FinanceCommandError, HTTPException)):
            b.send(bad)
        assert b.ledger() == original and b.check(tx, RENT, RENT) == first
    move = b.link(tx, first, NEXT)
    b.send(move)
    b.delta(move["revision"], ["settlement", "settlement"])
    second = b.check(tx, RENT, RENT, NEXT)
    assert first != second and b.ledger() == original
    remove = b.link(tx, second, None)
    b.send(remove)
    b.delta(remove["revision"], ["settlement"])
    b.check(tx, RENT, 0)
    assert b.ledger() == original
    detail = b.send(dict(action="paymentOptions", transaction=tx))["transaction"]
    assert detail["eligible"] and len(detail["history"]) == 3
    assert detail["history"][1]["before"]["fact"] == first and detail["history"][1]["after"]["fact"] == second


@pytest.mark.parametrize("amount", [1_200_000, RENT])
def test_one_debit_response_loss_and_undo(context, amount):
    b = Book(*context)
    save = b.expense(plan=b.rent, occurrence=DAY, amount=amount)
    body = json.dumps(save).encode()
    with pytest.raises(HTTPException) as err:
        handle(*context, body, match='"wrong"')
    assert err.value.status_code == 412 and b.ledger() == ([], [])
    handle(*context, body, match=save["etag"])
    result = json.loads(handle(*context, body, match=save["etag"]).body)
    b.delta(save["revision"], ["transaction", "budget_assignment", "settlement"])
    b.check(result["target"], amount, amount)
    assert [len(rows) for rows in b.ledger()] == [1, 1]
    with pytest.raises(HTTPException):
        b.send(dict(save, draft=dict(save["draft"], amount=1)))
    undo = b.request("quickUndo", original=save["token"])
    b.send(undo)
    b.send(undo)
    b.delta(undo["revision"], ["settlement", "transaction"])
    assert [len(rows) for rows in b.ledger()] == [2, 2]
    items = snapshot(*context)[1]
    assert items[b.account]["data"]["balance_minor"] == 5_000_000
    assert not any(e["kind"] == "settlement" and not e["data"]["voided_at"] for e in items.values())
    with pytest.raises(HTTPException):
        b.send(b.link(result["target"]))


def test_two_devices_last_remaining_and_direct_payment(context):
    b = Book(*context)
    tx = b.send(b.expense())["target"]
    direct = b.expense(kind="payment", plan=b.rent, occurrence=DAY, category=None)
    link = b.link(tx)

    def race(req):
        try:
            return b.send(req)["revision"]
        except HTTPException as e:
            assert e.status_code == 409
            return None

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(race, [direct, link]))
    assert results.count(None) == 1
    assert len(b.ledger()[0]) == (2 if results[0] else 1)
    assert len([e for e in snapshot(*context)[1].values() if e["kind"] == "settlement"]) == 1
    with pytest.raises((HTTPException, FinanceCommandError)):
        b.send(b.expense(plan=b.rent, occurrence=DAY, amount=1))
    with pytest.raises(HTTPException):
        b.send(dict(link, token=str(uuid4())))


def test_family_readonly_profile_and_protected_splits(context):
    engine, personal = context
    owner = personal.user_id
    profile = manage_family(engine, actor=owner, action="create", name="Семья")
    b = Book(engine, VerifiedFinanceScope(user_id=owner, profile_id=profile))
    viewer = uuid4().hex
    invite, secret = issue_invitation(engine, actor=owner, profile_id=profile, recipient=viewer, role="viewer")
    resolve_invitation(engine, actor=viewer, profile_id=profile, invitation_id=invite, action="accept", secret=secret)
    read = VerifiedFinanceScope(user_id=viewer, profile_id=profile)
    tx = b.send(b.expense())["target"]
    args = b.link(tx)
    assert not b.send(dict(action="paymentOptions", transaction=tx), read)["writable"]
    with pytest.raises((HTTPException, FinanceCommandError)) as error:
        b.send(args, read)
    assert error.value.status_code == 403 if isinstance(error.value, HTTPException) else error.value.status == 403
    with pytest.raises(HTTPException):
        b.send(args, personal)
    b.send(args)
    req = dict(action="familyActivity", month="2099-12")
    report = b.send(req, read)
    assert report["pending"] == RENT
    assert report["settlement"]["state"] == "incomplete" and not report["settlement"]["pairs"]
    assert next(item for item in report["items"] if item["id"] == tx)["issue"] == "linked"
    def share():
        return b.request("shareSave", id=tx, month="2099-12", payer=owner, weights={owner: 1}, mode="equal")
    with pytest.raises(HTTPException):
        b.send(share())
    b.send(b.link(tx, b.check(tx, RENT, RENT), None))
    b.send(share())
    with pytest.raises(HTTPException):
        b.send(b.link(tx))
    assert b.send(req)["pending"] == 0
    assert sum(t["paid"] for t in b.send(req)["totals"]) == RENT


def test_bank_expense_split_and_direct_payment_reject_link_commands(context):
    from backend.finance_db.bank_import_candidate import commit_bank_import_candidate
    from backend.finance_db.ledger_service import get_account_snapshot
    from backend.finance_db.tests.test_bank_import_candidate import request_for

    b = Book(*context)
    before = get_account_snapshot(b.engine, scope=b.scope)
    versions = {row["id"]: row["entity_revision"] for row in before.body["entities"]}
    request = request_for(b.scope, (b.account, versions), before.body["revision"])
    request["operations"][0].update(kind="expense", description="Покупка по выписке")
    commit_bank_import_candidate(b.engine, scope=b.scope, request=request,
                                 if_match=before.etag, idempotency_key=request["client_mutation_id"])
    other = str(uuid4())
    with b.session() as s:
        batch = Batch(s, b.scope, *snapshot(*context))
        batch.run("budget.category.create", dict(id=other, name="Связь"))
    parts = [dict(category=b.category, amount=1000), dict(category=other, amount=500)]
    b.send(b.expense(amount=1500, category=None, parts=parts))
    b.send(b.expense(kind="payment", category=None, plan=b.rent, occurrence=DAY, amount=1000))
    rev, rows = snapshot(*context)
    txs = [k for k, row in rows.items() if row["kind"] == "transaction"]
    assert len(txs) == 3
    original = b.ledger()
    for tx in txs:
        assert not b.send(dict(action="paymentOptions", transaction=tx))["transaction"]["eligible"]
        with pytest.raises(HTTPException) as exc:
            b.send(b.link(tx, day=NEXT))
        assert exc.value.status_code == 422
    with pytest.raises(HTTPException):
        b.send(b.expense(plan=b.rent, occurrence=NEXT, amount=1500, category=None, parts=parts))
    assert snapshot(*context) == (rev, rows)
    assert b.ledger() == original


@pytest.mark.parametrize("kind", ["payment", "expense"])
@pytest.mark.parametrize("paged", [False, True])
def test_retry_reads_receipt_even_if_snapshot_changes(context, monkeypatch, kind, paged):
    from backend.finance_db import automation
    from backend.finance_db.snapshot import get_finance_snapshot

    b = Book(*context)
    cmd = b.expense(kind=kind, plan=b.rent, occurrence=DAY, amount=1_200_000, category=None)
    committed = b.send(cmd)
    original = b.ledger()
    assert [len(rows) for rows in original] == [1, 1]

    # Another connection commits between snapshot and lock, or between two pages.
    def concurrent_read(engine, *, scope, cursor):
        page = get_finance_snapshot(engine, scope=scope, cursor=cursor, limit_entities=1 if paged else 1000)
        if not cursor:
            add_account(engine, scope, name=uuid4().hex)
        return page

    with monkeypatch.context() as patch:
        patch.setattr(automation, "get_finance_snapshot", concurrent_read)
        replay = b.send(cmd)
        assert replay["revision"] == committed["revision"] and replay["target"] == committed["target"]
        with pytest.raises(HTTPException) as changed:
            b.send(dict(cmd, draft=dict(cmd["draft"], amount=200_000)))
        assert changed.value.status_code == 409
        with pytest.raises(HTTPException) as stale:
            b.send(dict(cmd, token=str(uuid4())))
        assert stale.value.status_code == 409
    assert b.ledger() == original
    items = snapshot(*context)[1]
    assert items[b.account]["data"]["balance_minor"] == 3_800_000
    assert [row["data"]["amount_minor"] for row in items.values() if row["kind"] == "settlement"] == [1_200_000]


def test_bank_match_allocated_debit_once_and_never_reverse_it(context):
    from backend.finance_db.bank_import_candidate import commit_bank_import_candidate, undo_bank_import_candidate
    from backend.finance_db.ledger_service import get_account_snapshot
    from backend.finance_db.tests.test_bank_import_candidate import request_for

    b = Book(*context)
    tx = b.send(b.expense(plan=b.rent, occurrence=DAY, amount=1_200_000))["target"]
    original = b.ledger()
    before = get_account_snapshot(b.engine, scope=b.scope)
    versions = {row["id"]: row["entity_revision"] for row in before.body["entities"] if row["kind"] == "account"}
    request = request_for(b.scope, (b.account, versions), before.body["revision"])
    op = request["operations"][0]
    op.update(kind="expense", occurred_on=DAY, amount_minor=1_200_000, description="Аренда по выписке",
              reviewed_transaction_ids=[tx])

    def commit():
        return commit_bank_import_candidate(b.engine, scope=b.scope, request=request,
                                            if_match=before.etag, idempotency_key=request["client_mutation_id"])

    with pytest.raises(FinanceCommandError) as duplicate:
        commit()
    assert duplicate.value.status == 409 and b.ledger() == original
    request["client_mutation_id"] = str(uuid4())
    op["match"] = {"payment": tx}
    result = commit()
    assert result.status == 201 and result.body["new_operations"] == 0
    assert commit().body["replayed"]
    with b.session() as s:
        assert str(s.scalar(text("SELECT transaction_id FROM bank_import_rows"))) == tx
    assert not b.send(dict(action="paymentOptions", transaction=tx))["transaction"]["eligible"]
    undo = dict(schema_version=1, client_mutation_id=str(uuid4()), base_revision=result.body["revision"],
                batch_key=request["batch_key"], reason="Синтетическая отмена")
    with pytest.raises(FinanceCommandError) as error:
        undo_bank_import_candidate(b.engine, scope=b.scope, request=undo, if_match=result.etag,
                                   idempotency_key=undo["client_mutation_id"])
    assert error.value.status == 409 and b.ledger() == original
    b.check(tx, 1_200_000, 1_200_000)


def test_prior_payment_reader_after_link_move_unlink(context):
    from backend.finance_db.snapshot import get_finance_snapshot

    b = Book(*context)
    tx = b.send(b.expense(amount=1_200_000))["target"]
    original = b.ledger()
    previous = None
    for day in (DAY, NEXT, None):
        change = b.link(tx, previous, day)
        b.send(change)
        previous = b.check(tx, 1_200_000, 1_200_000 if day else 0, day)
        assert b.ledger() == original
        # The old tab must reload the whole snapshot before changing the view of a debit.
        with pytest.raises(FinanceCommandError) as err:
            get_finance_delta(b.engine, scope=b.scope, since_revision=change["revision"], legacy_payments=True)
        assert err.value.code == "snapshot_required"
        rows, cursor = {}, None
        while True:
            page = get_finance_snapshot(b.engine, scope=b.scope, cursor=cursor, limit_entities=1,
                                        legacy_payments=True).body
            rows.update({e["id"]: e for e in page["entities"]})
            cursor = page.get("next_cursor")
            if not cursor:
                break
        assert not any("expense_transaction_id" in e["data"] for e in rows.values())
        canonical = snapshot(*context)[1][tx]
        legacy = rows[tx]
        assert [e["id"] for e in rows.values() if e["kind"] == "transaction"] == [tx]
        assert canonical["data"]["kind"] == "expense"
        expected = dict(canonical["data"])
        if day:
            expected.update(kind="payment", payment_link=dict(settlement_id=previous, loan_payment_id=None))
            assert rows[previous]["data"]["occurrence_on"] == day
            with pytest.raises(FinanceCommandError):
                with b.session() as s:
                    batch = Batch(s, b.scope, *snapshot(*context))
                    batch.run("settlement.payment.void", dict(transaction_id=tx, fact_id=previous,
                              account_id=b.account, reason="Отмена в старой вкладке"), tx, previous, b.account)
        assert legacy == dict(canonical, data=expected)
        assert b.ledger() == original


@pytest.mark.parametrize("linked", [True, False])
@pytest.mark.parametrize("utc_day", [29, 31])
def test_quick_undo_uses_original_expense_day_across_utc_midnight(context, monkeypatch, linked, utc_day):
    from datetime import datetime, timezone
    from backend.finance_db import ledger_service

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            # 00:16 in Moscow or 19:16 in New York, both on the 30th.
            return cls(2099, 12, utc_day, 21 if utc_day == 29 else 0, 16, tzinfo=timezone.utc).astimezone(tz)

    monkeypatch.setattr(ledger_service, "datetime", Clock)
    b = Book(*context)
    request = b.expense(amount=1_200_000, **({"plan": b.rent, "occurrence": DAY} if linked else {}))
    tx = b.send(request)["target"]
    undo = b.request("quickUndo", original=request["token"])
    result = b.send(undo)
    assert b.send(undo)["revision"] == result["revision"] == undo["revision"] + 1
    items = snapshot(*context)[1]
    movements = [row for row in items.values() if row["kind"] == "transaction"]
    assert len(movements) == 2
    reversal, = [e for e in movements if e["data"]["kind"] == "reversal"]
    assert reversal["data"]["reversed_transaction_id"] == tx
    assert reversal["data"]["occurred_on"] == items[tx]["data"]["occurred_on"] == DAY
    assert reversal["data"]["postings"] == [dict(account_id=b.account, signed_minor=1_200_000)]
    assert items[b.account]["data"]["balance_minor"] == 5_000_000
    assert not any(e["kind"] == "settlement" and not e["data"]["voided_at"] for e in items.values())
    delta = get_finance_delta(b.engine, scope=b.scope, since_revision=undo["revision"]).body
    assert delta["changes"][-1]["payload"]["entity"] == reversal
