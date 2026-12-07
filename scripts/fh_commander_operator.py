#!/usr/bin/env python3
"""Owner-installed, fixed-operation Financial Horizon production operator.

The unprivileged Commander receives only a separate sticky request directory.
No request contents, paths, commands, environment or release SHA are accepted.
The executable and approved source checkout remain private and root-owned.
"""
from __future__ import annotations

import argparse
import datetime as dt
import errno
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import stat
import subprocess
import sys
import tempfile

APPROVED_SHA = "e3a753d29c77537f429f5e08712bff060a192fce"
ORIGIN = "https://github.com/MikeMoore1337/financial-horizon.git"
AGENT = "hermes-commander-personal"
PRIVATE = Path("/opt/financial-horizon-operator-private")
QUEUE = Path("/opt/financial-horizon-operator")
CLAIMS = QUEUE / ".claims"
UNIT = "fh-commander-operator"
UNITS = Path("/etc/systemd/system")
ACTIONS = ("status", "publish-approved-backend", "telegram-diagnostic")
EXPECTED_DIFF = {"fh_auth/app.py", "fh_auth/exchange.py"}
SERVICES = ("fh-email-auth.service", "fh-finance-personal.service",
            "fh-finance-personal-backup.timer", "caddy.service")
REASONS = frozenset({
    "token_invalid_client", "token_invalid_grant", "token_invalid_scope",
    "token_invalid_request", "token_unauthorized_client",
    "token_unsupported_grant", "token_server_error", "token_unavailable",
    "token_rejected", "provider_rejected", "provider_error",
    "code_missing", "response_oversized", "response_malformed",
    "oidc_token_missing_or_invalid", "oidc_jwks_invalid", "oidc_issuer",
    "oidc_audience", "oidc_authorized_party", "oidc_expired",
    "oidc_issue_time", "oidc_nonce_missing", "oidc_nonce_mismatch",
    "oidc_subject_invalid", "oidc_signature_or_claims",
    "token_timeout", "token_transport", "jwks_timeout",
    "jwks_transport", "jwks_response", "transport_timeout",
    "transport_error", "account_conflict", "auth_storage", "internal_error",
})
SAFE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"


class Hold(RuntimeError):
    """Only fixed failure categories may appear in public receipts."""


