"""Account reset generation lookup and authenticated status.

The destructive transaction is intentionally not exposed by this stage.
A reset generation is server-owned; no request field can select an owner.
"""
from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.engine import Engine

from .db import finance_transaction
from .ledger_service import VerifiedFinanceScope, derive_verified_scope


@dataclass(frozen=True, slots=True)
class ResetState:
    scope: VerifiedFinanceScope
    generation: int = 0
    request_id: UUID | None = None

    def public(self) -> dict:
        return {
            "profile_id": str(self.scope.profile_id),
            "reset_generation": self.generation,
            "last_reset_request_id": str(self.request_id) if self.request_id else None,
        }


def resolve_reset_state(
    engine: Engine, *, verified_user_id: str, server_namespace: UUID,
) -> ResetState:
    """Resolve the current profile using only the verified principal.

    For accounts never reset, the pre-existing stable namespace is preserved.
    The registry has read-only runtime grants and its own owner RLS.
    """
    original = derive_verified_scope(verified_user_id, server_namespace)
    with finance_transaction(
        engine, verified_user_id=original.user_id, profile_id=original.profile_id,
    ) as session:
        record = session.execute(text("""
            SELECT current_profile_id,generation,request_id
            FROM finance.profile_reset_state
            WHERE owner_user_id=:owner
        """), {"owner": original.user_id}).mappings().one_or_none()
    if record is None:
        return ResetState(original)
    return ResetState(
        VerifiedFinanceScope(original.user_id, record["current_profile_id"]),
        int(record["generation"]), record["request_id"],
    )
