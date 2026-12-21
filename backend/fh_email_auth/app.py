"""Opt-in email registration with verified address, secure sessions, Turnstile and quotas.

All routes disabled unless all external SMTP + Turnstile settings are configured.
No OAuth and no financial database access.
"""
from __future__ import annotations

import logging
import hmac
import re
from typing import Callable
from fastapi import BackgroundTasks, FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from starlette.middleware.trustedhost import TrustedHostMiddleware
from urllib.parse import urlsplit
from pydantic import BaseModel, Field

from . import SESSION_COOKIE
from .config import Settings
from .security import normalize_email, valid_password, limit_key
from .store import AuthStore, Throttled, AuthFailure
from .turnstile import validate_token
from .mailer import Mailer

logger=logging.getLogger("fh.email_auth")
GENERIC_MESSAGE="Если адрес допускает действие, письмо с инструкцией будет отправлено."


class EmailRequest(BaseModel):
    email: str=Field(min_length=5,max_length=254)
    challenge: str=Field(min_length=1,max_length=2048)


class VerifyRequest(BaseModel):
    token: str=Field(min_length=32,max_length=256,pattern=r"^[A-Za-z0-9_-]+$")
    password: str=Field(min_length=12,max_length=128)


class LoginRequest(BaseModel):
    email: str=Field(min_length=5,max_length=254)
    password: str=Field(min_length=1,max_length=128)


class PersonalLoginRequest(LoginRequest):
    challenge: str=Field(min_length=1,max_length=2048)


class TokenRequest(BaseModel):
    token: str=Field(min_length=32,max_length=256,pattern=r"^[A-Za-z0-9_-]+$")


class PasswordChange(TokenRequest):
    password: str=Field(min_length=12,max_length=128)


class EmailChangeRequest(BaseModel):
    email: str=Field(min_length=5,max_length=254)
    password: str=Field(min_length=1,max_length=128)
    challenge: str=Field(min_length=1,max_length=2048)


