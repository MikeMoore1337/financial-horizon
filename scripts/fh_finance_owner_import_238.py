#!/usr/bin/env python3
"""#238 independently gated owner import, after reviewed backend/schema release.

Keep #69 global import OFF. Never change the existing sync actor credential,
auth database, ledger, or browser data. Only the exact four import routes and
a separate systemd feature flag are affected. Production only after exact-main
CI and independent approval. No operation imports user financial data.
"""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import stat
import sys

import fh_finance_active_backend_upgrade as backend
import fh_finance_auth_source_rollout as source
import fh_finance_private_api_release as finance
import fh_finance_personal_import_window as legacy
import fh_finance_sync_routes_68 as sync
import fh_bank38_release as bank

FLAG = "FH_FINANCE_OWNER_IMPORT_RUNTIME"
DROPIN = sync.OWNER_DROPIN.parent / "99-owner-import-238.conf"
UNIT = ("[Service]\nEnvironment=" + FLAG + "=on\n").encode("ascii")
APPROVAL = "FH_OWNER_IMPORT_238"


class Hold(Exception):
    pass


def deny(code: str):
    raise Hold(code)


def backup_path(sha: str) -> Path:
    legacy.verified_sha(sha)
    return source.BACKUPS / ("fh-owner-import-238-" + sha + ".caddy.bak")


def patch(original: bytes) -> bytes:
    # Preserve the old exact rollback reader's supported size.
    if not isinstance(original, bytes) or not 0 < len(original) <= 8192:
        deny("OWNER_IMPORT_BACKUP_SIZE")
    raw = legacy.caddy_import_patch(original)
    old = (
        "    handle @fh_personal_import_write {\n"
        "        reverse_proxy 127.0.0.1:9138\n"
        "    }\n"
    ).encode()
    new = (
        "    handle @fh_personal_import_write {\n"
        "        reverse_proxy 127.0.0.1:9138 {\n"
        '            header_down Cache-Control "private, no-store, no-transform"\n'
        "        }\n"
        "    }\n"
    ).encode()
    if raw.count(old) != 1:
        deny("OWNER_IMPORT_HANDLER_UNEXPECTED")
    return raw.replace(old, new, 1)


def live_flags(expected: str) -> None:
    env = sync.live_environment()
    if (env.get(b"FH_FINANCE_RUNTIME_MODE") != b"personal"
            or env.get(b"FH_FINANCE_V2_RUNTIME") != b"on"
            or env.get(b"FH_FINANCE_IMPORT_RUNTIME") != b"off"
            or env.get(b"FH_FINANCE_SYNC_CREDENTIAL") != b"on"
            or env.get(b"FH_FINANCE_ACCOUNT_RESET_RUNTIME", b"off") not in (b"on", b"readonly")
            or env.get(FLAG.encode(), b"off") != expected.encode()):
        deny("OWNER_IMPORT_RUNTIME_FLAGS_UNEXPECTED")


def private_dirs() -> None:
    for directory in (source.BACKUPS, DROPIN.parent):
        info = directory.lstat()
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid != 0
                or stat.S_IMODE(info.st_mode) & 0o022):
            deny("OWNER_IMPORT_DIRECTORY_UNTRUSTED")
    if stat.S_IMODE(source.BACKUPS.stat().st_mode) != 0o700:
        deny("OWNER_IMPORT_BACKUP_DIRECTORY_NOT_PRIVATE")


def local_guard(expected: int) -> None:
    for path in ("manifest", "commit", "restore"):
        if finance.local_probe("/api/finance/v1/import/" + path,
                               method="POST", origin=finance.ORIGIN) != expected:
            deny("OWNER_IMPORT_LOCAL_GUARD")
    if finance.local_probe("/api/finance/v1/import/bank/rows") != expected:
        deny("OWNER_IMPORT_LOCAL_GUARD")


def public_closed() -> None:
    for path in ("manifest", "commit", "restore"):
        if finance.public_probe("/api/finance/v1/import/" + path,
                                method="POST", origin=finance.ORIGIN) != 404:
            deny("OWNER_IMPORT_PUBLIC_ROUTE_NOT_CLOSED")
    if finance.public_probe("/api/finance/v1/import/bank/rows") != 404:
        deny("OWNER_IMPORT_PUBLIC_ROUTE_NOT_CLOSED")


def preflight(sha: str) -> tuple[bytes, int]:
    backend.check_checkout(sha)
    if backend.live_state() != source.RELEASES / sha:
        deny("OWNER_IMPORT_BACKEND_EXACT_SHA_REQUIRED")
    if source.source_files(legacy.current_source()) != source.source_files(source.REPO / "backend"):
        deny("OWNER_IMPORT_SOURCE_DRIFT")
    private_dirs()
    legacy.launcher_ready()
    sync.owner_ready()
    sync.public_guards()
    bank.postgres_ready()
    live_flags("off")
    if DROPIN.exists() or DROPIN.is_symlink():
        deny("OWNER_IMPORT_DROPIN_ALREADY_EXISTS")
    original, mode = finance.caddy_snapshot()
    if mode & 0o022:
        deny("OWNER_IMPORT_CADDY_WRITABLE")
    patch(original)
    saved = backup_path(sha)
    if saved.exists() or saved.is_symlink():
        if finance.secure_file(saved, 0, 0o600) != original:
            deny("OWNER_IMPORT_BACKUP_MISMATCH")
    local_guard(404)
    public_closed()
    print("FH_OWNER_IMPORT_238_PREFLIGHT=PASS")
    return original, mode