# Extracted from the exact approved helper source. Only static categories
# are returned. Arbitrary exception messages and journal contents stay private.
HELPER_FAILURE_TYPES = frozenset({
    ("fh_finance_active_backend_upgrade", "Hold"),
    ("fh_finance_auth_source_rollout", "NoGo"),
    ("fh_finance_private_api_release", "NoGo"),
    ("fh_oauth_production_release", "Gate"),
})
HELPER_REASONS = frozenset({
    "ACTIVE_OAUTH_UI_FILES_MISSING",
    "ACTIVE_OAUTH_UI_SOURCE_MISMATCH",
    "ACTIVE_PWA_INCOMPLETE",
    "ACTIVE_STATIC_MANIFEST_INVALID",
    "ACTIVE_STATIC_MANIFEST_MISMATCH",
    "ACTIVE_STATIC_MANIFEST_MISSING",
    "ALL_THREE_PROTECTED_DROPINS_REQUIRED",
    "ANONYMOUS_AUTH_BASELINE_FAILED",
    "ATOMIC_TARGET_NOT_REGULAR",
    "AUTHORIZED_PRODUCTION_ROOT_REQUIRED",
    "AUTH_BACKEND_RESTART_FAILED",
    "AUTH_BACKUP_FK_FAILED",
    "AUTH_BACKUP_INTEGRITY_FAILED",
    "AUTH_DAEMON_RELOAD_FAILED",
    "AUTH_DB_NOT_ALLOWED",
    "AUTH_DB_PATH_MISMATCH",
    "AUTH_EXEC_ACCESS_LOG_NOT_DISABLED",
    "AUTH_EXEC_APP_UNEXPECTED",
    "AUTH_EXEC_BINDING_MISMATCH",
    "AUTH_EXEC_CONFLICTING_OPTIONS",
    "AUTH_EXEC_DUPLICATE_SWITCH",
    "AUTH_EXEC_LAYOUT_UNSUPPORTED",
    "AUTH_EXEC_NONNUMERIC_OPTION",
    "AUTH_EXEC_OPTION_MISSING_VALUE",
    "AUTH_EXEC_PROCESS_MISSING",
    "AUTH_EXEC_UNKNOWN_OR_DUPLICATE_OPTION",
    "AUTH_EXEC_UNSAFE_OPTION_VALUE",
    "AUTH_LAUNCH_ARGUMENTS_UNSUPPORTED",
    "AUTH_PID_UNAVAILABLE",
    "AUTH_PORT_INVALID",
    "AUTH_PORT_UNKNOWN",
    "AUTH_PROCESS_NOT_RUNNING",
    "AUTH_PROCESS_UNAVAILABLE",
    "AUTH_READY_TIMEOUT",
    "AUTH_RELEASE_LINK_CHANGED",
    "AUTH_RELEASE_LINK_DIVERGED",
    "AUTH_RELEASE_TEMP_LINK_EXISTS",
    "AUTH_RUNTIME_ENV_UNAVAILABLE",
    "AUTH_SCHEMA_MIGRATION_FAILED",
    "AUTH_SERVICE_NOT_RUNNING",
    "AUTH_SERVICE_USER_CHANGED",
    "AUTH_SOURCE_SERVICE_RESTART_FAILED",
    "AUTH_SYSTEMD_TYPE_UNKNOWN",
    "AUTH_SYSTEMD_TYPE_UNSUPPORTED",
    "AUTH_VENV_NOT_IDENTIFIED",
    "AUTH_WORKDIR_UNEXPECTED",
    "BACKEND_BACKUP_ALREADY_EXISTS",
    "BACKEND_COMPILE_FAILED",
    "BACKEND_LAYOUT_UNKNOWN",
    "BACKEND_ONLY_ACTION_REQUIRED",
    "BACKEND_RELEASE_ALREADY_EXISTS",
    "BACKEND_SOURCE_ALREADY_CURRENT",
    "BACKEND_SOURCE_DIRECTORY_MISSING",
    "BACKEND_SOURCE_PACKAGE_MISSING",
    "BACKUP_DIRECTORY_INVALID",
    "CADDY_CONCURRENT_EDIT_REQUIRES_MANUAL_REVIEW",
    "CADDY_CONFIG_MISSING",
    "CADDY_LIVE_PROXY_NOT_IDENTIFIED",
    "CADDY_ORIGINAL_BACKUP_CHANGED",
    "CADDY_SITE_NOT_UTF8",
    "CADDY_SITE_TOO_LARGE",
    "CADDY_SITE_UNREADABLE",
    "CADDY_SITE_UNSAFE",
    "COMMAND_OUTPUT_UNEXPECTED",
    "CURRENT_BACKEND_SOURCE_MISSING",
    "DROPIN_NOT_ASCII",
    "EXACT_COMMIT_SHA_REQUIRED",
    "EXACT_SHA_CI_INCOMPLETE",
    "EXACT_SHA_GITHUB_UNAVAILABLE",
    "EXACT_SHA_GITHUB_UNEXPECTED",
    "EXACT_SHA_INVALID",
    "EXACT_SHA_REQUIRED",
    "EXISTING_OAUTH_SOURCE_DROPINS_MISSING",
    "EXISTING_PYTHONPATH_UNEXPECTED",
    "FINANCE_AUTH_PYTHON_UNAVAILABLE",
    "FINANCE_BACKUP_TIMER_INACTIVE",
    "FINANCE_DROPIN_UNKNOWN_LAYOUT",
    "FINANCE_FEATURE_ALREADY_ENABLED",
    "FINANCE_LAUNCHER_UNAVAILABLE",
    "FINANCE_LOCAL_ROLLBACK_ROUTE_STILL_LIVE",
    "FINANCE_LOCAL_UNAUTHENTICATED_SECURITY_REGRESSION",
    "FINANCE_ORIGIN_ANONYMOUS_GUARD_FAILED",
    "FINANCE_PRIVATE_API_NOT_ENABLED",
    "FINANCE_PRIVATE_BACKUP_DIRECTORY_MISSING",
    "FINANCE_PROFILE_BACKUP_DIVERGED",
    "FINANCE_PROFILE_NAMESPACE_INVALID",
    "FINANCE_ROLLBACK_STILL_ACTIVE",
    "FINANCE_ROUTER_ALREADY_PUBLISHED",
    "FINANCE_ROUTE_GUARD_UNAVAILABLE",
    "FINANCE_RUNTIME_ALREADY_ENABLED",
    "FINANCE_RUNTIME_MUST_REMAIN_OFF",
    "FINANCE_SOURCE_DROPIN_ALREADY_EXISTS",
    "FINANCE_V2_ROUTER_ALREADY_PUBLISHED",
    "FOUR_OAUTH_PROVIDERS_NOT_ACTIVE",
    "GITHUB_ATTESTATION_INVALID",
    "GITHUB_ATTESTATION_UNAVAILABLE",
    "INSTALLED_LAUNCHER_CHANGED",
    "INVALID_EXACT_SHA",
    "ISOLATED_DEPENDENCIES_FAILED",
    "ISOLATED_DEPS_IMPORT_FAILED",
    "ISOLATED_DEPS_INSTALL_FAILED",
    "ISOLATED_PYTHONPATH_INVALID",
    "ISOLATED_SITE_PATH_INVALID",
    "ISOLATED_SITE_QUERY_FAILED",
    "ISOLATED_VENV_CREATION_FAILED",
    "ISOLATED_VENV_FAILED",
    "ISOLATED_VENV_PYTHON_MISSING",
    "ISOLATED_VENV_TARGET_INVALID",
    "LINK_ROUTE_ACTION_CONFLICT",
    "LINK_ROUTE_ANONYMOUS_GUARD",
    "LINK_ROUTE_BACKEND_UNAVAILABLE",
    "LINK_ROUTE_CADDY_UNSAFE",
    "LINK_ROUTE_CI_INCOMPLETE",
    "LINK_ROUTE_CONCURRENT_EDIT",
    "LINK_ROUTE_EXISTING_API_BASELINE",
    "LINK_ROUTE_FINANCE_COMMAND_GUARD",
    "LINK_ROUTE_HTTPS_FAILED",
    "LINK_ROUTE_HTTPS_STATUS",
    "LINK_ROUTE_LIVE_PROXY_UNRECOGNIZED",
    "LINK_ROUTE_OAUTH_BASELINE",
    "LINK_ROUTE_PR_CHANGED",
    "LINK_ROUTE_SOURCE_MISMATCH",
    "LINK_ROUTE_SOURCE_ORIGIN",
    "LIVE_AUTH_BASELINE_FAILED",
    "LIVE_AUTH_DB_INVALID",
    "LIVE_AUTH_DB_NOT_IDENTIFIED",
    "LIVE_AUTH_PORT_AMBIGUOUS",
    "LIVE_AUTH_PORT_UNSAFE",
    "LIVE_AUTH_PROCESS_UNREADABLE",
    "LIVE_AUTH_RELEASE_MISMATCH",
    "LIVE_AUTH_RESPONSE_TOO_LARGE",
    "LIVE_AUTH_RESPONSE_UNAVAILABLE",
    "LIVE_AUTH_RESPONSE_UNEXPECTED",
    "LIVE_DB_FOREIGN_KEYS",
    "LIVE_DB_INTEGRITY",
    "LIVE_DEPLOYMENT_CHANGED_DURING_STAGING",
    "LIVE_DROPIN_SET_CHANGED",
    "LIVE_FINANCE_CAPABLE_AUTH_SOURCE_REQUIRED",
    "LIVE_OAUTH_DROPIN_NOT_FOUND",
    "LIVE_OAUTH_PROVIDERS_INVALID",
    "LIVE_PYTHON_WITH_STAGED_DEPS_FAILED",
    "LIVE_UVICORN_ARGUMENTS_UNSAFE",
    "LOCAL_HTTP_BODY_TOO_LARGE",
    "LOCAL_HTTP_PROBE_UNAVAILABLE",
    "MIGRATION_BACKUP_INVALID",
    "MIGRATION_NOT_EFFECTIVE",
    "MIGRATION_SCHEMA_UNEXPECTED",
    "MIGRATION_SCRIPT_MISSING",
    "NATIVE_ROOT_ONLY",
    "NEW_AUTH_RUNTIME_UNREADABLE_BY_SERVICE_USER",
    "NEW_AUTH_SOURCE_IMPORT_MISMATCH",
    "NEW_RELEASE_ALREADY_EXISTS",
    "NODE_24_REQUIRED",
    "NOT_CURRENT_MAIN",
    "OAUTH_CREDENTIALS_NOT_STAGED",
    "OAUTH_DROPIN_NOT_PRESERVED_OR_SOURCE_ALREADY_ACTIVE",
    "OAUTH_FLAGS_NOT_DISABLED",
    "OAUTH_FLAGS_NOT_OFF",
    "OAUTH_PROVIDERS_BAD_JSON",
    "OAUTH_PROVIDERS_UNEXPECTED",
    "OAUTH_PROVIDER_REGRESSION",
    "OAUTH_PROVIDER_SET_CHANGED",
    "OAUTH_SERVICE_NOT_READY",
    "OAUTH_SYSTEMD_DROPIN_EXISTS",
    "OLD_RELEASE_REFERENCE_REMAINS",
    "OPS_CHECKOUT_DIRTY",
    "OPS_CHECKOUT_EXACT_SHA_REQUIRED",
    "ORIGIN_CA_DIR_UNSAFE",
    "ORIGIN_CA_FILE_UNSAFE",
    "ORIGIN_CA_HASH_MISMATCH",
    "ORIGIN_CA_UNAVAILABLE",
    "ORIGIN_FINANCE_ANONYMOUS_ACCESS_FAILED",
    "ORIGIN_HTTPS_PROBE_FAILED",
    "ORIGIN_TLS_TRUST_ANCHOR_CHANGED",
    "OWNER_CANARY_HANDLERS_UNRECOGNIZED",
    "PERSONAL_FINANCE_RUNTIME_NOT_IN_SOURCE",
    "POSTGRES_SYSTEMD_SHA_PIN_MISMATCH",
    "POST_RELEASE_DROPIN_DIVERGED",
    "PRIVATE_AUTH_BACKUP_DIRECTORY_REQUIRED",
    "PRIVATE_BACKUP_DIR_INVALID",
    "PRIVATE_FILE_LINK",
    "PRIVATE_FILE_MODE",
    "PRIVATE_FILE_NOT_REGULAR",
    "PRIVATE_FILE_PERMISSIONS",
    "PRODUCTION_AUTH_STORE_IS_CANARY",
    "PROTECTED_DROPIN_INVALID",
    "PROTECTED_DROPIN_UNAVAILABLE",
    "PROTECTED_FILE_PERMISSIONS_INVALID",
    "PROTECTED_FILE_TOO_LARGE",
    "PROTECTED_FILE_UNREADABLE",
    "PROTECTED_TARGET_ALREADY_EXISTS",
    "PROTECTED_WRITE_FAILED",
    "PUBLIC_CADDY_BAD_JSON",
    "PUBLIC_CADDY_HTTPS_FAILED",
    "PUBLIC_CADDY_HTTPS_STATUS",
    "PUBLIC_CADDY_PROVIDER_MISMATCH",
    "PUBLIC_LINK_MATCHER_UNRECOGNIZED",
    "PUBLIC_OAUTH_ROUTE_ALREADY_PRESENT",
    "PYTHON_312_REQUIRED",
    "RELEASE_ALREADY_STAGED",
    "RELEASE_CANDIDATE_ALREADY_EXISTS",
    "RELEASE_DIRECTORY_NOT_TRUSTED",
    "RELEASE_DIRECTORY_UNSAFE",
    "RELEASE_LINK_NOT_FOUND",
    "RELEASE_LINK_OUTSIDE_ROOT",
    "RELEASE_MAIN_CI_NOT_SUCCESSFUL",
    "RELEASE_NOT_CURRENT_MAIN",
    "RELEASE_PATH_DIVERGED",
    "RELEASE_PRIVATE_PYTHON_INVALID",
    "RELEASE_TARGET_INVALID",
    "RELEASE_TEMP_LINK_EXISTS",
    "REQUIRED_SERVICE_INACTIVE",
    "REQUIRED_SERVICE_UNAVAILABLE",
    "REQUIREMENTS_NOT_FOUND",
    "REQUIREMENTS_SOURCE_INVALID",
    "ROLLBACK_AUTH_RESTART_FAILED",
    "ROLLBACK_BACKUP_CORRUPT",
    "ROLLBACK_CONCURRENT_DROPIN_CHANGE",
    "ROLLBACK_DAEMON_RELOAD_FAILED",
    "ROLLBACK_EXPLICIT_ROOT_APPROVAL_REQUIRED",
    "ROLLBACK_ORIGINAL_UNKNOWN",
    "ROLLBACK_RELEASE_SYMLINK_CHANGED",
    "ROLLBACK_SOURCE_IS_NOT_CURRENT",
    "ROLLBACK_SYSTEMD_RELOAD_FAILED",
    "ROLLBACK_WRONG_SOURCE",
    "ROOT_OR_SHA_INVALID",
    "RUNTIME_ENV_DUPLICATE_KEY",
    "RUNTIME_ENV_IDENTITY_MISMATCH",
    "RUNTIME_ENV_INVALID",
    "RUNTIME_ENV_UNEXPECTED_KEYS_OR_FLAGS",
    "RUNTIME_PASSWORD_FORMAT_INVALID",
    "RUNTIME_SECRET_INVALID",
    "SERVICE_ACCOUNT_NOT_FOUND",
    "SERVICE_ACCOUNT_PRIVILEGED",
    "SERVICE_IDENTITY_UNSAFE",
    "SERVICE_METADATA_UNAVAILABLE",
    "SERVICE_USER_INVALID",
    "SERVICE_USER_PRIVILEGED",
    "SERVICE_USER_UNAVAILABLE",
    "SESSION_ENDPOINT_UNAVAILABLE",
    "SESSION_SECRET_INVALID",
    "SOURCE_ALREADY_INSTALLED",
    "SOURCE_ARCHIVE_TOO_LARGE",
    "SOURCE_ARCHIVE_UNEXPECTED",
    "SOURCE_CONTENT_MISSING",
    "SOURCE_DIRTY",
    "SOURCE_DROPIN_PATH_NOT_UNIQUE",
    "SOURCE_DROPIN_UNKNOWN_LAYOUT",
    "SOURCE_GIT_UNAVAILABLE",
    "SOURCE_INDEX_DIRTY",
    "SOURCE_RUNTIME_NOT_PERSONAL",
    "SOURCE_SHA_MISMATCH",
    "SOURCE_STATUS_UNAVAILABLE",
    "SOURCE_UNTRACKED_CHANGES",
    "STAGED_AUTH_IMPORT_AS_SERVICE_USER_FAILED",
    "STAGED_AUTH_PACKAGES_NOT_FOUND",
    "STAGED_AUTH_PACKAGE_PATH_INVALID",
    "STAGED_BACKEND_NOT_TRAVERSABLE",
    "STAGED_FINANCE_DEFAULT_OFF_FAILED",
    "STAGED_MANIFEST_INVALID",
    "STAGED_MANIFEST_MISSING",
    "STAGED_MODULE_IMPORT_",
    "STAGED_PACKAGE_NOT_READABLE_",
    "STAGED_PYTHONPATH_MISSING",
    "STAGED_PYTHON_UNAVAILABLE",
    "STAGED_PYTHON_UNTRUSTED",
    "STAGED_RELEASE_ACCESS_SCOPE_INVALID",
    "STAGED_RELEASE_NOT_OPERATOR_OWNED",
    "STAGED_RELEASE_NOT_OWNED_BY_OPERATOR",
    "STAGED_RELEASE_OWNERSHIP_SCOPE_INVALID",
    "STAGED_RELEASE_SHARED_HARDLINK",
    "STAGED_RELEASE_SPECIAL_FILE",
    "STAGED_SHARED_OR_UNTRUSTED_INODE",
    "STAGED_SOURCE_CHANGED",
    "STAGED_SOURCE_COPY_MISMATCH",
    "STAGED_SOURCE_NOT_FOUND",
    "STAGED_SOURCE_NOT_READABLE",
    "STAGED_SOURCE_NOT_TRAVERSABLE",
    "STAGED_SOURCE_SYMLINK_FORBIDDEN",
    "STAGED_VENV_NOT_EXECUTABLE",
    "STAGE_ONLY_CLEANUP_SCOPE_INVALID",
    "STAGE_ONLY_RELEASE_CHANGED",
    "STATIC_BUILD_INCOMPLETE",
    "STATIC_RELEASE_ALREADY_EXISTS",
    "SYMLINK_IN_BACKEND_SOURCE",
    "SYSTEMD_AUTH_LAUNCH_ARGUMENTS_UNSAFE",
    "SYSTEMD_DROPIN_DIRECTORY_MISSING",
    "SYSTEMD_EXECSTART_UNSAFE",
    "SYSTEMD_EXEC_ARGUMENT_UNSAFE",
    "SYSTEMD_RELEASE_PATH_INVALID",
    "TELEGRAM_START_UNAVAILABLE",
    "TRUSTED_LAUNCHER_DIRECTORY_REQUIRED",
    "UNEXPECTED_AUTH_SERVICE_USER",
    "UNEXPECTED_FINANCE_FEATURE_ALREADY_ENABLED",
    "UNEXPECTED_RELEASE_SOURCE",
    "UNEXPECTED_SOURCE_ORIGIN",
    "UNRECOGNIZED_CADDY_FINANCE_ROUTING",
    "UNTRUSTED_SOURCE",
    "USERS_SCHEMA_CUSTOMIZATION_UNEXPECTED",
})


