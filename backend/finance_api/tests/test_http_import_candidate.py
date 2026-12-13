"""#69: explicit personal HTTP legacy import with real FH SQLite + PostgreSQL.

Disposable synthetic users/database only; no real browser files, no production
upload, no financial identifier or value logged to external artifacts.
"""
from __future__ import annotations

from hashlib import sha256
import os
import json
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import text

from backend.fh_email_auth.app import create_app
from backend.fh_email_auth.config import Settings
from backend.finance_db.db import finance_transaction
from backend.finance_api.tests.test_http import engine, env, ORIGIN, NAMESPACE, COOKIE


pytestmark = pytest.mark.skipif(
    os.getenv('FH_FINANCE_CI_ALLOW_BOOTSTRAP') != 'yes',
    reason='Requires dedicated disposable PostgreSQL and real FH SQLite AuthStore',
)


@pytest.fixture
def personal_import(env):
    config = Settings(
        True, ORIGIN, env["store"].path, "r" * 48,
        "synthetic-turnstile", "synthetic-site",
        "smtp.invalid", 465, "synthetic-user", "synthetic-password",
        "noreply@example.invalid", True,
    )
    app = create_app(
        config=config, store=env["store"], finance_engine=env["engine"],
        finance_profile_namespace=NAMESPACE, enable_account_v2_candidate=True,
        enable_import_candidate=True,
    )
    def client(token):
        c = TestClient(app, base_url=ORIGIN, raise_server_exceptions=False)
        c.cookies.set(COOKIE, token, domain="127.0.0.1", path="/api/auth")
        res = c.post("/api/auth/email/finance/session", headers={"Origin":ORIGIN}, json={})
        assert res.status_code == 200, res.text
        return c
    return {**env, "client_import": client, "app_import": app}


def source():
    return {
        "version": 2, "revision": 0,
        "entries": [{
            "id": "legacy-entry-1", "title": "Синтетическая аренда",
            "kind": "expense", "amountCents": 120000,
            "date": "2026-11-10", "recurrence": "monthly", "category": "Жильё",
        }],
        "loans": [], "settlements": [], "loanPayments": [],
        "categories": ["Жильё"], "audit": [],
        "settings": {"currency": "RUB"},
    }


