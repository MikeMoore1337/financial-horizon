"""Synthetic monthly reports. Integration cases require the disposable finance CI database."""
from random import Random
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import event

from backend.finance_db.automation import Batch, execute, snapshot
from backend.finance_db.db import finance_transaction
from backend.finance_db.family_service import manage_family, issue_invitation, resolve_invitation
from backend.finance_db.family_settlements import reconcile
from backend.finance_db.family_shares import confirmed, split
from backend.finance_db.ledger_service import FinanceCommandError, VerifiedFinanceScope
from backend.finance_db.tests.test_ledger_service import add_account, context


def totals(*values):
    return {chr(65+i): dict(paid=paid, part=part, name="Тёзка") for i, (paid, part) in enumerate(values)}


def test_examples_and_identical_labels():
    assert reconcile({}) == reconcile(totals((0, 0), (123, 123))) == []
    assert reconcile(totals((600000, 400000), (200000, 400000))) == [("B", "A", 200000)]
    assert reconcile(totals((900000, 400000), (300000, 400000), (0, 400000))) == [
        ("B", "A", 100000), ("C", "A", 400000)]
    assert reconcile(totals((0, 3), (4, 0), (5, 0), (0, 6))) == [
        ("A", "B", 3), ("D", "B", 1), ("D", "C", 5)]
    assert reconcile(totals((-120000, -60000), (0, -60000))) == [("A", "B", 60000)]
    n = 2**53 - 1
    assert reconcile(totals((n, 0), (0, n))) == [("B", "A", n)]
    assert split(10001, dict(c=1, b=1, a=1)) == dict(a=3334, b=3334, c=3333)


@pytest.mark.parametrize("data", [
    totals((1, 0)), totals((False, 0)), totals((1.0, 1)), totals((2**53, 2**53)),
    totals((2**52, 0), (2**52, 0), (0, 2**52), (0, 2**52)), {"": dict(paid=0, part=0)},
])
def test_bad_input(data):
    with pytest.raises(ValueError):
        reconcile(data)


def test_conservation_under_permutation():
    rng = Random(368)
    for count in range(2, 20):
        for _ in range(20):
            rows = [(rng.randrange(-100000, 120000), rng.randrange(-100000, 120000)) for _ in range(count)]
            data = totals(*rows, (sum(part-paid for paid, part in rows), 0))
            pairs = reconcile(data)
            shuffled = list(data.items())
            rng.shuffle(shuffled)
            assert pairs == reconcile(dict(shuffled))
            remaining = {u: t["paid"] - t["part"] for u, t in data.items()}
            assert sum(n for _, _, n in pairs) == sum(n for n in remaining.values() if n > 0)
            assert len({(p, r) for p, r, _ in pairs}) == len(pairs)
            for p, r, n in pairs:
                assert p != r and n > 0 and remaining[p] < 0 < remaining[r]
                remaining[p] += n
                remaining[r] -= n
            assert not any(remaining.values())


