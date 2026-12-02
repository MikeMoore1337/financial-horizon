#!/usr/bin/env python3
"""Encrypted online auth SQLite backup and isolated restore; no data in logs."""
from __future__ import annotations

import argparse
from contextlib import closing
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import tempfile
import time

ARCHIVE = re.compile(r"fh-auth-\d{8}T\d{6}\d{6}Z-[0-9a-f]{8}\.sqlite3\.gpg\Z")
TABLES = {"users", "sessions", "actions", "email_changes", "oauth_identities"}
BACKUPS = Path("/var/backups/financial-horizon-auth-encrypted")
WORK = Path("/run/fh45-auth-backup")


class BackupError(Exception):
    pass


def private(path: Path, *, directory: bool, mode: int) -> None:
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    if (path.resolve(strict=True) != path or not kind(info.st_mode)
            or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != mode):
        raise BackupError("UNSAFE_PRIVATE_PATH")


def digest(path: Path) -> bytes:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").digest()


def inspect_snapshot(path: Path) -> None:
    # Immutable is only for a closed disposable snapshot, never the live DB.
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
        names = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if not TABLES <= names:
            raise BackupError("AUTH_SCHEMA_MISMATCH")
        if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise BackupError("SQLITE_INTEGRITY_FAILED")
        if db.execute("PRAGMA foreign_key_check").fetchone() is not None:
            raise BackupError("SQLITE_FK_FAILED")


def snapshot(source: Path, dest: Path) -> None:
    deadline = time.monotonic() + 60

    def progress(_status, _remaining, _total):
        if time.monotonic() > deadline:
            raise BackupError("SQLITE_BACKUP_TIMEOUT")

    with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True, timeout=3)) as live:
        with closing(sqlite3.connect(dest, timeout=3)) as target:
            live.backup(target, pages=128, progress=progress, sleep=0.05)
            target.commit()
            if target.execute("PRAGMA journal_mode=DELETE").fetchone() != ("delete",):
                raise BackupError("SQLITE_SNAPSHOT_NOT_STANDALONE")
    dest.chmod(0o600)
    inspect_snapshot(dest)


def gpg(home: Path, args: list[str]) -> None:
    result = subprocess.run(
        ["gpg", "--homedir", str(home), "--batch", "--no-tty", "--no-options", *args],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        timeout=120, check=False,
    )
    if result.returncode:
        raise BackupError("GPG_FAILED")


def restore(home: Path, archive: Path, dest: Path) -> float:
    start = time.monotonic()
    gpg(home, ["--output", str(dest), "--decrypt", str(archive)])
    dest.chmod(0o600)
    inspect_snapshot(dest)
    return round(time.monotonic() - start, 3)


def fsync_dir(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def rotate(directory: Path, now: float) -> None:
    entries = []
    for path in directory.iterdir():
        if ARCHIVE.fullmatch(path.name):
            private(path, directory=False, mode=0o600)
            entries.append((path.stat().st_mtime, path))
    for stamp, path in sorted(entries, reverse=True)[3:]:
        if now - stamp > 30 * 86400:
            path.unlink()
    fsync_dir(directory)


def run_backup(source: Path, directory: Path, work: Path, home: Path, recipient: str) -> dict:
    start = time.monotonic()
    if not re.fullmatch(r"[0-9A-Fa-f]{40}", recipient):
        raise BackupError("GPG_FINGERPRINT_REQUIRED")
    for path in (directory, work, home):
        private(path, directory=True, mode=0o700)
    info = source.lstat()
    if (source.resolve(strict=True) != source or not stat.S_ISREG(info.st_mode)
            or info.st_mode & 0o077 or source.parent.stat().st_mode & 0o077):
        raise BackupError("UNSAFE_AUTH_SOURCE")
    # The directory itself provides the lock, so no lock file can be replaced.
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with tempfile.TemporaryDirectory(prefix="fh45-", dir=work) as tmp:
            plain, clone = Path(tmp) / "snapshot.sqlite3", Path(tmp) / "restore.sqlite3"
            snapshot(source, plain)
            fd_partial, name = tempfile.mkstemp(prefix=".fh-auth-", suffix=".partial", dir=directory)
            os.close(fd_partial)
            partial = Path(name)
            try:
                gpg(home, ["--yes", "--trust-model", "always", "--recipient", recipient,
                           "--output", str(partial), "--encrypt", str(plain)])
                private(partial, directory=False, mode=0o600)
                seconds = restore(home, partial, clone)
                if digest(plain) != digest(clone):
                    raise BackupError("RESTORE_HASH_MISMATCH")
                with partial.open("rb") as stream:
                    os.fsync(stream.fileno())
                stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
                archive = directory / f"fh-auth-{stamp}-{os.urandom(4).hex()}.sqlite3.gpg"
                os.link(partial, archive)  # Atomic no-clobber publication.
                fsync_dir(directory)
            finally:
                partial.unlink(missing_ok=True)
                fsync_dir(directory)
        rotate(directory, time.time())
        return {"backup": "PASS", "restore": "PASS", "restore_seconds": seconds,
                "backup_seconds": round(time.monotonic() - start, 3)}
    finally:
        os.close(fd)


def main() -> int:
    argparse.ArgumentParser(description=__doc__).parse_args()
    os.umask(0o077)
    try:
        if os.geteuid() != 0:
            raise BackupError("ROOT_REQUIRED")
        if subprocess.check_output(["stat", "-f", "-c", "%T", str(WORK)],
                                   stderr=subprocess.DEVNULL, timeout=3).strip() != b"tmpfs":
            raise BackupError("PRIVATE_TMPFS_REQUIRED")
        from scripts.fh_oauth_backup_drill import running_database, guarded_source
        source = running_database()
        guarded_source(source)
        result = run_backup(source, BACKUPS, WORK,
                            Path(os.environ["FH_FINANCE_GPG_HOME"]),
                            os.environ["FH_FINANCE_GPG_RECIPIENT"])
        print(json.dumps({"event": "fh45_auth_backup", **result}, sort_keys=True))
        return 0
    except Exception as exc:
        reason = str(exc) if isinstance(exc, BackupError) else "AUTH_BACKUP_FAILED"
        print(json.dumps({"event": "fh45_auth_backup", "backup": "FAIL", "reason": reason}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