def failure_reason(error):
    kind = (type(error).__module__, type(error).__name__)
    if isinstance(error, Hold):
        value = error.args[0] if len(error.args) == 1 else None
        return value if isinstance(value, str) and re.fullmatch(r"[A-Z_]{1,100}", value) else "OPERATION_HELD"
    if kind in HELPER_FAILURE_TYPES:
        value = error.args[0] if len(error.args) == 1 else None
        return value if isinstance(value, str) and value in HELPER_REASONS else "HELPER_FAILURE_UNCLASSIFIED"
    if isinstance(error, subprocess.TimeoutExpired):
        return "SUBPROCESS_TIMEOUT"
    if isinstance(error, OSError):
        code = errno.errorcode.get(error.errno)
        return "OS_" + code if isinstance(code, str) else "OS_ERROR"
    return "OPERATION_FAILED"


def now():
    return dt.datetime.now(dt.timezone.utc).isoformat()


def run(args, timeout=30, *, empty_journal_ok=False):
    env = {"PATH": SAFE_PATH, "LANG": "C", "HOME": str(PRIVATE),
           "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
           "GIT_TERMINAL_PROMPT": "0", "PYTHONDONTWRITEBYTECODE": "1"}
    result = subprocess.run(args, cwd="/", env=env, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            timeout=timeout, check=False)
    if result.returncode:
        # journalctl --grep exits 1 on an empty match set. Never treat a
        # permission, I/O or other reported journal failure as no matches.
        if (empty_journal_ok and result.returncode == 1
                and not result.stderr.strip()
                and result.stdout.strip() in (b"", b"-- No entries --")):
            return ""
        raise Hold("LOCAL_COMMAND_FAILED")
    return result.stdout.decode("utf-8").strip()


