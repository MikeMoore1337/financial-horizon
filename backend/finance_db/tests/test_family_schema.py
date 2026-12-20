"""Synthetic PostgreSQL checks for family-schema invariants; no runtime access yet."""
from uuid import uuid4
import os

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError, IntegrityError

pytestmark = pytest.mark.skipif(
    os.environ.get("FH_FINANCE_CI_ALLOW_BOOTSTRAP") != "yes",
    reason="Disposable PostgreSQL only",
)


@pytest.fixture
def engines():
    migration_url = make_url(os.environ["FH_FINANCE_MIGRATION_URL"])
    runtime_url = make_url(os.environ["FH_FINANCE_DATABASE_URL"])
    # Never permit privileged synthetic setup against a remote or production DB.
    if (migration_url.host not in ("127.0.0.1", "localhost")
            or migration_url.database != "fh_finance_ci"
            or runtime_url.host not in ("127.0.0.1", "localhost")
            or runtime_url.database != "fh_finance_ci"):
        pytest.fail("family schema tests require the isolated CI database")
    admin = create_engine(migration_url.set(username="postgres", password="ci_admin_password_only"))
    runtime = create_engine(runtime_url)
    try:
        yield admin, runtime
    finally:
        runtime.dispose()
        admin.dispose()


def set_scope(connection, profile):
    connection.execute(text("SELECT set_config('fh.profile_id', :profile, true)"), {"profile": str(profile)})


def make_family(admin):
    profile, owner, editor = uuid4(), uuid4().hex, uuid4().hex
    with admin.begin() as conn:
        set_scope(conn, profile)
        conn.execute(text("""
            INSERT INTO finance.finance_profiles(id,owner_user_id,profile_type,family_name)
            VALUES (:profile,:owner,'family','Synthetic family')
        """), {"profile": profile, "owner": owner})
        conn.execute(text("""
            INSERT INTO finance.family_memberships(profile_id,user_id,role)
            VALUES (:profile,:owner,'owner'),(:profile,:editor,'editor')
        """), {"profile": profile, "owner": owner, "editor": editor})
    return profile, owner, editor


def test_active_family_owner_cannot_be_removed_and_transfer_is_atomic(engines):
    admin, _ = engines
    profile, owner, editor = make_family(admin)
    with pytest.raises(DBAPIError):
        with admin.begin() as conn:
            set_scope(conn, profile)
            conn.execute(text("DELETE FROM finance.family_memberships WHERE profile_id=:p AND user_id=:u"),
                         {"p": profile, "u": owner})
    with pytest.raises(DBAPIError):
        with admin.begin() as conn:
            set_scope(conn, profile)
            conn.execute(text("UPDATE finance.finance_profiles SET owner_user_id=:u WHERE id=:p"),
                         {"p": profile, "u": editor})
    with admin.begin() as conn:
        set_scope(conn, profile)
        conn.execute(text("UPDATE finance.family_memberships SET role='viewer' WHERE profile_id=:p AND user_id=:u"),
                     {"p": profile, "u": owner})
        conn.execute(text("UPDATE finance.family_memberships SET role='owner' WHERE profile_id=:p AND user_id=:u"),
                     {"p": profile, "u": editor})
        conn.execute(text("UPDATE finance.finance_profiles SET owner_user_id=:u WHERE id=:p"),
                     {"p": profile, "u": editor})
    with admin.connect() as conn:
        assert conn.execute(text("SELECT owner_user_id FROM finance.finance_profiles WHERE id=:p"),
                            {"p": profile}).scalar_one() == editor
        assert conn.execute(text("SELECT count(*) FROM finance.family_memberships WHERE profile_id=:p AND role='owner'"),
                            {"p": profile}).scalar_one() == 1


