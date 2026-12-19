"""#70: optional personal finance runtime never enables itself via default auth.

Only synthetic/CI settings; no real production URLs, accounts or secrets.
"""
from __future__ import annotations

from uuid import UUID
from fastapi.testclient import TestClient
import importlib
import os
import stat
from types import SimpleNamespace

import pytest

from backend.fh_email_auth.app import _personal_finance_runtime_options, create_app
from backend.fh_email_auth.config import Settings
from backend.fh_email_auth import SESSION_COOKIE
from backend.fh_email_auth.store import AuthStore


NAMESPACE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
FAKE_POSTGRES = "postgresql+psycopg://fh_finance_runtime:synthetic@127.0.0.1:54329/fh_finance_ci"


def test_sync_rollout_is_fail_closed_and_test_override_cannot_run_in_production(monkeypatch, tmp_path):
    monkeypatch.setenv('FH_FINANCE_RUNTIME_MODE', 'personal')
    monkeypatch.setenv('FH_FINANCE_V2_RUNTIME', 'on')
    monkeypatch.setenv('FH_FINANCE_PROFILE_NAMESPACE', NAMESPACE)
    monkeypatch.setenv('FH_FINANCE_DATABASE_URL', FAKE_POSTGRES)
    monkeypatch.delenv('FH_FINANCE_SYNC_CREDENTIAL', raising=False)
    options = _personal_finance_runtime_options()
    try:
        assert options['finance_sync_allowed_actor'] is None
    finally:
        options['finance_engine'].dispose()
    monkeypatch.setenv('FH_FINANCE_SYNC_CREDENTIAL', 'on')
    app_module = importlib.import_module('backend.fh_email_auth.app')
    monkeypatch.setattr(app_module, '_read_sync_actor_credential', lambda: 'a' * 32)
    options = _personal_finance_runtime_options()
    try:
        assert options['finance_sync_allowed_actor'] == 'a' * 32
    finally:
        options['finance_engine'].dispose()
    monkeypatch.setenv('FH_FINANCE_SYNC_CREDENTIAL', 'invalid')
    with pytest.raises(ValueError):
        _personal_finance_runtime_options()
    config = Settings(False, 'https://example.invalid', tmp_path / 'auth.sqlite',
                      '', '', '', '', 465, '', '', '', False)
    with pytest.raises(ValueError, match='isolated test app'):
        create_app(config=config, finance_sync_test_allow_all=True)


@pytest.mark.skipif(not hasattr(os, 'O_NOFOLLOW'), reason='systemd credential requires Unix')
def test_sync_actor_credential_is_private_and_rejects_wrong_permissions(monkeypatch):
    module = importlib.import_module('backend.fh_email_auth.app')
    monkeypatch.setenv('CREDENTIALS_DIRECTORY', '/run/credentials/fh-email-auth.service')
    for mode, valid in ((0o440, True), (0o444, False), (0o640, False)):
        info = SimpleNamespace(st_mode=stat.S_IFREG | mode, st_uid=0, st_gid=0,
                               st_nlink=1, st_size=32)
        with monkeypatch.context() as patch:
            patch.setattr(os, 'open', lambda *args: 123)
            patch.setattr(os, 'fstat', lambda fd: info)
            patch.setattr(os, 'read', lambda fd, size: b'a' * 32)
            patch.setattr(os, 'close', lambda fd: None)
            if valid:
                assert module._read_sync_actor_credential() == 'a' * 32
            else:
                with pytest.raises(ValueError, match='credential is invalid'):
                    module._read_sync_actor_credential()



def test_personal_email_credential_is_independent_and_fail_closed(monkeypatch):
    module = importlib.import_module('backend.fh_email_auth.app')
    calls = []

    def read(name):
        calls.append(name)
        return 'b' * 32

    monkeypatch.setattr(module, '_read_actor_credential', read)
    monkeypatch.delenv('FH_EMAIL_PERSONAL_LOGIN_ENABLED', raising=False)
    assert module._personal_email_runtime_options() == {}
    assert calls == []
    monkeypatch.setenv('FH_EMAIL_PERSONAL_LOGIN_ENABLED', 'true')
    assert module._personal_email_runtime_options() == {'personal_login_allowed_actor': 'b' * 32}
    assert calls == ['fh_email_personal_actor']

    def denied(name):
        raise ValueError('credential is unavailable')

    monkeypatch.setattr(module, '_read_actor_credential', denied)
    with pytest.raises(ValueError, match='credential is unavailable'):
        module._personal_email_runtime_options()