def test_confirmed_shares_and_refund_order():
    a, b = "a"*32, "b"*32

    def tx(amount):
        return dict(kind="transaction", data=dict(occurred_on="2026-03-01",
                    kind="expense" if amount < 0 else "income",
                    postings=[dict(account_id="joint", signed_minor=amount)]))
    entities = dict(joint=dict(kind="account", data=dict(currency="RUB")), x=tx(-101), y=tx(51), z=tx(50))
    share = dict(actor=b, payer=a, amount=101, weights={a: 6000, b: 4000}, portions={a: 61, b: 40})
    credit = dict(actor=a, payer=a, refundOf="x", amount=51)
    shares = dict(z=dict(credit, amount=50), y=credit, x=share)
    available, portions, problems = confirmed(entities, shares, set())
    assert not problems and available == {"x": 0}
    assert portions["y"] == {a: -31, b: -20} and portions["z"] == {a: -30, b: -20}
    assert confirmed(entities, dict(reversed(shares.items())), set())[1] == portions
    assert confirmed(entities, shares, {"y"})[0] == {"x": 51}
    assert confirmed(entities, shares, {"x", "y", "z"}) == ({}, {}, {})
    for changes, reason in [
        (dict(payer=None), "payer"), (dict(payer=""), "payer"), (dict(amount=100), "invalid"),
        (dict(portions={a: 61}), "invalid"), (dict(weights={a: 1, b: 2}), "invalid"),
        (dict(portions={a: 60, b: 41}), "invalid"), (dict(weights={"": 1}), "invalid"),
    ]:
        assert confirmed(entities, dict(x=dict(share, **changes)), set())[2] == {"x": reason}
    for changes in [dict(refundOf="missing"), dict(amount=102), dict(payer=b)]:
        assert confirmed(entities, dict(x=share, y=dict(credit, **changes)), set())[2] == {"y": "refund"}
    entities["y"]["data"]["occurred_on"] = "2026-02-28"
    assert confirmed(entities, shares, set())[2] == {"y": "refund", "z": "refund"}
    entities["joint"]["data"]["currency"] = "USD"
    with pytest.raises(ValueError):
        confirmed(entities, shares, set())


def test_selected_month_role_history_refunds_and_no_writes(context):
    engine, personal = context
    owner, viewer = personal.user_id, uuid4().hex
    profile = manage_family(engine, actor=owner, action="create", name="Synthetic")
    scope = VerifiedFinanceScope(owner, profile)
    read = VerifiedFinanceScope(viewer, profile)
    invite, secret = issue_invitation(engine, actor=owner, profile_id=profile, recipient=viewer, role="viewer")
    resolve_invitation(engine, actor=viewer, profile_id=profile, invitation_id=invite, action="accept", secret=secret)
    add_account(engine, scope, name="Joint", opening=2000000)

    def report(month="2026-12", actor=scope):
        return execute(engine, actor, dict(action="familyActivity", month=month), None)

    def save(key, month="2026-12", actor=scope, **params):
        data = report(month)
        return execute(engine, actor, dict(action="shareSave", month=month, revision=data["revision"],
                                           etag=data["etag"], id=key, **params), None)

    def reverse(key):
        revision, entities = snapshot(engine, scope)
        with finance_transaction(engine, verified_user_id=owner, profile_id=profile) as s:
            batch = Batch(s, scope, revision, entities)
            account = entities[key]["data"]["postings"][0]["account_id"]
            batch.run("transaction.reverse", dict(transaction_id=key, reason="Test"), key, account)

    revision, entities = snapshot(engine, scope)
    with finance_transaction(engine, verified_user_id=owner, profile_id=profile) as s:
        batch = Batch(s, scope, revision, entities)
        x, y, credit, late, full, refund = [
            batch.operation(dict(id=None, values=[day, "Расход" if n < 0 else "Доход", "Joint",
                                                   n, "", "Test", "", "", ""]))
            for day, n in [("2026-12-01", -600000), ("2026-12-31", -200000), ("2026-12-31", 120000),
                           ("2027-01-01", 120000), ("2027-02-01", -101), ("2027-02-02", 101)]]
    assert report("2026-11")["settlement"]["state"] == "empty"
    weights = dict(mode="equal", weights={owner: 1, viewer: 1})
    with pytest.raises(HTTPException) as denied:
        save(x, actor=read, payer=owner, **weights)
    assert denied.value.status_code == 403
    save(x, payer=owner, **weights)
    partial = report()
    assert partial["pending"] == 200000 and partial["settlement"]["state"] == "incomplete"
    assert partial["settlement"]["pairs"] == []
    assert [r["id"] for r in partial["items"] if r.get("issue") == "unassigned"] == [y]
    save(y, payer=viewer, **weights)

    before = snapshot(engine, scope)
    writes = []

    def observe(conn, cursor, statement, params, ctx, many):
        if statement.lstrip().split()[0].upper() in ("INSERT", "UPDATE", "DELETE", "MERGE"):
            writes.append(statement.split()[0])
    event.listen(engine, "before_cursor_execute", observe)
    try:
        data, other = report(), report(actor=read)
        assert not other["writable"] and other["settlement"] == data["settlement"]
        assert report() == data
    finally:
        event.remove(engine, "before_cursor_execute", observe)
    assert not writes and snapshot(engine, scope) == before
    a, b = [next(t["id"] for t in doc["totals"] if t["name"] == "Вы") for doc in (data, other)]
    assert a != b and {a, b}.isdisjoint({owner, viewer})
    assert data["settlement"]["pairs"] == [dict(payer=b, recipient=a, amount=200000)]
    save(credit, refundOf=x)
    assert report()["settlement"]["pairs"] == [dict(payer=b, recipient=a, amount=140000)]
    save(late, "2027-01", refundOf=x)
    assert report("2027-01")["settlement"]["pairs"] == [dict(payer=a, recipient=b, amount=60000)]
    reverse(late)
    assert report("2027-01")["settlement"]["state"] == "empty"
    assert report()["settlement"]["pairs"][0]["amount"] == 140000
    save(full, "2027-02", payer=owner, **weights)
    save(refund, "2027-02", refundOf=full)
    assert report("2027-02")["settlement"]["state"] == "returned"
    reverse(refund)
    reverse(full)
    assert report("2027-02")["settlement"]["state"] == "reversed"

    manage_family(engine, actor=owner, profile_id=profile, action="remove", target_user=viewer)
    after = report()
    assert after["settlement"]["pairs"] == [dict(payer=b, recipient=a, amount=140000)]
    assert next(t["name"] for t in after["totals"] if t["id"] == b).startswith("Бывший участник")
    for actor in (personal, read, VerifiedFinanceScope(uuid4().hex, profile)):
        with pytest.raises((HTTPException, FinanceCommandError)) as access:
            report(actor=actor)
        assert getattr(access.value, "status_code", getattr(access.value, "status", None)) in (403, 404)