def create_app(
    config: Settings|None=None,
    store: AuthStore|None=None,
    captcha: Callable[[str,str,str,str],bool]|None=None,
    mailer: Mailer|None=None,
    oauth_config=None,
    oauth_store=None,
    oauth_exchanger=None,
    finance_engine=None,
    finance_profile_namespace=None,
    enable_account_v2_candidate: bool=False,
    enable_import_candidate: bool=False,
    enable_owner_import_candidate: bool=False,
    enable_bank_import_candidate: bool=False,
    enable_budget_candidate: bool=False,
    enable_goal_candidate: bool=False,
    enable_account_reset_candidate: bool=False,
    enable_account_reset_write: bool=True,
    finance_sync_allowed_actor: str|None=None,
    finance_sync_test_allow_all: bool=False,
    finance_account_online_enabled: bool=False,
    enable_family_candidate: bool=False,
    personal_login_allowed_actor: str|None=None,
) -> FastAPI:
    config=config or Settings.from_env()
    if config.personal_login_enabled and (not isinstance(personal_login_allowed_actor,str) or
            re.fullmatch(r"[a-f0-9]{32}",personal_login_allowed_actor) is None or finance_sync_test_allow_all):
        raise ValueError("Personal email login requires the existing approved owner identity")
    if type(finance_sync_test_allow_all) is not bool or (finance_sync_test_allow_all and not config.test_mode):
        raise ValueError("Sync test rollout requires an isolated test app")
    if type(finance_account_online_enabled) is not bool or (finance_account_online_enabled and (
            finance_engine is None or not enable_account_v2_candidate or
            not enable_account_reset_candidate or finance_sync_test_allow_all)):
        raise ValueError("Online accounts require scoped PostgreSQL, v2 and reset fencing")
    if type(enable_owner_import_candidate) is not bool or (enable_owner_import_candidate and (
            finance_engine is None or enable_import_candidate or not enable_account_v2_candidate or
            not enable_account_reset_candidate or finance_sync_test_allow_all or
            not isinstance(finance_sync_allowed_actor, str) or
            re.fullmatch(r"[a-f0-9]{32}", finance_sync_allowed_actor) is None)):
        raise ValueError("Owner import requires exclusive private v2, reset fencing and one approved actor")
    app=FastAPI(title="Financial Horizon Email Auth", docs_url=None, redoc_url=None,
                openapi_url=None)
    app.add_middleware(TrustedHostMiddleware,allowed_hosts=[urlsplit(config.public_origin).hostname]+(["testserver"] if config.test_mode else []))
    if config.enabled:
        store=store or AuthStore(config.database_path)
    captcha=captcha or validate_token
    mailer=mailer or Mailer(config)

    @app.middleware("http")
    async def safe_headers(request:Request,call_next):
        if request.url.path.startswith("/api/auth/email") and request.method in ("POST","PUT","PATCH"):
            length=request.headers.get("content-length")
            if length and (not length.isdecimal() or int(length)>4096):
                return JSONResponse({"detail":"Слишком большой запрос"},status_code=413)
            if len(await request.body())>4096:
                return JSONResponse({"detail":"Слишком большой запрос"},status_code=413)
        response=await call_next(request)
        response.headers["Cache-Control"]=(
            "private, no-store" if request.url.path.startswith("/api/finance/")
            else "no-store"
        )
        response.headers["Referrer-Policy"]="no-referrer"
        response.headers["X-Content-Type-Options"]="nosniff"
        return response

    def require_enabled():
        if not config.enabled:
            raise HTTPException(status_code=404,detail="Регистрация отключена")

    def guard_origin(request:Request):
        if request.headers.get("origin")!=config.public_origin:
            raise HTTPException(status_code=403,detail="Недопустимый источник запроса")
        site=request.headers.get("sec-fetch-site")
        if site and site not in ("same-origin","none"):
            raise HTTPException(status_code=403,detail="Запрос с другого сайта")

    def throttle(request:Request,action:str,email:str|None=None,*,only_email:bool=False):
        if store is None:raise RuntimeError("Email AuthStore was not initialized")
        addr=request.client.host if request.client else "unknown"
        # Trust only ASGI peer IP; forwarding headers are not user-controlled identities.
        policy={
            "register":((6,3600),(2,86400)),
            "resend":((6,3600),(3,86400)),
            "reset":((6,3600),(3,86400)),
            "login":((30,3600),(10,3600)),
            "verify":((30,3600),None),
            "confirm":((20,3600),None),
            "logout":((60,3600),None),
            "logout-others":((10,3600),None),
            "change-email":((5,3600),(2,86400)),
            "change-confirm":((15,3600),None),
            "rotate":((6,3600),None),
            "finance-session":((20,3600),None),
            "finance-read":((300,3600),None),
            "finance-write":((100,3600),None),
            "family-invite":((20,3600),None),
            "family-code":((10,3600),None),
        }
        ip_policy,email_policy=policy[action]
        # Global quota must be consumed first, so distributed abusive IPs cannot
        # grow an unbounded number of individual counter rows.
        parts=[] if only_email else [
            (limit_key(config.rate_secret,action+"-global","all"),300,3600),
            (limit_key(config.rate_secret,action+"-ip",addr),*ip_policy)
        ]
        if only_email and (not email or not email_policy):
            raise RuntimeError("Email quota policy not configured")
        if email and email_policy:
            parts.append((limit_key(config.rate_secret,action+"-email",email),*email_policy))
        if action in ("family-invite", "family-code"):
            principal = store.current(request.cookies.get("fh_finance_session"))
            if principal is not None:
                parts.append((limit_key(config.rate_secret,action+"-actor",principal["id"]),*ip_policy))
        try:
            for key,limit,seconds in parts:store.limit(key,limit,seconds)
        except Throttled:
            raise HTTPException(status_code=429,detail="Слишком много попыток. Попробуйте позже.")

    def challenge(token:str,action:str):
        if not config.enabled:raise RuntimeError("Email registration not configured")
        if not captcha(config.turnstile_secret,token,config.public_origin,action):
            raise HTTPException(status_code=400,detail="Не удалось подтвердить защитную проверку")

    def cookie(response:Response,session:str):
        # Finance-cookie invalidation is enforced by the opted-in finance
        # adapter for EVERY session issuer, including OAuth callbacks.
        response.set_cookie(
            key=SESSION_COOKIE,value=session,path="/api/auth",max_age=7*86400,
            secure=not config.test_mode,httponly=True,samesite="lax"
        )

    def deliver(email:str,purpose:str,raw:str):
        # Stay below the external free relay's daily send allowance even under
        # distributed CAPTCHA abuse. No user identifiers enter the global key.
        try:
            if store is None:raise RuntimeError("Email AuthStore was not initialized")
            store.reserve_transactional_email(max_per_24h=80)
            result=mailer.send(email,purpose,raw)
            if result is False:raise RuntimeError("delivery failed")
        except Throttled:
            logger.warning("transactional_email_daily_budget_exceeded purpose=%s",purpose)
        except Exception:
            # Generic response prevents account probing through SMTP failures.
            # Resend endpoints allow recovery without exposing token to caller.
            logger.warning("transactional_email_delivery_failed purpose=%s",purpose)

    @app.get("/api/auth/email/config")
    def public_config():
        return {
            "enabled":config.enabled,
            "sitekey":config.turnstile_sitekey if config.enabled else "",
            "email_only":True,
            "capabilities":{"email_change":config.enabled,"rotate_session":config.enabled,"revoke_other_sessions":config.enabled}
        }

    @app.post("/api/auth/email/register",status_code=202)
    def register(request:Request,payload:EmailRequest,background:BackgroundTasks):
        require_enabled();guard_origin(request)
        try:
            email=normalize_email(payload.email)
        except ValueError as exc:
            raise HTTPException(status_code=422,detail=str(exc)) from None
        throttle(request,"register");challenge(payload.challenge,"register");throttle(request,"register",email,only_email=True)
        if store is None:raise RuntimeError("Email AuthStore was not initialized")
        try:
            raw=store.create_account(email)
        except ValueError as exc:
            raise HTTPException(status_code=422,detail=str(exc)) from None
        if raw:background.add_task(deliver,email,"verify",raw)
        return {"message":GENERIC_MESSAGE}

    @app.post("/api/auth/email/resend",status_code=202)
    def resend(request:Request,payload:EmailRequest,background:BackgroundTasks):
        require_enabled();guard_origin(request)
        try:email=normalize_email(payload.email)
        except ValueError:raise HTTPException(status_code=422,detail="Некорректный email") from None
        throttle(request,"resend");challenge(payload.challenge,"resend");throttle(request,"resend",email,only_email=True)
        if store is None:raise RuntimeError("Email AuthStore was not initialized")
        raw=store.email_action(email,"verify")
        if raw:background.add_task(deliver,email,"verify",raw)
        return {"message":GENERIC_MESSAGE}

    @app.post("/api/auth/email/verify")
    def verify(request:Request,payload:VerifyRequest,response:Response):
        require_enabled();guard_origin(request);throttle(request,"verify")
        if store is None:raise RuntimeError("Email AuthStore was not initialized")
        try:session=store.confirm_email(payload.token,payload.password)
        except (AuthFailure,ValueError):raise HTTPException(status_code=400,detail="Ссылка недействительна или пароль не подходит") from None
        # Revoke the prior cookie before replacing it with a new identity.
        prior=request.cookies.get(SESSION_COOKIE)
        if prior and prior!=session:store.logout(prior)
        cookie(response,session)
        return {"authenticated":True}

    def complete_password_login(request:Request,payload:LoginRequest,response:Response,*,personal:bool=False):
        require_enabled();guard_origin(request)
        if personal and not config.personal_login_enabled:
            raise HTTPException(status_code=404,detail="Личный вход отключён")
        try:email=normalize_email(payload.email)
        except ValueError:raise HTTPException(status_code=401,detail="Неверный email или пароль") from None
        if personal:
            throttle(request,"login")
            challenge(payload.challenge,"personal-login")
            throttle(request,"login",email,only_email=True)
        else:
            throttle(request,"login",email)
        if store is None:raise RuntimeError("Email AuthStore was not initialized")
        peer=request.client.host if request.client else "unknown"
        pair=limit_key(config.rate_secret,"login-backoff",peer+"\x00"+email)
        retry=store.login_retry_after(pair)
        if retry:
            raise HTTPException(status_code=429,detail="Слишком много попыток. Попробуйте позже.",
                                headers={"Retry-After":str(retry)})
        try:
            session=store.login(email,payload.password,allowed_user_id=personal_login_allowed_actor) if personal else store.login(email,payload.password)
        except AuthFailure:
            store.note_login_failure(pair)
            raise HTTPException(status_code=401,detail="Неверный email или пароль") from None
        store.clear_login_backoff(pair)
        # Revoke the prior cookie before replacing it with a new identity.
        prior=request.cookies.get(SESSION_COOKIE)
        if prior and prior!=session:store.logout(prior)
        cookie(response,session)
        return {"authenticated":True}

    @app.post("/api/auth/email/login")
    def login(request:Request,payload:LoginRequest,response:Response):
        return complete_password_login(request,payload,response)

    @app.get("/api/auth/email/personal-login-config")
    def personal_login_config():
        enabled=config.enabled and config.personal_login_enabled
        return {"mode":"personal-login","enabled":enabled,"sitekey":config.turnstile_sitekey if enabled else ""}

    @app.post("/api/auth/email/personal-login")
    def personal_login(request:Request,payload:PersonalLoginRequest,response:Response):
        return complete_password_login(request,payload,response,personal=True)

    @app.post("/api/auth/email/reset/request",status_code=202)
    def request_reset(request:Request,payload:EmailRequest,background:BackgroundTasks):
        require_enabled();guard_origin(request)
        try:email=normalize_email(payload.email)
        except ValueError:raise HTTPException(status_code=422,detail="Некорректный email") from None
        throttle(request,"reset");challenge(payload.challenge,"reset");throttle(request,"reset",email,only_email=True)
        if store is None:raise RuntimeError("Email AuthStore was not initialized")
        raw=store.email_action(email,"reset")
        if raw:background.add_task(deliver,email,"reset",raw)
        return {"message":GENERIC_MESSAGE}

    @app.post("/api/auth/email/reset/confirm")
    def confirm_reset(request:Request,payload:PasswordChange):
        require_enabled();guard_origin(request);throttle(request,"confirm")
        if store is None:raise RuntimeError("Email AuthStore was not initialized")
        try:
            store.reset_password(payload.token,payload.password)
        except (AuthFailure,ValueError):
            raise HTTPException(status_code=400,detail="Ссылка недействительна или пароль не подходит") from None
        return {"message":"Пароль обновлён. Войдите с новым паролем."}

    @app.post("/api/auth/email/change/request",status_code=202)
    def request_change(request:Request,payload:EmailChangeRequest,background:BackgroundTasks):
        require_enabled();guard_origin(request)
        if store is None:raise RuntimeError("Email AuthStore was not initialized")
        current=store.current(request.cookies.get(SESSION_COOKIE))
        if not current:
            raise HTTPException(status_code=401,detail="Войдите в аккаунт")
        # OAuth-only accounts have no verified mailbox or password to confirm.
        # Reject explicitly before the email quota uses current["email"].
        if not isinstance(current["email"],str) or not current["email"]:
            raise HTTPException(status_code=403,detail="Смена email недоступна для этого аккаунта")
        try:
            email=normalize_email(payload.email)
        except ValueError:
            raise HTTPException(status_code=422,detail="Некорректный email") from None
        throttle(request,"change-email")
        challenge(payload.challenge,"change-email")
        # Quota is bound to the existing principal, NOT the requested new address.
        throttle(request,"change-email",current["email"],only_email=True)
        try:
            token=store.request_email_change(request.cookies.get(SESSION_COOKIE),email,payload.password)
        except AuthFailure:
            raise HTTPException(status_code=401,detail="Неверный пароль или сеанс истёк") from None
        if token:
            background.add_task(deliver,email,"email-change",token)
        return {"message":GENERIC_MESSAGE}

    @app.post("/api/auth/email/change/confirm")
    def confirm_change(request:Request,payload:TokenRequest,response:Response,background:BackgroundTasks):
        require_enabled();guard_origin(request);throttle(request,"change-confirm")
        if store is None:raise RuntimeError("Email AuthStore was not initialized")
        try:
            session,old_email=store.confirm_email_change(request.cookies.get(SESSION_COOKIE),payload.token)
        except AuthFailure:
            raise HTTPException(status_code=400,detail="Ссылка недействительна или требуется вход в аккаунт") from None
        cookie(response,session)
        background.add_task(deliver,old_email,"email-changed","")
        return {"ok":True,"authenticated":True}

    @app.post("/api/auth/email/session/rotate")
    def rotate(request:Request,response:Response):
        require_enabled();guard_origin(request);throttle(request,"rotate")
        if store is None:raise RuntimeError("Email AuthStore was not initialized")
        try:
            session=store.rotate_session(request.cookies.get(SESSION_COOKIE))
        except AuthFailure:
            raise HTTPException(status_code=401,detail="Войдите в аккаунт") from None
        cookie(response,session)
        return {"ok":True,"authenticated":True}

    @app.get("/api/auth/email/me")
    def current(request:Request):
        if not config.enabled:return {"authenticated":False}
        if store is None:raise RuntimeError("Email AuthStore was not initialized")
        user=store.current(request.cookies.get(SESSION_COOKIE))
        return {"authenticated":bool(user),"user":user if user else None,
                **({"finance_family_spaces_v1":True} if user and finance_engine is not None
                   and enable_family_candidate else {}),
                **({"finance_reset_v1":True} if user and finance_engine is not None
                   and enable_account_reset_candidate else {}),
                **({"finance_legacy_import_v1":True} if user and finance_engine is not None
                   and enable_import_candidate else {}),
                **({"finance_owner_import_v1":True} if user and enable_owner_import_candidate
                   and (finance_account_online_enabled or hmac.compare_digest(user["id"], finance_sync_allowed_actor)) else {}),
                **({"finance_planner_link_v1":True} if user and finance_engine is not None
                   and enable_account_v2_candidate and enable_account_reset_candidate and (
                       finance_account_online_enabled or finance_sync_test_allow_all or (finance_sync_allowed_actor is not None
                           and hmac.compare_digest(user["id"], finance_sync_allowed_actor))) else {})}

    @app.post("/api/auth/email/logout-others")
    def logout_others(request:Request):
        require_enabled();guard_origin(request);throttle(request,"logout-others")
        if store is None:raise RuntimeError("Email AuthStore was not initialized")
        if not store.revoke_other_sessions(request.cookies.get(SESSION_COOKIE)):
            raise HTTPException(status_code=401,detail="Требуется вход в аккаунт")
        return {"ok":True}

    @app.post("/api/auth/email/logout")
    def logout(request:Request,response:Response):
        require_enabled();guard_origin(request);throttle(request,"logout")
        if store is None:raise RuntimeError("Email AuthStore was not initialized")
        store.logout(request.cookies.get(SESSION_COOKIE))
        response.delete_cookie(SESSION_COOKIE,path="/api/auth",
                               secure=not config.test_mode,httponly=True,samesite="lax")
        if finance_engine is not None:
            response.delete_cookie("fh_finance_session",path="/api/finance/v1",
                                   secure=not config.test_mode,httponly=True,samesite="strict")
        return {"ok":True}

    # The email application remains the only session and user authority.
    # No OAuth database migration occurs during normal startup.
    from fh_auth.config import Config as OAuthConfig
    from fh_auth.app import make_oauth_router
    from fh_auth.store import OAuthStore
    oauth_config = oauth_config or OAuthConfig.from_env()
    if oauth_config.enabled:
        if not config.enabled:
            raise ValueError("OAuth requires the existing email auth service")
        if (oauth_config.database_path.resolve(strict=False) !=
                config.database_path.resolve(strict=False) or
                oauth_config.public_url != config.public_origin):
            raise ValueError("OAuth and email auth must use one origin and SQLite database")
        oauth_store = oauth_store or OAuthStore(config.database_path)
    app.include_router(make_oauth_router(oauth_config, oauth_store, oauth_exchanger))
    if finance_engine is not None:
        if not config.enabled or store is None or finance_profile_namespace is None:
            raise ValueError("Finance API requires active auth and server profile namespace")
        # Finance routes are available only under explicit opt-in, never by default.
        from backend.finance_db.finance_router import mount_finance_routes

        mount_finance_routes(
            app, engine=finance_engine, namespace=finance_profile_namespace,
            public_origin=config.public_origin,
            auth_resolver=store.current, push_store=store,
            secure_cookie=not config.test_mode,
            rate_limiter=lambda request, action: throttle(request, action),
            enable_account_v2_candidate=enable_account_v2_candidate,
            enable_import_candidate=enable_import_candidate,
            enable_owner_import_candidate=enable_owner_import_candidate,
            enable_bank_import_candidate=enable_bank_import_candidate,
            enable_budget_candidate=enable_budget_candidate,
            enable_goal_candidate=enable_goal_candidate,
            enable_account_reset_candidate=enable_account_reset_candidate,
            enable_account_reset_write=enable_account_reset_write,
            sync_allowed_actor=finance_sync_allowed_actor,
            sync_test_allow_all=finance_sync_test_allow_all,
            account_online_enabled=finance_account_online_enabled,
            enable_family_candidate=enable_family_candidate,
            family_email_resolver=store.verified_family_recipient,
            family_code_resolver=store.consume_family_recipient_code,
            family_code_issuer=store.issue_family_recipient_code,
        )
    return app