def test_default_auth_service_has_no_finance_routes_or_postgres_dependency(monkeypatch):
    for name in ("FH_FINANCE_RUNTIME_MODE", "FH_FINANCE_V2_RUNTIME",
                 "FH_FINANCE_PROFILE_NAMESPACE", "FH_FINANCE_IMPORT_RUNTIME",
                 "FH_FINANCE_BANK_IMPORT_RUNTIME"):
        monkeypatch.delenv(name, raising=False)
    assert _personal_finance_runtime_options() == {}


def test_personal_finance_runtime_requires_explicit_stable_scoped_settings(monkeypatch):
    monkeypatch.setenv("FH_FINANCE_RUNTIME_MODE", "personal")
    monkeypatch.setenv("FH_FINANCE_V2_RUNTIME", "on")
    monkeypatch.setenv("FH_FINANCE_PROFILE_NAMESPACE", NAMESPACE)
    monkeypatch.setenv("FH_FINANCE_DATABASE_URL", FAKE_POSTGRES)
    options = _personal_finance_runtime_options()
    try:
        assert options["finance_profile_namespace"] == UUID(NAMESPACE)
        assert options["enable_account_v2_candidate"] is True
        assert options["enable_import_candidate"] is False
        assert options["enable_bank_import_candidate"] is False
        assert options["finance_engine"].dialect.name == "postgresql"
        # SQLAlchemy engine construction is lazy; this test does not connect
        # or provision a database. DB+FH-session contract lives in #67 CI.
    finally:
        options["finance_engine"].dispose()
    monkeypatch.setenv("FH_FINANCE_V2_RUNTIME", "off")
    disabled = _personal_finance_runtime_options()
    try:
        assert disabled["enable_account_v2_candidate"] is False
        assert disabled["enable_import_candidate"] is False
        assert disabled["enable_bank_import_candidate"] is False
    finally:
        disabled["finance_engine"].dispose()


@pytest.mark.parametrize("mode,v2,namespace,url", [
    ("unknown", "off", NAMESPACE, FAKE_POSTGRES),
    ("off", "on", NAMESPACE, FAKE_POSTGRES),
    ("personal", "invalid", NAMESPACE, FAKE_POSTGRES),
    ("personal", "on", "", FAKE_POSTGRES),
    ("personal", "on", "00000000-0000-0000-0000-000000000000", FAKE_POSTGRES),
    ("personal", "on", "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA", FAKE_POSTGRES),
    ("personal", "on", NAMESPACE, ""),
    ("personal", "on", NAMESPACE, "sqlite:///private.sqlite"),
])
def test_personal_feature_never_falls_back_to_unsafe_configuration(
    monkeypatch, mode, v2, namespace, url,
):
    monkeypatch.setenv("FH_FINANCE_RUNTIME_MODE", mode)
    monkeypatch.setenv("FH_FINANCE_V2_RUNTIME", v2)
    monkeypatch.setenv("FH_FINANCE_PROFILE_NAMESPACE", namespace)
    monkeypatch.setenv("FH_FINANCE_DATABASE_URL", url)
    with pytest.raises(ValueError):
        _personal_finance_runtime_options()


def test_personal_import_requires_explicit_v2_and_refuses_default(monkeypatch):
    monkeypatch.setenv("FH_FINANCE_RUNTIME_MODE", "personal")
    monkeypatch.setenv("FH_FINANCE_V2_RUNTIME", "on")
    monkeypatch.setenv("FH_FINANCE_IMPORT_RUNTIME", "on")
    monkeypatch.setenv("FH_FINANCE_PROFILE_NAMESPACE", NAMESPACE)
    monkeypatch.setenv("FH_FINANCE_DATABASE_URL", FAKE_POSTGRES)
    enabled = _personal_finance_runtime_options()
    try:
        assert enabled["enable_account_v2_candidate"] is True
        assert enabled["enable_import_candidate"] is True
    finally:
        enabled["finance_engine"].dispose()
    monkeypatch.setenv("FH_FINANCE_V2_RUNTIME", "off")
    with pytest.raises(ValueError):
        _personal_finance_runtime_options()
    monkeypatch.setenv("FH_FINANCE_RUNTIME_MODE", "off")
    monkeypatch.setenv("FH_FINANCE_V2_RUNTIME", "on")
    with pytest.raises(ValueError):
        _personal_finance_runtime_options()
    monkeypatch.setenv("FH_FINANCE_RUNTIME_MODE", "personal")
    monkeypatch.setenv("FH_FINANCE_IMPORT_RUNTIME", "invalid")
    with pytest.raises(ValueError):
        _personal_finance_runtime_options()


