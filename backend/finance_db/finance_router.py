"""Feature-off FastAPI finance routes with current FH session and strict Origin guard.

The existing email login cookie is Path=/api/auth; a protected same-origin
bootstrap POST verifies it and creates a separate /api/finance/v1 scoped
HttpOnly cookie backed by the SAME AuthStore session (including revocation).
No local encryption passphrase or identity/profiles are accepted from JSON.
"""
from __future__ import annotations

import json
import logging
import hmac
import re
from typing import Callable
from uuid import UUID

from fastapi import APIRouter, FastAPI, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from fastapi.responses import JSONResponse
from fastapi.exception_handlers import http_exception_handler
from starlette.concurrency import run_in_threadpool
from sqlalchemy.engine import Engine
from sqlalchemy.exc import SQLAlchemyError
from backend.finance_api.contracts import parse_v1_command
from backend.finance_api.contracts_v2_candidate import parse_v2_account_command
from backend.finance_api.accounts_v2_service import prepare_account_v2_command, submit_account_v2_candidate

from .ledger_service import (
    FinanceCommandError, VerifiedFinanceScope, derive_verified_scope,
    ensure_verified_profile, submit_account_command, cancel_uncommitted_account_command,
)
from .snapshot import get_finance_snapshot, get_finance_delta, get_committed_command_delta

log = logging.getLogger("fh.finance_api")
AUTH_COOKIE = "fh_email_session"
FINANCE_COOKIE = "fh_finance_session"
FINANCE_COOKIE_PATH = "/api/finance/v1"
# Distinct cookie paths allow opt-in v2 testing without broadening the v1 cookie.
FINANCE_V2_COOKIE_PATH = "/api/finance/v2"


class FamilyCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=120)

class FamilyAction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: str
    target_user: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}$")
    role: str | None = None

class FamilyInvitationCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: str = Field(pattern=r"^(email|code)$")
    recipient: str = Field(min_length=1, max_length=254)
    role: str = Field(pattern=r"^(editor|viewer)$")


class FamilyInvitationAction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: str = Field(pattern=r"^(accept|decline|cancel)$")

def _guard_origin(request: Request, origin: str) -> None:
    if request.headers.get("origin") != origin:
        raise HTTPException(status_code=403, detail="Недопустимый источник запроса")
    site = request.headers.get("sec-fetch-site")
    if site and site not in ("same-origin", "none"):
        raise HTTPException(status_code=403, detail="Запрос с другого сайта")


