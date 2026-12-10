"""Bounded input contract for a future owner-authorized account reset."""
from __future__ import annotations

from dataclasses import dataclass
import json
from uuid import UUID

from fastapi import Request

from backend.finance_api.contracts import _reject_duplicate_json_keys
from backend.finance_db.ledger_service import FinanceCommandError, _opaque_etag


@dataclass(frozen=True, slots=True)
class AccountResetRequest:
    expected_profile: UUID
    expected_revision: int
    request_id: UUID


def _canonical_uuid(value: object) -> UUID:
    if not isinstance(value, str):
        raise ValueError("Invalid UUID")
    result = UUID(value)
    if result.int == 0 or str(result) != value:
        raise ValueError("Non-canonical UUID")
    return result


async def parse_account_reset_request(request: Request) -> AccountResetRequest:
    """Authenticate in the route before parsing; never accept an owner ID."""
    def invalid() -> FinanceCommandError:
        return FinanceCommandError("invalid_command", "Некорректное подтверждение сброса", 422)

    if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
        raise invalid()
    limit = 1024
    lengths = request.headers.getlist("content-length")
    if len(lengths) > 1 or (lengths and (
            not lengths[0].isascii() or not lengths[0].isdecimal()
            or len(lengths[0]) > 5 or int(lengths[0]) > limit)):
        raise FinanceCommandError("invalid_command", "Слишком большой запрос", 413)
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > limit:
            raise FinanceCommandError("invalid_command", "Слишком большой запрос", 413)
        raw.extend(chunk)
    try:
        body = json.loads(raw, object_pairs_hook=_reject_duplicate_json_keys)
        if not isinstance(body, dict) or set(body) != {"profile_id", "revision", "confirmation"}:
            raise ValueError("Unexpected fields")
        if body["confirmation"] != "СБРОСИТЬ":
            raise ValueError("Missing explicit confirmation")
        profile = _canonical_uuid(body["profile_id"])
        revision = body["revision"]
        if type(revision) is not int or not 0 <= revision <= (1 << 53) - 1:
            raise ValueError("Invalid revision")
        expected = request.headers.getlist("x-fh-expected-profile")
        tags = request.headers.getlist("if-match")
        keys = request.headers.getlist("idempotency-key")
        if expected != [str(profile)] or tags != [_opaque_etag(profile, revision)] or len(keys) != 1:
            raise ValueError("Missing or inconsistent preconditions")
        return AccountResetRequest(profile, revision, _canonical_uuid(keys[0]))
    except (ValueError, TypeError, UnicodeDecodeError, RecursionError):
        raise invalid() from None
