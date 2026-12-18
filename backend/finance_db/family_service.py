"""Transaction-scoped family administration."""
from uuid import UUID, uuid4
from sqlalchemy import text
from sqlalchemy.engine import Engine
from sqlalchemy.exc import DBAPIError

from .db import finance_transaction
from .ledger_service import FinanceCommandError


def manage_family(engine: Engine, *, actor: str, profile_id: UUID | None = None,
                  action: str, target_user: str | None = None,
                  role: str | None = None, name: str | None = None) -> UUID:
    profile = profile_id if profile_id is not None else uuid4()
    if (action == "create") != (profile_id is None):
        raise FinanceCommandError("invalid_command", "Некорректная операция", 422)
    try:
        with finance_transaction(engine, verified_user_id=actor, profile_id=profile) as session:
            session.execute(text("SELECT finance.family_manage(:action,:target,:role,:name)"),
                            {"action": action, "target": target_user, "role": role, "name": name})
    except DBAPIError as error:
        if getattr(error.orig, "sqlstate", None) == "42501":
            raise FinanceCommandError("forbidden", "Нет доступа к семейному профилю", 403) from None
        if getattr(error.orig, "sqlstate", None) == "23514":
            raise FinanceCommandError("invalid_command", "Некорректная операция", 422) from None
        raise
    return profile


def family_metadata(engine: Engine, *, actor: str, profile_id: UUID) -> dict:
    try:
        with finance_transaction(engine, verified_user_id=actor, profile_id=profile_id) as session:
            return session.execute(text("SELECT finance.family_metadata()")).scalar_one()
    except DBAPIError as error:
        if getattr(error.orig, "sqlstate", None) == "42501":
            raise FinanceCommandError("forbidden", "Нет доступа к семейному профилю", 403) from None
        raise
