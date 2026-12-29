"""Family financial permissions exercised as the actual runtime role."""
from uuid import uuid4
import os
import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from backend.finance_db.db import create_finance_engine, finance_transaction
from backend.finance_db.family_service import manage_family, issue_invitation, resolve_invitation
from backend.finance_db.ledger_service import VerifiedFinanceScope, provision_verified_profile
from backend.finance_db.snapshot import get_finance_snapshot

pytestmark = pytest.mark.skipif(os.environ.get("FH_FINANCE_CI_ALLOW_BOOTSTRAP") != "yes", reason="Disposable PostgreSQL only")


def test_family_read_write_matrix_and_archive():
    engine = create_finance_engine()
    owner, editor, viewer, outsider = (uuid4().hex for _ in range(4))
    try:
        profile = manage_family(engine, actor=owner, action="create", name="Synthetic shared")
        other = manage_family(engine, actor=owner, action="create", name="Other shared")
        personal = provision_verified_profile(engine, VerifiedFinanceScope(owner, uuid4())).profile_id
        for actor, role in ((editor, "editor"), (viewer, "viewer")):
            invite, secret = issue_invitation(engine, actor=owner, profile_id=profile, recipient=actor, role=role)
            assert resolve_invitation(engine, actor=actor, profile_id=profile, invitation_id=invite, action="accept", secret=secret) == "accepted"
        account = uuid4()
        insert = text("INSERT INTO finance.accounts(profile_id,id,name,kind,opening_minor) VALUES (:p,:a,'Synthetic','cash',100)")
        with finance_transaction(engine, verified_user_id=editor, profile_id=profile) as tx:
            tx.execute(insert, {"p": profile, "a": account})
        with finance_transaction(engine, verified_user_id=viewer, profile_id=profile) as tx:
            assert tx.execute(text("SELECT opening_minor FROM finance.accounts WHERE id=:a"), {"a": account}).scalar_one() == 100
            assert tx.execute(text("UPDATE finance.accounts SET name='forbidden' WHERE id=:a"), {"a": account}).rowcount == 0
        with pytest.raises(DBAPIError):
            with finance_transaction(engine, verified_user_id=viewer, profile_id=profile) as tx:
                tx.execute(insert, {"p": profile, "a": uuid4()})
        for actor, target in ((outsider, profile), (editor, other), (editor, personal)):
            with finance_transaction(engine, verified_user_id=actor, profile_id=target) as tx:
                assert tx.execute(text("SELECT count(*) FROM finance.finance_profiles")).scalar_one() == 0
                assert tx.execute(text("SELECT count(*) FROM finance.accounts")).scalar_one() == 0
        manage_family(engine, actor=owner, profile_id=profile, action="remove", target_user=editor)
        with pytest.raises(DBAPIError):
            with finance_transaction(engine, verified_user_id=editor, profile_id=profile) as tx:
                tx.execute(insert, {"p": profile, "a": uuid4()})
        manage_family(engine, actor=owner, profile_id=profile, action="archive")
        with pytest.raises(DBAPIError):
            with finance_transaction(engine, verified_user_id=owner, profile_id=profile) as tx:
                tx.execute(insert, {"p": profile, "a": uuid4()})
    finally:
        engine.dispose()


def test_receipt_actor_boundary():
    engine = create_finance_engine()
    owner, viewer = uuid4().hex, uuid4().hex
    try:
        profile = manage_family(engine, actor=owner, action="create", name="Synthetic shared")
        invite, secret = issue_invitation(engine, actor=owner, profile_id=profile, recipient=viewer, role="viewer")
        resolve_invitation(engine, actor=viewer, profile_id=profile, invitation_id=invite, action="accept", secret=secret)
        with finance_transaction(engine, verified_user_id=owner, profile_id=profile) as tx:
            tx.execute(text("INSERT INTO finance.command_receipts(profile_id,client_mutation_id,request_sha256,status_code,response_body) VALUES (:p,:m,:h,200,'{}'::jsonb)"), {"p": profile, "m": uuid4(), "h": os.urandom(32)})
        with finance_transaction(engine, verified_user_id=viewer, profile_id=profile) as tx:
            assert tx.execute(text("SELECT count(*) FROM finance.command_receipts")).scalar_one() == 0
    finally:
        engine.dispose()


def test_viewer_can_read_snapshot():
    engine = create_finance_engine()
    owner, viewer = uuid4().hex, uuid4().hex
    try:
        profile = manage_family(engine, actor=owner, action="create", name="Synthetic shared")
        invite, secret = issue_invitation(engine, actor=owner, profile_id=profile, recipient=viewer, role="viewer")
        resolve_invitation(engine, actor=viewer, profile_id=profile, invitation_id=invite, action="accept", secret=secret)
        assert get_finance_snapshot(engine, scope=VerifiedFinanceScope(viewer, profile)).status == 200
    finally:
        engine.dispose()


