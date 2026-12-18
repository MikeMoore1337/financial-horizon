"""Restricted-runtime family administration regression."""
from uuid import uuid4
import os
import pytest
from backend.finance_db.db import create_finance_engine
from backend.finance_db.family_service import manage_family, family_metadata
from backend.finance_db.ledger_service import FinanceCommandError

pytestmark = pytest.mark.skipif(os.environ.get("FH_FINANCE_CI_ALLOW_BOOTSTRAP") != "yes", reason="Disposable PostgreSQL only")


def test_family_creation_metadata_and_archive():
    engine = create_finance_engine()
    owner, outsider = uuid4().hex, uuid4().hex
    try:
        profile = manage_family(engine, actor=owner, action="create", name="Synthetic family")
        assert family_metadata(engine, actor=owner, profile_id=profile)["role"] == "owner"
        with pytest.raises(FinanceCommandError) as denied:
            family_metadata(engine, actor=outsider, profile_id=profile)
        assert denied.value.status == 403
        with pytest.raises(FinanceCommandError):
            manage_family(engine, actor=outsider, profile_id=profile, action="archive")
        with pytest.raises(FinanceCommandError):
            manage_family(engine, actor=owner, profile_id=profile, action="leave")
        manage_family(engine, actor=owner, profile_id=profile, action="archive")
        assert family_metadata(engine, actor=owner, profile_id=profile)["archived_at"] is not None
        manage_family(engine, actor=owner, profile_id=profile, action="leave")
        with pytest.raises(FinanceCommandError):
            family_metadata(engine, actor=owner, profile_id=profile)
    finally:
        engine.dispose()


def test_family_http_auth_origin_and_selector():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from backend.finance_db.finance_router import mount_finance_routes

    engine = create_finance_engine()
    owner, outsider = uuid4().hex, uuid4().hex
    origin = "http://testserver"
    app = FastAPI()
    mount_finance_routes(app, engine=engine, namespace=uuid4(), public_origin=origin,
                         auth_resolver=lambda cookie: {"id": cookie} if cookie in (owner, outsider) else None,
                         secure_cookie=False, rate_limiter=lambda request, action: None,
                         enable_family_candidate=True)
    try:
        with TestClient(app) as client:
            path = "/api/finance/v2/families"
            assert client.post(path, headers={"Origin": origin}, json={"name": "Synthetic"}).status_code == 401
            client.cookies.set("fh_finance_session", owner)
            assert client.post(path, json={"name": "Synthetic"}).status_code == 403
            response = client.post(path, headers={"Origin": origin}, json={"name": "Synthetic"})
            assert response.status_code == 201
            detail = path + "/" + response.json()["profile_id"]
            assert client.get(detail).json()["role"] == "owner"
            client.cookies.set("fh_finance_session", outsider)
            assert client.get(detail).status_code == 403
            assert client.post(detail + "/actions", headers={"Origin": origin}, json={"action": "archive"}).status_code == 403
    finally:
        engine.dispose()


def test_invite_decline_cancel_accept_replay_and_transfer():
    from backend.finance_db.family_service import issue_invitation, resolve_invitation
    engine = create_finance_engine()
    owner, recipient, outsider = uuid4().hex, uuid4().hex, uuid4().hex
    try:
        profile = manage_family(engine, actor=owner, action="create", name="Synthetic")
        invite, secret = issue_invitation(engine, actor=owner, profile_id=profile, recipient=recipient, role="editor")
        with pytest.raises(FinanceCommandError):
            resolve_invitation(engine, actor=outsider, profile_id=profile, invitation_id=invite, action="accept", secret=secret)
        with pytest.raises(FinanceCommandError):
            resolve_invitation(engine, actor=recipient, profile_id=profile, invitation_id=invite, action="accept", secret="wrong")
        assert resolve_invitation(engine, actor=recipient, profile_id=profile, invitation_id=invite, action="decline") == "declined"
        invite, secret = issue_invitation(engine, actor=owner, profile_id=profile, recipient=recipient, role="editor")
        assert resolve_invitation(engine, actor=owner, profile_id=profile, invitation_id=invite, action="cancel") == "cancelled"
        invite, secret = issue_invitation(engine, actor=owner, profile_id=profile, recipient=recipient, role="editor")
        assert resolve_invitation(engine, actor=recipient, profile_id=profile, invitation_id=invite, action="accept", secret=secret) == "accepted"
        with pytest.raises(FinanceCommandError):
            resolve_invitation(engine, actor=recipient, profile_id=profile, invitation_id=invite, action="accept", secret=secret)
        assert family_metadata(engine, actor=recipient, profile_id=profile)["role"] == "editor"
        with pytest.raises(FinanceCommandError):
            manage_family(engine, actor=recipient, profile_id=profile, action="archive")
        manage_family(engine, actor=owner, profile_id=profile, action="transfer", target_user=recipient)
        assert family_metadata(engine, actor=recipient, profile_id=profile)["role"] == "owner"
    finally:
        engine.dispose()
