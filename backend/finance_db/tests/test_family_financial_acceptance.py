"""Issue #43 Package 3: real authenticated family finance acceptance matrix.

Every identity, amount and profile is synthetic. The runtime database role
must be the same constrained role used by the application.
"""
from contextlib import ExitStack
from importlib import import_module
from uuid import UUID, uuid4
import os

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from backend.fh_email_auth.app import create_app, _personal_finance_runtime_options
from backend.fh_email_auth.config import Settings
from backend.fh_email_auth.store import AuthStore
from backend.finance_db.db import finance_transaction
from backend.finance_db.tests.test_finance_router import SyntheticMailer, authenticate, bootstrap, ORIGIN

pytestmark = pytest.mark.skipif(
    os.environ.get("FH_FINANCE_CI_ALLOW_BOOTSTRAP") != "yes",
    reason="Disposable PostgreSQL only",
)

PREFIX = "/api/finance/v2"
STATE = "/api/finance/v1/state"
COMMAND = PREFIX + "/commands"
ORIGIN_HEADER = {"Origin": ORIGIN}


def ident():
    return str(uuid4())


def scope_headers(actor, profile):
    return {
        "X-FH-Family-Profile": profile,
        "X-FH-Expected-Profile": profile,
        "X-FH-Expected-Actor": actor,
    }


def snapshot(client, headers=None):
    response = client.get(STATE, headers=headers or {})
    assert response.status_code == 200, response.text
    assert "no-store" in response.headers["cache-control"]
    body = response.json()
    assert body.get("next_cursor") is None
    return body, response.headers["etag"]


def entities(snapshot_body):
    return {(row["kind"], row["id"]): row for row in snapshot_body["entities"]}


def unchanged(before, after):
    assert before[0]["profile_id"] == after[0]["profile_id"]
    assert before[0]["revision"] == after[0]["revision"]
    assert before[0]["entities"] == after[0]["entities"]
    assert before[1] == after[1]


def create_family(client, name):
    response = client.post(PREFIX + "/families", headers=ORIGIN_HEADER, json={"name": name})
    assert response.status_code == 201, response.text
    return response.json()["profile_id"]


def invite(owner, recipient, profile, email, role):
    path = PREFIX + "/families/" + profile + "/invitations"
    response = owner.post(path, headers=ORIGIN_HEADER,
                          json={"kind": "email", "recipient": email, "role": role})
    assert response.status_code == 202, response.text
    inbox = recipient.get(PREFIX + "/family-invitations").json()["invitations"]
    item = next(row for row in inbox if row["profile_id"] == profile and row["status"] == "pending")
    accepted = recipient.post(path + "/" + item["id"] + "/actions", headers=ORIGIN_HEADER,
                              json={"action": "accept"})
    assert accepted.json() == {"status": "accepted"}


@pytest.fixture
def family_world(tmp_path, monkeypatch):
    config = Settings(True, ORIGIN, tmp_path / "synthetic-auth.sqlite", "h" * 48,
        "synthetic-turnstile-secret", "synthetic-site", "smtp.test.invalid", 465,
        "synthetic-user", "synthetic-password", "noreply@test.invalid", True)
    # Exercise the actual startup configuration with the disposable runtime
    # connection. Only the systemd credential reader is replaced in this lab.
    for key, value in {
        "FH_FINANCE_RUNTIME_MODE": "personal",
        "FH_FINANCE_V2_RUNTIME": "on",
        "FH_FINANCE_SYNC_CREDENTIAL": "on",
        "FH_FINANCE_ACCOUNT_RESET_RUNTIME": "on",
        "FH_FINANCE_IMPORT_RUNTIME": "off",
        "FH_FINANCE_OWNER_IMPORT_RUNTIME": "on",
        "FH_FINANCE_BANK_IMPORT_RUNTIME": "on",
        "FH_FINANCE_BUDGET_RUNTIME": "on",
        "FH_FINANCE_GOALS_RUNTIME": "on",
        "FH_FINANCE_FAMILY_RUNTIME": "on",
        "FH_FINANCE_PROFILE_NAMESPACE": str(uuid4()),
    }.items():
        monkeypatch.setenv(key, value)
    module = import_module("backend.fh_email_auth.app")
    monkeypatch.setattr(module, "_read_sync_actor_credential", lambda: uuid4().hex)
    options = _personal_finance_runtime_options()
    engine = options["finance_engine"]
    mail = SyntheticMailer()
    store = AuthStore(config.database_path)
    app = create_app(
        config=config, store=store, mailer=mail,
        captcha=lambda secret, token, origin, action: token == "valid-" + action,
        **options,
    )
    try:
        with ExitStack() as stack:
            clients = {role: stack.enter_context(TestClient(app))
                       for role in ("owner", "editor", "viewer", "outsider")}
            actors = {}
            for role, client in clients.items():
                actors[role] = authenticate(client, mail, role + "@example.invalid")
                assert bootstrap(client).status_code == 200
            family = create_family(clients["owner"], "Synthetic A")
            other = create_family(clients["owner"], "Synthetic B")
            for role in ("editor", "viewer"):
                invite(clients["owner"], clients[role], family, role + "@example.invalid", role)
            yield engine, clients, actors, family, other
    finally:
        engine.dispose()