def require_dir(path, owner, mode=None, group=None):
    info = path.lstat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != owner
            or (mode is not None and stat.S_IMODE(info.st_mode) != mode)
            or (group is not None and info.st_gid != group)):
        raise Hold("UNEXPECTED_DIRECTORY_POLICY")


def new_file(path, content, mode):
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, mode)
    with os.fdopen(fd, "wb") as stream:
        os.fchmod(stream.fileno(), mode)
        stream.write(content)
        stream.flush()
        os.fsync(stream.fileno())


def receipt(operation, state, details, gid, queue=None):
    queue = QUEUE if queue is None else queue
    dest = queue / "results"
    require_dir(dest, os.geteuid(), 0o750, gid)
    if operation not in ACTIONS:
        raise Hold("UNKNOWN_OPERATION")
    data = {"operation": operation, "state": state, "utc": now(), **details}
    fd, filename = tempfile.mkstemp(prefix=".receipt-", dir=dest)
    try:
        with os.fdopen(fd, "wb") as stream:
            os.fchown(stream.fileno(), -1, gid)
            os.fchmod(stream.fileno(), 0o640)
            stream.write((json.dumps(data, sort_keys=True) + "\n").encode("ascii"))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(filename, dest / (operation + ".json"))
    finally:
        if os.path.exists(filename):
            os.unlink(filename)