def _finance_response(result, *, payment_snapshot: bool = False, bank_rows: bool = False) -> JSONResponse:
    # Keep the original 2 MB financial-response budget. Only state pages can
    # carry the additional bounded, already-scoped payment metadata.
    encoded = len(json.dumps(result.body, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
    payment_bytes = 0
    if payment_snapshot and 2_000_000 < encoded <= 8_000_000:
        payment_bytes = sum(
            len(json.dumps(entity["data"]["payment_methods"], ensure_ascii=False,
                           separators=(",", ":")).encode("utf-8"))
            for entity in result.body["entities"]
            if entity["kind"] == "obligation" and "payment_methods" in entity["data"]
        )
    if encoded > 8_000_000 or encoded - min(payment_bytes, 6_000_000) > 2_000_000:
        code = "snapshot_too_large" if payment_snapshot or bank_rows else "service_unavailable"
        raise FinanceCommandError(code, "Ответ превышает лимит", 503)
    return JSONResponse(
        result.body,
        status_code=result.status,
        headers={"ETag": result.etag, "Cache-Control": "private, no-store",
                 "Vary": "Cookie", "X-Content-Type-Options": "nosniff",
                 **({"X-FH-State-Payment-Metadata": "1"} if payment_snapshot and encoded > 2_000_000 else {})},
    )


def _finance_error(error: FinanceCommandError) -> JSONResponse:
    body = {"code": error.code, "message": error.message}
    if error.server_revision is not None:
        body["server_revision"] = error.server_revision
    return JSONResponse(body, status_code=error.status,
                        headers={"Cache-Control": "private, no-store", "Vary": "Cookie",
                                 "X-Content-Type-Options": "nosniff"})


def _query_integer(request: Request, key: str, default: int | None,
                   minimum: int, maximum: int) -> int:
    values = request.query_params.getlist(key)
    if len(values) > 1 or (not values and default is None):
        raise FinanceCommandError("invalid_command", "Неверные параметры запроса", 422)
    if not values:
        return default
    raw = values[0]
    if len(raw) > 20 or not raw.isascii() or not raw.isdecimal():
        raise FinanceCommandError("invalid_command", "Неверные параметры запроса", 422)
    value = int(raw)
    if value < minimum or value > maximum:
        raise FinanceCommandError("invalid_command", "Параметр вне допустимых границ", 422)
    return value


def mount_finance_routes(
    app: FastAPI, *, engine: Engine, namespace: UUID, public_origin: str,
    auth_resolver: Callable[[str | None], dict | None],
    secure_cookie: bool, rate_limiter: Callable[[Request, str], None] | None = None,
    enable_account_v2_candidate: bool = False,
    enable_import_candidate: bool = False,
    enable_owner_import_candidate: bool = False,
    enable_bank_import_candidate: bool = False,
    enable_budget_candidate: bool = False,
    enable_goal_candidate: bool = False,
    enable_account_reset_candidate: bool = False,
    enable_account_reset_write: bool = True,
    sync_allowed_actor: str | None = None,
    sync_test_allow_all: bool = False,
    account_online_enabled: bool = False,
    enable_family_candidate: bool = False,
    family_email_resolver: Callable[[str], str | None] | None = None,
    family_code_resolver: Callable[[str], str | None] | None = None,
    push_store=None,
    family_code_issuer: Callable[[str], str] | None = None,
) -> None:
    """Explicit application wiring only; create_app() default does not call it.

    auth_resolver MUST be FH AuthStore.current, never a header/body resolver.
    namespace is stable, server-owned and included in recoverable configuration.
    """
    if (engine is None or engine.dialect.name != "postgresql"
        or not isinstance(namespace, UUID) or not public_origin):
        raise ValueError("Finance routes require validated PostgreSQL and server namespace")
    if (type(enable_account_v2_candidate) is not bool or
        type(enable_import_candidate) is not bool or type(enable_owner_import_candidate) is not bool or
        type(enable_bank_import_candidate) is not bool or type(enable_budget_candidate) is not bool
        or type(enable_goal_candidate) is not bool or type(enable_account_reset_candidate) is not bool
        or type(enable_account_reset_write) is not bool or type(sync_test_allow_all) is not bool
        or type(account_online_enabled) is not bool or type(enable_family_candidate) is not bool):
        raise ValueError("Candidate route opt-in must be explicit boolean")
    if account_online_enabled and (not enable_account_v2_candidate or
            not enable_account_reset_candidate or sync_test_allow_all):
        raise ValueError("Online accounts require v2 and reset fencing without test override")
    if sync_allowed_actor is not None and (not isinstance(sync_allowed_actor, str) or
            not re.fullmatch(r"[a-f0-9]{32}", sync_allowed_actor)):
        raise ValueError("Invalid sync rollout actor")
    if enable_budget_candidate and (not enable_account_v2_candidate or
            not (sync_test_allow_all or sync_allowed_actor is not None)):
        raise ValueError("Budget transport requires private v2 and owner-only sync rollout")
    if enable_goal_candidate and (not enable_account_v2_candidate or
            not (sync_test_allow_all or sync_allowed_actor is not None)):
        raise ValueError("Goal transport requires private v2 and owner-only sync rollout")
    if enable_bank_import_candidate and not enable_account_v2_candidate:
        raise ValueError("Bank import requires private finance v2 routing")
    if enable_import_candidate and not enable_account_v2_candidate:
        raise ValueError("Import requires approved private finance v2 runtime")
    if enable_owner_import_candidate and (enable_import_candidate or not enable_account_v2_candidate
            or not enable_account_reset_candidate or sync_allowed_actor is None or sync_test_allow_all):
        raise ValueError("Owner import requires exclusive private v2, reset fencing and one approved actor")

    # The existing FH auth app has its own HTTPException wire shape.
    # Only finance endpoints use code/message so #68 can decode 401/403/429/503
    # consistently; leave every other auth endpoint byte-for-byte compatible.
    async def finance_http_errors(request: Request, error: HTTPException):
        path = request.url.path
        if (path.startswith("/api/finance/v1/")
            or path.startswith("/api/finance/v2/")
            or path in ("/api/auth/email/finance/session", "/api/auth/email/finance/reset-status",
                        "/api/auth/email/finance/reset")):
            code, message = {
                401: ("unauthenticated", "Войдите в аккаунт"),
                403: ("forbidden", "Доступ запрещён"),
                429: ("rate_limited", "Превышен лимит запросов"),
                503: ("service_unavailable", "Финансовый сервис недоступен"),
            }.get(
                error.status_code,
                ("service_unavailable", "Финансовый сервис недоступен")
                if error.status_code >= 500 else ("invalid_command", "Запрос отклонён"),
            )
            return _finance_error(FinanceCommandError(code, message, error.status_code))
        return await http_exception_handler(request, error)

    app.add_exception_handler(HTTPException, finance_http_errors)

    # The primary FH session may be replaced by email verify/login/rotation OR
    # by a separately mounted OAuth provider callback. Its cookie lives at
    # /api/auth, while the finance session lives at /api/finance/v1. Browsers
    # do not automatically discard the second cookie when the first changes.
    # Install this only on explicit finance opt-in and on *every* response
    # that rotates or removes the primary cookie, regardless of auth provider.
    @app.middleware("http")
    async def invalidate_finance_cookie_on_primary_session_change(
        request: Request, call_next,
    ):
        response = await call_next(request)
        if any(
            name.lower() == b"set-cookie"
            and raw.strip().lower().startswith(b"fh_email_session=")
            for name, raw in response.raw_headers
        ):
            response.delete_cookie(
                FINANCE_COOKIE, path=FINANCE_COOKIE_PATH,
                secure=secure_cookie, httponly=True, samesite="strict",
            )
            if enable_account_v2_candidate:
                response.delete_cookie(
                    FINANCE_COOKIE, path=FINANCE_V2_COOKIE_PATH,
                    secure=secure_cookie, httponly=True, samesite="strict",
                )
        return response

    def require_user(request: Request, *, finance_cookie: bool) -> str:
        cookie = request.cookies.get(FINANCE_COOKIE if finance_cookie else AUTH_COOKIE)
        try:
            user = auth_resolver(cookie)
        except Exception as exc:
            log.error("finance_session_resolution_failed category=%s", type(exc).__name__)
            raise HTTPException(status_code=503, detail="Сессия временно недоступна") from None
        if not user or not isinstance(user.get("id"), str):
            raise HTTPException(status_code=401, detail="Войдите в аккаунт")
        return user["id"]

    def current_scope(user_id: str) -> VerifiedFinanceScope:
        if not enable_account_reset_candidate:
            return derive_verified_scope(user_id, namespace)
        from .account_reset import resolve_reset_state
        try:
            return resolve_reset_state(engine, verified_user_id=user_id, server_namespace=namespace).scope
        except SQLAlchemyError:
            log.error("finance_reset_state_unavailable")
            raise HTTPException(status_code=503, detail="Финансовый профиль недоступен") from None

    def scope(request: Request) -> VerifiedFinanceScope:
        actor = require_user(request, finance_cookie=True)
        expected_actor = request.headers.getlist("x-fh-expected-actor")
        if expected_actor and expected_actor != [actor]:
            raise HTTPException(status_code=403, detail="Аккаунт изменился")
        family = request.headers.getlist("x-fh-family-profile")
        if family:
            if not enable_family_candidate or len(family) != 1:
                raise HTTPException(status_code=403, detail="Семейный профиль недоступен")
            try:
                selected = UUID(family[0])
                if (str(selected) != family[0] or
                    expected_actor != [actor] or
                    request.headers.getlist("x-fh-expected-profile") != [family[0]]):
                    raise ValueError("Invalid profile selector")
                from .family_service import family_metadata
                family_metadata(engine, actor=actor, profile_id=selected)
            except (ValueError, FinanceCommandError):
                raise HTTPException(status_code=403, detail="Семейный профиль недоступен") from None
            except SQLAlchemyError:
                raise HTTPException(status_code=503, detail="Финансовый сервис недоступен") from None
            verified = VerifiedFinanceScope(actor, selected)
        else:
            verified = current_scope(actor)
        # A stale browser tab can share cookies with a newly signed-in user.
        # This optional precondition never grants access: it only rejects a
        # mismatch against the profile derived from the verified FH cookie.
        expected = request.headers.getlist("x-fh-expected-profile")
        if len(expected) > 1 or (expected and expected[0] != str(verified.profile_id)):
            raise HTTPException(status_code=403, detail="Финансовый профиль изменился")
        return verified

    def sync_allowed(user_id: str) -> bool:
        # user_id comes exclusively from the revocable FH session. The scope
        # remains derived server-side and every query/command uses that scope.
        return account_online_enabled or sync_test_allow_all or (
            sync_allowed_actor is not None and hmac.compare_digest(user_id, sync_allowed_actor)
        )

    def require_sync(user_id: str) -> None:
        if not sync_allowed(user_id):
            raise HTTPException(status_code=403, detail="Синхронизация недоступна для аккаунта")

    def sync_write_marker(request: Request) -> bool:
        values = request.headers.getlist('x-fh-offline-sync')
        if values and values != ['1']:
            raise HTTPException(status_code=400, detail="Некорректный признак синхронизации")
        return bool(values)

    def rate(request: Request, action: str) -> None:
        if rate_limiter is None:
            # A public finance service must have a shared, cross-worker limiter.
            raise HTTPException(status_code=503, detail="Финансовый сервис недоступен")
        try:
            rate_limiter(request, action)
        except HTTPException:
            # Preserve existing 429 quota rejection; never mask it as 503.
            raise
        except Exception as exc:
            # SQLite failures are not successful authentication or an open quota.
            # Never print the database exception text or SQL parameter values.
            log.error("finance_rate_store_failed category=%s", type(exc).__name__)
            raise HTTPException(status_code=503, detail="Финансовый сервис недоступен") from None

    if enable_family_candidate:
        def family_actor(request: Request) -> str:
            actor = require_user(request, finance_cookie=True)
            expected = request.headers.getlist("x-fh-expected-actor")
            if expected and expected != [actor]:
                raise HTTPException(status_code=403, detail="Аккаунт изменился")
            return actor

        from .family_service import (family_metadata, manage_family, list_families, list_invitations,
                                     request_invitation, resolve_invitation, accept_inbox_invitation, cancel_invitation_request)

        @app.get("/api/finance/v2/spaces", include_in_schema=False)
        def financial_spaces(request: Request):
            rate(request, "finance-read")
            actor = family_actor(request)
            personal = current_scope(actor)
            return JSONResponse({"spaces": [{"profile_id": str(personal.profile_id), "type": "personal", "role": "owner"}]
                                 + [{**item, "type": "family"} for item in list_families(engine, actor=actor)]},
                                headers={"Cache-Control": "private, no-store"})

        @app.post("/api/finance/v2/family-recipient-code", include_in_schema=False)
        def family_recipient_code(request: Request):
            _guard_origin(request, public_origin)
            rate(request, "family-code")
            actor = family_actor(request)
            if family_code_issuer is None:
                raise HTTPException(status_code=503, detail="Финансовый сервис недоступен")
            return JSONResponse({"code": family_code_issuer(actor)}, headers={"Cache-Control": "private, no-store"})

        @app.get("/api/finance/v2/family-invitations", include_in_schema=False)
        def incoming_family_invitations(request: Request):
            rate(request, "finance-read")
            actor = family_actor(request)
            return JSONResponse({"invitations": list_invitations(engine, actor=actor)},
                                headers={"Cache-Control": "private, no-store"})

        @app.get("/api/finance/v2/families/{profile_id}/invitations", include_in_schema=False)
        def outgoing_family_invitations(request: Request, profile_id: UUID):
            rate(request, "finance-read")
            actor = family_actor(request)
            return JSONResponse({"invitations": list_invitations(engine, actor=actor, profile_id=profile_id)},
                                headers={"Cache-Control": "private, no-store"})

        @app.post("/api/finance/v2/families/{profile_id}/invitations", include_in_schema=False)
        def create_family_invitation(request: Request, profile_id: UUID, body: FamilyInvitationCreate):
            _guard_origin(request, public_origin)
            rate(request, "family-invite")
            actor = family_actor(request)
            try:
                if family_metadata(engine, actor=actor, profile_id=profile_id)["role"] != "owner":
                    raise FinanceCommandError("forbidden", "Нет доступа к семейному профилю", 403)
                resolver = family_email_resolver if body.kind == "email" else family_code_resolver
                if resolver is None:
                    raise HTTPException(status_code=503, detail="Финансовый сервис недоступен")
                recipient = resolver(body.recipient)
                request_id = request_invitation(engine, actor=actor, profile_id=profile_id, recipient=recipient, role=body.role)
                return JSONResponse({"accepted": True, "request_id": str(request_id)}, status_code=202,
                                    headers={"Cache-Control": "private, no-store"})
            except FinanceCommandError as error:
                return _finance_error(error)
            except SQLAlchemyError:
                raise HTTPException(status_code=503, detail="Финансовый сервис недоступен") from None

        @app.post("/api/finance/v2/families/{profile_id}/invitations/{invitation_id}/actions", include_in_schema=False)
        def change_family_invitation(request: Request, profile_id: UUID, invitation_id: UUID, body: FamilyInvitationAction):
            _guard_origin(request, public_origin)
            rate(request, "finance-write")
            actor = family_actor(request)
            try:
                if body.action == "accept":
                    result = accept_inbox_invitation(engine, actor=actor, profile_id=profile_id, invitation_id=invitation_id)
                elif body.action == "cancel":
                    result = cancel_invitation_request(engine, actor=actor, profile_id=profile_id, invitation_id=invitation_id)
                else:
                    result = resolve_invitation(engine, actor=actor, profile_id=profile_id, invitation_id=invitation_id, action=body.action)
                return JSONResponse({"status": result}, headers={"Cache-Control": "private, no-store"})
            except FinanceCommandError as error:
                return _finance_error(error)
            except SQLAlchemyError:
                raise HTTPException(status_code=503, detail="Финансовый сервис недоступен") from None

        @app.post("/api/finance/v2/families", include_in_schema=False)
        def create_family(request: Request, body: FamilyCreate):
            _guard_origin(request, public_origin)
            rate(request, "finance-write")
            actor = family_actor(request)
            try:
                profile = manage_family(engine, actor=actor, action="create", name=body.name)
                return JSONResponse({"profile_id": str(profile)}, status_code=201,
                                    headers={"Cache-Control": "private, no-store"})
            except FinanceCommandError as error:
                return _finance_error(error)
            except SQLAlchemyError:
                raise HTTPException(status_code=503, detail="Финансовый сервис недоступен") from None

        @app.get("/api/finance/v2/families/{profile_id}", include_in_schema=False)
        def get_family(request: Request, profile_id: UUID):
            rate(request, "finance-read")
            actor = family_actor(request)
            try:
                return JSONResponse(family_metadata(engine, actor=actor, profile_id=profile_id),
                                    headers={"Cache-Control": "private, no-store"})
            except FinanceCommandError as error:
                return _finance_error(error)
            except SQLAlchemyError:
                raise HTTPException(status_code=503, detail="Финансовый сервис недоступен") from None

        @app.post("/api/finance/v2/families/{profile_id}/actions", include_in_schema=False)
        def change_family(request: Request, profile_id: UUID, body: FamilyAction):
            _guard_origin(request, public_origin)
            rate(request, "finance-write")
            actor = family_actor(request)
            try:
                manage_family(engine, actor=actor, profile_id=profile_id, action=body.action,
                              target_user=body.target_user, role=body.role)
                return JSONResponse({"ok": True}, headers={"Cache-Control": "private, no-store"})
            except FinanceCommandError as error:
                return _finance_error(error)
            except SQLAlchemyError:
                raise HTTPException(status_code=503, detail="Финансовый сервис недоступен") from None
    @app.post("/api/auth/email/finance/session", include_in_schema=False)
    def begin_finance_session(request: Request, response: Response):
        _guard_origin(request, public_origin)
        rate(request, "finance-session")
        raw_token = request.cookies.get(AUTH_COOKIE)
        user_id = require_user(request, finance_cookie=False)
        try:
            actor_headers = request.headers.getlist("x-fh-expected-actor")
            if actor_headers and actor_headers != [user_id]:
                raise HTTPException(status_code=403, detail="Аккаунт изменился")
            if enable_account_reset_candidate:
                from .ledger_service import provision_verified_profile
                verified = provision_verified_profile(engine, current_scope(user_id))
            else:
                verified = ensure_verified_profile(
                    engine, verified_user_id=user_id, server_namespace=namespace
                )
        except SQLAlchemyError:
            log.error("finance_session_provision_failed")
            raise HTTPException(status_code=503, detail="Финансовый сервис недоступен") from None
        response.set_cookie(
            FINANCE_COOKIE, raw_token,
            path=FINANCE_COOKIE_PATH, max_age=7 * 86400,
            secure=secure_cookie, httponly=True, samesite="strict",
        )
        if enable_account_v2_candidate:
            # Only the isolated opt-in candidate can issue this second path cookie.
            # It remains backed by the SAME revocable FH SQLite AuthStore session.
            response.set_cookie(
                FINANCE_COOKIE, raw_token,
                path=FINANCE_V2_COOKIE_PATH, max_age=7 * 86400,
                secure=secure_cookie, httponly=True, samesite="strict",
            )
        response.headers["Cache-Control"] = "private, no-store"
        return {"ok": True, "profile_id": str(verified.profile_id),
                "payment_guard_v1": bool(enable_account_v2_candidate),
                "sync_profile_fence_v1": True, "sync_cancel_fence_v1": True,
                "sync_allowed_v1": sync_allowed(user_id),
                **({"budget_commands_v1": True} if enable_budget_candidate and sync_allowed(user_id) else {}),
                **({"goal_commands_v1": True} if enable_goal_candidate and sync_allowed(user_id) else {}),
                **({"planner_commands_v1": True} if enable_account_v2_candidate and sync_allowed(user_id)
                   and enable_account_reset_candidate else {})}

    if enable_account_reset_candidate:
        from .account_reset import reset_account_profile
        from backend.finance_api.account_reset_contract import parse_account_reset_request

        @app.post("/api/auth/email/finance/reset", include_in_schema=False)
        async def reset_finance_account(request: Request):
            _guard_origin(request, public_origin)
            await run_in_threadpool(rate, request, "finance-write")
            verified_user = await run_in_threadpool(require_user, request, finance_cookie=False)
            if not enable_account_reset_write:
                raise HTTPException(status_code=403, detail="Сброс временно недоступен")
            if request.headers.getlist("x-fh-expected-actor") != [verified_user]:
                raise HTTPException(status_code=403, detail="Аккаунт изменился")
            try:
                payload = await parse_account_reset_request(request)
            except FinanceCommandError as error:
                return _finance_error(error)

            def reset_with_fresh_session():
                current_user = require_user(request, finance_cookie=False)
                if current_user != verified_user:
                    raise HTTPException(status_code=401, detail="Сеанс изменился")
                return reset_account_profile(
                    engine, verified_user_id=current_user, server_namespace=namespace,
                    expected_profile=payload.expected_profile,
                    expected_revision=payload.expected_revision, request_id=payload.request_id,
                )

            try:
                status, replayed = await run_in_threadpool(reset_with_fresh_session)
                return JSONResponse({"ok": True, **status.public(), "replayed": replayed},
                                    headers={"Cache-Control": "private, no-store"})
            except FinanceCommandError as error:
                return _finance_error(error)
            except SQLAlchemyError:
                log.error("finance_account_reset_failed")
                return _finance_error(FinanceCommandError(
                    "service_unavailable", "Сброс не подтверждён сервером", 503
                ))

        @app.get("/api/auth/email/finance/reset-status", include_in_schema=False)
        def account_reset_status(request: Request):
            rate(request, "finance-read")
            user_id = require_user(request, finance_cookie=False)
            actor_headers = request.headers.getlist("x-fh-expected-actor")
            if actor_headers and actor_headers != [user_id]:
                raise HTTPException(status_code=403, detail="Аккаунт изменился")
            from .account_reset import account_reset_preview
            try:
                status = account_reset_preview(engine, verified_user_id=user_id, server_namespace=namespace)
            except FinanceCommandError as error:
                return _finance_error(error)
            except SQLAlchemyError:
                log.error("finance_reset_state_unavailable")
                raise HTTPException(status_code=503, detail="Финансовый профиль недоступен") from None
            return JSONResponse({**status, "can_reset": enable_account_reset_write},
                                headers={"Cache-Control": "private, no-store"})

    router = APIRouter(prefix="/api/finance/v1", include_in_schema=False)

    @router.get("/state")
    def state(request: Request):
        rate(request, "finance-read")
        verified = scope(request)
        try:
            if not set(request.query_params).issubset({"cursor", "limit_entities"}):
                raise FinanceCommandError("invalid_command", "Недопустимый параметр снимка", 422)
            cursor_values = request.query_params.getlist("cursor")
            if len(cursor_values) > 1:
                raise FinanceCommandError("invalid_command", "Дублирован курсор", 422)
            cursor = cursor_values[0] if cursor_values else None
            limit = _query_integer(request, "limit_entities", 1000, 1, 5000)
            return _finance_response(get_finance_snapshot(
                engine, scope=verified, cursor=cursor, limit_entities=limit,
                legacy_payments=request.headers.get("X-FH-Expense-Links") != "1",
            ), payment_snapshot=True)
        except FinanceCommandError as exc:
            return _finance_error(exc)
        except SQLAlchemyError:
            log.error("finance_state_read_failed")
            return _finance_error(FinanceCommandError(
                "service_unavailable", "Финансовый сервис недоступен", 503
            ))

    @router.get("/changes")
    def changes(request: Request):
        rate(request, "finance-read")
        verified = scope(request)
        try:
            if not set(request.query_params).issubset({"since_revision", "limit_revisions"}):
                raise FinanceCommandError("invalid_command", "Недопустимый параметр журнала", 422)
            since = _query_integer(request, "since_revision", None, 0, (1 << 53) - 1)
            limit = _query_integer(request, "limit_revisions", 50, 1, 100)
            return _finance_response(get_finance_delta(
                engine, scope=verified, since_revision=since, page_revisions=limit,
                legacy_payments=request.headers.get("X-FH-Expense-Links") != "1",
            ))
        except FinanceCommandError as exc:
            return _finance_error(exc)
        except SQLAlchemyError:
            log.error("finance_delta_read_failed")
            return _finance_error(FinanceCommandError(
                "service_unavailable", "Финансовый сервис недоступен", 503
            ))

    @router.get("/commands/{mutation_id}/changes")
    def committed_command_changes(mutation_id: str, request: Request):
        rate(request, "finance-read")
        verified = scope(request)
        require_sync(verified.user_id)
        try:
            if request.query_params:
                raise FinanceCommandError("invalid_command", "Недопустимый параметр журнала", 422)
            return _finance_response(get_committed_command_delta(engine, scope=verified, mutation_id=mutation_id))
        except FinanceCommandError as exc:
            return _finance_error(exc)
        except SQLAlchemyError:
            log.error("finance_receipt_delta_read_failed")
            return _finance_error(FinanceCommandError(
                "service_unavailable", "Финансовый сервис недоступен", 503
            ))

    @router.post("/commands")
    async def commands(request: Request):
        _guard_origin(request, public_origin)
        is_sync = sync_write_marker(request)
        # Do not run SQLite rate limits or blocking PostgreSQL row locks in
        # the ASGI event loop; unrelated sessions must remain responsive.
        await run_in_threadpool(rate, request, "finance-write")
        verified = await run_in_threadpool(scope, request)
        if is_sync:
            require_sync(verified.user_id)
        try:
            body = await parse_v1_command(request)
        except FinanceCommandError as exc:
            return _finance_error(exc)
        # The request body may be delayed by network streaming. Revalidate the
        # real SQLite AuthStore session after parsing, in the SAME worker as
        # the SQL command. A logout/revocation during streaming must block the
        # write instead of using the initial (now stale) scope.
        def submit_with_fresh_session():
            current = scope(request)
            if current != verified:
                raise HTTPException(status_code=401, detail="Сеанс изменился")
            if is_sync:
                require_sync(current.user_id)
            return submit_account_command(
                engine, scope=current, command=body,
                if_match=request.headers.get("if-match", ""),
                idempotency_key=request.headers.get("idempotency-key", ""),
                allow_internal=False,  # Never enable unpublished internal CRUD.
            )

        try:
            result = await run_in_threadpool(submit_with_fresh_session)
            return _finance_response(result)
        except FinanceCommandError as exc:
            return _finance_error(exc)
        except SQLAlchemyError:
            # The transaction context rolls back. Do not log SQL params,
            # raw financial amounts, private identifiers or session cookies.
            log.error("finance_command_db_failed")
            return _finance_error(FinanceCommandError(
                "service_unavailable", "Операция не подтверждена сервером", 503
            ))

    async def cancel_command(request: Request, *, v2: bool):
        _guard_origin(request, public_origin)
        await run_in_threadpool(rate, request, "finance-write")
        verified = await run_in_threadpool(scope, request)
        require_sync(verified.user_id)
        try:
            body = await (parse_v2_account_command(request, allow_budget=enable_budget_candidate,
                                                allow_goal=enable_goal_candidate,
                                                allow_planner=enable_account_reset_candidate)
                          if v2 else parse_v1_command(request))
        except FinanceCommandError as exc:
            return _finance_error(exc)

        def fence_with_fresh_session():
            current = scope(request)
            if current != verified:
                raise HTTPException(status_code=401, detail="Сеанс изменился")
            require_sync(current.user_id)
            tag = request.headers.get("if-match", "")
            mutation = request.headers.get("idempotency-key", "")
            budget = v2 and body["action"].startswith("budget.")
            goal = v2 and body["action"] == "goal.append"
            planner = v2 and body["action"].startswith("planner.")
            if planner and request.headers.getlist("x-fh-expected-profile") != [str(current.profile_id)]:
                raise HTTPException(status_code=403, detail="Финансовый профиль изменился")
            normalized = (prepare_account_v2_command(scope=current, command=body,
                          if_match=tag, idempotency_key=mutation) if v2 and not budget and not goal and not planner else body)
            return cancel_uncommitted_account_command(
                engine, scope=current, command=normalized, if_match=tag,
                idempotency_key=mutation, allow_account_v2=v2 and not budget and not goal and not planner,
                allow_budget_candidate=budget, allow_goal_candidate=goal, allow_planner_candidate=planner,
            )

        try:
            return _finance_response(await run_in_threadpool(fence_with_fresh_session))
        except FinanceCommandError as exc:
            return _finance_error(exc)
        except SQLAlchemyError:
            log.error("finance_cancel_db_failed")
            return _finance_error(FinanceCommandError(
                "service_unavailable", "Отмена не подтверждена сервером", 503,
            ))

    @router.post("/commands/cancel")
    async def cancel_v1_command(request: Request):
        return await cancel_command(request, v2=False)

    # Inactive default: owner-confirmed, source-preserving personal import.
    # Actual authenticated FH session and idempotent SQL commit are mandatory.
    if enable_import_candidate or enable_owner_import_candidate:
        # #238 retains its explicit import opt-in. In account-only online mode
        # each verified actor may transfer only into their own current profile.
        # The historical #69 temporary window retains its existing contract.
        # Neither an arbitrary actor header nor a finance profile UUID grants access.
        def import_scope(request: Request) -> VerifiedFinanceScope:
            verified = scope(request)
            if enable_owner_import_candidate:
                require_sync(verified.user_id)
                if (request.headers.getlist("x-fh-expected-actor") != [verified.user_id] or
                        request.headers.getlist("x-fh-expected-profile") != [str(verified.profile_id)]):
                    raise HTTPException(status_code=403, detail="Аккаунт или финансовый профиль изменился")
            return verified

        from backend.finance_api.import_http_candidate import (
            parse_personal_import_envelope, require_manifest_if_match,
        )
        from .import_manifest_candidate import stage_import_manifest_candidate, _safe_manifest
        from .import_commit_candidate import (
            commit_verified_legacy_import_candidate,
            atomic_verified_legacy_merge_candidate,
            restore_original_legacy_source_candidate,
        )
        from .bank_import_candidate import get_bank_import_rows

        async def _import_payload(request: Request, action: str):
            _guard_origin(request, public_origin)
            await run_in_threadpool(rate, request, "finance-write")
            verified = await run_in_threadpool(import_scope, request)
            try:
                payload = await parse_personal_import_envelope(request, action=action)
                if (action in ("manifest", "commit") and
                        _safe_manifest(payload["manifest"]).source_retained_until_verified and
                        not enable_owner_import_candidate):
                    raise FinanceCommandError("forbidden", "Прямой перенос недоступен", 403)
            except FinanceCommandError as error:
                return verified, None, _finance_error(error)
            return verified, payload, None

        def _fresh_import_scope(request: Request, prior: VerifiedFinanceScope):
            current = import_scope(request)
            if current != prior:
                raise HTTPException(status_code=401, detail="Сеанс изменился")
            return current

        def _import_metadata(data: dict, status: int) -> JSONResponse:
            return JSONResponse(
                data, status_code=status,
                headers={"Cache-Control":"private, no-store", "Vary":"Cookie",
                         "X-Content-Type-Options":"nosniff"},
            )

        @router.get("/import/bank/rows")
        def import_bank_rows(request: Request):
            rate(request, "finance-read")
            verified = import_scope(request)
            try:
                if request.query_params:
                    raise FinanceCommandError("invalid_command", "Недопустимые параметры сверки", 422)
                return _finance_response(get_bank_import_rows(engine, scope=verified))
            except FinanceCommandError as exc:
                return _finance_error(exc)
            except SQLAlchemyError:
                log.error("personal_import_bank_reconciliation_db_failed")
                return _finance_error(FinanceCommandError(
                    "service_unavailable", "Сверка импортов недоступна", 503,
                ))

        @router.post("/import/manifest")
        async def stage_import_http(request: Request):
            prior, payload, error = await _import_payload(request, "manifest")
            if error is not None:
                return error
            def operation():
                current = _fresh_import_scope(request, prior)
                require_manifest_if_match(request, scope=current, manifest=payload["manifest"])
                if _safe_manifest(payload["manifest"]).schema_version in (2, 3):
                    raise FinanceCommandError("invalid_command", "Объединение выполняется одной транзакцией", 422)
                return stage_import_manifest_candidate(
                    engine, scope=current, manifest=payload["manifest"],
                )
            try:
                data = await run_in_threadpool(operation)
                return _import_metadata(data, 200 if data["replayed"] else 202)
            except FinanceCommandError as exc:
                return _finance_error(exc)
            except SQLAlchemyError:
                log.error("finance_import_stage_db_failed")
                return _finance_error(FinanceCommandError(
                    "service_unavailable", "Серверный импорт недоступен", 503,
                ))

        @router.post("/import/commit")
        async def commit_import_http(request: Request):
            prior, payload, error = await _import_payload(request, "commit")
            if error is not None:
                return error
            def operation():
                current = _fresh_import_scope(request, prior)
                require_manifest_if_match(request, scope=current, manifest=payload["manifest"])
                execute = (atomic_verified_legacy_merge_candidate
                           if _safe_manifest(payload["manifest"]).schema_version in (2, 3)
                           else commit_verified_legacy_import_candidate)
                return execute(
                    engine, scope=current, manifest=payload["manifest"],
                    source_canonical_json=payload["source_canonical_json"],
                )
            try:
                data = await run_in_threadpool(operation)
                return _import_metadata(data, 200 if data["replayed"] else 201)
            except FinanceCommandError as exc:
                return _finance_error(exc)
            except SQLAlchemyError:
                log.error("finance_import_commit_db_failed")
                return _finance_error(FinanceCommandError(
                    "service_unavailable", "Результат импорта не подтверждён", 503,
                ))

        @router.post("/import/restore")
        async def restore_import_http(request: Request):
            prior, payload, error = await _import_payload(request, "restore")
            if error is not None:
                return error
            def operation():
                current = _fresh_import_scope(request, prior)
                return restore_original_legacy_source_candidate(
                    engine, scope=current,
                    batch_id=payload["batch_id"], source_sha256=payload["source_sha256"],
                )
            try:
                original = await run_in_threadpool(operation)
                # No IndexedDB write or automatic replacement. Only an explicit
                # owner action returns the verified original source over HTTPS.
                return Response(
                    content=original, media_type="application/json",
                    headers={"Cache-Control":"private, no-store", "Vary":"Cookie",
                             "X-Content-Type-Options":"nosniff",
                             "Content-Disposition":'attachment; filename="fh-original-import.json"'},
                )
            except FinanceCommandError as exc:
                return _finance_error(exc)
            except SQLAlchemyError:
                log.error("finance_import_restore_db_failed")
                return _finance_error(FinanceCommandError(
                    "service_unavailable", "Исходная копия недоступна", 503,
                ))

    app.include_router(router)

    # Unpublished v2 contract candidate. No environment variable enables this:
    # the host MUST explicitly provide both a finance engine and this opt-in.
    # Accepted v1 routing, cookies and command whitelist remain unchanged.
    if enable_account_v2_candidate:
        v2 = APIRouter(prefix="/api/finance/v2", include_in_schema=False)

        if account_online_enabled or sync_test_allow_all:
            if push_store is not None:
                from .web_push import mount
                mount(app, v2, push_store, engine, public_origin, scope, _guard_origin, rate, FINANCE_COOKIE)

            if enable_budget_candidate and enable_account_reset_candidate:
                @v2.post("/automation")
                async def automation(request: Request):
                    from .automation import handle
                    _guard_origin(request, public_origin)
                    # Preview and options are frequent, read-only operations. Bind the
                    # quota choice to a strict server allowlist before dispatch.
                    read_only = request.query_params.get("read") == "payday"
                    rate(request, "finance-read" if read_only else "finance-write")
                    verified = scope(request)
                    require_sync(verified.user_id)
                    if (request.headers.getlist("x-fh-expected-actor") != [verified.user_id] or
                            request.headers.getlist("x-fh-expected-profile") != [str(verified.profile_id)]):
                        raise HTTPException(403)
                    if request.headers.get("content-type", "").split(";")[0] != "application/json":
                        raise HTTPException(415)
                    data = bytearray()
                    async for chunk in request.stream():
                        if len(data) + len(chunk) > (8192 if read_only else 15*1024**2):
                            raise HTTPException(413)
                        data.extend(chunk)

                    def fresh():
                        if scope(request) != verified:
                            raise HTTPException(403)
                        return handle(engine, verified, bytes(data), goals=enable_goal_candidate,
                                      payday_read=read_only,
                                      match=(request.headers.get("if-match") if len(request.headers.getlist("if-match")) == 1 else None))
                    return await run_in_threadpool(fresh)

            def daily_response(request, change=None):
                from fastapi.encoders import jsonable_encoder
                from .daily import daily_data
                rate(request, "finance-write" if change else "finance-read")
                verified = scope(request)
                if (request.headers.getlist("x-fh-expected-actor") != [verified.user_id] or
                        request.headers.getlist("x-fh-expected-profile") != [str(verified.profile_id)]):
                    raise HTTPException(403)
                try:
                    result = daily_data(engine, verified, change, with_positions=request.headers.get("x-fh-positions") == "1")
                except SQLAlchemyError:
                    raise HTTPException(503) from None
                return JSONResponse(jsonable_encoder(result), headers={"Cache-Control": "private, no-store"})

            def display_response(request, device, change=None, expected=None):
                from .display import display_data
                rate(request, "finance-write" if change else "finance-read")
                verified = scope(request)
                if (request.headers.getlist("x-fh-expected-actor") != [verified.user_id] or
                        request.headers.getlist("x-fh-expected-profile") != [str(verified.profile_id)]):
                    raise HTTPException(403)
                try:
                    value = display_data(engine, verified, device, change, expected)
                except SQLAlchemyError:
                    raise HTTPException(503) from None
                return JSONResponse(value, headers={"Cache-Control": "private, no-store",
                                                    "ETag": '"%d"' % value["revision"]})

            @v2.get("/display/{device}")
            def read_display(request: Request, device: str):
                return display_response(request, device)

            @v2.put("/display/{device}")
            async def save_display(request: Request, device: str):
                from .display import Layout
                _guard_origin(request, public_origin)
                if request.headers.get("content-type", "").split(";")[0] != "application/json":
                    raise HTTPException(415)
                create = request.headers.getlist("if-none-match")
                update = request.headers.getlist("if-match")
                if not ((create == ["*"] and not update) or
                        (not create and len(update) == 1 and update[0] != "*")):
                    raise HTTPException(428)
                data = bytearray()
                async for chunk in request.stream():
                    if len(data) + len(chunk) > 2048:
                        raise HTTPException(413)
                    data.extend(chunk)
                try:
                    layout = Layout.model_validate_json(bytes(data))
                except ValueError:
                    raise HTTPException(422) from None
                return await run_in_threadpool(display_response, request, device, layout, (create or update)[0])

            @v2.get("/daily")
            def read_daily(request: Request):
                return daily_response(request)

            @v2.post("/daily")
            async def save_template(request: Request):
                from .daily import Template, CategoryRule, Scenario, Review, Rules, Position, SignalSettings
                from pydantic import TypeAdapter
                _guard_origin(request, public_origin)
                if request.headers.get("content-type", "").split(";")[0] != "application/json":
                    raise HTTPException(415)
                data = bytearray()
                async for chunk in request.stream():
                    if len(data) + len(chunk) > 8192:
                        raise HTTPException(413)
                    data.extend(chunk)
                try:
                    change = TypeAdapter(Template | CategoryRule | Scenario | Review | Rules | Position | SignalSettings).validate_json(bytes(data))
                except ValueError:
                    raise HTTPException(422) from None
                return await run_in_threadpool(daily_response, request, change)

        @v2.post("/commands/cancel")
        async def cancel_v2_command(request: Request):
            return await cancel_command(request, v2=True)

        @v2.post("/commands")
        async def account_v2_commands(request: Request):
            _guard_origin(request, public_origin)
            is_sync = sync_write_marker(request)
            await run_in_threadpool(rate, request, "finance-write")
            verified = await run_in_threadpool(scope, request)
            if is_sync:
                require_sync(verified.user_id)
            try:
                body = await parse_v2_account_command(request, allow_budget=enable_budget_candidate,
                                                allow_goal=enable_goal_candidate,
                                                allow_planner=enable_account_reset_candidate and sync_allowed(verified.user_id))
            except FinanceCommandError as exc:
                return _finance_error(exc)

            # Recheck the actual SQLite FH session AFTER streamed request input.
            # A login/logout/revocation between the first check and commit
            # cannot post a transaction under a stale principal.
            def submit_with_fresh_session():
                current = scope(request)
                if current != verified:
                    raise HTTPException(status_code=401, detail="Сеанс изменился")
                budget = body["action"].startswith("budget.")
                goal = body["action"] == "goal.append"
                planner = body["action"].startswith("planner.")
                if is_sync or budget or goal or planner:
                    require_sync(current.user_id)
                if planner:
                    if request.headers.getlist("x-fh-expected-profile") != [str(current.profile_id)]:
                        raise HTTPException(status_code=403, detail="Финансовый профиль изменился")
                    return submit_account_command(
                        engine, scope=current, command=body,
                        if_match=request.headers.get("if-match", ""),
                        idempotency_key=request.headers.get("idempotency-key", ""),
                        allow_planner_candidate=True,
                    )
                if goal:
                    return submit_account_command(
                        engine, scope=current, command=body,
                        if_match=request.headers.get("if-match", ""),
                        idempotency_key=request.headers.get("idempotency-key", ""),
                        allow_goal_candidate=True,
                    )
                if budget:
                    return submit_account_command(
                        engine, scope=current, command=body,
                        if_match=request.headers.get("if-match", ""),
                        idempotency_key=request.headers.get("idempotency-key", ""),
                        allow_budget_candidate=True,
                    )
                return submit_account_v2_candidate(
                    engine, scope=current, command=body,
                    if_match=request.headers.get("if-match", ""),
                    idempotency_key=request.headers.get("idempotency-key", ""),
                )

            try:
                result = await run_in_threadpool(submit_with_fresh_session)
                return _finance_response(result)
            except FinanceCommandError as exc:
                return _finance_error(exc)
            except SQLAlchemyError:
                log.error("finance_v2_candidate_db_failed")
                return _finance_error(FinanceCommandError(
                    "service_unavailable", "Операция не подтверждена сервером", 503,
                ))

        if enable_bank_import_candidate:
            from backend.finance_api.bank_import_http_candidate import parse_bank_import_body
            from backend.finance_db.bank_import_candidate import (
                commit_bank_import_candidate, undo_bank_import_candidate,
                get_bank_import_history,
                get_bank_import_rows,
            )

            async def _handle_bank_request(request: Request, *, undo: bool):
                _guard_origin(request, public_origin)
                await run_in_threadpool(rate, request, "finance-write")
                verified = await run_in_threadpool(scope, request)
                try:
                    body = await parse_bank_import_body(request)
                except FinanceCommandError as exc:
                    return _finance_error(exc)

                def submit_from_fresh_session():
                    current = scope(request)
                    if current != verified:
                        raise HTTPException(status_code=401, detail="Сеанс изменился")
                    action = undo_bank_import_candidate if undo else commit_bank_import_candidate
                    return action(
                        engine, scope=current, request=body,
                        **({} if undo else {"allow_categories": enable_budget_candidate}),
                        if_match=request.headers.get("if-match", ""),
                        idempotency_key=request.headers.get("idempotency-key", ""),
                    )

                try:
                    return _finance_response(await run_in_threadpool(submit_from_fresh_session))
                except FinanceCommandError as exc:
                    return _finance_error(exc)
                except SQLAlchemyError:
                    log.error("bank_import_candidate_db_failed")
                    return _finance_error(FinanceCommandError(
                        "service_unavailable", "Импорт не подтверждён сервером", 503,
                    ))

            @v2.get("/bank-import/rows")
            def bank_import_rows(request: Request):
                rate(request, "finance-read")
                verified = scope(request)
                try:
                    if request.query_params:
                        raise FinanceCommandError(
                            "invalid_command", "Недопустимые параметры сверки", 422
                        )
                    return _finance_response(get_bank_import_rows(engine, scope=verified), bank_rows=True)
                except FinanceCommandError as exc:
                    return _finance_error(exc)
                except SQLAlchemyError:
                    log.error("bank_import_reconciliation_db_failed")
                    return _finance_error(FinanceCommandError(
                        "service_unavailable", "Сверка импортов недоступна", 503,
                    ))

            @v2.get("/bank-import/batches")
            def bank_import_history(request: Request):
                rate(request, "finance-read")
                verified = scope(request)
                try:
                    if not set(request.query_params).issubset({"cursor", "limit"}):
                        raise FinanceCommandError(
                            "invalid_command", "Недопустимые параметры истории", 422
                        )
                    before = (
                        _query_integer(request, "cursor", None, 1, (1 << 53) - 1)
                        if "cursor" in request.query_params else None
                    )
                    limit = _query_integer(request, "limit", 50, 1, 100)
                    return _finance_response(get_bank_import_history(
                        engine, scope=verified, before_revision=before, page_size=limit,
                    ))
                except FinanceCommandError as exc:
                    return _finance_error(exc)
                except SQLAlchemyError:
                    log.error("bank_import_history_db_failed")
                    return _finance_error(FinanceCommandError(
                        "service_unavailable", "История импорта недоступна", 503,
                    ))

            @v2.post("/bank-import/commit")
            async def bank_import_commit(request: Request):
                return await _handle_bank_request(request, undo=False)

            @v2.post("/bank-import/undo")
            async def bank_import_undo(request: Request):
                return await _handle_bank_request(request, undo=True)

        app.include_router(v2)