def command(state, headers, action, payload, required=(), *, mutation=None):
    body, etag = state
    versions = {row["id"]: row["entity_revision"] for row in body["entities"]}
    key = mutation or ident()
    wire = {
        "schema_version": 1 if action == "account.transfer" else 2, "client_mutation_id": key,
        "base_revision": body["revision"], "action": action,
        "expected_entity_revisions": {row: versions[row] for row in required},
        "payload": payload,
    }
    request_headers = {**headers, **ORIGIN_HEADER, "If-Match": etag,
        "Idempotency-Key": key, "X-FH-Offline-Sync": "1"}
    return wire, request_headers


def send(client, request):
    wire, headers = request
    return client.post(COMMAND if wire["schema_version"] == 2 else "/api/finance/v1/commands", json=wire, headers=headers)


def account_payload(account, name, amount):
    return {"id": account, "name": name, "kind": "bank", "currency": "RUB",
            "opening_minor": amount}


def test_full_family_finance_matrix_and_personal_reset(family_world):
    engine, clients, actors, family, other = family_world
    owner, editor, viewer, outsider = (clients[role] for role in ("owner", "editor", "viewer", "outsider"))
    header = {role: scope_headers(actors[role], family) for role in clients}
    other_header = scope_headers(actors["owner"], other)
    personal = snapshot(owner)
    foreign = snapshot(owner, other_header)
    assert personal[0]["entities"] == foreign[0]["entities"] == []
    a, b = ident(), ident()

    # Deliberately reuse the same entity UUID in three different profiles.
    # A query keyed only by entity ID would disclose or mutate another space.
    for client, hdr, amount, name in (
        (owner, {}, 88888, "Private account"),
        (owner, other_header, 77777, "Other family account"),
    ):
        result = send(client, command(snapshot(client, hdr), hdr, "account.create",
                      account_payload(a, name, amount)))
        assert result.status_code == 201, result.text
    personal_before = snapshot(owner)
    other_before = snapshot(owner, other_header)
    editor_personal_before = snapshot(editor)

    def act(role, action, payload, required=(), replay=False):
        client, hdr = clients[role], header[role]
        before = snapshot(client, hdr)
        mutation = payload["event"]["id"] if action == "goal.append" else None
        denied = command(before, header["viewer"], action, payload, required, mutation=mutation)
        assert send(viewer, denied).status_code == 403
        unchanged(before, snapshot(owner, header["owner"]))
        req = command(before, hdr, action, payload, required, mutation=mutation)
        result = send(client, req)
        assert result.status_code == 201, (action, result.text)
        assert result.json()["revision"] == before[0]["revision"] + 1
        after = snapshot(owner, header["owner"])
        unchanged(after, snapshot(viewer, header["viewer"]))
        if replay:
            duplicate = send(client, req)
            assert duplicate.status_code == 200 and duplicate.json()["replayed"] is True
            unchanged(after, snapshot(owner, header["owner"]))
        return req, result

    first, _ = act("owner", "account.create", account_payload(a, "Family cash", 100000), replay=True)
    act("editor", "account.create", account_payload(b, "Family savings", 0))
    act("editor", "transaction.record", {"id": ident(), "account_id": a, "kind": "income",
        "occurred_on": "2026-11-08", "signed_minor": 25000}, [a], replay=True)
    expense = ident()
    act("owner", "transaction.record", {"id": expense, "account_id": a, "kind": "expense",
        "occurred_on": "2026-11-08", "signed_minor": -8000}, [a])
    # Author labels and templates follow the authenticated space, even with identical account IDs.
    daily = PREFIX + "/daily"
    template = {"id": ident(), "version": 0, "name": "Synthetic grocery", "account_id": a,
                "kind": "expense", "note": "Synthetic", "amount_minor": 8000}
    baseline = snapshot(owner, header["owner"])
    assert outsider.get(daily, headers=header["outsider"]).status_code == 403
    assert viewer.post(daily, headers={**ORIGIN_HEADER, **header["viewer"]}, json=template).status_code == 403
    assert editor.post(daily, headers=header["editor"], json=template).status_code == 403
    response = editor.post(daily, headers={**ORIGIN_HEADER, **header["editor"]}, json=template)
    assert response.status_code == 200 and "no-store" in response.headers["cache-control"]
    assert owner.get(daily, headers=header["owner"]).json()["authors"][expense] == "Вы"
    rules = dict(kind="rules", revision=baseline[0]["revision"], version=0,
                 floor=1000000, incomes=[], accounts={}, liquid=[a], months=3)
    def save(role, **changes):
        return clients[role].post(daily, headers={**ORIGIN_HEADER, **header[role]},
                                  json={**rules, **changes}).status_code
    assert save("viewer") == 403
    assert save("editor", floor=-1) == 422
    assert save("editor", liquid=[ident()]) == 422
    assert save("editor", opening="2026-11-01", balances={a: 1}) == 409
    assert save("editor") == 200
    assert save("owner") == 409
    assert save("owner", version=1, revision=0) == 409
    assert save("owner", version=1, floor=200000) == 200
    shared = viewer.get(daily, headers=header["viewer"]).json()
    assert shared["ruleset"]["floor"] == 200000
    assert shared["ruleset"]["version"] == 2
    assert shared["authors"][expense] == "Владелец семьи"
    assert shared["templates"] == []
    assert editor.get(daily, headers=header["editor"]).json()["templates"][0]["id"] == template["id"]
    assert owner.get(daily, headers=header["owner"]).json()["templates"] == []
    assert owner.post(daily, headers={**ORIGIN_HEADER, **header["owner"]},
                      json=dict(template, version=1, archived=True)).status_code == 409
    assert owner.get(daily, headers=other_header).json() == {"templates": [], "authors": {}, "rules": [], "categories": [], "scenarios": [], "reviews": []}
    unchanged(baseline, snapshot(owner, header["owner"]))
    stale = command(baseline, header["editor"], "account.transfer",
                    dict(from_account_id=a, to_account_id=b, amount_minor=5000,
                         planning_version=1, occurred_on="2026-11-08"), [a,b])
    assert send(editor, stale).status_code == 409
    unchanged(baseline, snapshot(owner, header["owner"]))
    act("editor", "account.transfer", {"from_account_id": a, "to_account_id": b, "planning_version": 2,
        "amount_minor": 5000, "occurred_on": "2026-11-08"}, [a, b], replay=True)
    bill, loan, reserve = ident(), ident(), ident()
    act("owner", "planner.obligation.create", {"id": bill, "title": "Shared plan",
        "direction": "expense", "amount_minor": 12000, "starts_on": "2026-11-16",
        "timezone": "UTC", "recurrence_unit": "year", "recurrence_every": 1, "category": "Family"})
    act("editor", "planner.loan.create", {"id": loan, "title": "Shared loan",
        "opening_minor": 60000, "payment_minor": 5000, "apr_basis_points": 0,
        "term_months": 12, "due_day": 16, "as_of_date": "2026-11-16"})
    act("editor", "reserve.create", {"id": reserve, "obligation_id": bill, "account_id": a,
        "title": "Shared reserve", "target_minor": 12000, "opened_on": "2026-11-16",
        "first_due_on": "2027-11-16", "period_months": 12, "due_day": 16,
        "contribution_mode": "auto", "opening_reserved_minor": 3000}, [a, bill])
    act("owner", "settlement.payment.record", {"account_id": a, "obligation_id": bill,
        "amount_minor": 3000, "occurrence_on": "2027-11-16", "paid_on": "2027-11-16",
        "reserve_id": reserve, "reserved_used_minor": 3000}, [a, bill, reserve], replay=True)
    act("editor", "loan.payment.record", {"account_id": a, "loan_id": loan,
        "amount_minor": 5000, "paid_on": "2026-11-16", "strategy": "term"}, [a, loan], replay=True)
    category, rule = ident(), ident()
    act("owner", "budget.category.create", {"id": category, "name": "Shared food"})
    daily_path = "/api/finance/v2/daily"
    change = {"id": ident(), "version": 0, "category_id": category,
              "pattern": "Synthetic", "match_type": "contains"}
    for role, expected in (("viewer", 403), ("editor", 200)):
        response = clients[role].post(daily_path, headers={**ORIGIN_HEADER, **header[role]}, json=change)
        assert response.status_code == expected, response.text
    assert owner.get(daily_path, headers=header["owner"]).json()["rules"][0]["pattern"] == "Synthetic"
    assert not owner.get(daily_path, headers=other_header).json()["rules"]
    act("editor", "budget.create", {"id": rule, "category_id": category,
        "from_month": "2026-11", "limit_minor": 20000, "recurrence": "monthly"})
    act("owner", "budget.category.assign", {"transaction_id": expense, "category_id": category}, [expense])
    goal, gid = ident(), ident()
    act("editor", "goal.append", {"goal_id": goal, "account_id": b, "event": {
        "id": gid, "type": "create", "on": "2026-11-16", "title": "Shared goal",
        "category": "other", "targetCents": 20000, "targetDate": "2027-11-16",
        "openingCents": 0, "monthlyCents": None, "plannedFunding": "virtual"}}, [b])

    final = snapshot(owner, header["owner"])
    view = entities(final[0])
    assert view["account", a]["data"]["balance_minor"] == 104000
    assert view["account", b]["data"]["balance_minor"] == 5000
    assert view["account", a]["data"]["reserved_minor"] == 0
    assert view["budget_rule", rule]["data"]["limit_minor"] == 20000
    assert view["goal", goal]["data"]["saved_minor"] == 0
    assert len([row for row in view if row[0] == "transaction"]) == 5
    unchanged(personal_before, snapshot(owner))
    unchanged(other_before, snapshot(owner, other_header))
    unchanged(editor_personal_before, snapshot(editor))
    assert outsider.get(STATE, headers=header["outsider"]).status_code == 403
    assert editor.get(STATE, headers=scope_headers(actors["editor"], other)).status_code == 403

    # Actor-bound receipt retrieval is distinct from the shared revision journal.
    receipt = "/api/finance/v1/commands/" + first[0]["client_mutation_id"] + "/changes"
    assert owner.get(receipt, headers=header["owner"]).status_code == 200
    assert editor.get(receipt, headers=header["editor"]).status_code == 410
    assert viewer.get(receipt, headers=header["viewer"]).status_code == 410
    for client, hdr, expected in ((editor, header["editor"], (412,)),
        (viewer, header["viewer"], (403,)), (outsider, header["outsider"], (403,))):
        foreign_replay = (first[0], {**first[1], **hdr})
        assert send(client, foreign_replay).status_code in expected
    unchanged(final, snapshot(owner, header["owner"]))

    # Actual reset through the public personal endpoint cannot reset either family.
    reset_headers = {**ORIGIN_HEADER, "X-FH-Expected-Actor": actors["owner"],
        "X-FH-Expected-Profile": personal_before[0]["profile_id"],
        "If-Match": personal_before[1], "Idempotency-Key": ident()}
    reset = owner.post("/api/auth/email/finance/reset", headers=reset_headers, json={
        "profile_id": personal_before[0]["profile_id"], "revision": personal_before[0]["revision"],
        "confirmation": "СБРОСИТЬ"})
    assert reset.status_code == 200, reset.text
    assert reset.json()["profile_id"] != personal_before[0]["profile_id"]
    assert bootstrap(owner).status_code == 200
    assert snapshot(owner)[0]["entities"] == []
    unchanged(final, snapshot(owner, header["owner"]))
    unchanged(other_before, snapshot(owner, other_header))
    unchanged(final, snapshot(viewer, header["viewer"]))

    # Direct restricted-role query: the tenant predicates remain effective
    # across every financial table regardless of missing API filters.
    tables = ("accounts", "obligations", "loans", "reserves", "ledger_transactions",
        "ledger_postings", "settlements", "loan_payments", "ledger_payment_links",
        "reserve_allocations", "reserve_events", "command_receipts", "change_log",
        "import_batches", "import_record_map", "bank_import_batches", "bank_import_rows",
        "budget_categories", "budget_rules", "budget_assignments", "financial_goals",
        "goal_events", "planner_preferences")
    for role in ("owner", "editor", "viewer", "outsider"):
        with finance_transaction(engine, verified_user_id=actors[role], profile_id=UUID(family)) as tx:
            assert tx.execute(text("SELECT current_user")).scalar_one() == "fh_finance_runtime"
            for table in tables:
                assert tx.execute(text("SELECT count(*) FROM finance." + table +
                    " WHERE profile_id<>:p"), {"p": UUID(family)}).scalar_one() == 0
                if role == "outsider":
                    assert tx.execute(text("SELECT count(*) FROM finance." + table)).scalar_one() == 0