def test_concurrent_revoke_prevents_waiting_writer():
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    from time import monotonic, sleep

    engine = create_finance_engine()
    owner, editor = uuid4().hex, uuid4().hex
    try:
        profile = manage_family(engine, actor=owner, action="create", name="Synthetic shared")
        invite, secret = issue_invitation(engine, actor=owner, profile_id=profile, recipient=editor, role="editor")
        resolve_invitation(engine, actor=editor, profile_id=profile, invitation_id=invite, action="accept", secret=secret)
        started = Event()
        account = uuid4()
        backend = []

        def write():
            with finance_transaction(engine, verified_user_id=editor, profile_id=profile) as tx:
                backend.append(tx.execute(text("SELECT pg_backend_pid()")).scalar_one())
                started.set()
                tx.execute(text("INSERT INTO finance.accounts(profile_id,id,name,kind,opening_minor) VALUES (:p,:a,'Synthetic','cash',100)"), {"p": profile, "a": account})

        with ThreadPoolExecutor(max_workers=1) as pool:
            with finance_transaction(engine, verified_user_id=owner, profile_id=profile) as tx:
                tx.execute(text("SELECT finance.family_manage('remove',:editor,NULL,NULL)"), {"editor": editor})
                future = pool.submit(write)
                assert started.wait(timeout=2)
                deadline = monotonic() + 1
                while monotonic() < deadline:
                    if tx.execute(text("SELECT cardinality(pg_blocking_pids(:pid)) > 0"), {"pid":backend[0]}).scalar_one():
                        break
                    sleep(0.01)
                else:
                    pytest.fail("Expected the writer to wait on the revocation transaction")
            with pytest.raises(DBAPIError):
                future.result(timeout=3)
        with finance_transaction(engine, verified_user_id=owner, profile_id=profile) as tx:
            assert tx.execute(text("SELECT count(*) FROM finance.accounts WHERE id=:a"), {"a": account}).scalar_one() == 0
    finally:
        engine.dispose()


def test_family_scope_http_viewer_and_forged_selector():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from backend.finance_db.finance_router import mount_finance_routes
    engine = create_finance_engine()
    owner, viewer, outsider = (uuid4().hex for _ in range(3))
    origin = "http://testserver"
    app = FastAPI()
    mount_finance_routes(app, engine=engine, namespace=uuid4(), public_origin=origin,
                         auth_resolver=lambda cookie: {"id": cookie} if cookie in (owner, viewer, outsider) else None,
                         secure_cookie=False, rate_limiter=lambda request, action: None,
                         enable_family_candidate=True)
    try:
        profile = manage_family(engine, actor=owner, action="create", name="Synthetic shared")
        invite, secret = issue_invitation(engine, actor=owner, profile_id=profile, recipient=viewer, role="viewer")
        resolve_invitation(engine, actor=viewer, profile_id=profile, invitation_id=invite, action="accept", secret=secret)
        with TestClient(app) as client:
            client.cookies.set("fh_finance_session", viewer)
            path = "/api/finance/v1/state"
            headers = {"x-fh-family-profile": str(profile), "x-fh-expected-profile": str(profile), "x-fh-expected-actor": viewer}
            response = client.get(path, headers=headers)
            assert response.status_code == 200
            assert response.json()["profile_id"] == str(profile)
            assert client.get(path, headers={**headers, "x-fh-expected-profile": str(uuid4())}).status_code == 403
            # #354: a valid cursor cannot confer access after revocation.
            account = uuid4()
            with finance_transaction(engine, verified_user_id=owner, profile_id=profile) as tx:
                tx.execute(text("""
                    INSERT INTO finance.accounts(profile_id,id,name,kind,opening_minor)
                    VALUES (:p,:a,'Synthetic','cash',100)
                """), {"p": profile, "a": account})
            first = client.get(path, headers=headers, params={"limit_entities": 1})
            assert first.status_code == 206
            cursor = first.json()["next_cursor"]
            assert cursor == f"{profile}:{first.json()['revision']}:account:{account}"
            page = {"limit_entities": 1, "cursor": cursor}
            last = client.get(path, headers=headers, params=page)
            assert last.status_code == 200 and last.json()["entities"] == []
            assert last.headers["etag"] == first.headers["etag"]
            client.cookies.set("fh_finance_session", outsider)
            assert client.get(path, headers=headers).status_code == 403
            assert client.get(path, headers={**headers, "x-fh-expected-actor": outsider}, params=page).status_code == 403
            client.cookies.set("fh_finance_session", viewer)
            manage_family(engine, actor=owner, profile_id=profile, action="remove", target_user=viewer)
            assert client.get(path, headers=headers).status_code == 403
            assert client.get(path, headers=headers, params=page).status_code == 403
    finally:
        engine.dispose()