def test_personal_profile_cannot_have_family_memberships(engines):
    admin, _ = engines
    profile, owner = uuid4(), uuid4().hex
    with admin.begin() as conn:
        set_scope(conn, profile)
        conn.execute(text("INSERT INTO finance.finance_profiles(id,owner_user_id) VALUES (:p,:u)"),
                     {"p": profile, "u": owner})
    with pytest.raises(DBAPIError):
        with admin.begin() as conn:
            set_scope(conn, profile)
            conn.execute(text("INSERT INTO finance.family_memberships(profile_id,user_id,role) VALUES (:p,:u,'viewer')"),
                         {"p": profile, "u": uuid4().hex})


def test_runtime_has_no_family_table_access_and_audit_is_append_only(engines):
    admin, runtime = engines
    profile, owner, _ = make_family(admin)
    with runtime.connect() as conn:
        for table in ("family_memberships", "family_invitations", "family_admin_events"):
            for privilege in ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"):
                assert not conn.execute(text("SELECT has_table_privilege(current_user,:table,:privilege)"),
                                        {"table": "finance." + table, "privilege": privilege}).scalar_one()
    event = uuid4()
    with admin.begin() as conn:
        conn.execute(text("""
            INSERT INTO finance.family_admin_events(id,profile_id,actor_user_id,event_type)
            VALUES (:id,:p,:actor,'family_created')
        """), {"id": event, "p": profile, "actor": owner})
    with pytest.raises(DBAPIError):
        with admin.begin() as conn:
            conn.execute(text("DELETE FROM finance.family_admin_events WHERE id=:id"), {"id": event})


def test_invitation_digest_expiry_and_duplicate_pending_constraints(engines):
    admin, _ = engines
    profile, owner, _ = make_family(admin)
    recipient = uuid4().hex
    with admin.begin() as conn:
        conn.execute(text("""
            INSERT INTO finance.family_invitations(id,profile_id,recipient_user_id,invited_by_user_id,role,secret_digest)
            VALUES (:id,:p,:recipient,:actor,'viewer',:digest)
        """), {"id": uuid4(), "p": profile, "recipient": recipient, "actor": owner, "digest": os.urandom(32)})
    with pytest.raises(IntegrityError):
        with admin.begin() as conn:
            conn.execute(text("""
                INSERT INTO finance.family_invitations(id,profile_id,recipient_user_id,invited_by_user_id,role,secret_digest)
                VALUES (:id,:p,:recipient,:actor,'viewer',:digest)
            """), {"id": uuid4(), "p": profile, "recipient": recipient, "actor": owner, "digest": os.urandom(32)})
    with pytest.raises(IntegrityError):
        with admin.begin() as conn:
            conn.execute(text("""
                INSERT INTO finance.family_invitations
                  (id,profile_id,recipient_user_id,invited_by_user_id,role,secret_digest,expires_at)
                VALUES (:id,:p,:recipient,:actor,'editor',:digest,now()+interval '1 hour')
            """), {"id": uuid4(), "p": profile, "recipient": uuid4().hex,
                     "actor": owner, "digest": os.urandom(32)})


def test_family_creation_requires_matching_owner_and_owner_can_have_multiple_families(engines):
    admin, _ = engines
    owner = uuid4().hex
    missing_owner = uuid4()
    with pytest.raises(DBAPIError):
        with admin.begin() as conn:
            set_scope(conn, missing_owner)
            conn.execute(text("""
                INSERT INTO finance.finance_profiles(id,owner_user_id,profile_type,family_name)
                VALUES (:p,:u,'family','Missing owner')
            """), {"p": missing_owner, "u": owner})
    for _ in range(2):
        profile = uuid4()
        with admin.begin() as conn:
            set_scope(conn, profile)
            conn.execute(text("""
                INSERT INTO finance.finance_profiles(id,owner_user_id,profile_type,family_name)
                VALUES (:p,:u,'family','Synthetic family')
            """), {"p": profile, "u": owner})
            conn.execute(text("""
                INSERT INTO finance.family_memberships(profile_id,user_id,role)
                VALUES (:p,:u,'owner')
            """), {"p": profile, "u": owner})
    with admin.connect() as conn:
        assert conn.execute(text("""
            SELECT count(*) FROM finance.finance_profiles
            WHERE owner_user_id=:u AND profile_type='family'
        """), {"u": owner}).scalar_one() == 2