def test_http_family_report_denies_missing_wrong_or_revoked_scope(context):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from backend.finance_db.finance_router import mount_finance_routes

    engine, personal = context
    owner, viewer = personal.user_id, uuid4().hex
    profile = manage_family(engine, actor=owner, action="create", name="Synthetic family")
    other = manage_family(engine, actor=owner, action="create", name="Other family")
    invite, secret = issue_invitation(engine, actor=owner, profile_id=profile, recipient=viewer, role="viewer")
    resolve_invitation(engine, actor=viewer, profile_id=profile, invitation_id=invite, action="accept", secret=secret)
    app = FastAPI()
    origin = "http://testserver"
    mount_finance_routes(app, engine=engine, namespace=uuid4(), public_origin=origin,
                         auth_resolver=lambda cookie: {"id": viewer} if cookie == viewer else None,
                         secure_cookie=False, rate_limiter=lambda request, action: None,
                         enable_family_candidate=True, enable_budget_candidate=True,
                         enable_account_v2_candidate=True, enable_account_reset_candidate=True,
                         sync_test_allow_all=True)
    with TestClient(app) as client:
        def read(selected=profile, expected=profile):
            return client.post("/api/finance/v2/automation", json=dict(action="familyActivity", month="2026-12"),
                               headers={"Origin": origin, "X-FH-Family-Profile": str(selected),
                                        "X-FH-Expected-Actor": viewer, "X-FH-Expected-Profile": str(expected)})

        assert read().status_code == 401
        client.cookies.set("fh_finance_session", viewer)
        response = read()
        assert response.status_code == 200 and not response.json()["writable"]
        assert response.json()["settlement"]["profileId"] == str(profile)
        assert "no-store" in response.headers["cache-control"]
        assert read(profile, other).status_code == read(other, other).status_code == 403
        manage_family(engine, actor=owner, profile_id=profile, action="remove", target_user=viewer)
        denied = read()
        assert denied.status_code == 403 and "settlement" not in denied.json()