def _read_actor_credential(name: str) -> str:
    """Read one explicitly supported service-private credential without exposing an actor ID."""
    if name not in ("fh_sync68_actor", "fh_email_personal_actor"):
        raise ValueError("Unsupported actor credential")
    import os
    import re
    import stat
    from pathlib import Path
    directory = os.environ.get("CREDENTIALS_DIRECTORY", "")
    if directory != "/run/credentials/fh-email-auth.service":
        raise ValueError("Sync rollout credential directory is unavailable")
    path = Path(directory) / name
    fd = None
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        info = os.fstat(fd)
        # systemd credentials are root-owned 0440 with a service-user ACL.
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_gid != 0 or
                stat.S_IMODE(info.st_mode) != 0o440 or info.st_nlink != 1 or info.st_size != 32):
            raise ValueError("Sync rollout credential is invalid")
        value = os.read(fd, 33).decode("ascii")
        if not re.fullmatch(r"[a-f0-9]{32}", value):
            raise ValueError("Sync rollout credential is invalid")
        return value
    except (OSError, UnicodeError):
        raise ValueError("Sync rollout credential is unavailable") from None
    finally:
        if fd is not None:
            os.close(fd)


def _read_sync_actor_credential() -> str:
    return _read_actor_credential("fh_sync68_actor")


