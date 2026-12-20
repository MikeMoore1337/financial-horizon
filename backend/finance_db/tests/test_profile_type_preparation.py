"""PostgreSQL regression tests for personal-profile migration preparation."""
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError, IntegrityError

from backend.finance_db.db import create_finance_engine, finance_transaction


def test_personal_profile_uniqueness_and_runtime_family_creation_denied():
    engine = create_finance_engine()
    actor, first, second = uuid4().hex, uuid4(), uuid4()
    try:
        with finance_transaction(engine, verified_user_id=actor, profile_id=first) as session:
            profile_type = session.execute(text("""
                INSERT INTO finance.finance_profiles (id, owner_user_id)
                VALUES (:profile, :actor) RETURNING profile_type
            """), {"profile": first, "actor": actor}).scalar_one()
            assert profile_type == "personal"
        with pytest.raises(IntegrityError):
            with finance_transaction(engine, verified_user_id=actor, profile_id=second) as session:
                session.execute(text("""
                    INSERT INTO finance.finance_profiles (id, owner_user_id)
                    VALUES (:profile, :actor)
                """), {"profile": second, "actor": actor})
        with pytest.raises(DBAPIError):
            with finance_transaction(engine, verified_user_id=actor, profile_id=second) as session:
                session.execute(text("""
                    INSERT INTO finance.finance_profiles (id, owner_user_id, profile_type)
                    VALUES (:profile, :actor, 'family')
                """), {"profile": second, "actor": actor})
    finally:
        engine.dispose()
