"""Read-only account reset generation contract on isolated PostgreSQL."""
from __future__ import annotations

import os
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.exc import DBAPIError

from backend.finance_db.account_reset import resolve_reset_state
from backend.finance_db.db import create_finance_engine, finance_transaction
from backend.finance_db.ledger_service import (
    FinanceCommandError, VerifiedFinanceScope, derive_verified_scope, provision_verified_profile,
)
from backend.finance_db.snapshot import get_finance_snapshot

pytestmark = pytest.mark.skipif(
    os.environ.get("FH_FINANCE_CI_ALLOW_BOOTSTRAP") != "yes",
    reason="Disposable PostgreSQL only",
)


def test_initial_generation_preserves_scope_and_registry_is_read_only():
    engine = create_finance_engine()
    actor, other, namespace = uuid4().hex, uuid4().hex, uuid4()
    expected = derive_verified_scope(actor, namespace)
    try:
        state = resolve_reset_state(engine, verified_user_id=actor, server_namespace=namespace)
        assert state.scope == expected
        assert state.public() == {
            "profile_id": str(expected.profile_id),
            "reset_generation": 0,
            "last_reset_request_id": None,
        }
        other_state = resolve_reset_state(engine, verified_user_id=other, server_namespace=namespace)
        assert other_state.scope.profile_id != expected.profile_id
        with finance_transaction(engine, verified_user_id=actor, profile_id=expected.profile_id) as tx:
            assert tx.execute(text("SELECT count(*) FROM finance.profile_reset_state")).scalar_one() == 0
            for privilege in ("INSERT", "UPDATE", "DELETE", "TRUNCATE"):
                assert not tx.execute(text(
                    "SELECT has_table_privilege(current_user,'finance.profile_reset_state',:privilege)"
                ), {"privilege": privilege}).scalar_one()
        with engine.connect() as conn:
            assert conn.execute(text("SELECT count(*) FROM finance.profile_reset_state")).scalar_one() == 0
        with pytest.raises(DBAPIError):
            with finance_transaction(engine, verified_user_id=actor, profile_id=expected.profile_id) as tx:
                tx.execute(text("UPDATE finance.profile_reset_state SET generation=2"))
    finally:
        engine.dispose()


def test_replacement_generation_is_owner_scoped_and_old_profile_is_unavailable():
    """Seed replacement metadata only in the disposable migration-owned CI DB."""
    engine = create_finance_engine()
    migrator = create_engine(os.environ["FH_FINANCE_MIGRATION_URL"])
    actor, other, namespace = uuid4().hex, uuid4().hex, uuid4()
    previous = derive_verified_scope(actor, namespace)
    replacement = VerifiedFinanceScope(actor, uuid4())
    request_id = uuid4()
    try:
        # A fresh profile with an explicit replacement mapping models the
        # post-reset state without deleting any existing financial history.
        provision_verified_profile(engine, replacement)
        with finance_transaction(migrator, verified_user_id=actor, profile_id=replacement.profile_id) as tx:
            tx.execute(text("""
                INSERT INTO finance.profile_reset_state
                    (owner_user_id,current_profile_id,previous_profile_id,request_id,previous_revision,generation)
                VALUES (:actor,:current,:previous,:request,5,1)
            """), {"actor": actor, "current": replacement.profile_id,
                   "previous": previous.profile_id, "request": request_id})
        resolved = resolve_reset_state(engine, verified_user_id=actor, server_namespace=namespace)
        assert resolved.scope == replacement
        assert resolved.generation == 1
        assert resolved.request_id == request_id
        assert get_finance_snapshot(engine, scope=resolved.scope).body["entities"] == []
        with pytest.raises(FinanceCommandError) as error:
            get_finance_snapshot(engine, scope=previous)
        assert error.value.status == 403
        with finance_transaction(engine, verified_user_id=other, profile_id=replacement.profile_id) as tx:
            assert tx.execute(text("SELECT count(*) FROM finance.profile_reset_state")).scalar_one() == 0
        assert resolve_reset_state(engine, verified_user_id=other, server_namespace=namespace).generation == 0
    finally:
        migrator.dispose()
        engine.dispose()