def test_family_import_staging_is_actor_bound_and_cannot_cross_profiles():
    from backend.finance_db.import_manifest_candidate import stage_import_manifest_candidate
    from backend.finance_db.import_commit_candidate import commit_verified_legacy_import_candidate
    from backend.finance_db.tests.test_import_commit_candidate import original, canonical, manifest_for
    from backend.finance_db.ledger_service import FinanceCommandError
    engine = create_finance_engine()
    owner, editor = uuid4().hex, uuid4().hex
    try:
        profile = manage_family(engine, actor=owner, action="create", name="Synthetic shared")
        other = manage_family(engine, actor=owner, action="create", name="Other shared")
        invite, secret = issue_invitation(engine, actor=owner, profile_id=profile, recipient=editor, role="editor")
        resolve_invitation(engine, actor=editor, profile_id=profile, invitation_id=invite, action="accept", secret=secret)
        scope = VerifiedFinanceScope(editor, profile)
        source = original()
        raw = canonical(source)
        manifest = manifest_for(scope, source, raw, source_scope="guest:local-guest-v1", explicit_guest_transfer=True)
        stage_import_manifest_candidate(engine, scope=scope, manifest=manifest)
        with pytest.raises(FinanceCommandError):
            commit_verified_legacy_import_candidate(engine, scope=VerifiedFinanceScope(owner, profile), manifest=manifest, source_canonical_json=raw)
        with pytest.raises(FinanceCommandError):
            commit_verified_legacy_import_candidate(engine, scope=VerifiedFinanceScope(editor, other), manifest=manifest, source_canonical_json=raw)
        result = commit_verified_legacy_import_candidate(engine, scope=scope, manifest=manifest, source_canonical_json=raw)
        assert result["status"] == "COMMITTED"
        assert get_finance_snapshot(engine, scope=VerifiedFinanceScope(owner, other)).body["revision"] == 0
    finally:
        engine.dispose()


def test_family_commands_independent_etags_and_actor_bound_replay():
    from backend.finance_db.ledger_service import FinanceCommandError
    from backend.finance_db.tests.test_ledger_service import make_command, call
    engine = create_finance_engine()
    owner, editor, viewer = (uuid4().hex for _ in range(3))
    try:
        profile = manage_family(engine, actor=owner, action="create", name="Synthetic shared")
        other = manage_family(engine, actor=owner, action="create", name="Other shared")
        for actor, role in ((editor, "editor"), (viewer, "viewer")):
            invite, secret = issue_invitation(engine, actor=owner, profile_id=profile, recipient=actor, role=role)
            resolve_invitation(engine, actor=actor, profile_id=profile, invitation_id=invite, action="accept", secret=secret)
        scope = VerifiedFinanceScope(editor, profile)
        snapshot = get_finance_snapshot(engine, scope=scope)
        cmd = make_command(0, "account.create", {"id":str(uuid4()), "name":"Synthetic", "kind":"cash", "currency":"RUB", "opening_minor":100})
        created = call(engine, scope, cmd, snapshot.etag)
        assert created.status == 201
        assert call(engine, scope, cmd, snapshot.etag).body["replayed"] is True
        with pytest.raises(FinanceCommandError):
            call(engine, VerifiedFinanceScope(owner, profile), cmd, snapshot.etag)
        with pytest.raises(FinanceCommandError):
            call(engine, VerifiedFinanceScope(viewer, profile), cmd, snapshot.etag)
        with pytest.raises(FinanceCommandError):
            call(engine, VerifiedFinanceScope(owner, other), cmd, snapshot.etag)
        assert get_finance_snapshot(engine, scope=VerifiedFinanceScope(owner, other)).body["revision"] == 0
        assert get_finance_snapshot(engine, scope=VerifiedFinanceScope(viewer, profile)).body["revision"] == 1
        manage_family(engine, actor=owner, profile_id=profile, action="remove", target_user=editor)
        with pytest.raises(FinanceCommandError):
            call(engine, scope, cmd, snapshot.etag)
    finally:
        engine.dispose()


def test_direct_family_reset_is_denied_even_for_owner():
    engine = create_finance_engine()
    owner = uuid4().hex
    try:
        profile = manage_family(engine, actor=owner, action="create", name="Synthetic shared")
        with finance_transaction(engine, verified_user_id=owner, profile_id=profile) as tx:
            tx.execute(text("INSERT INTO finance.accounts(profile_id,id,name,kind,opening_minor) VALUES (:p,:a,'Synthetic','cash',100)"), {"p":profile,"a":uuid4()})
            value = tx.execute(text("SELECT finance.replace_financial_profile(:p,0,:request,:replacement)"),
                               {"p":profile,"request":uuid4(),"replacement":uuid4()}).scalar_one()
            assert value is None
        with finance_transaction(engine, verified_user_id=owner, profile_id=profile) as tx:
            assert tx.execute(text("SELECT count(*) FROM finance.accounts")).scalar_one() == 1
            assert tx.execute(text("SELECT finance.family_role()")).scalar_one() == "owner"
    finally:
        engine.dispose()