def test_family_import_source_is_private_to_actor_and_revoke_blocks_commit(family_world):
    from sqlalchemy.exc import DBAPIError
    from backend.finance_db.ledger_service import VerifiedFinanceScope
    from backend.finance_db.tests.test_import_commit_candidate import original, canonical, manifest_for

    engine, clients, actors, family, other = family_world
    owner, editor, viewer = (clients[role] for role in ("owner", "editor", "viewer"))
    own_headers = scope_headers(actors["editor"], family)
    owner_headers = scope_headers(actors["owner"], family)
    editor_scope = VerifiedFinanceScope(actors["editor"], UUID(family))
    before = snapshot(editor, own_headers)
    other_before = snapshot(owner, scope_headers(actors["owner"], other))
    source = original()
    source["settings"]["privateSyntheticNote"] = "RAW_SOURCE_ACTOR_ONLY_SENTINEL"
    raw = canonical(source)
    manifest = manifest_for(editor_scope, source, raw)
    base = "/api/finance/v1/import"
    stage_headers = {**own_headers, **ORIGIN_HEADER, "If-Match": before[1]}
    stage = editor.post(base + "/manifest", headers=stage_headers, json={"manifest": manifest})
    assert stage.status_code == 202, stage.text
    unchanged(before, snapshot(owner, owner_headers))
    action = PREFIX + "/families/" + family + "/actions"
    assert owner.post(action, headers=ORIGIN_HEADER,
                      json={"action": "role", "target_user": actors["editor"], "role": "viewer"}).status_code == 200
    payload = {"manifest": manifest, "source_canonical_json": raw}
    assert editor.post(base + "/commit", headers=stage_headers, json=payload).status_code == 403
    unchanged(before, snapshot(owner, owner_headers))
    assert owner.post(action, headers=ORIGIN_HEADER,
                      json={"action": "role", "target_user": actors["editor"], "role": "editor"}).status_code == 200
    assert owner.post(base + "/commit", headers={**stage_headers, **owner_headers}, json=payload).status_code == 403
    committed = editor.post(base + "/commit", headers=stage_headers, json=payload)
    assert committed.status_code == 201, committed.text
    batch = committed.json()
    assert batch["cash_postings_created"] == 0
    final = snapshot(owner, owner_headers)
    assert final[0]["revision"] == before[0]["revision"] + 1
    assert editor.post(base + "/commit", headers=stage_headers, json=payload).json()["replayed"] is True
    unchanged(final, snapshot(owner, owner_headers))
    unchanged(other_before, snapshot(owner, scope_headers(actors["owner"], other)))
    restore_body = {"batch_id": batch["batch_id"], "source_sha256": manifest["source_sha256"], "confirm_restore": True}
    recovered = editor.post(base + "/restore", headers={**ORIGIN_HEADER, **own_headers}, json=restore_body)
    assert recovered.status_code == 200 and recovered.text == raw
    for role, client in (("owner", owner), ("viewer", viewer)):
        hdr = scope_headers(actors[role], family)
        denied = client.post(base + "/restore", headers={**ORIGIN_HEADER, **hdr}, json=restore_body)
        assert denied.status_code == 404 and "RAW_SOURCE_ACTOR_ONLY_SENTINEL" not in denied.text
        # The same guarantee must hold below FastAPI. Metadata remains visible
        # for shared import deduplication but raw source bytes are actor-private.
        with finance_transaction(engine, verified_user_id=actors[role], profile_id=UUID(family)) as tx:
            assert tx.execute(text("SELECT status FROM finance.import_batches WHERE id=:b"),
                              {"b": UUID(batch["batch_id"])}).scalar_one() == "committed"
            assert tx.execute(text("SELECT finance.read_import_source(:b,:digest)"),
                              {"b": UUID(batch["batch_id"]), "digest": bytes.fromhex(manifest["source_sha256"])}).scalar_one() is None
            assert not tx.execute(text("SELECT has_column_privilege(current_user,'finance.import_batches','source_canonical_json','SELECT')")).scalar_one()

        with pytest.raises(DBAPIError):
            with finance_transaction(engine, verified_user_id=actors[role], profile_id=UUID(family)) as tx:
                tx.execute(text("SELECT source_canonical_json FROM finance.import_batches WHERE id=:b"),
                           {"b": UUID(batch["batch_id"])}).scalar_one()
    assert owner.post(action, headers=ORIGIN_HEADER,
                      json={"action": "remove", "target_user": actors["editor"]}).status_code == 200
    assert editor.post(base + "/commit", headers=stage_headers, json=payload).status_code == 403
    assert editor.post(base + "/restore", headers={**ORIGIN_HEADER, **own_headers}, json=restore_body).status_code == 403
    unchanged(final, snapshot(owner, owner_headers))
    with finance_transaction(engine, verified_user_id=actors["editor"], profile_id=UUID(family)) as tx:
        assert tx.execute(text("SELECT finance.read_import_source(:b,:digest)"),
                          {"b": UUID(batch["batch_id"]), "digest": bytes.fromhex(manifest["source_sha256"])}).scalar_one() is None



