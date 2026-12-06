#!/usr/bin/env python3
"""Owner-installed, fixed-operation Financial Horizon production operator.

The unprivileged Commander receives only a separate sticky request directory.
No request contents, paths, commands, environment or release SHA are accepted.
The executable and approved source checkout remain private and root-owned.
"""
from __future__ import annotations

import argparse
import datetime as dt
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
        release.stage(sha)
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
        oauth.verify_link_routes()
        return {"backend_sha": live.name, "approved_sha": APPROVED_SHA,
                "services": "ACTIVE", "anonymous_guards": "PASS",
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
        except Hold as exc:
            reason = str(exc)
            # All Hold messages in this file are fixed codes. Reject anything else.
            reason = reason if re.fullmatch(r"[A-Z_]{1,80}", reason) else "OPERATION_HELD"
            receipt(operation, "HOLD", {"reason": reason}, agent.pw_gid)
        except Exception:
            # Never include an arbitrary exception or secret-bearing output.
            receipt(operation, "HOLD", {"reason": "OPERATION_FAILED"}, agent.pw_gid)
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
