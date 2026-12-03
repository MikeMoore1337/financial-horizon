"""Real synthetic SQLite and GPG; never a production restore receipt."""
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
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


def test_full_auth_schema_and_session_recovery(tmp_path, keyring):
    from fh_email_auth.store import AuthStore, Throttled
    from fh_auth.migrate import migrate_user_table
    from fh_auth.store import OAuthStore

    tmp_path.chmod(0o700)
    source = tmp_path / "auth.sqlite3"
    archives, work = tmp_path / "encrypted", tmp_path / "work"
    archives.mkdir(mode=0o700)
    work.mkdir(mode=0o700)
    email = AuthStore(source)
    raw = email.create_account("synthetic@example.test")
    token = email.confirm_email(raw, "Synthetic-Password-12345")
    original = email.current(token)
    assert migrate_user_table(source, tmp_path / "fixture-before-migration.sqlite3")
    oauth = OAuthStore(source)
    other, oauth_token = oauth.complete_login("google", "synthetic-subject")
    revoked = email.login("synthetic@example.test", "Synthetic-Password-12345")
    email.logout(revoked)
    email.reserve_transactional_email(max_per_24h=1)
    assert email.current(revoked) is None
    home, fingerprint = keyring
    result = backup.run_backup(source, archives, work, home, fingerprint)
    assert result["backup"] == result["restore"] == "PASS"
    assert result["snapshot_started_utc"] <= result["snapshot_finished_utc"]
    restored = work / "restored.sqlite3"
    backup.restore(home, next(archives.iterdir()), restored)
    recovered = OAuthStore(restored)
    assert recovered.current(token) == original
    assert recovered.current(oauth_token) == {"id": other, "email": None}
    assert recovered.current(revoked) is None
    with pytest.raises(Throttled):
        recovered.reserve_transactional_email(max_per_24h=1)
    assert oauth.current(oauth_token) == recovered.current(oauth_token)


def test_failed_backup_publication_preserves_previous_archive(layout, keyring, monkeypatch):
    import errno

    source, archives, work = layout
    home, fingerprint = keyring
    backup.run_backup(source, archives, work, home, fingerprint)
    prior = {p.name: backup.digest(p) for p in archives.iterdir()}

    def enospc(*args):
        raise OSError(errno.ENOSPC, "synthetic disk full at publication")

    monkeypatch.setattr(backup.os, "link", enospc)
    with pytest.raises(OSError) as exc:
        backup.run_backup(source, archives, work, home, fingerprint)
    assert exc.value.errno == errno.ENOSPC
    assert {p.name: backup.digest(p) for p in archives.iterdir()} == prior
    assert not list(work.iterdir())


def test_restore_never_overwrites_or_leaves_failed_plaintext(layout, keyring):
    source, archives, work = layout
    home, fingerprint = keyring
    backup.run_backup(source, archives, work, home, fingerprint)
    archive = next(archives.iterdir())
    existing = work / "existing.sqlite3"
    existing.write_bytes(b"synthetic preserve")
    with pytest.raises(FileExistsError):
        backup.restore(home, archive, existing)
    assert existing.read_bytes() == b"synthetic preserve"
    archive.write_bytes(b"corrupt")
    failed = work / "failed.sqlite3"
    with pytest.raises(backup.BackupError):
        backup.restore(home, archive, failed)
    assert not failed.exists()


def test_preswitch_service_requires_new_archive_not_old_success(layout, monkeypatch):
    import time

    _, archives, _ = layout
    prior = archives / "fh-auth-20261202T100000000000Z-aabbccdd.sqlite3.gpg"
    prior.write_bytes(b"synthetic encrypted fixture" * 4)
    prior.chmod(0o600)
    monkeypatch.setattr(backup.subprocess, "run", lambda *a, **k: None)
    monkeypatch.setattr(backup.subprocess, "check_output", lambda *a, **k: b"success\n")
    with pytest.raises(backup.BackupError, match="FRESH_ENCRYPTED_BACKUP_NOT_PROVEN"):
        backup.verify_fresh_service_backup(archives)

    def fresh(*a, **k):
        new = archives / "fh-auth-20261202T100001000000Z-aabbccde.sqlite3.gpg"
        new.write_bytes(b"synthetic encrypted fixture" * 4)
        new.chmod(0o600)
        now = time.time()
        os.utime(new, (now, now))

    monkeypatch.setattr(backup.subprocess, "run", fresh)
    backup.verify_fresh_service_backup(archives)
