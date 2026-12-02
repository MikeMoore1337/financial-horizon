"""Real synthetic SQLite and GPG; never a production restore receipt."""
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts import fh45_auth_backup as backup


@pytest.fixture(scope="module")
def keyring(tmp_path_factory):
    home = tmp_path_factory.mktemp("fh45-gpg")
    home.chmod(0o700)
    subprocess.run(["gpg", "--homedir", str(home), "--batch", "--pinentry-mode", "loopback",
                    "--passphrase", "", "--quick-generate-key", "FH45 synthetic", "rsa2048",
                    "encr", "1d"], check=True, capture_output=True, timeout=60)
    listing = subprocess.check_output(["gpg", "--homedir", str(home), "--batch", "--with-colons",
                                       "--list-keys"], timeout=10).decode()
    fingerprint = next(line.split(":")[9] for line in listing.splitlines() if line.startswith("fpr:"))
    yield home, fingerprint
    subprocess.run(["gpgconf", "--homedir", str(home), "--kill", "gpg-agent"],
                   capture_output=True, timeout=10, check=False)


@pytest.fixture
def layout(tmp_path):
    os.chmod(tmp_path, 0o700)
    directories = [tmp_path / name for name in ("db", "archives", "work")]
    for directory in directories:
        directory.mkdir(mode=0o700)
    source = directories[0] / "auth.sqlite3"
    with sqlite3.connect(source) as db:
        db.execute("PRAGMA journal_mode=WAL")
        for table in sorted(backup.TABLES):
            db.execute(f"CREATE TABLE {table}(id INTEGER PRIMARY KEY, value TEXT)")
        db.execute("INSERT INTO users VALUES(1, 'synthetic-only')")
    source.chmod(0o600)
    return source, directories[1], directories[2]


def test_real_encrypted_wal_snapshot_and_restore(layout, keyring):
    source, archives, work = layout
    home, fingerprint = keyring
    # Keep a committed WAL transaction while the backup is taken.
    live = sqlite3.connect(source)
    try:
        live.execute("INSERT INTO users VALUES(2, 'committed-WAL')")
        live.commit()
        result = backup.run_backup(source, archives, work, home, fingerprint)
        assert result["backup"] == result["restore"] == "PASS"
        files = list(archives.iterdir())
        assert len(files) == 1 and backup.ARCHIVE.fullmatch(files[0].name)
        assert files[0].stat().st_mode & 0o777 == 0o600
        assert b"committed-WAL" not in files[0].read_bytes()
        restored = work / "independent.sqlite3"
        backup.restore(home, files[0], restored)
        with sqlite3.connect(restored) as db:
            assert db.execute("SELECT value FROM users ORDER BY id").fetchall() == [
                ("synthetic-only",), ("committed-WAL",)]
        assert live.execute("SELECT count(*) FROM users").fetchone() == (2,)
    finally:
        live.close()


def test_invalid_recipient_cannot_publish(layout, keyring):
    source, archives, work = layout
    home, _ = keyring
    with pytest.raises(backup.BackupError, match="GPG_FAILED"):
        backup.run_backup(source, archives, work, home, "0" * 40)
    assert not list(archives.iterdir()) and not list(work.iterdir())


def test_schema_failure_cannot_publish(layout, keyring):
    source, archives, work = layout
    home, fingerprint = keyring
    with sqlite3.connect(source) as db:
        db.execute("DROP TABLE sessions")
    with pytest.raises(backup.BackupError, match="AUTH_SCHEMA_MISMATCH"):
        backup.run_backup(source, archives, work, home, fingerprint)
    assert not list(archives.iterdir()) and not list(work.iterdir())


def test_corrupt_encrypted_archive_rejected(layout, keyring):
    source, archives, work = layout
    home, fingerprint = keyring
    backup.run_backup(source, archives, work, home, fingerprint)
    archive = next(archives.iterdir())
    archive.write_bytes(b"corrupt")
    with pytest.raises(backup.BackupError, match="GPG_FAILED"):
        backup.restore(home, archive, work / "invalid.sqlite3")


def test_symlink_source_rejected(layout, keyring):
    source, archives, work = layout
    home, fingerprint = keyring
    alias = source.with_name("alias.sqlite3")
    alias.symlink_to(source)
    with pytest.raises(backup.BackupError, match="UNSAFE_AUTH_SOURCE"):
        backup.run_backup(alias, archives, work, home, fingerprint)
    assert not list(archives.iterdir())
