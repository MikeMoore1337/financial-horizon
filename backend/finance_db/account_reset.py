"""Account reset generation lookup and authenticated status.

A reset generation is server-owned; no request field can select an owner.
Profile replacement and removal of the prior active records commit together.
"""
from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.engine import Engine

from .db import finance_transaction
from .ledger_service import FinanceCommandError, VerifiedFinanceScope, derive_verified_scope, _opaque_etag


@dataclass(frozen=True, slots=True)
class ResetState:
    scope: VerifiedFinanceScope
    generation: int = 0
    request_id: UUID | None = None
    previous_profile: UUID | None = None
    previous_revision: int | None = None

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
            SELECT current_profile_id,generation,request_id,previous_profile_id,previous_revision
            FROM finance.profile_reset_state
            WHERE owner_user_id=:owner
        """), {"owner": original.user_id}).mappings().one_or_none()
    if record is None:
        return ResetState(original)
    return ResetState(
        VerifiedFinanceScope(original.user_id, record["current_profile_id"]),
        int(record["generation"]), record["request_id"],
        record["previous_profile_id"], int(record["previous_revision"]),
    )



def reset_account_profile(
    engine: Engine, *, verified_user_id: str, server_namespace: UUID,
    expected_profile: UUID, expected_revision: int, request_id: UUID,
) -> tuple[ResetState, bool]:
    """Rotate the authenticated owner's profile once; reject stale consent.

    A retry of the latest exact request returns its committed receipt, not a
    second reset. An older receipt cannot authorize a new destructive action.
    """
    if (not isinstance(expected_profile, UUID) or not isinstance(request_id, UUID)
            or not expected_profile.int or not request_id.int
            or type(expected_revision) is not int
            or not 0 <= expected_revision <= (1 << 53) - 1):
        raise FinanceCommandError("invalid_command", "Некорректный запрос сброса", 422)

    def lookup() -> ResetState:
        return resolve_reset_state(engine, verified_user_id=verified_user_id,
                                   server_namespace=server_namespace)

    def replay(state: ResetState) -> bool:
        if state.request_id != request_id:
            return False
        if (state.previous_profile != expected_profile
                or state.previous_revision != expected_revision):
            raise FinanceCommandError("idempotency_key_reuse",
                                      "Идентификатор сброса уже использован", 409)
        return True

    state = lookup()
    if replay(state):
        return state, True
    if state.scope.profile_id != expected_profile:
        raise FinanceCommandError("stale_revision", "Финансовый профиль изменился", 412)
    replacement = uuid4()
    with finance_transaction(engine, verified_user_id=state.scope.user_id,
                             profile_id=state.scope.profile_id) as session:
        generation = session.execute(text("""
            SELECT finance.replace_financial_profile(
                :expected_profile,:expected_revision,:request_id,:replacement)
        """), {"expected_profile": state.scope.profile_id, "expected_revision": expected_revision,
               "request_id": request_id, "replacement": replacement}).scalar_one()
    if generation is None:
        # A concurrent reset may have committed between lookup and row lock.
        current = lookup()
        if replay(current):
            return current, True
        raise FinanceCommandError("stale_revision", "Финансовые данные изменились", 412)
    return ResetState(VerifiedFinanceScope(state.scope.user_id, replacement), int(generation),
                      request_id, expected_profile, expected_revision), False



def account_reset_preview(engine: Engine, *, verified_user_id: str, server_namespace: UUID) -> dict:
    """Return only reset metadata and a pinned revision, never ledger contents."""
    for _ in range(2):
        state = resolve_reset_state(engine, verified_user_id=verified_user_id,
                                    server_namespace=server_namespace)
        with finance_transaction(engine, verified_user_id=state.scope.user_id,
                                 profile_id=state.scope.profile_id) as session:
            revision = session.execute(text("""
                SELECT revision FROM finance.finance_profiles WHERE id=:profile FOR SHARE
            """), {"profile": state.scope.profile_id}).scalar_one_or_none()
        if revision is not None:
            return {**state.public(), "revision": int(revision),
                    "etag": _opaque_etag(state.scope.profile_id, int(revision))}
        latest = resolve_reset_state(engine, verified_user_id=verified_user_id,
                                     server_namespace=server_namespace)
        if latest == state and state.generation == 0:
            # First login may not yet have provisioned a finance profile.
            return {**state.public(), "revision": None, "etag": None}
    raise FinanceCommandError("service_unavailable", "Не удалось подтвердить финансовый профиль", 503)
