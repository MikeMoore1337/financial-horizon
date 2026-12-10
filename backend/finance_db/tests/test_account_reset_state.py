"""Read-only account reset generation contract on isolated PostgreSQL."""
from __future__ import annotations

import os
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from backend.finance_db.account_reset import resolve_reset_state
from backend.finance_db.db import create_finance_engine, finance_transaction
from backend.finance_db.ledger_service import derive_verified_scope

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