def test_bank_import_runtime_requires_separate_opt_in_and_finance_v2(monkeypatch):
    """#69 import ON must NEVER implicitly enable the distinct #38 bank API."""
    monkeypatch.setenv("FH_FINANCE_RUNTIME_MODE", "personal")
    monkeypatch.setenv("FH_FINANCE_V2_RUNTIME", "on")
    monkeypatch.setenv("FH_FINANCE_IMPORT_RUNTIME", "on")
    monkeypatch.setenv("FH_FINANCE_PROFILE_NAMESPACE", NAMESPACE)
    monkeypatch.setenv("FH_FINANCE_DATABASE_URL", FAKE_POSTGRES)
    monkeypatch.delenv("FH_FINANCE_BANK_IMPORT_RUNTIME", raising=False)
    legacy = _personal_finance_runtime_options()
    try:
        assert legacy["enable_import_candidate"] is True
        assert legacy["enable_bank_import_candidate"] is False
    finally:
        legacy["finance_engine"].dispose()

    monkeypatch.setenv("FH_FINANCE_BANK_IMPORT_RUNTIME", "on")
    bank = _personal_finance_runtime_options()
    try:
        assert bank["enable_account_v2_candidate"] is True
        assert bank["enable_bank_import_candidate"] is True
    finally:
        bank["finance_engine"].dispose()

    monkeypatch.setenv("FH_FINANCE_V2_RUNTIME", "off")
    with pytest.raises(ValueError):
        _personal_finance_runtime_options()
    monkeypatch.setenv("FH_FINANCE_V2_RUNTIME", "on")
    monkeypatch.setenv("FH_FINANCE_RUNTIME_MODE", "off")
    with pytest.raises(ValueError):
        _personal_finance_runtime_options()

    monkeypatch.setenv("FH_FINANCE_RUNTIME_MODE", "personal")
    for unsafe in ("invalid", "ON", "", "true"):
        monkeypatch.setenv("FH_FINANCE_BANK_IMPORT_RUNTIME", unsafe)
        with pytest.raises(ValueError):
            _personal_finance_runtime_options()


def test_owner_import_mode_never_inherits_legacy_window_or_sync_credential(monkeypatch):
    module = importlib.import_module("backend.fh_email_auth.app")
    for name, value in {
        "FH_FINANCE_RUNTIME_MODE": "personal",
        "FH_FINANCE_V2_RUNTIME": "on",
        "FH_FINANCE_IMPORT_RUNTIME": "off",
        "FH_FINANCE_SYNC_CREDENTIAL": "on",
        "FH_FINANCE_ACCOUNT_RESET_RUNTIME": "on",
        "FH_FINANCE_PROFILE_NAMESPACE": NAMESPACE,
        "FH_FINANCE_DATABASE_URL": FAKE_POSTGRES,
        "FH_FINANCE_OWNER_IMPORT_RUNTIME": "off",
    }.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(module, "_read_sync_actor_credential", lambda: "a" * 32)
    disabled = _personal_finance_runtime_options()
    try:
        assert disabled.get("enable_owner_import_candidate", False) is False
        assert disabled["enable_import_candidate"] is False
    finally:
        disabled["finance_engine"].dispose()
    monkeypatch.setenv("FH_FINANCE_OWNER_IMPORT_RUNTIME", "on")
    enabled = _personal_finance_runtime_options()
    try:
        assert enabled["enable_owner_import_candidate"] is True
        assert enabled["enable_import_candidate"] is False
        assert enabled["finance_sync_allowed_actor"] == "a" * 32
    finally:
        enabled["finance_engine"].dispose()
    for name, value in (
        ("FH_FINANCE_RUNTIME_MODE", "off"), ("FH_FINANCE_V2_RUNTIME", "off"),
        ("FH_FINANCE_SYNC_CREDENTIAL", "off"), ("FH_FINANCE_ACCOUNT_RESET_RUNTIME", "off"),
        ("FH_FINANCE_IMPORT_RUNTIME", "on"), ("FH_FINANCE_OWNER_IMPORT_RUNTIME", "invalid"),
    ):
        with monkeypatch.context() as patch:
            patch.setenv(name, value)
            with pytest.raises(ValueError):
                _personal_finance_runtime_options()


