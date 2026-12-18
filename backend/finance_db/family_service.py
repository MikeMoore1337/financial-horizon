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


def issue_invitation(engine: Engine, *, actor: str, profile_id: UUID,
                     recipient: str, role: str) -> tuple[UUID, str]:
    from hashlib import sha256
    from secrets import token_urlsafe
    invitation_id, secret = uuid4(), token_urlsafe(32)
    _invitation_action(engine, actor=actor, profile_id=profile_id, invitation_id=invitation_id,
                       action="create", recipient=recipient, role=role, digest=sha256(secret.encode()).digest())
    return invitation_id, secret


def resolve_invitation(engine: Engine, *, actor: str, profile_id: UUID, invitation_id: UUID,
                       action: str, secret: str | None = None) -> str:
    from hashlib import sha256
    if action not in ("accept", "decline", "cancel") or (action == "accept" and
            (not isinstance(secret, str) or not 1 <= len(secret) <= 128)):
        raise FinanceCommandError("invalid_command", "Некорректное приглашение", 422)
    digest = sha256(secret.encode()).digest() if secret is not None else None
    return _invitation_action(engine, actor=actor, profile_id=profile_id, invitation_id=invitation_id,
                              action=action, digest=digest)


def _invitation_action(engine: Engine, *, actor: str, profile_id: UUID, invitation_id: UUID,
                       action: str, recipient: str | None = None, role: str | None = None,
                       digest: bytes | None = None) -> str:
    try:
        with finance_transaction(engine, verified_user_id=actor, profile_id=profile_id) as session:
            return session.execute(text("SELECT finance.family_invite(:action,:id,:recipient,:role,:digest)"),
                                   {"action": action, "id": invitation_id, "recipient": recipient,
                                    "role": role, "digest": digest}).scalar_one()
    except DBAPIError as error:
        if getattr(error.orig, "sqlstate", None) in ("42501", "23514", "23505"):
            raise FinanceCommandError("forbidden", "Приглашение недоступно", 403) from None
        raise