def claim_marker(path, uid, claim_root=None):
    """Atomically move a fixed request into the private root before inspection.

    No request content is opened. An invalid directory is quarantined as-is,
    without following any entry. It cannot continuously retrigger the watcher.
    """
    # Keep the protected claim directory inside the same systemd bind mount:
    # renaming between separate ReadWritePaths mounts can fail with EXDEV.
    claim_root = CLAIMS if claim_root is None else claim_root
    slot = Path(tempfile.mkdtemp(prefix="claimed-", dir=claim_root))
    claimed = slot / "marker"
    try:
        try:
            path.rename(claimed)
        except FileNotFoundError:
            return False
        info = claimed.lstat()
        valid = (stat.S_ISREG(info.st_mode) and info.st_uid == uid
                 and info.st_nlink == 1 and info.st_size == 0
                 and stat.S_IMODE(info.st_mode) == 0o600)
        if stat.S_ISDIR(info.st_mode):
            raise Hold("REQUEST_DIRECTORY_REFUSED")
        claimed.unlink()  # unlink the entry, never follow a link
        if not valid:
            raise Hold("REQUEST_MARKER_REFUSED")
        return True
    finally:
        if not os.path.lexists(claimed):
            slot.rmdir()


def diagnostic_reason(journal):
    for line in reversed(journal.splitlines()):
        match = re.search(r"Telegram OAuth callback rejected reason=([a-z_]+)$", line)
        if match and match[1] in REASONS:
            return match[1]
    return "NO_FAILURE_RECORDED"


def helpers():
    checkout = PRIVATE / "source"
    require_dir(PRIVATE, 0, 0o700)
    require_dir(checkout, 0)
    if checkout.stat().st_mode & 0o022:
        raise Hold("CHECKOUT_NOT_PRIVATE")
    # Never import anything from the writable Commander tree.
    sys.path.insert(0, str(checkout / "scripts"))
    import fh_finance_active_backend_upgrade as release
    import fh_oauth_production_release as oauth
    release.REPO = release.source.REPO = checkout
    return release, release.source, oauth


def runtime_flags(source):
    return {k: v for k, v in source.safe_process()[1].items() if k.startswith("FH_")}


# The two requirement files are unchanged for this source-only release.
# Do not install or upgrade packages again. Copy only the trusted installed
# site-packages into a fresh venv created by the same base interpreter.
VENV_INFO = """import importlib.metadata as m,json,sys,sysconfig
p=sysconfig.get_path('purelib')
print(json.dumps({'prefix':sys.prefix,'purelib':p,
'platlib':sysconfig.get_path('platlib'),
'version':list(sys.version_info[:3]),'abi':sysconfig.get_config_var('SOABI'),
'platform':sysconfig.get_platform(),'base':sys.base_prefix,
'packages':sorted((d.metadata['Name'],d.version) for d in m.distributions(path=[p]))}))
"""