def test_production_online_accounts_require_existing_v2_and_reset_fences(monkeypatch):
    module = importlib.import_module("backend.fh_email_auth.app")
    for key, value in {
        "FH_FINANCE_RUNTIME_MODE": "personal",
        "FH_FINANCE_V2_RUNTIME": "on",
        "FH_FINANCE_SYNC_CREDENTIAL": "on",
        "FH_FINANCE_ACCOUNT_RESET_RUNTIME": "on",
        "FH_FINANCE_OWNER_IMPORT_RUNTIME": "on",
        "FH_FINANCE_IMPORT_RUNTIME": "off",
        "FH_FINANCE_BUDGET_RUNTIME": "on",
        "FH_FINANCE_GOALS_RUNTIME": "on",
        "FH_FINANCE_PROFILE_NAMESPACE": NAMESPACE,
        "FH_FINANCE_DATABASE_URL": FAKE_POSTGRES,
    }.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setattr(module, "_read_sync_actor_credential", lambda: "a" * 32)
    options = _personal_finance_runtime_options()
    try:
        assert options["finance_account_online_enabled"] is True
        assert options["finance_sync_allowed_actor"] == "a" * 32
        assert options.get("finance_sync_test_allow_all", False) is False
    finally:
        options["finance_engine"].dispose()
    for key in ("FH_FINANCE_OWNER_IMPORT_RUNTIME", "FH_FINANCE_BUDGET_RUNTIME", "FH_FINANCE_GOALS_RUNTIME", "FH_FINANCE_ACCOUNT_RESET_RUNTIME"):
        monkeypatch.setenv(key, "off")
    options = _personal_finance_runtime_options()
    try:
        assert options["finance_account_online_enabled"] is False
    finally:
        options["finance_engine"].dispose()


def test_family_runtime_is_explicit_and_requires_complete_online_configuration(monkeypatch, tmp_path):
    module = importlib.import_module("backend.fh_email_auth.app")
    settings = {
        "FH_FINANCE_RUNTIME_MODE": "personal",
        "FH_FINANCE_V2_RUNTIME": "on",
        "FH_FINANCE_SYNC_CREDENTIAL": "on",
        "FH_FINANCE_ACCOUNT_RESET_RUNTIME": "readonly",
        "FH_FINANCE_IMPORT_RUNTIME": "off",
        "FH_FINANCE_OWNER_IMPORT_RUNTIME": "off",
        "FH_FINANCE_BANK_IMPORT_RUNTIME": "on",
        "FH_FINANCE_BUDGET_RUNTIME": "on",
        "FH_FINANCE_GOALS_RUNTIME": "on",
        "FH_FINANCE_PROFILE_NAMESPACE": NAMESPACE,
        "FH_FINANCE_DATABASE_URL": FAKE_POSTGRES,
    }
    for key, value in settings.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setattr(module, "_read_sync_actor_credential", lambda: "a" * 32)
    monkeypatch.delenv("FH_FINANCE_FAMILY_RUNTIME", raising=False)
    config = Settings(True, "https://example.invalid", tmp_path / "auth.sqlite",
                      "s" * 64, "test", "test", "smtp.invalid", 465, "test", "test",
                      "test@example.invalid", True)
    store = AuthStore(config.database_path)
    token = store.create_account("family-release@example.invalid")
    session = store.confirm_email(token, "Synthetic-family-release-password!")
    for flag in (None, "off", "on"):
        if flag is not None:
            monkeypatch.setenv("FH_FINANCE_FAMILY_RUNTIME", flag)
        options = _personal_finance_runtime_options()
        try:
            assert options["enable_family_candidate"] is (flag == "on")
            app = create_app(config=config, store=store, **options)
            routes = {getattr(route, "path", None) for route in app.routes}
            assert ("/api/finance/v2/spaces" in routes) is (flag == "on")
            assert ("/api/finance/v2/families" in routes) is (flag == "on")
            assert "/api/auth/email/finance/session" in routes
            with TestClient(app) as client:
                response = client.get("/api/finance/v2/spaces")
                assert response.status_code == (401 if flag == "on" else 404)
                assert "finance_family_spaces_v1" not in client.get("/api/auth/email/me").json()
                client.cookies.set(SESSION_COOKIE, session)
                me = client.get("/api/auth/email/me").json()
                assert me["authenticated"] is True
                assert me.get("finance_family_spaces_v1", False) is (flag == "on")
        finally:
            options["finance_engine"].dispose()
    for key, invalid in {
        "FH_FINANCE_RUNTIME_MODE": "off",
        "FH_FINANCE_V2_RUNTIME": "off",
        "FH_FINANCE_SYNC_CREDENTIAL": "off",
        "FH_FINANCE_ACCOUNT_RESET_RUNTIME": "off",
        "FH_FINANCE_IMPORT_RUNTIME": "on",
        "FH_FINANCE_BANK_IMPORT_RUNTIME": "off",
        "FH_FINANCE_BUDGET_RUNTIME": "off",
        "FH_FINANCE_GOALS_RUNTIME": "off",
    }.items():
        with monkeypatch.context() as patch:
            patch.setenv(key, invalid)
            with pytest.raises(ValueError):
                _personal_finance_runtime_options()
    for invalid in ("", "true", "ON", "invalid"):
        monkeypatch.setenv("FH_FINANCE_FAMILY_RUNTIME", invalid)
        with pytest.raises(ValueError, match="Invalid finance feature configuration"):
            _personal_finance_runtime_options()