def test_family_bank_batch_replay_role_revoke_and_compensating_undo(family_world):
    from backend.finance_db.tests.test_bank_import_candidate import request_for

    _, clients, actors, family, other = family_world
    owner, editor, viewer = (clients[role] for role in ("owner", "editor", "viewer"))
    own = scope_headers(actors["editor"], family)
    admin = scope_headers(actors["owner"], family)
    read_only = scope_headers(actors["viewer"], family)
    other_headers = scope_headers(actors["owner"], other)
    account = ident()
    assert send(editor, command(snapshot(editor, own), own, "account.create",
                               account_payload(account, "Shared import account", 50000))).status_code == 201
    assert send(owner, command(snapshot(owner, other_headers), other_headers, "account.create",
                               account_payload(account, "Other import account", 1000))).status_code == 201
    before, tag = snapshot(editor, own)
    other_before = snapshot(owner, other_headers)
    versions = {row["id"]: row["entity_revision"] for row in before["entities"]}
    batch = request_for(None, (account, versions), before["revision"])
    path = PREFIX + "/bank-import/commit"

    def post(client, hdr, body, etag, endpoint=path):
        return client.post(endpoint, headers={**hdr, **ORIGIN_HEADER, "If-Match": etag,
            "Idempotency-Key":body["client_mutation_id"]}, json=body)

    assert post(viewer, read_only, batch, tag).status_code == 403
    assert post(owner, other_headers, batch, tag).status_code == 412
    committed = post(editor, own, batch, tag)
    assert committed.status_code == 201, committed.text
    final = snapshot(owner, admin)
    assert entities(final[0])["account", account]["data"]["balance_minor"] == 62000
    assert post(editor, own, batch, tag).json()["replayed"] is True
    assert post(owner, admin, batch, tag).status_code == 409
    changed_mutation = {**batch, "client_mutation_id": ident()}
    assert post(owner, admin, changed_mutation, tag).status_code == 409
    unchanged(final, snapshot(viewer, read_only))
    unchanged(other_before, snapshot(owner, other_headers))
    history = viewer.get(PREFIX + "/bank-import/batches", headers=read_only)
    assert history.status_code == 200 and len(history.json()["batches"]) == 1
    assert history.json()["batches"][0]["batch_id"] == committed.json()["batch_id"]
    assert owner.get(PREFIX + "/bank-import/rows", headers=other_headers).json()["rows"] == []

    action = PREFIX + "/families/" + family + "/actions"
    assert owner.post(action, headers=ORIGIN_HEADER, json={"action": "role",
        "target_user": actors["editor"], "role": "viewer"}).status_code == 200
    assert post(editor, own, batch, tag).status_code == 403
    undo = {"schema_version": 1, "client_mutation_id": ident(),
        "base_revision": final[0]["revision"], "batch_key": batch["batch_key"],
        "reason": "Synthetic correction"}
    undo_path = PREFIX + "/bank-import/undo"
    assert post(editor, own, undo, final[1], undo_path).status_code == 403
    unchanged(final, snapshot(owner, admin))

    cancelled = post(owner, admin, undo, final[1], undo_path)
    assert cancelled.status_code == 201 and cancelled.json()["reversed_operations"] == 1
    restored = snapshot(owner, admin)
    assert entities(restored[0])["account", account]["data"]["balance_minor"] == 50000
    assert len([row for row in restored[0]["entities"] if row["kind"] == "transaction"]) == 2
    assert post(owner, admin, undo, final[1], undo_path).json()["replayed"] is True
    unchanged(restored, snapshot(owner, admin))
    assert owner.get(PREFIX + "/bank-import/batches", headers=admin).json()["batches"][0]["status"] == "cancelled"
    assert owner.post(action, headers=ORIGIN_HEADER, json={"action": "remove",
        "target_user": actors["editor"]}).status_code == 200
    assert post(editor, own, batch, tag).status_code == 403
    assert editor.get(PREFIX + "/bank-import/rows", headers=own).status_code == 403
    assert editor.get(PREFIX + "/bank-import/batches", headers=own).status_code == 403
    unchanged(restored, snapshot(owner, admin))


