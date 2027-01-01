"""Synthetic localhost E2E origin: built Vite frontend and real FastAPI/SQLite."""
import os
import re
import sys
from uuid import UUID, uuid4
import tempfile
import threading
from pathlib import Path

import uvicorn
from fastapi import HTTPException, Request
from fastapi.responses import FileResponse, Response, JSONResponse

ROOT = Path(__file__).resolve().parents[2]
DIST = ROOT / "dist"
sys.path.insert(0, str(ROOT / "backend"))
from fh_email_auth.app import create_app
from fh_email_auth.config import Settings
from fh_email_auth.store import AuthStore
from fh_email_auth.security import limit_key
from fh_email_auth import SESSION_COOKIE
from reserves_stub import ReserveStub

ORIGIN = "http://127.0.0.1:8791"
PUBLIC_FILES = {
    "index.html",
    "account.html",
    "manifest.webmanifest",
    "theme-bootstrap.js",
    "styles.css",
    "account.css",
}
LEGACY_FILES = {
    "app.js", "account.js", "account-oauth.js", "auth-ui.js",
    "auth-session.js", "backup.js", "excel-import.js",
    "finance.js", "ledger-operations.js", "schedule.js", "state-migrations.js",
    "storage.js",
}
PUBLIC_SUFFIXES = {".js", ".css", ".svg", ".png", ".ico", ".webp", ".webmanifest"}


class SyntheticInbox:
    def __init__(self):
        self.items = []
        self.lock = threading.Lock()

    def send(self, email, purpose, token):
        if not email.endswith(".invalid"):
            raise ValueError("Synthetic email domains only")
        with self.lock:
            self.items.append((email, purpose, token))
        return True

    def latest(self, email, purpose):
        with self.lock:
            return next((t for e, p, t in reversed(self.items) if e == email and p == purpose), None)


