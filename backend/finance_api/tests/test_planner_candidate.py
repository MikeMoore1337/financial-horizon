"""#238 real SQL planner edits; synthetic accounts only."""
import base64
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from backend.fh_email_auth.app import create_app
from backend.fh_email_auth.config import Settings
from backend.finance_api.tests.test_http import engine, env, ORIGIN, NAMESPACE, COOKIE, pytestmark
from backend.finance_api.contracts_v2_candidate import validate_v2_planner_candidate
from backend.finance_db.ledger_service import FinanceCommandError


def envelope(action, payload, revision, versions=None, mutation=None):
    return {"schema_version": 2, "client_mutation_id": mutation or str(uuid4()),
            "base_revision": revision, "action": action,
            "expected_entity_revisions": versions or {}, "payload": payload}


def obligation(ident):
    return dict(id=ident, title="Synthetic rent", direction="expense", amount_minor=40000,
                starts_on="2026-11-12", timezone="UTC", recurrence_unit="month",
                recurrence_every=1, category="Housing")


def loan(ident):
    return dict(id=ident, title="Synthetic loan", opening_minor=1000000, payment_minor=100000,
                apr_basis_points=900, term_months=12, due_day=12, as_of_date="2026-11-01")


def test_planner_transport_strict_money_revision_and_schedule():
    ident = str(uuid4())
    valid = envelope("planner.loan.create", loan(ident), 0)
    def validate(command):
        return validate_v2_planner_candidate(command, if_match='"synthetic"',
                                             idempotency_key=command["client_mutation_id"])
    assert validate(valid) == valid
    for changes in ({"opening_minor": True}, {"payment_minor": 1}, {"apr_basis_points": -1},
                    {"as_of_date": "2026-02-30"}, {"extra": "not allowed"}):
        with pytest.raises((ValueError, FinanceCommandError)):
            validate({**valid, "payload": {**valid["payload"], **changes}})
    with pytest.raises((ValueError, FinanceCommandError)):
        validate({**valid, "expected_entity_revisions": {ident: 1}})
    bad = envelope("planner.loan.schedule", {"id": ident, "imported_schedule": [
        {"date": "2026-11-12", "amountCents": 10},
        {"date": "2026-11-12", "amountCents": 10},
    ]}, 1, {ident: 1})
    with pytest.raises((ValueError, FinanceCommandError)):
        validate(bad)


