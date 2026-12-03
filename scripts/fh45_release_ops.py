#!/usr/bin/env python3
"""FH45 operator acceptance on the authorized fixed-capacity production VPS.

Uses the existing backend release and PostgreSQL backup/restore contracts.
No financial writes, public registration, new credentials or Docker pruning.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import sys
import tempfile
import time

import fh_finance_active_backend_upgrade as backend
import fh_finance_auth_source_rollout as source
import fh_finance_ops_repin as repin
import fh45_auth_backup as auth
import fh45_monitor as monitor

HOST = "vps1777112993"
REPO = source.REPO
SYSTEMD = Path("/etc/systemd/system")
LOCK = Path("/run/lock/fh45-operator.lock")
PG_BACKUPS = Path("/var/backups/financial-horizon-finance")
PG_HOME = Path("/etc/financial-horizon/finance/gnupg")
PG_ENV = Path("/etc/financial-horizon/finance/backup.env")
EMAIL_ENV = Path("/etc/financial-horizon/email-auth.env")
ALERT_ENV = Path("/etc/financial-horizon/cloudops-alert.env")
PG_IMAGE = "postgres:17@sha256:5b96f1a16bd9768b060dd2ffe55cb6225c4d9ef4d214a8b21eb08134869a97e4"
UNITS = ("fh-auth-encrypted-backup.service", "fh-auth-encrypted-backup.timer",
         "fh-cloudops-monitor.service", "fh-cloudops-monitor.timer")
TIMERS = tuple(name for name in UNITS if name.endswith(".timer"))
GIB = 1024**3


class Hold(ValueError):
    pass


def require(condition, reason):
    if not condition:
        raise Hold(reason)


def command(*args, timeout=30, env=None):
    return source.checked(list(args), timeout=timeout, env=env,
                          code="FH45_OPERATOR_COMMAND_FAILED")


def disk_gate(paths):
    for path in paths:
        fs = os.statvfs(path)
        require(fs.f_blocks > 0 and fs.f_bavail * fs.f_frsize >= 5*GIB
                and 5*fs.f_bavail >= fs.f_blocks, "DISK_RELEASE_HEADROOM_REQUIRED")


def private_text(path):
    auth.private(path, directory=False, mode=0o600)
    require(path.stat().st_nlink == 1 and path.stat().st_size <= 65536,
            "PRIVATE_CONFIG_INVALID")
    return path.read_text(encoding="utf-8")


def backup_environment():
    result = {}
    for line in private_text(PG_ENV).splitlines():
        key, sep, value = line.partition("=")
        require(sep and key not in result, "PG_BACKUP_ENV_INVALID")
        result[key] = value
    require(set(result) == {"FH_FINANCE_GPG_RECIPIENT", "FH_FINANCE_GPG_HOME",
                            "FH_FINANCE_BACKUP_DIR"}
            and re.fullmatch(r"[a-fA-F0-9]{40}", result["FH_FINANCE_GPG_RECIPIENT"])
            and result["FH_FINANCE_GPG_HOME"] == str(PG_HOME)
            and result["FH_FINANCE_BACKUP_DIR"] == str(PG_BACKUPS), "PG_BACKUP_ENV_INVALID")
    auth.private(PG_HOME, directory=True, mode=0o700)
    auth.private(PG_BACKUPS, directory=True, mode=0o700)
    return {**os.environ, **result}


def preflight(sha, *, installed_pin=False):
    require(os.geteuid() == 0 and socket.gethostname() == HOST
            and os.environ.get("GITHUB_ACTIONS") != "true", "AUTHORIZED_HOST_REQUIRED")
    source.versioned_sha(sha)
    disk_gate((Path("/"), source.RELEASES, PG_BACKUPS.parent,
               Path("/srv/financial-horizon-finance/pgdata")))
    # Existing validator checks root-owned start.env, exact checkout/origin,
    # exact-main CI, unchanged PostgreSQL source, running services and last backup.
    _, current_pin = repin.validate(sha)
    if installed_pin:
        require(current_pin == sha, "FINANCE_OPS_REPIN_REQUIRED")
    backup_environment()
    gc = monitor.shared_gc_status()
    require(gc["timer_active"] is True and gc["last_result_ok"] is True
            and gc["in_progress"] is False, "SHARED_DOCKER_GC_NOT_VERIFIED")
    print("FH45_OPERATOR_PREFLIGHT=PASS")


def unit_payloads():
    return {name: (REPO / "deploy/cloudops/systemd" / name).read_bytes() for name in UNITS}


def exact_unit(path, content):
    if not path.exists() and not path.is_symlink():
        return False
    auth.private(path, directory=False, mode=0o644)
    require(path.stat().st_nlink == 1 and path.read_bytes() == content,
            "EXISTING_UNIT_DIFFERS")
    return True


def install_units(payloads, root=SYSTEMD):
    # Validate all existing files before creating any. No replacement.
    missing = [name for name, content in payloads.items()
               if not exact_unit(root / name, content)]
    created = []
    try:
        for name in missing:
            path = root / name
            fd, tempname = tempfile.mkstemp(prefix=".fh45-unit-", dir=root)
            try:
                with os.fdopen(fd, "wb") as file:
                    os.fchmod(file.fileno(), 0o644)
                    file.write(payloads[name])
                    file.flush()
                    os.fsync(file.fileno())
                # Atomic publication, no clobber, even if a concurrent install occurs.
                os.link(tempname, path)
                created.append(name)
            finally:
                Path(tempname).unlink(missing_ok=True)
        auth.fsync_dir(root)
        command("systemd-analyze", "verify", *[str(root / name) for name in payloads])
        command("systemctl", "daemon-reload")
        return created
    except Exception:
        # Only files created by this invocation, never an older installed unit.
        for name in reversed(created):
            if exact_unit(root / name, payloads[name]):
                (root / name).unlink()
        auth.fsync_dir(root)
        command("systemctl", "daemon-reload")
        raise


def pg_archives():
    found = {}
    pattern = monitor.BACKUPS[0][1]
    for path in PG_BACKUPS.iterdir():
        if pattern.fullmatch(path.name):
            auth.private(path, directory=False, mode=0o600)
            info = path.stat()
            require(info.st_nlink == 1 and info.st_size >= 32, "PG_ARCHIVE_INVALID")
            found[path.name] = info.st_mtime
    return found


def verify_restore_image():
    # A registry manifest digest is not necessarily the local image config ID
    # (classic Docker and containerd use different identities). Prove the exact
    # pinned reference locally and match the actual live PostgreSQL image ID.
    raw = command("docker", "image", "inspect", "--format",
                  "[{{json .Id}},{{json .RepoDigests}}]", PG_IMAGE)
    image_id, digests = json.loads(raw)
    pinned_digest = PG_IMAGE.partition("@")[2]
    allowed = {name+"@"+pinned_digest for name in
               ("postgres", "library/postgres", "docker.io/library/postgres")}
    require(isinstance(image_id, str) and re.fullmatch(r"sha256:[a-f0-9]{64}", image_id)
            and isinstance(digests, list) and all(isinstance(d,str) for d in digests)
            and bool(allowed.intersection(digests)), "RESTORE_IMAGE_PIN_NOT_PROVEN")
    raw = command("docker", "container", "inspect", "--format",
                  "[{{json .Image}},{{json .Config.Image}}]", "fh-finance-postgres")
    actual, configured = json.loads(raw)
    require(actual == image_id and configured == PG_IMAGE, "RESTORE_IMAGE_LIVE_MISMATCH")


def pg_backup_restore(env):
    # Require the immutable image already available; never fetch a new image.
    verify_restore_image()
    before = pg_archives()
    start = time.time()
    command("systemctl", "start", "fh-finance-personal-backup.service", timeout=300)
    require(command("systemctl", "show", "fh-finance-personal-backup.service",
                    "-p", "Result", "--value").strip() == b"success", "PG_BACKUP_FAILED")
    after = pg_archives()
    new = set(after) - set(before)
    require(len(new) == 1, "NEW_PG_BACKUP_NOT_PROVEN")
    name = next(iter(new))
    require(start <= after[name] <= time.time()+1, "PG_BACKUP_TIMESTAMP_INVALID")
    begin = time.monotonic()
    report = command("bash", str(REPO/"deploy/postgres/scripts/restore-drill.sh"),
                     str(PG_BACKUPS/name), timeout=240, env=env)
    require(b"RESTORE_DRILL_PASS: 23 finance tables, no ports, disposable volume" in report,
            "PG_RESTORE_SCHEMA_NOT_PROVEN")
    print(json.dumps({"event":"fh45_postgres_restore","backup":"PASS","restore":"PASS",
                      "snapshot_started_utc":datetime.fromtimestamp(start,timezone.utc).isoformat(),
                      "restore_seconds":round(time.monotonic()-begin,3),
                      "backup_start_age_seconds_upper_bound":round(time.time()-start,3)},
                     sort_keys=True))


def rollback_ready(sha, *, published):
    current = backend.live_state()
    if published:
        require(current == backend.release(sha), "PUBLISHED_SHA_REQUIRED")
        old80, old90 = (backend.protected(p,0o600) for p in backend.backup_paths(sha))
        line = old80.decode("ascii").splitlines()[3]
        require(line.startswith("WorkingDirectory="), "ROLLBACK_SOURCE_INVALID")
        old = Path(line.partition("=")[2]).parent
        a, b = backend.expected_configs(old,current,old80,old90)
        require(backend.protected(backend.DROP80,0o644)==a and
                backend.protected(backend.DROP90,0o600)==b, "ROLLBACK_LAYOUT_CHANGED")
    else:
        old = current
        require(current != backend.release(sha), "ALREADY_PUBLISHED")
    require(old.parent == source.RELEASES and not old.is_symlink() and old.is_dir(),
            "ROLLBACK_RELEASE_MISSING")
    manifest = json.loads((old/"__finance_source.json").read_text())
    require(manifest == {"sha":old.name,"source_hashes":source.source_files(old/"backend")},
            "ROLLBACK_MANIFEST_INVALID")
    source.verified_staged_python(old)
    print("FH45_ROLLBACK_SOURCE_READY=PASS")


def prepare(sha):
    preflight(sha, installed_pin=True)
    rollback_ready(sha,published=False)
    auth.BACKUPS.mkdir(mode=0o700,exist_ok=True)
    auth.private(auth.BACKUPS,directory=True,mode=0o700)
    install_units(unit_payloads())
    # No new timers enabled yet; encrypted archives are retained on any failure.
    auth.verify_fresh_service_backup()
    print("FH45_AUTH_ENCRYPTED_BACKUP_AND_RESTORE=PASS")
    pg_backup_restore(backup_environment())
    print("FH45_PREPARE=PASS")


def verified_units():
    require(all(exact_unit(SYSTEMD/name,data) for name,data in unit_payloads().items()),
            "CLOUDOPS_UNITS_NOT_INSTALLED")


def activate(sha):
    preflight(sha,installed_pin=True)
    rollback_ready(sha,published=True)
    verified_units()
    private_text(EMAIL_ENV)
    recipient = private_text(ALERT_ENV).strip()
    require(re.fullmatch(r"FH45_ALERT_TO=[^@\s<>,;=]+@[^@\s<>,;=]+\.[^@\s<>,;=]+", recipient),
            "PRIVATE_ALERT_RECIPIENT_REQUIRED")
    for route in ("/healthz","/readyz"):
        require(monitor.probe("http://127.0.0.1:9138"+route,True)["ok"],
                "HEALTH_READINESS_FAILED")
    for name in TIMERS:
        command("systemctl","enable","--now",name)
        command("systemctl","is-active","--quiet",name)
    # A critical monitor sample is not a successful acceptance. Leave
    # monitoring and backups active so an operator can diagnose it.
    command("systemctl","start","fh-cloudops-monitor.service",timeout=170)
    print("FH45_TIMERS_AND_MONITOR=PASS")


def test_alert(sha):
    preflight(sha,installed_pin=True)
    verified_units()
    private_text(EMAIL_ENV)
    private_text(ALERT_ENV)
    # Use the same persisted notification budget; never print SMTP credentials.
    result = command("systemd-run","--wait","--collect","--quiet","--pipe",
                     "--property=WorkingDirectory="+str(REPO),
                     "--property=EnvironmentFile="+str(EMAIL_ENV),
                     "--property=EnvironmentFile="+str(ALERT_ENV),
                     "--property=StateDirectory=fh45-monitor",
                     "--property=StateDirectoryMode=0700",
                     "--property=UMask=0077","--property=ProtectHome=true",
                     "--property=NoNewPrivileges=true","--property=RuntimeMaxSec=120",
                     "/usr/bin/python3","-B","-m","scripts.fh45_monitor","--test-alert",
                     timeout=140)
    require(any(json.loads(line).get("alert_delivery")=="SMTP_ACCEPTED"
                for line in result.decode().splitlines() if line.startswith("{")),
            "SMTP_ACCEPTANCE_NOT_PROVEN")
    print("FH45_TEST_ALERT_SMTP_ACCEPTED=PASS")
    print("FH45_ALERT_INBOX_CONFIRMATION=REQUIRED")


def deactivate(sha):
    require(os.geteuid()==0 and socket.gethostname()==HOST
            and os.environ.get("GITHUB_ACTIONS")!="true","AUTHORIZED_HOST_REQUIRED")
    backend.check_checkout(sha)
    verified_units()
    # Only our new timers; never remove existing PostgreSQL backup or archives.
    for name in reversed(TIMERS):
        command("systemctl","disable","--now",name)
    print("FH45_NEW_TIMERS_DEACTIVATED=PASS")


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sha",required=True)
    mode=parser.add_mutually_exclusive_group(required=True)
    for name in ("preflight","prepare","activate","test-alert","deactivate"):
        mode.add_argument("--"+name,action="store_true")
    args=parser.parse_args()
    os.umask(0o077)
    try:
        require(os.geteuid()==0 and socket.gethostname()==HOST
                and os.environ.get("GITHUB_ACTIONS")!="true","AUTHORIZED_HOST_REQUIRED")
        if args.preflight:
            preflight(args.sha)
            return 0
        fd=os.open(LOCK,os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600)
        try:
            info=os.fstat(fd)
            require(stat.S_ISREG(info.st_mode) and info.st_uid==0
                    and stat.S_IMODE(info.st_mode)==0o600 and info.st_nlink==1,
                    "OPERATOR_LOCK_UNSAFE")
            fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
            action = prepare if args.prepare else activate if args.activate else test_alert if args.test_alert else deactivate
            action(args.sha)
        finally:
            os.close(fd)
        return 0
    except Exception as exc:
        print("FH45_OPERATOR=HOLD")
        print("FAILURE_CODE="+(str(exc) if isinstance(exc,Hold) else "PROTECTED_OPERATION_FAILED"))
        return 1


if __name__=="__main__":
    sys.exit(main())