def test_family_http_revocation_during_command_input_and_competing_writers(family_world, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier, Event
    import anyio
    from backend.finance_db import finance_router

    _, clients, actors, family, _ = family_world
    owner, editor = clients["owner"], clients["editor"]
    admin, own = scope_headers(actors["owner"], family), scope_headers(actors["editor"], family)
    account = ident()
    assert send(owner, command(snapshot(owner, admin), admin, "account.create",
                               account_payload(account, "Shared account", 10000))).status_code == 201
    before = snapshot(owner, admin)
    expense_a, expense_b = ident(), ident()
    make_expense = lambda txid: {"id": txid, "account_id": account, "kind": "expense",
        "occurred_on": "2026-11-08", "signed_minor": -6000}
    one = command(before, admin, "transaction.record", make_expense(expense_a), [account])
    two = command(before, own, "transaction.record", make_expense(expense_b), [account])
    barrier = Barrier(2)

    def compete(client, req):
        barrier.wait(timeout=5)
        return send(client, req)

    with ThreadPoolExecutor(max_workers=2) as pool:
        a = pool.submit(compete, owner, one)
        b = pool.submit(compete, editor, two)
        replies = (a.result(timeout=10), b.result(timeout=10))
    assert sorted(result.status_code for result in replies) == [201, 412]
    after = snapshot(owner, admin)
    assert after[0]["revision"] == before[0]["revision"] + 1
    assert entities(after[0])["account", account]["data"]["balance_minor"] == 4000

    # Pause the real handler after parsing the request and its initial
    # authorization, before the fresh session check and SQL transaction.
    pending = command(after, own, "transaction.record", {
        "id": ident(), "account_id": account, "kind": "expense",
        "occurred_on": "2026-11-08", "signed_minor": -1000}, [account])
    entered, release = Event(), Event()
    original_parse = finance_router.parse_v2_account_command

    async def pause(request, **kwargs):
        parsed = await original_parse(request, **kwargs)
        if parsed["client_mutation_id"] == pending[0]["client_mutation_id"]:
            entered.set()
            assert await anyio.to_thread.run_sync(lambda: release.wait(timeout=10))
        return parsed

    monkeypatch.setattr(finance_router, "parse_v2_account_command", pause)
    with ThreadPoolExecutor(max_workers=1) as pool:
        blocked = pool.submit(send, editor, pending)
        try:
            assert entered.wait(timeout=5)
            response = owner.post(PREFIX + "/families/" + family + "/actions", headers=ORIGIN_HEADER,
                                  json={"action": "remove", "target_user": actors["editor"]})
            assert response.status_code == 200, response.text
        finally:
            release.set()
        result = blocked.result(timeout=10)
        assert result.status_code == 403, result.text
    assert send(editor, pending).status_code == 403
    assert editor.get(STATE, headers=own).status_code == 403
    unchanged(after, snapshot(owner, admin))


def test_private_import_source_preserves_legacy_personal_archive(family_world):
    from hashlib import sha256
    from sqlalchemy import create_engine
    from backend.finance_db.ledger_service import VerifiedFinanceScope
    from backend.finance_db.import_commit_candidate import restore_original_legacy_source_candidate

    engine, clients, actors, family, _ = family_world
    personal_id = UUID(snapshot(clients["owner"])[0]["profile_id"])
    raw = b'{"revision":7,"synthetic":"legacy-personal-source"}'
    digest = sha256(raw).digest()
    batch = uuid4()
    migrator = create_engine(os.environ["FH_FINANCE_MIGRATION_URL"])
    try:
        # Legacy imports before revision 0021 have NULL actor_user_id. The
        # actor-private source change must retain the personal owner's access.
        with finance_transaction(migrator, verified_user_id=actors["owner"], profile_id=personal_id) as tx:
            tx.execute(text("""INSERT INTO finance.import_batches
                (profile_id,id,status,source_sha256,base_revision,source_canonical_json,actor_user_id)
                VALUES (:p,:b,'committed',:digest,0,:raw,:actor)"""),
                {"p":personal_id,"b":batch,"digest":digest,"raw":raw,"actor":actors["owner"]})
            tx.execute(text("UPDATE finance.import_batches SET actor_user_id=NULL WHERE profile_id=:p AND id=:b"),
                       {"p":personal_id,"b":batch})
        scope = VerifiedFinanceScope(actors["owner"], personal_id)
        assert restore_original_legacy_source_candidate(engine, scope=scope, batch_id=str(batch),
                                                       source_sha256=digest.hex()).encode() == raw
        for actor, profile in ((actors["editor"], personal_id), (actors["owner"], UUID(family))):
            with finance_transaction(engine, verified_user_id=actor, profile_id=profile) as tx:
                assert tx.execute(text("SELECT finance.read_import_source(:b,:digest)"),
                                  {"b":batch,"digest":digest}).scalar_one() is None
        with finance_transaction(engine, verified_user_id=actors["owner"], profile_id=personal_id) as tx:
            function = tx.execute(text("""
                SELECT p.prosecdef,p.proconfig,EXISTS (
                    SELECT 1 FROM aclexplode(p.proacl) acl WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE'
                ) AS public_execute
                FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
                WHERE n.nspname='finance' AND p.proname='read_import_source'
            """)).one()
            assert function.prosecdef and function.proconfig == ["search_path=pg_catalog, finance"]
            assert not function.public_execute
    finally:
        migrator.dispose()

def test_family_snapshot_cursor_cannot_skip_records_in_another_space(family_world):
    _, clients, actors, family, other = family_world
    owner, viewer = clients["owner"], clients["viewer"]
    main = scope_headers(actors["owner"], family)
    second = scope_headers(actors["owner"], other)
    first_id, last_id = "11111111-1111-4111-8111-111111111111", "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
    for hdr in (main, second):
        for account, name in ((first_id, "First"), (last_id, "Last")):
            state = snapshot(owner, hdr)
            assert send(owner, command(state, hdr, "account.create",
                                       account_payload(account, name, 100))).status_code == 201
    page = owner.get(STATE + "?limit_entities=1", headers=main)
    assert page.status_code == 206
    cursor = page.json()["next_cursor"]
    continued = viewer.get(STATE, params={"cursor": cursor, "limit_entities": 5},
                           headers=scope_headers(actors["viewer"], family))
    assert continued.status_code == 200 and continued.json()["entities"][0]["id"] == last_id
    mixed = owner.get(STATE, params={"cursor": cursor, "limit_entities": 1}, headers=second)
    assert mixed.status_code == 422, mixed.json()


def test_oauth_only_code_invitation_preserves_identity_and_cannot_replay(family_world, tmp_path):
    from backend.fh_auth.migrate import migrate_user_table
    from backend.fh_auth.store import OAuthStore
    from backend.fh_email_auth.app import SESSION_COOKIE

    _, clients, actors, family, other = family_world
    owner = clients["owner"]
    db_file = tmp_path / "synthetic-auth.sqlite"
    migrate_user_table(db_file, tmp_path / "pre-oauth.sqlite")
    oauth = OAuthStore(db_file)
    actor, session = oauth.complete_login("google", "synthetic-family-subject")
    with TestClient(owner.app) as recipient:
        recipient.cookies.set(SESSION_COOKIE, session, path="/api/auth")
        identity = recipient.get("/api/auth/email/me").json()
        assert identity["authenticated"] and identity["user"] == {"id": actor, "email": None}
        assert bootstrap(recipient).status_code == 200
        code_response = recipient.post(PREFIX + "/family-recipient-code",
                                       headers={**ORIGIN_HEADER,"X-FH-Expected-Actor":actor}, json={})
        assert code_response.status_code == 200
        code = code_response.json()["code"]
        assert actor not in code and "no-store" in code_response.headers["cache-control"]
        for profile in (family, other):
            response = owner.post(PREFIX + "/families/" + profile + "/invitations",
                headers=ORIGIN_HEADER, json={"kind":"code","recipient":code,"role":"editor"})
            assert response.status_code == 202
            assert set(response.json()) == {"accepted","request_id"}
        inbox = recipient.get(PREFIX + "/family-invitations").json()["invitations"]
        assert len(inbox) == 1 and inbox[0]["profile_id"] == family
        assert code not in str(inbox)
        path = PREFIX + "/families/" + family + "/invitations/" + inbox[0]["id"] + "/actions"
        assert recipient.post(path, headers=ORIGIN_HEADER, json={"action":"accept"}).json() == {"status":"accepted"}
        assert recipient.post(path, headers=ORIGIN_HEADER, json={"action":"accept"}).status_code == 403
        assert recipient.get(STATE, headers=scope_headers(actor,family)).status_code == 200
        assert recipient.get(STATE, headers=scope_headers(actor,other)).status_code == 403
        same_actor, next_session = oauth.complete_login("google", "synthetic-family-subject")
        assert same_actor == actor
        recipient.cookies.set(SESSION_COOKIE, next_session, path="/api/auth")
        assert bootstrap(recipient).status_code == 200
        assert recipient.get("/api/auth/email/me").json()["user"]["id"] == actor
        assert recipient.get(STATE, headers=scope_headers(actor,family)).status_code == 200


def test_family_cannot_commit_colliding_snapshot_entity_ids(family_world):
    _, clients, actors, family, other = family_world
    owner, editor = clients["owner"], clients["editor"]
    admin, own = scope_headers(actors["owner"], family), scope_headers(actors["editor"], family)
    account = ident()
    assert send(owner, command(snapshot(owner, admin), admin, "account.create",
                               account_payload(account, "Shared account", 10000))).status_code == 201
    before = snapshot(owner, admin)
    # The account-only snapshot verifier and operation receipts use one ID
    # namespace in a loaded space. A valid UUID reused for a different kind
    # must not leave the entire shared client unable to open that budget.
    collision = command(before, own, "planner.obligation.create", {"id": account,
        "title":"Collision", "direction":"expense", "amount_minor":1000,
        "starts_on":"2026-11-16", "timezone":"UTC", "recurrence_unit":"none",
        "recurrence_every":1, "category":None})
    result = send(editor, collision)
    assert result.status_code == 409, result.text
    unchanged(before, snapshot(owner, admin))
    other_headers = scope_headers(actors["owner"], other)
    assert send(owner, command(snapshot(owner, other_headers), other_headers,
                               "account.create", account_payload(account, "Independent account", 500))).status_code == 201


def test_family_runtime_off_and_reenable_preserve_finances(family_world, tmp_path, monkeypatch):
    _, clients, actors, family, _ = family_world
    owner = clients["owner"]
    shared_headers = scope_headers(actors["owner"], family)
    account = ident()
    assert send(owner, command(snapshot(owner, shared_headers), shared_headers, "account.create",
                               account_payload(account, "Retained shared account", 2300))).status_code == 201
    shared_before = snapshot(owner, shared_headers)
    personal_before = snapshot(owner)
    config = Settings(True, ORIGIN, tmp_path / "synthetic-auth.sqlite", "h" * 48,
        "synthetic-turnstile-secret", "synthetic-site", "smtp.test.invalid", 465,
        "synthetic-user", "synthetic-password", "noreply@test.invalid", True)
    for flag in ("off", "on"):
        monkeypatch.setenv("FH_FINANCE_FAMILY_RUNTIME", flag)
        options = _personal_finance_runtime_options()
        try:
            app = create_app(config=config, **options)
            with TestClient(app, cookies=owner.cookies) as client:
                me = client.get("/api/auth/email/me").json()
                assert me["authenticated"] is True
                assert me.get("finance_family_spaces_v1", False) is (flag == "on")
                unchanged(personal_before, snapshot(client))
                if flag == "off":
                    assert client.get(PREFIX + "/spaces").status_code == 404
                    assert client.get(STATE, headers=shared_headers).status_code == 403
                else:
                    assert client.get(PREFIX + "/spaces").status_code == 200
                    unchanged(shared_before, snapshot(client, shared_headers))
        finally:
            options["finance_engine"].dispose()


def test_positions_follow_membership_and_do_not_modify_ledger(family_world):
    _, clients, actors, family, other = family_world
    owner, editor, viewer = (clients[k] for k in ("owner", "editor", "viewer"))
    headers = {k: {**scope_headers(actors[k], family), "X-FH-Positions": "1"} for k in clients}
    before = snapshot(editor, headers["editor"])
    edit = dict(kind="position", version=0, revision=before[0]["revision"], id=ident(),
                effective="2025-01-01", amount_minor=50000, position_type="Вклад",
                name="Synthetic term deposit", note="", independent=True, liquid=False, archived=False)
    daily = PREFIX + "/daily"
    def write(role, **patch):
        return clients[role].post(daily, headers={**ORIGIN_HEADER, **headers[role]}, json={**edit, **patch})
    assert write("viewer").status_code == 403
    assert write("editor", revision=edit["revision"]+1).status_code == 412
    assert write("editor").status_code == 200
    assert write("editor", id=ident()).status_code == 409
    assert viewer.get(daily, headers=headers["viewer"]).json()["positions"][0]["amount_minor"] == 50000
    assert not owner.get(daily, headers={**scope_headers(actors["owner"],other), "X-FH-Positions":"1"}).json().get("positions")
    unchanged(before, snapshot(editor, headers["editor"]))
    action = PREFIX + "/families/" + family + "/actions"
    assert owner.post(action, headers=ORIGIN_HEADER, json={"action":"remove","target_user":actors["editor"]}).status_code == 200
    assert editor.get(daily, headers=headers["editor"]).status_code == 403
    assert write("editor",version=1).status_code == 403