def venv_info(source, release_dir, *, as_user):
    venv = release_dir / ".finance-venv"
    python = source.verified_staged_python(release_dir)
    raw = source.checked(
        [str(python), "-I", "-B", "-c", VENV_INFO],
        cwd=release_dir / "backend", env=source.python_env(release_dir),
        as_user=as_user, timeout=30, code="OFFLINE_VENV_INSPECTION_FAILED",
    )
    try:
        info = json.loads(raw)
        site = Path(info["purelib"])
        if (info["prefix"] != str(venv) or not site.is_absolute()
                or info["platlib"] != str(site)
                or not site.is_relative_to(venv)
                or site.name != "site-packages"
                or site.resolve(strict=True) != site):
            raise ValueError()
        # The site tree and every component below the approved release
        # are immutable to the service identity and the Commander.
        for directory in (release_dir, venv, *[
                p for p in (site, *site.parents) if p.is_relative_to(venv)]):
            require_dir(directory, os.geteuid())
            if directory.stat().st_mode & 0o022:
                raise ValueError()
        if not isinstance(info["packages"], list):
            raise ValueError()
        return site, info
    except (ValueError, KeyError, TypeError, OSError):
        raise Hold("OFFLINE_VENV_LAYOUT_UNSAFE") from None


def dependency_manifest(site, owner=None):
    owner = os.geteuid() if owner is None else owner
    require_dir(site, owner)
    if site.stat().st_mode & 0o022:
        raise Hold("DEPENDENCY_TREE_UNTRUSTED")
    result = {}
    def traversal_error(error):
        raise Hold("DEPENDENCY_TREE_UNREADABLE") from None
    for root, dirs, files in os.walk(site, followlinks=False, onerror=traversal_error):
        for name in sorted(dirs + files):
            path = Path(root) / name
            info = path.lstat()
            if (info.st_uid != owner or info.st_mode & 0o022
                    or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode))
                    or (stat.S_ISREG(info.st_mode) and info.st_nlink != 1)):
                raise Hold("DEPENDENCY_TREE_UNTRUSTED")
            if stat.S_ISDIR(info.st_mode):
                continue
            if path.suffix == ".egg-link":
                raise Hold("EDITABLE_DEPENDENCY_REFUSED")
            if path.name == "direct_url.json":
                value = json.loads(path.read_text(encoding="utf-8"))
                if value.get("dir_info", {}).get("editable") is True:
                    raise Hold("EDITABLE_DEPENDENCY_REFUSED")
            if path.suffix == ".pth":
                for line in path.read_text(encoding="utf-8").splitlines():
                    line = line.strip()
                    if not line or line.startswith("#"):
                        continue
                    if line.startswith(("import ", "import\t")):
                        # Installed package bootstrap code remains exactly
                        # the same; it will execute only as the service user.
                        if str(site.parent.parent) in line:
                            raise Hold("DEPENDENCY_OLD_PATH_REFERENCE")
                    elif (Path(line).is_absolute()
                          or not (path.parent / line).resolve().is_relative_to(site)):
                        raise Hold("DEPENDENCY_OLD_PATH_REFERENCE")
            with path.open("rb") as stream:
                result[path.relative_to(site).as_posix()] = hashlib.file_digest(
                    stream, "sha256").hexdigest()
    return result