def bundle(uid, state=None):
    original = state or source()
    raw = json.dumps(original, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    manifest = {
        "schema_version": 1, "source_scope": "account:" + uid,
        "source_revision": 0, "source_sha256": sha256(raw.encode("utf-8")).hexdigest(),
        "expected_server_revision": 0, "external_encrypted_backup_checked": True,
        "explicit_owner_consent": True, "explicit_guest_transfer": False,
        "rows": [
            {"record_type": "entries", "source_record_id": item["id"]}
            for item in original["entries"]
        ],
    }
    return manifest, raw


def write(client, endpoint, state, body, **headers):
    return client.post(
        "/api/finance/v1/import/" + endpoint,
        headers={"Origin": ORIGIN, "If-Match": state.headers["etag"], **headers},
        json=body,
    )


def test_personal_import_feature_disabled_by_default(env):
    uid, token = env["first"]
    app = create_app(
        config=Settings(
            True, ORIGIN, env["store"].path, "r" * 48,
            "synthetic-turnstile", "synthetic-site",
            "smtp.invalid", 465, "synthetic-user", "synthetic-password",
            "noreply@example.invalid", True,
        ), store=env["store"], finance_engine=env["engine"],
        finance_profile_namespace=NAMESPACE, enable_account_v2_candidate=True,
    )
    c = TestClient(app, base_url=ORIGIN, raise_server_exceptions=False)
    c.cookies.set(COOKIE, token, domain="127.0.0.1", path="/api/auth")
    assert c.post("/api/finance/v1/import/manifest",
                  headers={"Origin": ORIGIN}, json={}).status_code == 404


def test_incomplete_bank_import_protocol_fails_without_writes(personal_import):
    uid, token = personal_import["first"]
    client = personal_import["client_import"](token)
    before = client.get("/api/finance/v1/state")
    manifest, raw = bundle(uid)
    manifest.update(schema_version=3,source_scope="guest:local-guest-v1",explicit_guest_transfer=True,
                    rows=[{**row,"decision":"add"} for row in manifest["rows"]],
                    bank_accounts=[{"source_id":"11111111-1111-4111-8111-111111111111",
                                    "decision":"add","account_kind":"bank"}],bank_operations=[])
    assert write(client,"manifest",before,{"manifest":manifest}).status_code == 422
    assert write(client,"commit",before,{"manifest":manifest,"source_canonical_json":raw}).status_code == 422
    after = client.get("/api/finance/v1/state")
    assert after.headers["etag"] == before.headers["etag"]
    assert after.json()["entities"] == before.json()["entities"]
    assert after.json()["revision"] == before.json()["revision"]


def test_bank_import_rejects_other_account_scope(personal_import):
    from backend.finance_db.tests.test_legacy_bank_import import _ledger
    uid, token = personal_import["first"]
    client = personal_import["client_import"](token)
    before = client.get("/api/finance/v1/state")
    state = source();state["revision"] = 5;state["bankStatements"] = _ledger()
    manifest, raw = bundle(uid,state)
    manifest.update(schema_version=3,source_scope="account:"+"f"*32,source_revision=5,
                    rows=[{**row,"decision":"add"} for row in manifest["rows"]],
                    bank_accounts=[{"source_id":a["id"],"decision":"add","account_kind":"bank"}
                                   for a in state["bankStatements"]["accounts"]],
                    bank_operations=[{"source_key":o["sourceKey"],"decision":"add"}
                                     for o in state["bankStatements"]["operations"]])
    result = write(client,"commit",before,{"manifest":manifest,"source_canonical_json":raw})
    assert result.status_code == 403
    assert client.get("/api/finance/v1/state").headers["etag"] == before.headers["etag"]


@pytest.mark.parametrize("guest", [False, True])
def test_bank_import_commits_and_restores_through_http(personal_import, guest):
    from backend.finance_db.tests.test_legacy_bank_import import _ledger
    uid, token = personal_import["first"]
    client = personal_import["client_import"](token)
    before = client.get("/api/finance/v1/state")
    bank_rows = client.get("/api/finance/v1/import/bank/rows")
    assert bank_rows.status_code == 200 and bank_rows.json()["rows"] == []
    assert bank_rows.headers["etag"] == before.headers["etag"]
    assert client.get("/api/finance/v1/import/bank/rows?unexpected=1").status_code == 422
    assert client.get("/api/finance/v2/bank-import/rows").status_code == 404
    anonymous = TestClient(personal_import["app_import"],base_url=ORIGIN,raise_server_exceptions=False)
    assert anonymous.get("/api/finance/v1/import/bank/rows").status_code == 401
    state = source()
    state["revision"] = 5
    state["bankStatements"] = _ledger()
    manifest, raw = bundle(uid,state)
    manifest.update(schema_version=3,source_scope="guest:local-guest-v1" if guest else "account:"+uid,
                    source_revision=5,explicit_guest_transfer=guest,
                    rows=[{**row,"decision":"add"} for row in manifest["rows"]],
                    bank_accounts=[{"source_id":a["id"],"decision":"add","account_kind":"bank"}
                                   for a in state["bankStatements"]["accounts"]],
                    bank_operations=[{"source_key":o["sourceKey"],"decision":"add"}
                                     for o in state["bankStatements"]["operations"]])
    assert write(client,"manifest",before,{"manifest":manifest}).status_code == 422
    result = write(client,"commit",before,{"manifest":manifest,"source_canonical_json":raw})
    assert result.status_code == 201, result.text
    body = result.json()
    assert body["bank_accounts_created"] == 2 and body["bank_operations_created"] == 1
    assert body["cash_postings_created"] == 2 and body["revision"] == 1
    bank_rows = client.get("/api/finance/v1/import/bank/rows")
    assert bank_rows.status_code == 200 and len(bank_rows.json()["rows"]) == 1
    after = client.get("/api/finance/v1/state").json()
    assert sorted(x["data"]["balance_minor"] for x in after["entities"] if x["kind"] == "account") == [500,4000]
    replay = write(client,"commit",before,{"manifest":manifest,"source_canonical_json":raw})
    assert replay.status_code == 200 and replay.json()["replayed"] is True
    restored = client.post("/api/finance/v1/import/restore",headers={"Origin":ORIGIN},json={
        "batch_id":body["batch_id"],"source_sha256":manifest["source_sha256"],"confirm_restore":True})
    assert restored.status_code == 200 and restored.text == raw


def test_import_http_stage_commit_replay_restore_without_minting_cash(personal_import):
    uid, token = personal_import["first"]
    c = personal_import["client_import"](token)
    state = c.get("/api/finance/v1/state")
    assert state.status_code == 200
    manifest, original = bundle(uid)
    staged = write(c, "manifest", state, {"manifest": manifest})
    assert staged.status_code == 202, staged.text
    assert staged.json()["status"] == "UNVERIFIED_MANIFEST_STAGED"
    assert staged.json()["financial_write"] is False
    assert staged.headers["cache-control"] == "private, no-store"
    second = write(c, "manifest", state, {"manifest": manifest})
    assert second.status_code == 200 and second.json()["replayed"] is True

    body = {"manifest": manifest, "source_canonical_json": original}
    committed = write(c, "commit", state, body)
    assert committed.status_code == 201, committed.text
    assert committed.json()["status"] == "COMMITTED"
    assert committed.json()["revision"] == 1
    assert committed.json()["cash_postings_created"] == 0
    assert committed.json()["record_count"] == 1
    assert "source_canonical_json" not in committed.text

    replay = write(c, "commit", state, body)
    assert replay.status_code == 200
    assert replay.json()["replayed"] is True
    assert replay.json()["revision"] == committed.json()["revision"]
    restored = c.post(
        "/api/finance/v1/import/restore", headers={"Origin": ORIGIN},
        json={"batch_id": committed.json()["batch_id"],
              "source_sha256": manifest["source_sha256"],
              "confirm_restore": True},
    )
    assert restored.status_code == 200, restored.text
    assert restored.content == original.encode("utf-8")
    assert restored.headers["cache-control"] == "private, no-store"
    assert restored.headers["content-disposition"].startswith("attachment;")
    assert c.get("/api/finance/v1/changes", params={"since_revision":0}).status_code == 410
    with finance_transaction(
        personal_import["engine"], verified_user_id=uid,
        profile_id=personal_import["scope"](uid).profile_id,
    ) as s:
        assert s.execute(text("SELECT count(*) FROM ledger_transactions")).scalar_one() == 0
        assert s.execute(text("SELECT count(*) FROM obligations")).scalar_one() == 1
        assert s.execute(text("SELECT count(*) FROM command_receipts")).scalar_one() == 1


def test_http_merge_links_existing_and_adds_new_without_touching_other_owner(personal_import):
    uid, token = personal_import["first"]
    c = personal_import["client_import"](token)
    state = c.get("/api/finance/v1/state?limit_entities=5000")
    first, raw = bundle(uid)
    assert write(c, "manifest", state, {"manifest":first}).status_code == 202
    assert write(c, "commit", state, {"manifest":first, "source_canonical_json":raw}).status_code == 201
    before = c.get("/api/finance/v1/state?limit_entities=5000")
    existing = before.json()["entities"][0]
    changed = source()
    changed["revision"] = 1
    changed["entries"].append({"id":"new-synthetic", "title":"Новая запись",
        "kind":"income", "amountCents":35000, "date":"2026-12-01", "recurrence":"once"})
    manifest, raw = bundle(uid, changed)
    manifest.update(schema_version=2, source_revision=1, expected_server_revision=1)
    manifest["rows"][0].update(decision="link", target_id=existing["id"])
    manifest["rows"][1].update(decision="add")
    other_uid, other_token = personal_import["new_user"]()
    other = personal_import["client_import"](other_token)
    other_before = other.get("/api/finance/v1/state?limit_entities=5000")
    staged = write(c, "manifest", before, {"manifest":manifest})
    assert staged.status_code == 422, staged.text
    committed = write(c, "commit", before, {"manifest":manifest, "source_canonical_json":raw})
    assert committed.status_code == 201, committed.text
    assert committed.json()["created_counts"]["entries"] == 1
    assert committed.json()["linked_counts"]["entries"] == 1
    replay = write(c, "commit", before, {"manifest":manifest, "source_canonical_json":raw})
    assert replay.status_code == 200 and replay.json()["replayed"] is True
    after = c.get("/api/finance/v1/state?limit_entities=5000")
    assert len(after.json()["entities"]) == 2
    assert existing in after.json()["entities"]
    assert other.get("/api/finance/v1/state?limit_entities=5000").json()["entities"] == other_before.json()["entities"]
    restored = c.post("/api/finance/v1/import/restore", headers={"Origin":ORIGIN}, json={
        "batch_id":committed.json()["batch_id"], "source_sha256":manifest["source_sha256"],
        "confirm_restore":True,
    })
    assert restored.status_code == 200 and restored.text == raw


def test_http_merge_rejects_another_owners_target(personal_import):
    owner, token = personal_import["first"]
    other_id, other_token = personal_import["new_user"]()
    c, other = personal_import["client_import"](token), personal_import["client_import"](other_token)
    other_before = other.get("/api/finance/v1/state?limit_entities=5000")
    other_manifest, other_raw = bundle(other_id)
    assert write(other, "manifest", other_before, {"manifest":other_manifest}).status_code == 202
    assert write(other, "commit", other_before, {"manifest":other_manifest,
                  "source_canonical_json":other_raw}).status_code == 201
    other_after = other.get("/api/finance/v1/state?limit_entities=5000")
    foreign_id = other_after.json()["entities"][0]["id"]
    own = c.get("/api/finance/v1/state?limit_entities=5000")
    manifest, raw = bundle(owner)
    manifest["schema_version"] = 2
    manifest["rows"][0].update(decision="link", target_id=foreign_id)
    assert write(c, "commit", own, {"manifest":manifest,"source_canonical_json":raw}).status_code == 409
    assert c.get("/api/finance/v1/state?limit_entities=5000").json()["entities"] == []
    assert other.get("/api/finance/v1/state?limit_entities=5000").json()["entities"] == other_after.json()["entities"]


def test_personal_import_http_rejects_cross_scope_csrf_malformed_and_unapproved(personal_import):
    uid, token = personal_import["first"]
    c = personal_import["client_import"](token)
    state = c.get("/api/finance/v1/state")
    manifest, original = bundle(uid)
    endpoint = "/api/finance/v1/import/manifest"
    assert c.post(endpoint, json={"manifest":manifest}).status_code == 403
    assert c.post(endpoint, json={"manifest":manifest},
                  headers={"Origin":"https://attacker.invalid"}).status_code == 403
    assert c.post(endpoint, json={"manifest":manifest},
                  headers={"Origin":ORIGIN, "Sec-Fetch-Site":"cross-site"}).status_code == 403
    assert write(c, "manifest", state, {"manifest": manifest},
                 **{"If-Match":'"bad-etag"'}).status_code == 412
    assert write(c, "manifest", state, {"manifest":{
        **manifest, "source_scope":"account:"+uuid4().hex,
    }}).status_code == 403
    assert write(c, "manifest", state, {
        "manifest":{**manifest, "external_encrypted_backup_checked":False},
    }).status_code == 422
    assert write(c, "manifest", state, {
        "manifest":{**manifest, "explicit_owner_consent":False},
    }).status_code == 422
    assert write(c, "commit", state, {
        "manifest":manifest, "source_canonical_json":original,
    }).status_code == 409  # No staged server manifest.
    raw = '{"manifest":{},"manifest":{}}'
    assert c.post(endpoint, content=raw, headers={
        "Origin":ORIGIN, "Content-Type":"application/json",
    }).status_code == 422
    oversized = c.post(endpoint, content="a" * 2_000_005, headers={
        "Origin":ORIGIN, "Content-Type":"application/json",
    })
    assert oversized.status_code == 413


def test_personal_import_http_rechecks_revoked_fh_session_and_never_reveals_other_owner(personal_import):
    uid, token = personal_import["first"]
    c = personal_import["client_import"](token)
    state = c.get("/api/finance/v1/state")
    manifest, original = bundle(uid)
    assert write(c, "manifest", state, {"manifest":manifest}).status_code == 202
    other_uid, other_token = personal_import["new_user"]()
    other = personal_import["client_import"](other_token)
    unauthorized = other.post("/api/finance/v1/import/restore",
         headers={"Origin":ORIGIN}, json={
             "batch_id":str(uuid4()), "source_sha256":manifest["source_sha256"],
             "confirm_restore":True,
         })
    assert unauthorized.status_code == 404
    personal_import["store"].logout(token)
    assert write(c, "commit", state, {
        "manifest":manifest, "source_canonical_json":original,
    }).status_code == 401
    assert c.post("/api/finance/v1/import/restore",
         headers={"Origin":ORIGIN},json={
             "batch_id":str(uuid4()), "source_sha256":manifest["source_sha256"],
             "confirm_restore":True,
         }).status_code == 401



def test_http_import_keeps_preexisting_unused_zero_account_and_rejects_silent_merge(personal_import):
    """Actual FH cookie -> HTTP manifest -> RLS Postgres commit -> restore."""
    user_id, token = personal_import["first"]
    client = personal_import["client_import"](token)
    before = client.get("/api/finance/v1/state?limit_entities=5000")
    assert before.status_code == 200 and before.json()["entities"] == []
    account_id = str(uuid4())
    mutation_id = str(uuid4())
    create = {
        "schema_version": 2, "client_mutation_id": mutation_id,
        "base_revision": before.json()["revision"], "action": "account.create",
        "expected_entity_revisions": {},
        "payload": {
            "id": account_id, "name": "Synthetic retained empty",
            "kind": "cash", "currency": "RUB", "opening_minor": 0,
        },
    }
    created = client.post("/api/finance/v2/commands", json=create, headers={
        "Origin": ORIGIN, "If-Match": before.headers["etag"],
        "Idempotency-Key": mutation_id,
    })
    assert created.status_code == 201, created.text
    original_server = client.get("/api/finance/v1/state?limit_entities=5000")
    assert original_server.status_code == 200
    zero_account = next(row for row in original_server.json()["entities"]
                        if row["kind"] == "account")
    assert zero_account["id"] == account_id
    assert zero_account["data"]["balance_minor"] == 0

    manifest, raw = bundle(user_id)
    manifest = {
        **manifest,
        "expected_server_revision": original_server.json()["revision"],
        "preserve_zero_account_id": account_id,
        "confirm_preserve_zero_account": True,
    }
    # A valid owner session alone cannot authorize a merge.
    no_consent = {**manifest, "confirm_preserve_zero_account": False}
    assert write(client, "manifest", original_server,
                 {"manifest": no_consent}).status_code == 422
    without_identity = {k: v for k, v in manifest.items()
                        if k not in ("preserve_zero_account_id",
                                     "confirm_preserve_zero_account")}
    assert write(client, "manifest", original_server,
                 {"manifest": without_identity}).status_code == 409
    assert write(client, "manifest", original_server, {
        "manifest": {**manifest, "preserve_zero_account_id": str(uuid4())},
    }).status_code == 409

    stage = write(client, "manifest", original_server, {"manifest": manifest})
    assert stage.status_code == 202, stage.text
    committed = write(client, "commit", original_server, {
        "manifest": manifest, "source_canonical_json": raw,
    })
    assert committed.status_code == 201, committed.text
    assert committed.json()["revision"] == original_server.json()["revision"] + 1
    assert committed.json()["cash_postings_created"] == 0
    replay = write(client, "commit", original_server, {
        "manifest": manifest, "source_canonical_json": raw,
    })
    assert replay.status_code == 200 and replay.json()["replayed"] is True
    after = client.get("/api/finance/v1/state?limit_entities=5000")
    assert after.status_code == 200
    retained = next(row for row in after.json()["entities"]
                    if row["kind"] == "account")
    assert retained == zero_account
    assert sum(row["kind"] == "account" for row in after.json()["entities"]) == 1
    assert sum(row["kind"] == "obligation" for row in after.json()["entities"]) == 1

    recovered = client.post("/api/finance/v1/import/restore",
                            headers={"Origin": ORIGIN}, json={
        "batch_id": committed.json()["batch_id"],
        "source_sha256": manifest["source_sha256"],
        "confirm_restore": True,
    })
    assert recovered.status_code == 200
    assert recovered.content == raw.encode("utf-8")
    with finance_transaction(
        personal_import["engine"], verified_user_id=user_id,
        profile_id=personal_import["scope"](user_id).profile_id,
    ) as session:
        assert session.execute(text("SELECT count(*) FROM ledger_postings")).scalar_one() == 0


@pytest.mark.parametrize("online_accounts", [False, True])
def test_owner_import_requires_explicit_private_rollout_and_pinned_session(env, online_accounts):
    owner, token = env["first"]
    other, other_token = env["new_user"]()
    config = Settings(True, ORIGIN, env["store"].path, "r" * 48,
                      "synthetic-turnstile", "synthetic-site", "smtp.invalid", 465,
                      "synthetic-user", "synthetic-password", "noreply@example.invalid", True)
    options = dict(config=config, store=env["store"], finance_engine=env["engine"],
                   finance_profile_namespace=NAMESPACE, enable_account_v2_candidate=True,
                   enable_account_reset_candidate=True, finance_sync_allowed_actor=owner,
                   finance_account_online_enabled=online_accounts)
    app = create_app(**options, enable_owner_import_candidate=True)

    def signed_in(actor, session_token):
        client = TestClient(app, base_url=ORIGIN, raise_server_exceptions=False)
        client.cookies.set(COOKIE, session_token, domain="127.0.0.1", path="/api/auth")
        boot = client.post("/api/auth/email/finance/session",
                           headers={"Origin": ORIGIN, "X-FH-Expected-Actor": actor}, json={})
        assert boot.status_code == 200
        return client, boot.json()["profile_id"]

    first, profile = signed_in(owner, token)
    second, other_profile = signed_in(other, other_token)
    assert first.get("/api/auth/email/me").json()["finance_owner_import_v1"] is True
    assert "finance_legacy_import_v1" not in first.get("/api/auth/email/me").json()
    assert second.get("/api/auth/email/me").json().get("finance_owner_import_v1", False) is online_accounts
    path = "/api/finance/v1/import/bank/rows"
    headers = {"X-FH-Expected-Actor": owner, "X-FH-Expected-Profile": profile}
    assert TestClient(app, base_url=ORIGIN).get(path, headers=headers).status_code == 401
    assert first.get(path).status_code == 403
    assert first.get(path, headers={**headers, "X-FH-Expected-Profile": other_profile}).status_code == 403
    assert first.get(path, headers={**headers, "X-FH-Expected-Actor": other}).status_code == 403
    other_headers = {"X-FH-Expected-Actor": other, "X-FH-Expected-Profile": other_profile}
    assert second.get(path, headers=other_headers).status_code == (200 if online_accounts else 403)
    assert first.get(path, headers=headers).status_code == 200
    before = first.get("/api/finance/v1/state")
    other_before = second.get("/api/finance/v1/state")
    manifest, raw = bundle(owner)
    assert write(first, "manifest", before, {"manifest": manifest}).status_code == 403
    assert write(second, "manifest", other_before, {"manifest": manifest},
                 **other_headers).status_code == 403
    assert write(first, "manifest", before, {"manifest": manifest}, **headers).status_code == 202
    committed = write(first, "commit", before, {"manifest": manifest, "source_canonical_json": raw},
                      **headers)
    assert committed.status_code == 201
    restored = first.post("/api/finance/v1/import/restore", headers={"Origin": ORIGIN, **headers},
                          json={"batch_id": committed.json()["batch_id"],
                                "source_sha256": manifest["source_sha256"], "confirm_restore": True})
    assert restored.status_code == 200 and restored.text == raw
    after = first.get("/api/finance/v1/state")
    assert after.json()["revision"] == before.json()["revision"] + 1
    assert len(after.json()["entities"]) == 1
    assert after.json()["entities"][0]["kind"] == "obligation"
    assert after.json()["entities"][0]["data"]["amount_minor"] == 120000
    assert second.get("/api/finance/v1/state").json()["entities"] == other_before.json()["entities"]
    reset = first.post("/api/auth/email/finance/reset", headers={
        "Origin": ORIGIN, **headers, "If-Match": after.headers["etag"],
        "Idempotency-Key": str(uuid4()),
    }, json={"profile_id": profile, "revision": after.json()["revision"], "confirmation": "СБРОСИТЬ"})
    assert reset.status_code == 200
    assert reset.json()["profile_id"] != profile
    assert first.get(path, headers=headers).status_code == 403
    assert write(first, "commit", before, {"manifest": manifest, "source_canonical_json": raw},
                 **headers).status_code == 403
    empty = first.get("/api/finance/v1/state")
    assert empty.status_code == 200 and empty.json()["entities"] == []
    if online_accounts:
        own_manifest, own_raw = bundle(other)
        own_manifest.update(schema_version=2, external_encrypted_backup_checked=False,
                            source_retained_until_verified=True)
        own_manifest["rows"][0]["decision"] = "add"
        # Schema v2 is an atomic merge, never a separately staged manifest.
        assert write(second, "manifest", other_before, {"manifest": own_manifest},
                     **other_headers).status_code == 422
        foreign_manifest = {**own_manifest, "source_scope": "account:" + owner}
        assert write(second, "commit", other_before,
                     {"manifest": foreign_manifest, "source_canonical_json": own_raw},
                     **other_headers).status_code == 403
        committed_other = write(second, "commit", other_before,
                                {"manifest": own_manifest, "source_canonical_json": own_raw},
                                **other_headers)
        assert committed_other.status_code == 201, committed_other.text
        assert len(second.get("/api/finance/v1/state").json()["entities"]) == 1
        assert first.get("/api/finance/v1/state").json()["entities"] == []
    closed_app = create_app(**options)
    closed = TestClient(closed_app, base_url=ORIGIN, raise_server_exceptions=False)
    closed.cookies.set(COOKIE, token, domain="127.0.0.1", path="/api/auth")
    assert "finance_owner_import_v1" not in closed.get("/api/auth/email/me").json()
    assert "finance_legacy_import_v1" not in closed.get("/api/auth/email/me").json()
    assert closed.get(path, headers=headers).status_code == 404
    for changes in ({"enable_import_candidate": True}, {"enable_account_v2_candidate": False},
                    {"enable_account_reset_candidate": False}, {"finance_sync_allowed_actor": None},
                    {"finance_sync_test_allow_all": True}):
        with pytest.raises(ValueError):
            create_app(**{**options, **changes}, enable_owner_import_candidate=True)