def _personal_email_runtime_options() -> dict:
    """Personal email access never inherits or changes the financial actor."""
    import os
    if os.environ.get("FH_EMAIL_PERSONAL_LOGIN_ENABLED", "false") != "true":
        return {}
    return {"personal_login_allowed_actor": _read_actor_credential("fh_email_personal_actor")}


def _personal_finance_runtime_options() -> dict:
    """Explicit account finance route opt-in; default startup unchanged.

    This does not run migrations, unlock production secrets, enable public
    registration or claim recovery checks. The production operator must
    separately verify PostgreSQL, protected credentials and restore.
    """
    import os
    from uuid import UUID

    mode = os.environ.get("FH_FINANCE_RUNTIME_MODE", "off")
    v2_mode = os.environ.get("FH_FINANCE_V2_RUNTIME", "off")
    import_mode = os.environ.get("FH_FINANCE_IMPORT_RUNTIME", "off")
    owner_import_mode = os.environ.get("FH_FINANCE_OWNER_IMPORT_RUNTIME", "off")
    # #38 is independent of the #69 legacy import window. Never make bank
    # writes live by inheriting its existing production enablement.
    bank_import_mode = os.environ.get("FH_FINANCE_BANK_IMPORT_RUNTIME", "off")
    sync_mode = os.environ.get("FH_FINANCE_SYNC_CREDENTIAL", "off")
    budget_mode = os.environ.get("FH_FINANCE_BUDGET_RUNTIME", "off")
    goal_mode = os.environ.get("FH_FINANCE_GOALS_RUNTIME", "off")
    reset_mode = os.environ.get("FH_FINANCE_ACCOUNT_RESET_RUNTIME", "off")
    family_mode = os.environ.get("FH_FINANCE_FAMILY_RUNTIME", "off")
    if sync_mode not in ("off", "on"):
        raise ValueError("Invalid sync rollout configuration")
    if (mode not in ("off", "personal") or v2_mode not in ("off", "on")
            or import_mode not in ("off", "on") or owner_import_mode not in ("off", "on")
            or bank_import_mode not in ("off", "on") or budget_mode not in ("off", "on")
            or goal_mode not in ("off", "on") or reset_mode not in ("off", "readonly", "on")
            or family_mode not in ("off", "on")):
        raise ValueError("Invalid finance feature configuration")
    if mode == "off":
        if v2_mode != "off" or import_mode != "off" or owner_import_mode != "off" or bank_import_mode != "off" or sync_mode != "off" or budget_mode != "off" or goal_mode != "off" or reset_mode != "off" or family_mode != "off":
            raise ValueError("Finance v2/import requires enabled private finance runtime")
        return {}

    if budget_mode == "on" and (v2_mode != "on" or sync_mode != "on"):
        raise ValueError("Budget requires private v2 and owner-only sync")
    if goal_mode == "on" and (v2_mode != "on" or sync_mode != "on"):
        raise ValueError("Goals require private v2 and owner-only sync")
    if import_mode == "on" and v2_mode != "on":
        raise ValueError("Import requires explicitly enabled private finance v2")
    if owner_import_mode == "on" and (v2_mode != "on" or sync_mode != "on"
            or reset_mode == "off" or import_mode != "off"):
        raise ValueError("Owner import requires private v2, owner credential, reset fencing and legacy import OFF")
    if bank_import_mode == "on" and v2_mode != "on":
        raise ValueError("Bank import requires explicitly enabled private finance v2")
    if family_mode == "on" and (v2_mode != "on" or sync_mode != "on"
            or reset_mode == "off" or import_mode != "off" or bank_import_mode != "on"
            or budget_mode != "on" or goal_mode != "on"):
        raise ValueError("Family requires online accounts, reset fencing, bank import, budgets, goals and legacy import OFF")
    raw_namespace = os.environ.get("FH_FINANCE_PROFILE_NAMESPACE", "")
    try:
        namespace = UUID(raw_namespace)
    except (ValueError, TypeError, AttributeError):
        raise ValueError("Stable finance profile namespace is required") from None
    if str(namespace) != raw_namespace or namespace.int == 0:
        raise ValueError("Canonical non-zero finance namespace is required")
    url = os.environ.get("FH_FINANCE_DATABASE_URL", "")
    if not url.startswith("postgresql+psycopg://"):
        raise ValueError("Private PostgreSQL runtime connection is required")

    # Do not import the SQL runtime or require finance dependencies for the
    # existing email/OAuth service unless this private release flag is set.
    from backend.finance_db.db import create_finance_engine

    return {
        "finance_engine": create_finance_engine(url),
        "finance_profile_namespace": namespace,
        "enable_account_v2_candidate": v2_mode == "on",
        "enable_import_candidate": import_mode == "on",
        **({"enable_owner_import_candidate": True} if owner_import_mode == "on" else {}),
        "enable_bank_import_candidate": bank_import_mode == "on",
        "enable_family_candidate": family_mode == "on",
        "enable_budget_candidate": budget_mode == "on",
        **({"enable_goal_candidate": True} if goal_mode == "on" else {}),
        **({"enable_account_reset_candidate": True, "enable_account_reset_write": reset_mode == "on"}
           if reset_mode != "off" else {}),
        # #242: the already-approved online account transport is no longer a
        # one-actor rollout when v2 and reset/profile fencing are active. The
        # existing credential is still validated; the test override stays off.
        "finance_account_online_enabled": sync_mode == "on" and v2_mode == "on" and reset_mode != "off",
        "finance_sync_allowed_actor": _read_sync_actor_credential() if sync_mode == "on" else None,
    }


app=create_app(**_personal_finance_runtime_options(), **_personal_email_runtime_options())