def test_family_invitations_and_audit_cannot_target_personal_profiles(engines):
    admin, _ = engines
    profile, owner = uuid4(), uuid4().hex
    with admin.begin() as conn:
        set_scope(conn, profile)
        conn.execute(text("INSERT INTO finance.finance_profiles(id,owner_user_id) VALUES (:p,:u)"),
                     {"p": profile, "u": owner})
    with pytest.raises(IntegrityError):
        with admin.begin() as conn:
            conn.execute(text("""
                INSERT INTO finance.family_invitations
                  (id,profile_id,recipient_user_id,invited_by_user_id,role,secret_digest)
                VALUES (:id,:p,:recipient,:actor,'viewer',:digest)
            """), {"id": uuid4(), "p": profile, "recipient": uuid4().hex,
                     "actor": owner, "digest": os.urandom(32)})
    with pytest.raises(IntegrityError):
        with admin.begin() as conn:
            conn.execute(text("""
                INSERT INTO finance.family_admin_events(id,profile_id,actor_user_id,event_type)
                VALUES (:id,:p,:actor,'family_created')
            """), {"id": uuid4(), "p": profile, "actor": owner})


def test_invitation_transitions_are_one_time_and_expiration_is_enforced(engines):
    admin, _ = engines
    profile, owner, _ = make_family(admin)
    invitation, expired = uuid4(), uuid4()
    with admin.begin() as conn:
        conn.execute(text("""
            INSERT INTO finance.family_invitations
              (id,profile_id,recipient_user_id,invited_by_user_id,role,secret_digest)
            VALUES (:id,:p,:recipient,:actor,'viewer',:digest)
        """), {"id": invitation, "p": profile, "recipient": uuid4().hex,
                 "actor": owner, "digest": os.urandom(32)})
        conn.execute(text("""
            INSERT INTO finance.family_invitations
              (id,profile_id,recipient_user_id,invited_by_user_id,role,secret_digest,created_at,expires_at)
            VALUES (:id,:p,:recipient,:actor,'viewer',:digest,now()-interval '8 days',now()-interval '1 day')
        """), {"id": expired, "p": profile, "recipient": uuid4().hex,
                 "actor": owner, "digest": os.urandom(32)})
    with pytest.raises(DBAPIError):
        with admin.begin() as conn:
            conn.execute(text("UPDATE finance.family_invitations SET role='editor',status='accepted' WHERE id=:id"),
                         {"id": invitation})
    with pytest.raises(DBAPIError):
        with admin.begin() as conn:
            conn.execute(text("UPDATE finance.family_invitations SET status='accepted' WHERE id=:id"),
                         {"id": expired})
    with pytest.raises(DBAPIError):
        with admin.begin() as conn:
            conn.execute(text("UPDATE finance.family_invitations SET status='expired' WHERE id=:id"),
                         {"id": invitation})
    with admin.begin() as conn:
        row = conn.execute(text("""
            UPDATE finance.family_invitations SET status='accepted' WHERE id=:id
            RETURNING status,resolved_at
        """), {"id": invitation}).one()
        assert row.status == "accepted" and row.resolved_at is not None
        conn.execute(text("UPDATE finance.family_invitations SET status='expired' WHERE id=:id"), {"id": expired})
    with pytest.raises(DBAPIError):
        with admin.begin() as conn:
            conn.execute(text("UPDATE finance.family_invitations SET status='pending',resolved_at=NULL WHERE id=:id"),
                         {"id": invitation})
    with pytest.raises(DBAPIError):
        with admin.begin() as conn:
            conn.execute(text("TRUNCATE finance.family_admin_events"))
