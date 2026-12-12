"""Synthetic tests for owner-only import activation. Never touch live services."""
from pathlib import Path
import sys

import pytest

pytest.importorskip("pwd")
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
try:
    import fh_finance_owner_import_238 as m
finally:
    sys.path.pop(0)


def fixture_caddy():
    routes = m.finance.ROUTES
    for name in ("read", "write"):
        old = (
            f"    handle @fh_finance_{name} {{\n"
            "        reverse_proxy 127.0.0.1:9138\n    }\n"
        )
        new = (
            f"    handle @fh_finance_{name} {{\n"
            "        reverse_proxy 127.0.0.1:9138 {\n"
            '            header_down Cache-Control "private, no-store, no-transform"\n'
            "        }\n    }\n"
        )
        assert routes.count(old) == 1
        routes = routes.replace(old, new)
    return ("site.example {\n" + routes + m.sync.ROUTES + m.bank.BANK_ROUTES
            + "    @fh_oauth_live_get {\n        method GET\n    }\n}\n").encode()


def test_patch_adds_only_four_private_paths_and_preserves_etags():
    original = fixture_caddy()
    updated = m.patch(original)
    assert updated.count(b"/api/finance/v1/import/") == 4
    assert b"/api/finance/v1/import/*" not in updated
    assert updated.count(b'header_down Cache-Control "private, no-store, no-transform"') == (
        original.count(b'header_down Cache-Control "private, no-store, no-transform"') + 2
    )
    start = updated.index(b"    @fh_personal_import_read")
    stop = updated.index(m.finance.CADDY_MARKER.encode())
    assert updated[:start] + updated[stop:] == original
    assert b"FH_FINANCE_IMPORT_RUNTIME" not in m.UNIT
    assert b"FH_FINANCE_OWNER_IMPORT_RUNTIME=on" in m.UNIT
    with pytest.raises((m.Hold, m.legacy.Hold)):
        m.patch(updated)
    with pytest.raises(m.Hold):
        m.patch(original + b" " * 8192)


def test_runtime_flags_are_independent_and_reset_aware(monkeypatch):
    env = {
        b"FH_FINANCE_RUNTIME_MODE": b"personal",
        b"FH_FINANCE_V2_RUNTIME": b"on",
        b"FH_FINANCE_IMPORT_RUNTIME": b"off",
        b"FH_FINANCE_SYNC_CREDENTIAL": b"on",
        b"FH_FINANCE_ACCOUNT_RESET_RUNTIME": b"on",
    }
    monkeypatch.setattr(m.sync, "live_environment", lambda: env)
    m.live_flags("off")
    env[m.FLAG.encode()] = b"on"
    m.live_flags("on")
    for flag in (b"FH_FINANCE_IMPORT_RUNTIME", b"FH_FINANCE_SYNC_CREDENTIAL",
                 b"FH_FINANCE_ACCOUNT_RESET_RUNTIME"):
        before = env[flag]
        env[flag] = b"on" if flag == b"FH_FINANCE_IMPORT_RUNTIME" else b"off"
        with pytest.raises(m.Hold):
            m.live_flags("on")
        env[flag] = before


def test_enable_requires_explicit_gate_before_preflight(monkeypatch):
    monkeypatch.delenv(m.APPROVAL, raising=False)
    monkeypatch.setattr(m, "preflight", lambda _: pytest.fail("must not reach preflight"))
    with pytest.raises(m.Hold, match="EXPLICIT_ENABLE"):
        m.enable("a" * 40)


def test_restore_never_overwrites_concurrent_change(monkeypatch):
    original = fixture_caddy()
    monkeypatch.setattr(m.finance, "caddy_snapshot", lambda: (b"other change", 0o644))
    monkeypatch.setattr(m.finance, "atomic_replace", lambda *a, **k: pytest.fail("must not write"))
    with pytest.raises(m.Hold, match="CONCURRENT_CADDY"):
        m.restore(original, m.patch(original), 0o644)