def restart() -> None:
    finance.run(["systemctl", "daemon-reload"], error="OWNER_IMPORT_RELOAD_FAILED")
    legacy.restart_auth()


def restore(original: bytes, updated: bytes, mode: int) -> None:
    # Close only our exact route insertion. Never overwrite another change.
    current, current_mode = finance.caddy_snapshot()
    if current not in (original, updated) or current_mode != mode:
        deny("OWNER_IMPORT_CONCURRENT_CADDY_CHANGE")
    if DROPIN.exists() or DROPIN.is_symlink():
        if finance.secure_file(DROPIN, 0, 0o644) != UNIT:
            deny("OWNER_IMPORT_CONCURRENT_DROPIN_CHANGE")
    if current == updated:
        finance.atomic_replace(finance.CADDY, original, mode=mode)
    sync.reload_caddy()
    if DROPIN.exists():
        DROPIN.unlink()
    restart()
    live_flags("off")
    local_guard(404)
    public_closed()
    sync.public_guards()
    print("FH_OWNER_IMPORT_238_ROLLBACK=PASS")


def enable(sha: str) -> None:
    if os.environ.get(APPROVAL) != "ENABLE":
        deny("OWNER_IMPORT_EXPLICIT_ENABLE_REQUIRED")
    original, mode = preflight(sha)
    updated = patch(original)
    saved = backup_path(sha)
    backend.check_checkout(sha)
    source.backup_live_auth_db()
    if not saved.exists():
        finance.write_exclusive(saved, original, mode=0o600)
    if finance.secure_file(saved, 0, 0o600) != original:
        deny("OWNER_IMPORT_BACKUP_NOT_VERIFIED")
    if finance.caddy_snapshot() != (original, mode):
        deny("OWNER_IMPORT_CONCURRENT_CADDY_CHANGE")
    if DROPIN.exists() or DROPIN.is_symlink():
        deny("OWNER_IMPORT_CONCURRENT_DROPIN_CHANGE")
    try:
        finance.write_exclusive(DROPIN, UNIT, mode=0o644)
        restart()
        live_flags("on")
        local_guard(401)
        if finance.caddy_snapshot() != (original, mode):
            deny("OWNER_IMPORT_CONCURRENT_CADDY_CHANGE")
        finance.atomic_replace(finance.CADDY, updated, mode=mode)
        sync.reload_caddy()
        legacy.verify_enabled()
        sync.public_guards()
    except Exception:
        try:
            restore(original, updated, mode)
        except Exception:
            print("FH_OWNER_IMPORT_238_ROLLBACK=MANUAL_REVIEW_REQUIRED")
        raise
    print("FH_OWNER_IMPORT_238=ENABLED")
    print("FH_LEGACY_IMPORT_WINDOW=OFF")
    print("FH_FINANCIAL_WRITE=NOT_PERFORMED")


def disable(sha: str) -> None:
    if (os.geteuid() != 0 or os.getenv("GITHUB_ACTIONS") == "true"
            or os.environ.get(APPROVAL) != "DISABLE"):
        deny("OWNER_IMPORT_EXPLICIT_PRODUCTION_DISABLE_REQUIRED")
    private_dirs()
    original = finance.secure_file(backup_path(sha), 0, 0o600)
    current, mode = finance.caddy_snapshot()
    updated = patch(original)
    if current not in (updated, original):
        deny("OWNER_IMPORT_CONCURRENT_CADDY_CHANGE")
    restore(original, updated, mode)
    print("FH_OWNER_IMPORT_238=DISABLED")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sha", required=True)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--preflight", action="store_true")
    action.add_argument("--enable", action="store_true")
    action.add_argument("--disable", action="store_true")
    args = parser.parse_args()
    try:
        if args.preflight:
            preflight(args.sha)
        elif args.enable:
            enable(args.sha)
        else:
            disable(args.sha)
        return 0
    except (Hold, backend.Hold, source.NoGo, finance.NoGo, legacy.Hold, sync.Hold, bank.Hold) as exc:
        print("FH_OWNER_IMPORT_238=NO_GO")
        print("FAILURE_CODE=" + str(exc))
    except Exception:
        print("FH_OWNER_IMPORT_238=FAILED")
        print("FAILURE_CODE=UNEXPECTED_RUNTIME")
    return 1


if __name__ == "__main__":
    sys.exit(main())