def stage_from_live(release, source, sha, old):
    if release.preflight(sha) != old:
        raise Hold("OFFLINE_STAGE_LIVE_SOURCE_CHANGED")
    target = release.release(sha)
    if os.path.lexists(target) or target == old:
        raise Hold("OFFLINE_STAGE_TARGET_EXISTS")
    before = source.source_files(old / "backend")
    candidate = source.source_files(source.REPO / "backend")
    changed = {p for p in before.keys() | candidate.keys()
               if before.get(p) != candidate.get(p)}
    if changed != EXPECTED_DIFF:
        raise Hold("UNEXPECTED_BACKEND_DIFF")
    old_site, old_info = venv_info(source, old, as_user=True)
    old_manifest = dependency_manifest(old_site)
    if not old_info["packages"] or not old_manifest:
        raise Hold("OFFLINE_DEPENDENCIES_EMPTY")
    old_umask = os.umask(0o022)
    created = False
    try:
        target.mkdir(mode=0o755)
        created = True
        shutil.copytree(source.REPO / "backend", target / "backend",
                        ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
        source.checked([sys.executable, "-m", "venv", "--without-pip", "--copies",
                        str(target / ".finance-venv")], timeout=120,
                       code="ISOLATED_VENV_FAILED")
        # No installed third-party packages are executed as root.
        new_site, empty_info = venv_info(source, target, as_user=False)
        keys = ("version", "abi", "platform", "base")
        if (any(old_info[k] != empty_info[k] for k in keys)
                or empty_info["packages"] or any(new_site.iterdir())):
            raise Hold("OFFLINE_VENV_ABI_MISMATCH")
        shutil.copytree(old_site, new_site, dirs_exist_ok=True, symlinks=False)
        if (dependency_manifest(new_site) != old_manifest
                or dependency_manifest(old_site) != old_manifest):
            raise Hold("OFFLINE_DEPENDENCY_HASH_MISMATCH")
        if source.source_files(target / "backend") != candidate:
            raise Hold("STAGED_SOURCE_CHANGED")
        new_file(target / "__finance_source.json", json.dumps(
            {"sha": sha, "source_hashes": candidate},
            separators=(",", ":"), sort_keys=True).encode("utf-8"), 0o600)
        source.grant_staged_service_read_access(target)
        _, new_info = venv_info(source, target, as_user=True)
        if (any(old_info[k] != new_info[k] for k in keys)
                or old_info["packages"] != new_info["packages"]):
            raise Hold("OFFLINE_DEPENDENCY_INVENTORY_MISMATCH")
        source.check_staged_import(sha, target, source.verified_staged_python(target))
        if (dependency_manifest(new_site) != old_manifest
                or dependency_manifest(old_site) != old_manifest):
            raise Hold("OFFLINE_DEPENDENCY_HASH_MISMATCH")
    except Exception:
        if created and target.is_dir() and not target.is_symlink():
            shutil.rmtree(target)
        raise
    finally:
        os.umask(old_umask)
    print("FH_OFFLINE_DEPENDENCIES=PASS")
    print("FH_ACTIVE_BACKEND_STAGED=PASS")
    print("FH_SERVICE_NOT_RESTARTED=YES")


def publish_approved(release, source, oauth, private=None):
    private = PRIVATE if private is None else private
    sha = APPROVED_SHA
    release.check_checkout(sha)
    old, target = release.live_state(), release.release(sha)
    current = source.source_files(old / "backend")
    candidate = source.source_files(source.REPO / "backend")
    changed = {p for p in current.keys() | candidate.keys()
               if current.get(p) != candidate.get(p)}
    if old == target:
        if changed:
            raise Hold("BACKEND_HASH_MISMATCH")
        oauth.verify_link_routes()
        return {"backend_sha": sha, "result": "ALREADY_PUBLISHED"}
    if changed != EXPECTED_DIFF:
        raise Hold("UNEXPECTED_BACKEND_DIFF")
    attempted = private / "publish-attempted"
    if os.path.lexists(attempted):
        raise Hold("PREVIOUS_PUBLISH_REQUIRES_OWNER_REVIEW")
    baseline = runtime_flags(source)
    oauth.link_routes_baseline()
    if not os.path.lexists(target):
        stage_from_live(release, source, sha, old)
    else:
        # A retained stage is not automatically trusted to have passed
        # the offline package verification. An owner must inspect it.
        raise Hold("PREEXISTING_STAGE_REQUIRES_OWNER_REVIEW")
    source.release_ready(sha)
    new_file(attempted, (sha + "\n").encode("ascii"), 0o600)
    # From here, a lost result must not trigger another source switch.
    try:
        release.publish(sha)
    except Exception:
        try:
            restored = release.live_state() == old and runtime_flags(source) == baseline
        except Exception:
            restored = False
        raise Hold("PUBLISH_FAILED_RESTORED" if restored
                   else "PUBLISH_REQUIRES_OWNER_REVIEW") from None
    try:
        if release.live_state() != target or runtime_flags(source) != baseline:
            raise Hold("RUNTIME_CHANGED")
        oauth.verify_link_routes()
    except Exception:
        try:
            release.rollback(sha)
            if release.live_state() != old or runtime_flags(source) != baseline:
                raise Hold("ROLLBACK_STATE_CHANGED")
        except Exception:
            raise Hold("ROLLBACK_REQUIRES_OWNER_REVIEW") from None
        raise Hold("POSTCHECK_ROLLED_BACK") from None
    return {"backend_sha": sha, "result": "DIAGNOSTICS_PUBLISHED",
            "runtime_preserved": True, "link_and_finance_guards": "PASS"}


def perform(operation):
    if operation == "telegram-diagnostic":
        journal = run(["/usr/bin/journalctl", "-u", SERVICES[0], "--since",
                       "30 minutes ago", "--grep=Telegram OAuth callback rejected reason=",
                       "-n", "30", "--quiet", "--no-pager", "-o", "cat"],
                      timeout=20, empty_journal_ok=True)
        return {"telegram_diagnostic": diagnostic_reason(journal)}
    release, source, oauth = helpers()
    if operation == "status":
        live = release.live_state()
        if not re.fullmatch(r"[a-f0-9]{40}", live.name):
            raise Hold("UNEXPECTED_BACKEND_SOURCE")
        # Repeated POST link/start probes consume the shared OAuth start
        # limiter even for anonymous users. Status must not use that budget.
        # Full link-route verification is retained after a source publication.
        oauth.link_routes_baseline()
        return {"backend_sha": live.name, "approved_sha": APPROVED_SHA,
                "services": "ACTIVE", "anonymous_guards": "PASS",
                "link_routes_verified": "NOT_RUN",
                "staged_release_exists": os.path.lexists(release.release(APPROVED_SHA)),
                "previous_publish_attempt": (PRIVATE / "publish-attempted").exists()}
    if operation == "publish-approved-backend":
        return publish_approved(release, source, oauth)
    raise Hold("UNKNOWN_OPERATION")


def serve():
    if os.geteuid() != 0:
        raise Hold("ROOT_OPERATOR_REQUIRED")
    agent = pwd.getpwnam(AGENT)
    require_dir(PRIVATE, 0, 0o700)
    require_dir(QUEUE, 0, 0o1770, agent.pw_gid)
    require_dir(QUEUE / "results", 0, 0o750, agent.pw_gid)
    require_dir(CLAIMS, 0, 0o700)
    for operation in ACTIONS:
        try:
            if not claim_marker(QUEUE / (operation + ".request"), agent.pw_uid):
                continue
        except Hold:
            receipt(operation, "REFUSED", {"reason": "REQUEST_INVALID"}, agent.pw_gid)
            continue
        receipt(operation, "RUNNING", {}, agent.pw_gid)
        try:
            details = perform(operation)
        except Exception as exc:
            receipt(operation, "HOLD", {"reason": failure_reason(exc)}, agent.pw_gid)
        else:
            receipt(operation, "PASS", details, agent.pw_gid)


def unit_text():
    service = f"""[Unit]
Description=Financial Horizon fixed-operation owner delegate
StartLimitIntervalSec=60
StartLimitBurst=8

[Service]
Type=oneshot
User=root
Group=root
UMask=0077
WorkingDirectory={PRIVATE}
Environment=PATH={SAFE_PATH}
Environment=HOME={PRIVATE}
Environment=PYTHONDONTWRITEBYTECODE=1
Environment=GIT_CONFIG_NOSYSTEM=1
Environment=GIT_CONFIG_GLOBAL=/dev/null
Environment=GIT_TERMINAL_PROMPT=0
Environment=LANG=C
ExecStart=/usr/bin/python3 -I -B {PRIVATE}/operator.py --serve
NoNewPrivileges=yes
PrivateTmp=yes
ProtectHome=yes
ProtectSystem=strict
ReadWritePaths={PRIVATE} {QUEUE} /opt/financial-horizon-auth /etc/systemd/system/fh-email-auth.service.d /var/backups/financial-horizon
TimeoutStartSec=15min
"""
    watcher = "[Unit]\nDescription=Watch only Financial Horizon approved operation markers\n\n[Path]\n"
    watcher += "".join(f"PathExists={QUEUE}/{action}.request\n" for action in ACTIONS)
    watcher += f"Unit={UNIT}.service\n\n[Install]\nWantedBy=multi-user.target\n"
    return service, watcher


def install():
    if os.geteuid() != 0:
        raise Hold("ROOT_INSTALL_REQUIRED")
    agent = pwd.getpwnam(AGENT)
    if agent.pw_uid <= 0 or agent.pw_gid <= 0:
        raise Hold("INVALID_AGENT_IDENTITY")
    for p in (Path("/opt"), UNITS):
        require_dir(p, 0)
        if p.stat().st_mode & 0o022:
            raise Hold("UNTRUSTED_PARENT")
    for p in (Path("/opt/financial-horizon-auth"),
              Path("/etc/systemd/system/fh-email-auth.service.d"),
              Path("/var/backups/financial-horizon")):
        require_dir(p, 0)
    service, watcher = UNITS / (UNIT + ".service"), UNITS / (UNIT + ".path")
    if any(os.path.lexists(p) for p in (PRIVATE, QUEUE, service, watcher)):
        raise Hold("OPERATOR_ALREADY_EXISTS_REVIEW_REQUIRED")
    for unit in (*SERVICES, "hermes-commander-personal-hermes.service"):
        run(["/usr/bin/systemctl", "is-active", "--quiet", unit])
    PRIVATE.mkdir(mode=0o700)
    checkout = PRIVATE / "source"
    try:
        run(["/usr/bin/git", "init", "-q", str(checkout)])
        run(["/usr/bin/git", "-C", str(checkout), "remote", "add", "origin", ORIGIN])
        run(["/usr/bin/git", "-C", str(checkout), "fetch", "--depth=1",
             "--no-tags", "origin", APPROVED_SHA], timeout=120)
        run(["/usr/bin/git", "-C", str(checkout), "-c", "core.hooksPath=/dev/null",
             "checkout", "--detach", APPROVED_SHA], timeout=60)
        if (run(["/usr/bin/git", "-C", str(checkout), "rev-parse", "HEAD"]) != APPROVED_SHA
                or run(["/usr/bin/git", "-C", str(checkout), "status", "--porcelain"])):
            raise Hold("APPROVED_CHECKOUT_INVALID")
        # No production modifications during installation.
        release, _, _ = helpers()
        release.check_checkout(APPROVED_SHA)
        new_file(PRIVATE / "operator.py", Path(__file__).read_bytes(), 0o600)
        QUEUE.mkdir(mode=0o700)
        CLAIMS.mkdir(mode=0o700)
        os.chmod(CLAIMS, 0o700)
        results = QUEUE / "results"
        results.mkdir(mode=0o750)
        os.chown(results, 0, agent.pw_gid)
        os.chmod(results, 0o750)
        os.chown(QUEUE, 0, agent.pw_gid)
        os.chmod(QUEUE, 0o1770)
        service_text, watcher_text = unit_text()
        new_file(service, service_text.encode("ascii"), 0o644)
        new_file(watcher, watcher_text.encode("ascii"), 0o644)
        run(["/usr/bin/systemd-analyze", "verify", str(service), str(watcher)], timeout=60)
        run(["/usr/bin/systemctl", "daemon-reload"])
        # Read-only initial health receipt before permitting requests.
        receipt("status", "PASS", perform("status"), agent.pw_gid)
        run(["/usr/bin/systemctl", "enable", "--now", UNIT + ".path"])
        run(["/usr/bin/systemctl", "is-active", "--quiet", UNIT + ".path"])
    except Exception:
        # Keep partially installed files for inspection; do not enable a failed install.
        try:
            run(["/usr/bin/systemctl", "disable", "--now", UNIT + ".path"])
        except Exception:
            pass
        raise Hold("INSTALL_HELD_INSPECT_BEFORE_RETRY") from None
    print("FH_COMMANDER_OPERATOR_INSTALLED=PASS")
    print("FH_COMMANDER_OPERATOR_QUEUE=" + str(QUEUE))
    print("FH_PRODUCTION_BACKEND_WRITE=NO")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--install", action="store_true")
    mode.add_argument("--serve", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        if args.install:
            install()
        else:
            serve()
    except Hold as exc:
        reason = str(exc)
        print("FH_COMMANDER_OPERATOR=HOLD")
        print("REASON=" + (reason if re.fullmatch(r"[A-Z_]{1,80}", reason)
                           else "OPERATION_HELD"))
        return 1
    except Exception:
        print("FH_COMMANDER_OPERATOR=HOLD")
        print("REASON=UNEXPECTED_FAILURE")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
