"""#236 owner-only reset on disposable PostgreSQL and real FH sessions."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from backend.fh_email_auth.app import create_app
from backend.fh_email_auth.config import Settings
from backend.finance_api.tests.test_http import COOKIE, NAMESPACE, ORIGIN, engine, env, transfer
from backend.finance_db.account_reset import resolve_reset_state, reset_account_profile
from backend.finance_db.db import finance_transaction
from backend.finance_db.ledger_service import FinanceCommandError
from backend.finance_db.snapshot import get_finance_snapshot

pytestmark = pytest.mark.usefixtures("env")


@pytest.fixture
def reset_clients(env):
    store = env["store"]
    config = Settings(
        True, ORIGIN, store.path, "r" * 48, "synthetic-turnstile", "synthetic-site",
        "smtp.invalid", 465, "synthetic-user", "synthetic-password",
        "noreply@example.invalid", True,
    )
    app = create_app(
        config=config, store=store, finance_engine=env["engine"],
        finance_profile_namespace=NAMESPACE, enable_account_v2_candidate=True,
        enable_account_reset_candidate=True, finance_sync_test_allow_all=True,
    )

    def client(token=None):
        c = TestClient(app, base_url=ORIGIN, raise_server_exceptions=False)
        if token is not None:
            c.cookies.set(COOKIE, token, domain="127.0.0.1", path="/api/auth")
            boot = c.post("/api/auth/email/finance/session", headers={"Origin": ORIGIN}, json={})
            assert boot.status_code == 200, boot.text
        return c

    return client


def snapshot(client):
    result = client.get("/api/finance/v1/state")
    assert result.status_code == 200, result.text
    return result


def reset_request(state, actor, request_id=None):
    value = state.json()
    body = {"profile_id": value["profile_id"], "revision": value["revision"],
            "confirmation": "СБРОСИТЬ"}
    headers = {"Origin": ORIGIN, "X-FH-Expected-Actor": actor,
               "X-FH-Expected-Profile": value["profile_id"],
               "If-Match": state.headers["etag"], "Idempotency-Key": str(request_id or uuid4())}
    return body, headers


RESET = "/api/auth/email/finance/reset"
STATUS = RESET + "-status"


def test_owner_reset_is_atomic_retry_safe_and_preserves_login_and_other_account(env, reset_clients):
    alice, alice_token = env["first"]
    bob, bob_token = env["new_user"]()
    a = env["account"](alice, opening=12000)
    b = env["account"](alice, opening=500)
    other_account = env["account"](bob, opening=999)
    with reset_clients(alice_token) as ca, reset_clients(bob_token) as cb:
        assert ca.get(STATUS).json()["reset_generation"] == 0
        before_transfer = snapshot(ca)
        command = transfer(before_transfer, a, b, amount=750)
        posted = ca.post("/api/finance/v1/commands", json=command, headers={
            "Origin": ORIGIN, "If-Match": before_transfer.headers["etag"],
            "Idempotency-Key": command["client_mutation_id"],
        })
        assert posted.status_code == 201, posted.text
        before = snapshot(ca)
        assert any(e["kind"] == "transaction" for e in before.json()["entities"])
        other_before = snapshot(cb)
        body, headers = reset_request(before, alice)
        assert cb.post(RESET, json=body, headers=headers).status_code == 403
        assert cb.post(RESET, json=body, headers={**headers, "X-FH-Expected-Actor": bob}).status_code == 412
        missing_actor = {k: v for k, v in headers.items() if k != "X-FH-Expected-Actor"}
        assert ca.post(RESET, json=body, headers=missing_actor).status_code == 403
        assert ca.post(RESET, json=body, headers={**headers, "Origin": "https://other.invalid"}).status_code == 403
        assert ca.post(RESET, json={**body, "confirmation": "wrong"}, headers=headers).status_code == 422
        stale_body, stale_headers = reset_request(before_transfer, alice)
        assert ca.post(RESET, json=stale_body, headers=stale_headers).status_code == 412
        assert snapshot(ca).json()["entities"] == before.json()["entities"]

        applied = ca.post(RESET, json=body, headers=headers)
        assert applied.status_code == 200, applied.text
        receipt = applied.json()
        assert receipt["ok"] and not receipt["replayed"]
        assert receipt["reset_generation"] == 1
        assert receipt["profile_id"] != body["profile_id"]
        assert receipt["last_reset_request_id"] == headers["Idempotency-Key"]
        assert ca.get("/api/auth/email/me").json()["user"]["id"] == alice
        after = snapshot(ca)
        assert after.json()["profile_id"] == receipt["profile_id"]
        assert after.json()["revision"] == 0
        assert after.json()["entities"] == []
        assert ca.get("/api/finance/v1/state", headers={
            "X-FH-Expected-Profile": body["profile_id"],
        }).status_code == 403
        assert ca.get(STATUS).json()["reset_generation"] == 1
        assert snapshot(cb).json()["entities"] == other_before.json()["entities"]
        assert any(e["id"] == other_account for e in other_before.json()["entities"])

        # An old queued command cannot be replayed into the fresh generation.
        old_headers = {"Origin": ORIGIN, "If-Match": before_transfer.headers["etag"],
                       "Idempotency-Key": command["client_mutation_id"]}
        assert ca.post("/api/finance/v1/commands", json=command, headers=old_headers).status_code == 412
        assert ca.post("/api/finance/v1/commands/cancel", json=command, headers=old_headers).status_code == 412
        # A retry cannot erase a newly added post-reset fact.
        from backend.finance_db.ledger_service import submit_account_command
        new_scope = resolve_reset_state(env["engine"], verified_user_id=alice, server_namespace=NAMESPACE).scope
        new_account = str(uuid4())
        new_mutation = str(uuid4())
        created = submit_account_command(env["engine"], scope=new_scope,
            command={"schema_version": 1, "client_mutation_id": new_mutation, "base_revision": 0,
                     "action": "account.create", "expected_entity_revisions": {},
                     "payload": {"id": new_account, "name": "Post reset", "kind": "cash",
                                 "currency": "RUB", "opening_minor": 25}},
            if_match=after.headers["etag"], idempotency_key=new_mutation, allow_internal=True)
        assert created.status == 201
        repeat = ca.post(RESET, json=body, headers=headers)
        assert repeat.status_code == 200 and repeat.json()["replayed"] is True
        assert any(e["id"] == new_account for e in snapshot(ca).json()["entities"])

        with finance_transaction(env["engine"], verified_user_id=alice, profile_id=new_scope.profile_id) as tx:
            assert tx.execute(text("SELECT reset_xid FROM finance.profile_reset_state")).scalar_one() is None
            assert not tx.execute(text(
                "SELECT has_table_privilege(current_user,'finance.ledger_transactions','DELETE')"
            )).scalar_one()
        with pytest.raises(FinanceCommandError):
            from backend.finance_db.ledger_service import VerifiedFinanceScope
            get_finance_snapshot(env["engine"], scope=VerifiedFinanceScope(alice, UUID(body["profile_id"])))


def test_reset_disabled_and_unauthenticated_fail_closed(env, reset_clients):
    with reset_clients() as anonymous:
        assert anonymous.get(STATUS).status_code == 401
        assert anonymous.post(RESET, json={}, headers={"Origin": ORIGIN}).status_code == 401
    _, token = env["first"]
    with env["client"](token) as default_app:
        assert default_app.get(STATUS).status_code == 404
        assert default_app.post(RESET, json={}, headers={"Origin": ORIGIN}).status_code == 404


def test_failed_replacement_rolls_back_every_prior_financial_fact(env, monkeypatch):
    from backend.finance_db import account_reset

    alice, _ = env["first"]
    bob, _ = env["new_user"]()
    a = env["account"](alice, opening=1234)
    env["account"](bob, opening=5678)
    old = env["scope"](alice)
    other = env["scope"](bob)
    before = get_finance_snapshot(env["engine"], scope=old)
    other_before = get_finance_snapshot(env["engine"], scope=other)
    # Force an impossible fresh UUID collision in the synthetic database.
    # The profile insert fails after the candidate reset's transactional work.
    monkeypatch.setattr(account_reset, "uuid4", lambda: other.profile_id)
    with pytest.raises(DBAPIError):
        reset_account_profile(env["engine"], verified_user_id=alice, server_namespace=NAMESPACE,
                              expected_profile=old.profile_id, expected_revision=before.body["revision"],
                              request_id=uuid4())
    current = resolve_reset_state(env["engine"], verified_user_id=alice, server_namespace=NAMESPACE)
    assert current.generation == 0 and current.scope == old
    assert get_finance_snapshot(env["engine"], scope=old).body["entities"] == before.body["entities"]
    assert any(e["id"] == a for e in before.body["entities"])
    assert get_finance_snapshot(env["engine"], scope=other).body["entities"] == other_before.body["entities"]


def test_two_identical_concurrent_resets_produce_one_generation(env):
    actor, _ = env["first"]
    old = env["scope"](actor)
    request_id = uuid4()
    barrier = Barrier(2)

    def call():
        barrier.wait(timeout=5)
        return reset_account_profile(
            env["engine"], verified_user_id=actor, server_namespace=NAMESPACE,
            expected_profile=old.profile_id, expected_revision=0, request_id=request_id,
        )

    with ThreadPoolExecutor(max_workers=2) as workers:
        futures = [workers.submit(call) for _ in range(2)]
        one, two = [result.result(timeout=12) for result in futures]
    assert one[0] == two[0]
    assert sorted([one[1], two[1]]) == [False, True]
    assert one[0].generation == 1
    assert get_finance_snapshot(env["engine"], scope=one[0].scope).body["entities"] == []
