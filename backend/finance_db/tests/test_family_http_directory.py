"""Family directory and invitation API with real AuthStore and PostgreSQL."""
from uuid import uuid4
import os
import pytest
from fastapi.testclient import TestClient
from backend.fh_email_auth.app import create_app
from backend.fh_email_auth.config import Settings
from backend.fh_email_auth.store import AuthStore
from backend.finance_db.db import create_finance_engine
from backend.finance_db.tests.test_finance_router import SyntheticMailer, authenticate, bootstrap, ORIGIN

pytestmark = pytest.mark.skipif(os.environ.get("FH_FINANCE_CI_ALLOW_BOOTSTRAP") != "yes", reason="Disposable PostgreSQL only")


def test_verified_email_inbox_and_family_directory(tmp_path):
    config = Settings(True, ORIGIN, tmp_path / "auth.sqlite", "h" * 48,
        "synthetic-turnstile-secret", "synthetic-site", "smtp.test.invalid", 465,
        "synthetic-user", "synthetic-password", "noreply@test.invalid", True)
    store = AuthStore(config.database_path)
    mail = SyntheticMailer()
    engine = create_finance_engine()
    app = create_app(config=config, store=store, mailer=mail,
        captcha=lambda secret, token, origin, action: token == "valid-" + action,
        finance_engine=engine, finance_profile_namespace=uuid4(),
        enable_account_v2_candidate=True, enable_family_candidate=True,
        finance_sync_test_allow_all=True)
    headers = {"Origin": ORIGIN}
    prefix = "/api/finance/v2"
    try:
        with TestClient(app) as owner, TestClient(app) as viewer, TestClient(app) as outsider:
            authenticate(owner, mail, "owner@example.invalid")
            viewer_id = authenticate(viewer, mail, "viewer@example.invalid")
            authenticate(outsider, mail, "outsider@example.invalid")
            for client in (owner, viewer, outsider):
                assert bootstrap(client).status_code == 200
            created = owner.post(prefix + "/families", headers=headers, json={"name": "Synthetic shared"})
            assert created.status_code == 201
            profile = created.json()["profile_id"]
            invitations = prefix + "/families/" + profile + "/invitations"
            # A stale authenticated tab must not administer the newly signed-in account.
            assert owner.get(prefix + "/spaces", headers={"X-FH-Expected-Actor": viewer_id}).status_code == 403
            assert owner.post(prefix + "/families/" + profile + "/actions",
                              headers={**headers, "X-FH-Expected-Actor": viewer_id},
                              json={"action": "archive"}).status_code == 403

            known = owner.post(invitations, headers=headers, json={"kind":"email", "recipient":"viewer@example.invalid", "role":"viewer"})
            unknown = owner.post(invitations, headers=headers, json={"kind":"email", "recipient":"absent@example.invalid", "role":"viewer"})
            assert known.status_code == unknown.status_code == 202
            assert known.json()["accepted"] == unknown.json()["accepted"] is True
            assert set(known.json()) == set(unknown.json()) == {"accepted", "request_id"}
            assert known.json()["request_id"] != unknown.json()["request_id"]
            outbox = owner.get(invitations).json()["invitations"]
            assert len(outbox) == 2
            assert all(item["status"] == "pending" and "recipient_user_id" not in item and "secret_digest" not in item for item in outbox)
            assert outsider.get(prefix + "/family-invitations").json() == {"invitations": []}
            assert outsider.get(invitations).json() == {"invitations": []}
            inbox = viewer.get(prefix + "/family-invitations").json()["invitations"]
            assert len(inbox) == 1 and "secret_digest" not in inbox[0]
            assert inbox[0]["family_name"] == "Synthetic shared"
            action = invitations + "/" + inbox[0]["id"] + "/actions"
            assert outsider.post(action, headers=headers, json={"action":"accept"}).status_code == 403
            assert viewer.post(action, headers=headers, json={"action":"accept"}).json() == {"status":"accepted"}
            assert viewer.post(action, headers=headers, json={"action":"accept"}).status_code == 403
            spaces = viewer.get(prefix + "/spaces").json()["spaces"]
            assert any(item["profile_id"] == profile and item["role"] == "viewer" for item in spaces)
            assert not any(item["profile_id"] == profile for item in outsider.get(prefix + "/spaces").json()["spaces"])
            assert viewer.get("/api/finance/v1/state", headers={"x-fh-family-profile":profile,"x-fh-expected-profile":profile,"x-fh-expected-actor":viewer_id}).status_code == 200
            missing_request = next(item["id"] for item in outbox if item["id"] != inbox[0]["id"])
            assert owner.post(invitations + "/" + missing_request + "/actions", headers=headers,
                              json={"action":"cancel"}).json() == {"status":"cancelled"}
            code = outsider.post(prefix + "/family-recipient-code", headers=headers).json()["code"]
            for _ in range(2):
                assert owner.post(invitations, headers=headers,
                    json={"kind":"code", "recipient":code, "role":"editor"}).status_code == 202
            incoming = outsider.get(prefix + "/family-invitations").json()["invitations"]
            assert len(incoming) == 1
            assert outsider.post(invitations + "/" + incoming[0]["id"] + "/actions", headers=headers,
                json={"action":"accept"}).json() == {"status":"accepted"}
    finally:
        engine.dispose()


def test_oauth_only_recipient_code_is_opaque_and_single_use(tmp_path):
    store = AuthStore(tmp_path / "auth.sqlite")
    actor = uuid4().hex
    with store._db() as db:
        db.execute("INSERT INTO users(id,email,created_at) VALUES(?,?,0)", (actor,"provider@example.invalid"))
        db.execute("INSERT INTO oauth_identities(provider,subject,user_id,created_at) VALUES('synthetic','subject',?,0)", (actor,))
    assert store.verified_family_recipient("provider@example.invalid") is None
    code = store.issue_family_recipient_code(actor)
    assert actor not in code
    with store._db() as db:
        assert db.execute("SELECT digest FROM family_recipient_codes WHERE user_id=?",(actor,)).fetchone()[0] != code
    assert store.consume_family_recipient_code(code) == actor
    assert store.consume_family_recipient_code(code) is None


def test_family_api_uses_existing_rate_limiter():
    from fastapi import FastAPI, HTTPException
    from backend.finance_db.finance_router import mount_finance_routes
    engine = create_finance_engine()
    actor = uuid4().hex
    app = FastAPI()
    def deny(request, action):
        assert action in ("finance-read", "finance-write", "family-code", "family-invite")
        raise HTTPException(status_code=429, detail="synthetic rate limit")
    mount_finance_routes(app, engine=engine, namespace=uuid4(), public_origin=ORIGIN,
                         auth_resolver=lambda cookie: {"id":actor}, secure_cookie=False,
                         rate_limiter=deny, enable_family_candidate=True)
    try:
        with TestClient(app) as client:
            assert client.get("/api/finance/v2/spaces").status_code == 429
            assert client.post("/api/finance/v2/family-recipient-code", headers={"Origin":ORIGIN}).status_code == 429
            assert client.post("/api/finance/v2/families", headers={"Origin":ORIGIN},json={"name":"Synthetic"}).status_code == 429
    finally:
        engine.dispose()