def test_planner_crud_scoped_cas_idempotency_and_no_cash_postings(env):
    owner, token = env["first"]
    other, other_token = env["new_user"]()
    config = Settings(True, ORIGIN, env["store"].path, "r" * 48,
                      "synthetic-turnstile", "synthetic-site", "smtp.invalid", 465,
                      "synthetic-user", "synthetic-password", "noreply@example.invalid", True)
    app = create_app(config=config, store=env["store"], finance_engine=env["engine"],
                     finance_profile_namespace=NAMESPACE, enable_account_v2_candidate=True,
                     enable_account_reset_candidate=True, finance_sync_allowed_actor=owner)

    def signed_in(actor, secret):
        client = TestClient(app, base_url=ORIGIN, raise_server_exceptions=False)
        client.cookies.set(COOKIE, secret, domain="127.0.0.1", path="/api/auth")
        boot = client.post("/api/auth/email/finance/session", headers={
            "Origin": ORIGIN, "X-FH-Expected-Actor": actor}, json={})
        assert boot.status_code == 200
        assert bool(boot.json().get("planner_commands_v1")) == (actor == owner)
        return client, boot.json()["profile_id"]

    first, profile = signed_in(owner, token)
    second, second_profile = signed_in(owner, token)
    foreign, foreign_profile = signed_in(other, other_token)
    assert profile == second_profile != foreign_profile

    def snapshot(client=first):
        result = client.get("/api/finance/v1/state")
        assert result.status_code == 200
        return result

    def send(client, state, cmd, expected_profile=profile, cancel=False, payment_transport=True):
        headers = {"Origin": ORIGIN, "If-Match": state.headers["etag"],
                   "Idempotency-Key": cmd["client_mutation_id"],
                   "X-FH-Expected-Profile": expected_profile}
        if payment_transport and cmd["action"] == "planner.obligation.payment_methods":
            headers["X-FH-Payment-Metadata"] = "1"
        return client.post("/api/finance/v2/commands" + ("/cancel" if cancel else ""),
                           headers=headers, json=cmd)

    def change(action, payload, versions=None, client=first):
        before = snapshot(client)
        cmd = envelope(action, payload, before.json()["revision"], versions)
        response = send(client, before, cmd)
        assert response.status_code == 201, response.text
        ack = response.json()
        assert ack["revision"] == before.json()["revision"] + 1
        assert len(ack["changes"]) == 1
        result = ack["changes"][0]["payload"]["entity"]
        assert result in snapshot(second).json()["entities"]
        return result, cmd, before

    ident, lid = str(uuid4()), str(uuid4())
    payday = "Расчётный период: Аванс\nКомментарий: Синтетическая запись"
    first_entity, created, base = change("planner.obligation.create", {**obligation(ident), "note": payday})
    assert first_entity["entity_revision"] == 1
    assert send(second, base, created).status_code == 200
    assert send(second, base, {**created, "payload": {**created["payload"], "title": "Changed"}}).status_code == 409
    assert send(foreign, snapshot(foreign), envelope("planner.obligation.create",
                obligation(str(uuid4())), 0), foreign_profile).status_code == 422
    stale_base = snapshot(first)
    changed, _, _ = change("planner.obligation.update",
                           {**obligation(ident), "amount_minor": 50000}, {ident: 1}, second)
    assert changed["entity_revision"] == 2
    stale = envelope("planner.obligation.update", {**obligation(ident), "title": "Stale"},
                     stale_base.json()["revision"], {ident: 1})
    assert send(first, stale_base, stale).status_code == 412
    archived, _, _ = change("planner.obligation.archive", {"id": ident}, {ident: 2})
    assert archived["data"]["deleted_at"]
    restored, _, _ = change("planner.obligation.restore", {"id": ident}, {ident: 3})
    assert restored["data"]["deleted_at"] is None
    assert restored["data"]["amount_minor"] == 50000
    assert restored["data"]["note"] == payday
    credit, _, _ = change("planner.loan.create", {**loan(lid), "note": payday})
    assert credit["data"]["calculation_version"] == 1
    credit, _, _ = change("planner.loan.update", {**loan(lid), "title": "Renamed"}, {lid: 1})
    schedule = [{"date": "2026-11-12", "amountCents": 100000, "balanceCents": 907500}]
    credit, _, _ = change("planner.loan.schedule", {"id": lid, "imported_schedule": schedule}, {lid: 2})
    assert credit["data"]["imported_schedule"] == schedule
    change("planner.loan.archive", {"id": lid}, {lid: 3})
    credit, _, _ = change("planner.loan.restore", {"id": lid}, {lid: 4})
    assert credit["data"]["imported_schedule"] == schedule
    assert credit["data"]["note"] == payday
    after = snapshot()
    assert {row["kind"] for row in after.json()["entities"]} == {"obligation", "loan"}
    assert snapshot(foreign).json()["entities"] == []
    fenced = envelope("planner.loan.update", {**loan(lid), "title": "Cancelled"}, after.json()["revision"], {lid: 5})
    assert send(first, after, fenced, cancel=True).status_code == 200
    assert send(second, after, fenced).status_code == 409
    assert snapshot().json()["entities"] == after.json()["entities"]
    assert snapshot().headers["etag"] == after.headers["etag"]

    # Existing payment history is never reinterpreted by a plan update.
    account = env["account"](owner, opening=100000)
    before = snapshot()
    a = next(e for e in before.json()["entities"] if e["id"] == account)
    payment = envelope("settlement.payment.record", {"obligation_id": ident, "account_id": account,
        "amount_minor": 1000, "paid_on": "2026-11-12", "occurrence_on": "2026-11-12"},
        before.json()["revision"], {ident: 4, account: a["entity_revision"]})
    response = send(first, before, payment)
    assert response.status_code == 201, response.text
    paid = snapshot()
    entry = next(e for e in paid.json()["entities"] if e["id"] == ident)
    assert entry["data"]["note"] == payday
    invalid = envelope("planner.obligation.update", {**obligation(ident), "direction": "income"},
                       paid.json()["revision"], {ident: entry["entity_revision"]})
    assert send(first, paid, invalid).status_code == 409
    assert snapshot().json()["entities"] == paid.json()["entities"]

    # Payment metadata uses the exact obligation revision and never changes
    # the payment history, balances or other terms.
    version = entry["entity_revision"]
    # Synthetic PNG signature and bounded attachment bytes exercise the
    # transport at the exact legacy file-size ceiling without real payments.
    image = b"\x89PNG\r\n\x1a\n" + bytes(192 * 1024 - 8)
    qr = "data:image/png;base64," + base64.b64encode(image).decode("ascii")
    methods = [
        {"id": "synthetic-text", "type": "instructions", "label": "Synthetic instruction",
         "primary": True, "value": "Synthetic reference"},
        {"id": "synthetic-qr", "type": "qr_image", "label": "Synthetic QR",
         "primary": False, "imageData": qr},
    ]
    method_payload = {"id": ident, "payment_methods": methods}
    bad = envelope("planner.obligation.payment_methods", {
        "id": ident, "payment_methods": [{**methods[0], "extra": "not allowed"}],
    }, paid.json()["revision"], {ident: version})
    assert send(first, paid, bad).status_code == 422
    large = envelope("planner.obligation.payment_methods", method_payload,
                     paid.json()["revision"], {ident: version})
    assert send(first, paid, large, payment_transport=False).status_code == 413
    assert snapshot().json()["entities"] == paid.json()["entities"]
    too_big = "data:image/png;base64," + base64.b64encode(image + b"x").decode("ascii")
    oversized = envelope("planner.obligation.payment_methods", {
        "id": ident, "payment_methods": [{**methods[1], "primary": True, "imageData": too_big}],
    }, paid.json()["revision"], {ident: version})
    assert send(first, paid, oversized).status_code == 422
    metadata, command, metadata_base = change("planner.obligation.payment_methods",
                                              method_payload, {ident: version}, second)
    assert metadata["data"] == {**entry["data"], "payment_methods": methods}
    assert metadata["entity_revision"] == version + 1
    assert send(first, metadata_base, command).status_code == 200
    stale_method = envelope("planner.obligation.payment_methods",
                            {"id": ident, "payment_methods": []},
                            metadata_base.json()["revision"], {ident: version})
    assert send(first, metadata_base, stale_method).status_code == 412
    assert snapshot(foreign).json()["entities"] == []
    updated, _, _ = change("planner.obligation.update", {
        **obligation(ident), "title": "Synthetic updated rent", "amount_minor": 50000,
    }, {ident: version + 1})
    assert updated["data"]["payment_methods"] == methods
    cleared, _, _ = change("planner.obligation.payment_methods",
                           {"id": ident, "payment_methods": []}, {ident: version + 2})
    assert "payment_methods" not in cleared["data"]
    final = snapshot().json()["entities"]
    assert [row for row in final if row["kind"] != "obligation"] == [
        row for row in paid.json()["entities"] if row["kind"] != "obligation"
    ]