def local_app(directory):
    if not (DIST / "sw.js").is_file():
        raise RuntimeError("E2E requires a real Vite dist; run npm run build first")

    config = Settings(
        enabled=True, public_origin=ORIGIN, database_path=directory / "auth.sqlite3",
        rate_secret="e2e-local-rate-secret-" + "a" * 48,
        turnstile_secret="e2e-local-only-secret", turnstile_sitekey="e2e-local-sitekey",
        smtp_host="smtp.test.invalid", smtp_port=465, smtp_username="synthetic",
        smtp_password="not-a-real-password", smtp_from="noreply@example.invalid",
        test_mode=True,
    )
    inbox = SyntheticInbox()
    store = AuthStore(config.database_path)
    real_finance = os.environ.get("FH_E2E_REAL_FINANCE") == "yes"
    account_only = real_finance and os.environ.get("FH_E2E_ACCOUNT_ONLY") == "yes"
    owner_email = None
    owner_actor = None
    if account_only:
        owner_email = "online-owner-" + uuid4().hex + "@example.invalid"
        token = store.create_account(owner_email)
        session = store.confirm_email(token, "Synthetic-test-passphrase-2026!")
        owner_actor = store.current(session)["id"]
    finance_args = {}
    if real_finance:
        from backend.finance_db.db import create_finance_engine
        finance_args = dict(
            finance_engine=create_finance_engine(),
            finance_profile_namespace=UUID("e15ea001-d512-4fb7-a0ee-e05b4df1d45e"),
            enable_account_v2_candidate=True,
            enable_family_candidate=account_only and os.environ.get('FH_E2E_FAMILY') == 'yes',
            enable_import_candidate=not account_only,
            enable_owner_import_candidate=account_only,
            # Only the disposable SQL E2E server opts into the #38 candidate.
            # The actual application startup defaults to OFF.
            enable_bank_import_candidate=True,
            enable_budget_candidate=True,
            enable_goal_candidate=True,
            enable_account_reset_candidate=os.environ.get("FH_E2E_ACCOUNT_RESET") == "yes",
            # Synthetic disposable actors only; production cannot opt into this.
            finance_sync_test_allow_all=not account_only,
            finance_account_online_enabled=account_only,
            finance_sync_allowed_actor=owner_actor,
        )
    app = create_app(
        config=config,
        store=store,
        mailer=inbox,
        **finance_args,
        captcha=lambda secret, token, origin, action: (
            secret == config.turnstile_secret
            and token == "e2e-" + action
            and origin == ORIGIN
        ),
    )
    sw_revision = {"value": 0}
    legacy_sw = {"enabled": False}
    # Only E2E-created, explicitly opted-in FH identities may receive the
    # synthetic finance stub. The ordinary local auth/test suite remains OFF.
    finance_stub_users = set()
    import_preview_stub_users = set()
    finance_requests = {}
    reserves_stub = ReserveStub()

    if account_only:
        from contextvars import ContextVar
        from datetime import datetime, timezone
        from backend.finance_db import ledger_service, automation, goal_service

        # The XLSX scenario freezes browser time. Keep its reversal on the same
        # day without changing the clock for concurrent requests or the database.
        payday_clock = ContextVar("payday_clock", default=False)

        class LedgerClock(datetime):
            @classmethod
            def now(cls, tz=None):
                if payday_clock.get() and tz is timezone.utc:
                    return datetime(*payday_clock.get(), 12, tzinfo=tz)
                return super().now(tz)

        ledger_service.datetime = automation.datetime = goal_service.datetime = LedgerClock

    @app.middleware("http")
    async def synthetic_import_capability(request: Request, call_next):
        # Only the explicitly opted-in, real AuthStore test identity can see
        # the simulated legacy preview capability. Never used with real SQL.
        if not real_finance and request.method == "GET" and request.url.path == "/api/auth/email/me":
            user = store.current(request.cookies.get(SESSION_COOKIE))
            if user and user["id"] in import_preview_stub_users:
                return JSONResponse({"authenticated": True, "user": user,
                                     "finance_legacy_import_v1": True},
                                    headers={"Cache-Control": "no-store"})
        if (account_only and request.method == "POST"
                and request.url.path in ("/api/finance/v2/commands","/api/finance/v2/automation")
                and request.headers.get("X-E2E-Payday-Clock") in ("december","distribution","rules","advance")):
            token = payday_clock.set({"december": (2026, 12, 30), "distribution": (2026, 12, 31),
                                      "rules": (2027, 4, 15), "advance": (2027, 4, 30)}
                                     [request.headers["X-E2E-Payday-Clock"]])
            try:
                return await call_next(request)
            finally:
                payday_clock.reset(token)
        return await call_next(request)

    @app.post("/api/finance/v1/__e2e__/synthetic-loan")
    def synthetic_loan(request: Request):
        # Test-only fixture, available solely in the isolated SQL E2E server.
        if not real_finance or request.headers.get("origin") != ORIGIN:
            raise HTTPException(404)
        user = store.current(request.cookies.get("fh_finance_session"))
        if not user or not user.get("email", "").endswith(".invalid"):
            raise HTTPException(401)
        from sqlalchemy import text
        from backend.finance_db.db import finance_transaction
        from backend.finance_db.ledger_service import derive_verified_scope
        scope = derive_verified_scope(user["id"], finance_args["finance_profile_namespace"])
        loan_id = uuid4()
        with finance_transaction(finance_args["finance_engine"], verified_user_id=user["id"],
                                 profile_id=scope.profile_id) as db:
            db.execute(text("""
                INSERT INTO loans
                  (profile_id,id,title,opening_minor,payment_minor,apr_basis_points,
                   term_months,due_day,as_of_date)
                VALUES (:p,:id,'Synthetic loan',50000,5000,1200,24,8,'2026-11-08')
            """), {"p": scope.profile_id, "id": loan_id})
        return {"id": str(loan_id)}

    @app.post("/__e2e__/personal-session")
    def synthetic_personal_session(response: Response, request: Request,
                                   enable_finance_stub: bool = False,
                                   enable_reserves_stub: bool = False,
                                   enable_transaction_stub: bool = False,
                                   enable_import_preview_stub: bool = False,
                                   new_account: bool = False):
        # This route exists only in the isolated localhost E2E ASGI app.
        # Create a genuine revocable FH session without consuming the shared
        # public registration rate quota or exposing a raw token in JSON.
        if real_finance and enable_import_preview_stub:
            raise HTTPException(422)
        if enable_reserves_stub and not enable_finance_stub:
            raise HTTPException(422)
        if enable_transaction_stub and not enable_reserves_stub:
            raise HTTPException(422)
        # Isolate tests running consecutively against the SAME disposable
        # localhost AuthStore. A previous browser project must not consume
        # the next test's finance quotas (HTTP 429). Do not change the
        # production FH limiter or exempt requests inside any single test.
        if real_finance:
            client_ip = request.client.host if request.client else "unknown"
            keys = tuple(
                limit_key(config.rate_secret, action + suffix, identity)
                for action in ("finance-session", "finance-read", "finance-write")
                for suffix, identity in (("-global", "all"), ("-ip", client_ip))
            )
            with store._db() as db:
                db.executemany("DELETE FROM counters WHERE key = ?", ((key,) for key in keys))
        if account_only and not new_account:
            session = store.login(owner_email, "Synthetic-test-passphrase-2026!")
        else:
            email = "personal-" + uuid4().hex + "@example.invalid"
            token = store.create_account(email)
            if not token:
                raise HTTPException(503)
            session = store.confirm_email(token, "Synthetic-test-passphrase-2026!")
        response.set_cookie(
            SESSION_COOKIE, session, path="/api/auth", httponly=True,
            samesite="lax", secure=False,
        )
        user = store.current(session)
        if enable_import_preview_stub:
            import_preview_stub_users.add(user["id"])
        if enable_finance_stub:
            finance_stub_users.add(user["id"])
            finance_requests[user["id"]] = {"session": 0, "state": 0}
        if enable_reserves_stub:
            reserves_stub.activate(user["id"], transaction=enable_transaction_stub)
            finance_requests[user["id"]]["commands"] = 0
        return {"authenticated": True, "user": user}


    @app.post("/api/auth/email/finance/session")
    def synthetic_finance_session(request: Request, response: Response):
        # Do not return finance data for unrelated E2E users, guests or
        # forged CSRF. This route exists ONLY in the localhost test server.
        user = store.current(request.cookies.get(SESSION_COOKIE))
        if (not user or user["id"] not in finance_stub_users or
                request.headers.get("origin") != ORIGIN):
            raise HTTPException(404)
        response.set_cookie(
            "fh_finance_session", request.cookies.get(SESSION_COOKIE),
            path="/api/finance/v1", httponly=True, secure=False, samesite="strict",
        )
        response.headers["Cache-Control"] = "private, no-store"
        if reserves_stub.exists(user["id"]):
            response.set_cookie(
                "fh_finance_session", request.cookies.get(SESSION_COOKIE),
                path="/api/finance/v2", httponly=True, secure=False, samesite="strict",
            )
        finance_requests[user["id"]]["session"] += 1
        return {"ok": True, "profile_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                "payment_guard_v1": reserves_stub.exists(user["id"])}

    @app.get("/api/finance/v1/state")
    def synthetic_finance_state(request: Request):
        token = request.cookies.get("fh_finance_session")
        user = store.current(token)
        if (not user or user["id"] not in finance_stub_users or
                request.query_params.get("limit_entities") != "5000"):
            raise HTTPException(404)
        finance_requests[user["id"]]["state"] += 1
        if reserves_stub.exists(user["id"]):
            body, etag = reserves_stub.snapshot(user["id"])
            return JSONResponse(body, headers={
                "ETag": etag, "Cache-Control": "private, no-store",
            })
        return JSONResponse({
            "schema_version": 1,
            "profile_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            "revision": 0, "currency": "RUB", "entities": [],
            "server_at": "2026-11-12T12:00:00+00:00",
        }, headers={"ETag": '"fh.1.0.0123456789abcdef"',
                    "Cache-Control": "private, no-store"})

    @app.post("/api/finance/v2/commands")
    async def synthetic_reserve_commands(request: Request):
        user = store.current(request.cookies.get("fh_finance_session"))
        if not user or not reserves_stub.exists(user["id"]) or real_finance:
            raise HTTPException(404)
        if request.headers.get("origin") != ORIGIN:
            raise HTTPException(403)
        command = await request.json()
        status, result, etag = reserves_stub.execute(
            user["id"], command, request.headers.get("if-match", ""),
            request.headers.get("idempotency-key", ""),
        )
        if status == 201:
            finance_requests[user["id"]]["commands"] += 1
        headers = {"Cache-Control": "private, no-store"}
        if etag:
            headers["ETag"] = etag
        return JSONResponse(result, status_code=status, headers=headers)

    @app.get("/__e2e__/finance-stub/receipt")
    def finance_stub_receipt(user_id: str):
        # Read-only test verification of server-received requests, never
        # tokens or financial data. Exists solely in tests/e2e/server.py.
        if user_id not in finance_requests:
            raise HTTPException(404)
        return finance_requests[user_id]

    @app.get("/__e2e__/ready")
    def ready():
        return {"ready": True, "backend": "FastAPI + SQLite", "frontend": "dist"}

    @app.get("/__e2e__/mail")
    def mail(email: str, purpose: str):
        if not email.endswith(".invalid") or purpose not in {
            "verify", "reset", "email-change", "email-changed"
        }:
            raise HTTPException(404)
        token = inbox.latest(email, purpose)
        if token is None:
            raise HTTPException(404)
        return {"token": token}

    @app.post("/__e2e__/sw-upgrade")
    def sw_upgrade():
        sw_revision["value"] += 1
        return {"revision": sw_revision["value"]}

    @app.post("/__e2e__/sw-version/{kind}")
    def sw_version(kind: str):
        if kind not in {"legacy", "vite"}:
            raise HTTPException(404)
        legacy_sw["enabled"] = kind == "legacy"
        return {"kind": kind}

    @app.get("/sw.js")
    def sw():
        source_path = ROOT / "sw.js" if legacy_sw["enabled"] else DIST / "sw.js"
        source = source_path.read_text(encoding="utf-8")
        if sw_revision["value"]:
            source = re.sub(
                r"^const CACHE='([^']+)';",
                lambda match: "const CACHE='" + match.group(1)
                + "-e2e-" + str(sw_revision["value"]) + "';",
                source, count=1, flags=re.MULTILINE,
            )
        return Response(
            source, media_type="application/javascript",
            headers={"Cache-Control": "no-store"},
        )

    @app.get("/{resource:path}")
    def static_frontend(resource: str, request: Request):
        resource = resource or "index.html"
        allowed = (
            resource in PUBLIC_FILES
            or resource in LEGACY_FILES
            or (
                resource.startswith("assets/")
                and Path(resource).suffix.lower() in PUBLIC_SUFFIXES
            )
        )
        if not allowed:
            raise HTTPException(404)
        base = ROOT if legacy_sw["enabled"] and (
            resource in PUBLIC_FILES | LEGACY_FILES
        ) else DIST
        if legacy_sw["enabled"] and resource in {"state-migrations.js", "app.js"}:
            base = ROOT / "legacy"
        target = (base / resource).resolve()
        if not target.is_relative_to(base.resolve()) or not target.is_file():
            raise HTTPException(404)
        account_only = real_finance and os.environ.get("FH_E2E_ACCOUNT_ONLY") == "yes"
        if resource == "account.html":
            contents = target.read_text(encoding="utf-8")
            if not account_only:
                contents = contents.replace('name="fh-finance-account-only" content="enabled"', 'name="fh-finance-account-only" content="disabled"')
            return Response(contents, media_type="text/html", headers={"Cache-Control": "no-store"})
        if resource == "index.html":
            # The localhost fixture deliberately starts in reserve-feature OFF
            # for all legacy coverage. Exact opt-in exercises the live v2 UI.
            # Production serves dist/index.html unchanged and does NOT use this.
            contents = target.read_text(encoding="utf-8")
            if not account_only or request.query_params.get("fh_previous_version_e2e") == "1":
                contents = contents.replace('name="fh-finance-account-only" content="enabled"', 'name="fh-finance-account-only" content="disabled"')
            on_flag = '<meta name="fh-finance-reserves" content="enabled">'
            off_flag = '<meta name="fh-finance-reserves" content="disabled">'
            if contents.count(on_flag) + contents.count(off_flag) != 1:
                raise HTTPException(503)
            bank_enabled = '<meta name="fh-finance-bank-import" content="enabled">'
            bank_disabled = '<meta name="fh-finance-bank-import" content="disabled">'
            if contents.count(bank_enabled) + contents.count(bank_disabled) != 1:
                raise HTTPException(503)
            sync_enabled = '<meta name="fh-finance-sync" content="enabled">'
            sync_disabled = '<meta name="fh-finance-sync" content="disabled">'
            if contents.count(sync_enabled) + contents.count(sync_disabled) != 1:
                raise HTTPException(503)
            # Only the disposable real-FH/PostgreSQL test server opts in.
            # The production static build keeps its independently reviewed flag.
            contents = contents.replace(
                sync_disabled if real_finance else sync_enabled,
                sync_enabled if real_finance else sync_disabled,
            )
            budget_enabled = '<meta name="fh-finance-budgets" content="enabled">'
            budget_disabled = '<meta name="fh-finance-budgets" content="disabled">'
            if contents.count(budget_enabled) + contents.count(budget_disabled) != 1:
                raise HTTPException(503)
            budget_test = real_finance and (account_only or request.query_params.get("fh_budgets_e2e") == "1")
            contents = contents.replace(
                budget_disabled if budget_test else budget_enabled,
                budget_enabled if budget_test else budget_disabled,
            )
            goal_enabled = '<meta name="fh-finance-goals" content="enabled">'
            goal_disabled = '<meta name="fh-finance-goals" content="disabled">'
            if contents.count(goal_enabled) + contents.count(goal_disabled) != 1:
                raise HTTPException(503)
            goal_test = real_finance and (account_only or request.query_params.get("fh_goals_e2e") == "1")
            contents = contents.replace(
                goal_disabled if goal_test else goal_enabled,
                goal_enabled if goal_test else goal_disabled,
            )
            analytics_enabled = '<meta name="fh-finance-analytics" content="enabled">'
            analytics_disabled = '<meta name="fh-finance-analytics" content="disabled">'
            if contents.count(analytics_enabled) + contents.count(analytics_disabled) != 1:
                raise HTTPException(503)
            analytics_test = account_only or request.query_params.get("fh_analytics_e2e") == "1"
            contents = contents.replace(
                analytics_disabled if analytics_test else analytics_enabled,
                analytics_enabled if analytics_test else analytics_disabled,
            )
            forecast_enabled = '<meta name="fh-finance-cashflow" content="enabled">'
            forecast_disabled = '<meta name="fh-finance-cashflow" content="disabled">'
            if contents.count(forecast_enabled) + contents.count(forecast_disabled) != 1:
                raise HTTPException(503)
            forecast_test = account_only or request.query_params.get("fh_cashflow_e2e") == "1"
            contents = contents.replace(
                forecast_disabled if forecast_test else forecast_enabled,
                forecast_enabled if forecast_test else forecast_disabled,
            )
            if real_finance and (
                contents.count(bank_enabled) != 1
                or contents.count('<meta name="fh-finance-accounts" content="enabled">') != 1
                or contents.count('<meta name="fh-finance-import" content="enabled">') != 1
            ):
                raise HTTPException(503)
            # Simulate a partial static rollback only in the isolated reset suite.
            if (real_finance and os.environ.get("FH_E2E_ACCOUNT_RESET") == "yes"
                    and request.query_params.get("fh_reset_accounts_off_e2e") == "1"):
                contents = contents.replace(
                    '<meta name="fh-finance-accounts" content="enabled">',
                    '<meta name="fh-finance-accounts" content="disabled">',
                )
            active = account_only or request.query_params.get("fh_reserves_e2e") == "1"
            contents = contents.replace(
                off_flag if active else on_flag,
                on_flag if active else off_flag,
            )
            # Localhost-only isolation: existing synthetic auth coverage
            # deliberately has NO live bank API. Even though the production
            # static release is ON, signed UI is suppressed in this fixture.
            # Real PostgreSQL browser tests retain the actual enabled flag.
            if not real_finance:
                contents = contents.replace(bank_enabled, bank_disabled)
            return Response(
                contents, media_type="text/html",
                headers={"Cache-Control": "no-store"},
            )
        return FileResponse(target)

    return app


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="financial-horizon-e2e-") as tmp:
        uvicorn.run(local_app(Path(tmp)), host="127.0.0.1", port=8791, log_level="warning")