def test_planner_preferences_cas_scope_and_reset(env):
    owner, token = env["first"]
    other, other_token = env["new_user"]()
    config = Settings(True, ORIGIN, env["store"].path, "r" * 48,
                      "synthetic-turnstile", "synthetic-site", "smtp.invalid", 465,
                      "synthetic-user", "synthetic-password", "noreply@example.invalid", True)
    app = create_app(config=config, store=env["store"], finance_engine=env["engine"],
                     finance_profile_namespace=NAMESPACE, enable_account_v2_candidate=True,
                     enable_account_reset_candidate=True, finance_sync_allowed_actor=owner)

    def signed_in(actor, secret):
        client = TestClient(app, base_url=ORIGIN, raise_server_exceptions=False)
        client.cookies.set(COOKIE, secret, domain="127.0.0.1", path="/api/auth")
        boot = client.post("/api/auth/email/finance/session", headers={
            "Origin": ORIGIN, "X-FH-Expected-Actor": actor}, json={})
        assert boot.status_code == 200
        return client, boot.json()["profile_id"]

    a, profile = signed_in(owner, token)
    b, _ = signed_in(owner, token)
    foreign, foreign_profile = signed_in(other, other_token)
    def state(client=a):
        response = client.get("/api/finance/v1/state")
        assert response.status_code == 200
        return response

    def send(client, base, command, expected_profile=profile):
        return client.post("/api/finance/v2/commands", json=command, headers={
            "Origin": ORIGIN, "If-Match": base.headers["etag"],
            "Idempotency-Key": command["client_mutation_id"], "X-FH-Expected-Profile": expected_profile})

    ident = str(uuid4())
    payload = {"id": ident, "categories": ["Housing", "Travel"],
               "payment_reminders": {"enabled": False, "daysBefore": [1, 7]}}
    base = state()
    create = envelope("planner.preferences.create", payload, base.json()["revision"])
    assert send(a, base, create).status_code == 201
    assert send(b, base, create).status_code == 200
    current = state(b)
    entity = current.json()["entities"][0]
    assert entity == {"id": ident, "kind": "planner_preferences", "entity_revision": 1,
                      "data": {k: v for k, v in payload.items() if k != "id"}}
    assert state(foreign).json()["entities"] == []
    assert send(foreign, state(foreign), envelope("planner.preferences.create", payload, 0),
                foreign_profile).status_code == 422
    invalid = envelope("planner.preferences.update", {**payload, "categories": ["A", "a"]},
                       current.json()["revision"], {ident: 1})
    assert send(a, current, invalid).status_code == 422
    update = envelope("planner.preferences.update",
                      {**payload, "payment_reminders": {"enabled": True, "daysBefore": [3]}},
                      current.json()["revision"], {ident: 1})
    assert send(b, current, update).status_code == 201
    assert send(a, current, envelope("planner.preferences.update", payload,
                current.json()["revision"], {ident: 1})).status_code == 412
    after = state()
    assert after.json()["entities"][0]["data"]["payment_reminders"] == {"enabled": True, "daysBefore": [3]}
    duplicate = envelope("planner.preferences.create", {**payload, "id": str(uuid4())}, after.json()["revision"])
    assert send(a, after, duplicate).status_code == 409
    obligation_id = str(uuid4())
    create_entry = envelope("planner.obligation.create", {**obligation(obligation_id), "category": "Housing"}, after.json()["revision"])
    assert send(a, after, create_entry).status_code == 201
    after = state()
    remove = envelope("planner.preferences.update", {**payload, "categories": ["Travel"]},
                      after.json()["revision"], {ident: 2})
    assert send(a, after, remove).status_code == 409
    unchanged = state()
    assert unchanged.json()["entities"] == after.json()["entities"]
    assert unchanged.json()["revision"] == after.json()["revision"]
    assert unchanged.headers["etag"] == after.headers["etag"]
    reset = a.post("/api/auth/email/finance/reset", headers={
        "Origin": ORIGIN, "X-FH-Expected-Actor": owner, "X-FH-Expected-Profile": profile,
        "If-Match": after.headers["etag"], "Idempotency-Key": str(uuid4()),
    }, json={"profile_id": profile, "revision": after.json()["revision"], "confirmation": "СБРОСИТЬ"})
    assert reset.status_code == 200, reset.text
    empty = state()
    assert empty.json()["entities"] == []
    assert state(foreign).json()["entities"] == []
    # Verify a fresh post-reset preference is possible, and leave one
    # nonempty synthetic row for the existing encrypted CI restore drill.
    new_id = str(uuid4())
    fresh = envelope("planner.preferences.create", {**payload, "id": new_id}, empty.json()["revision"])
    assert send(a, empty, fresh, empty.json()["profile_id"]).status_code == 201
    assert state().json()["entities"][0]["id"] == new_id
    assert state(foreign).json()["entities"] == []
