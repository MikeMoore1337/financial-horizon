"""Required GitHub-hosted synthetic failure matrix; no production targets.

Run only via ops/qa/fh45-ci-faults.sh. Existing tests remain mandatory.
No external SMTP calls, no production DB paths, no filling runner root FS.
"""
from contextlib import contextmanager, closing
import errno
import json
import multiprocessing
import os
from pathlib import Path
import re
import smtplib
import socket
import sqlite3
import subprocess
import sys
import threading
import time
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient

from backend.finance_api.tests.test_fh45_cloudops import isolated_ci, verify_db
from backend.finance_api.tests.test_http import COOKIE, NAMESPACE, ORIGIN, balance, engine, env
from backend.finance_api.tests.test_http_v2_candidate import v2_env, snapshot, request, post
from backend.fh_email_auth.app import create_app
from backend.fh_email_auth.config import Settings
from backend.fh_email_auth.store import AuthStore
from backend.tests.test_fh45_auth_backup import keyring, layout
from scripts import fh45_auth_backup as backup
from scripts import fh45_monitor as monitor

PG_IMAGE = "postgres:17@sha256:5b96f1a16bd9768b060dd2ffe55cb6225c4d9ef4d214a8b21eb08134869a97e4"


def ci_guard():
    assert isolated_ci()
    assert os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
    assert os.environ.get("GITHUB_REPOSITORY") == "MikeMoore1337/financial-horizon"
    assert re.fullmatch(r"[a-f0-9]{64}", os.environ.get("FH45_CI_PG_CONTAINER", ""))
    root = Path(os.environ["FH45_CI_FAULT_TMPFS"])
    runner = Path(os.environ["RUNNER_TEMP"]).resolve()
    assert root.resolve() == root and root.parent == runner and root.name.startswith("fh45-faults-")
    assert root.is_mount() and root.stat().st_uid == os.geteuid()
    fs = os.statvfs(root)
    assert 0 < fs.f_blocks * fs.f_frsize <= 4 * 1024**2
    assert subprocess.check_output(["stat", "-f", "-c", "%T", str(root)], timeout=5).strip() == b"tmpfs"
    return root


@pytest.fixture(autouse=True)
def require_disposable_ci():
    ci_guard()


def docker(*args):
    result = subprocess.run(["docker", *args], capture_output=True, timeout=45, check=True)
    return result.stdout.strip()


def pg_identity():
    cid = os.environ["FH45_CI_PG_CONTAINER"]
    data = json.loads(docker("inspect", "--format",
        "[{{json .Id}},{{json .Config.Image}},{{json .State.Running}},{{json .NetworkSettings.Ports}}]", cid))
    assert data[:3] == [cid, PG_IMAGE, True]
    assert data[3] and data[3].get("5432/tcp")
    assert any(p["HostPort"] == "5432" for p in data[3]["5432/tcp"])
    return cid


def config_for(path, smtp_port=587):
    return Settings(True, ORIGIN, path, "r"*48, "synthetic-turnstile", "synthetic-site",
                    "127.0.0.1", smtp_port, "synthetic-user", "synthetic-password",
                    "noreply@example.invalid", True)


def authenticated(client, token):
    client.cookies.set(COOKIE, token, domain="127.0.0.1", path="/api/auth")
    response = client.post("/api/auth/email/finance/session", headers={"Origin": ORIGIN}, json={})
    assert response.status_code == 200
    return client


def account_command(state, ident, opening=500):
    return request(state, "account.create", {"id": ident, "name": "FH45 synthetic private-marker",
                                             "kind": "cash", "currency": "RUB",
                                             "opening_minor": opening})


@contextmanager
def real_backend(db, token):
    """New OS process and real HTTP on a reserved local socket each time."""
    import textwrap
    source = textwrap.dedent("""
        from pathlib import Path
        import sys
        from uuid import UUID
        import uvicorn
        from backend.fh_email_auth.app import create_app
        from backend.fh_email_auth.config import Settings
        from backend.fh_email_auth.store import AuthStore
        from backend.finance_db.db import create_finance_engine
        path = Path(sys.argv[1])
        cfg = Settings(True, "http://127.0.0.1:8791", path, "r"*48,
                       "synthetic-turnstile", "synthetic-site", "smtp.invalid",
                       465, "synthetic-user", "synthetic-password",
                       "noreply@example.invalid", True)
        app = create_app(cfg, AuthStore(path), finance_engine=create_finance_engine(),
                         finance_profile_namespace=UUID(sys.argv[2]),
                         enable_account_v2_candidate=True, finance_sync_test_allow_all=True)
        uvicorn.run(app, fd=int(sys.argv[3]), access_log=False, log_level="critical")
    """)
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        fd = listener.fileno()
        child = subprocess.Popen([sys.executable, "-B", "-c", source, str(db), str(NAMESPACE), str(fd)],
                                 pass_fds=(fd,), stdin=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        with httpx.Client(base_url=f"http://127.0.0.1:{port}", timeout=5, trust_env=False) as client:
            deadline = time.monotonic()+15
            while True:
                assert child.poll() is None, "backend process exited before readiness"
                try:
                    if client.get("/healthz").status_code == 200:
                        break
                except httpx.TransportError:
                    pass
                assert time.monotonic() < deadline, "backend did not start"
                time.sleep(0.1)
            authenticated(client, token)
            yield client
    finally:
        if child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=5)


def test_real_postgres_service_stop_and_backend_restart(v2_env):
    verify_db(v2_env)
    cid = pg_identity()
    uid, token = v2_env["first"]
    engine = v2_env["engine"]
    first = v2_env["v2_client"](token)
    try:
        initial = snapshot(first)
        confirmed_id = str(uuid4())
        confirmed = account_command(initial, confirmed_id)
        assert post(first, initial, confirmed).status_code == 201
        before = snapshot(first)
        pending_id = str(uuid4())
        pending = account_command(before, pending_id, 700)
        stopped = False
        began = time.monotonic()
        try:
            docker("stop", "--time", "5", cid)
            stopped = True
            assert docker("inspect", "--format", "{{.State.Running}}", cid) == b"false"
            down_started = time.monotonic()
            for index in range(3):
                reply = post(first, before, pending)
                assert 500 <= reply.status_code < 600
                assert "private-marker" not in reply.text
                assert first.get("/healthz").status_code == 200
                assert first.get("/readyz").status_code == 503
                if index < 2:
                    time.sleep(8)
            down_seconds = time.monotonic()-down_started
            assert down_seconds >= 16
        finally:
            # Even an assertion failure must return this dedicated CI service.
            if stopped or docker("inspect", "--format", "{{.State.Running}}", cid) == b"false":
                docker("start", cid)
        deadline = time.monotonic()+45
        while docker("inspect", "--format", "{{.State.Health.Status}}", cid) != b"healthy":
            assert time.monotonic() < deadline, "CI PG did not recover"
            time.sleep(0.5)
        engine.dispose()
        assert first.get("/readyz").status_code == 200
        after = snapshot(first)
        assert after.json()["revision"] == before.json()["revision"]
        assert after.json()["entities"] == before.json()["entities"]
        assert balance(v2_env, uid, confirmed_id) == 500
        db = v2_env["store"].path
        with real_backend(db, token) as second:
            assert snapshot(second).json()["revision"] == before.json()["revision"]
            assert post(second, before, pending).status_code == 201
            committed = snapshot(second)
        with real_backend(db, token) as third:
            assert snapshot(third).json()["entities"] == committed.json()["entities"]
            replay = post(third, before, pending)
            assert replay.status_code == 200 and replay.json()["replayed"] is True
            assert snapshot(third).json()["revision"] == before.json()["revision"]+1
        assert balance(v2_env, uid, pending_id) == 700
        print("FH45_CI_PG_SERVICE_RECOVERY="+json.dumps({
            "down_seconds":round(down_seconds,3),"recovery_and_backend_restart_seconds":round(time.monotonic()-began,3),
            "acknowledged_preserved":True,"idempotent_retry":True,"backend_processes":2},sort_keys=True))
    finally:
        first.close()


@contextmanager
def filled_tmpfs(root):
    # Bound total attempted writes independently of kernel-reported capacity.
    target = root/"fill-only-ci"
    fd = os.open(target, os.O_CREAT|os.O_EXCL|os.O_WRONLY, 0o600)
    full = False
    try:
        for _ in range(1025):
            try:
                os.write(fd,b"\0"*4096)
            except OSError as exc:
                assert exc.errno == errno.ENOSPC
                full = True
                break
        assert full and os.statvfs(root).f_bavail == 0
        yield
    finally:
        os.close(fd)
        target.unlink()


def test_real_enospc_backup_and_financial_auth_guard(v2_env, layout, keyring):
    root = ci_guard()
    source, _, work = layout
    home, fingerprint = keyring
    archives = root/"archives"
    auth_dir = root/"auth"
    archives.mkdir(mode=0o700)
    auth_dir.mkdir(mode=0o700)
    try:
        assert backup.run_backup(source, archives, work, home, fingerprint)["restore"] == "PASS"
        prior = {p.name:backup.digest(p) for p in archives.iterdir()}
        path = auth_dir/"auth.sqlite3"
        with closing(sqlite3.connect(v2_env["store"].path)) as src, closing(sqlite3.connect(path)) as dst:
            src.backup(dst)
        path.chmod(0o600)
        store = AuthStore(path)
        # Force the next real SQLite write to require a new rollback journal.
        with closing(sqlite3.connect(path)) as db:
            assert db.execute("PRAGMA journal_mode=DELETE").fetchone() == ("delete",)
        uid, token = v2_env["first"]
        app = create_app(config_for(path), store, finance_engine=v2_env["engine"],
                         finance_profile_namespace=NAMESPACE, enable_account_v2_candidate=True,
                         finance_sync_test_allow_all=True)
        with TestClient(app,base_url=ORIGIN,raise_server_exceptions=False) as client:
            authenticated(client,token)
            before = snapshot(client)
            ident = str(uuid4())
            pending = account_command(before,ident)
            with filled_tmpfs(root):
                with pytest.raises((backup.BackupError,OSError)):
                    backup.run_backup(source,archives,work,home,fingerprint)
                reply = post(client,before,pending)
                assert 500 <= reply.status_code < 600
                assert "private-marker" not in reply.text
            assert {p.name:backup.digest(p) for p in archives.iterdir()} == prior
            assert not list(work.iterdir())
            restored = work/"restored.sqlite3"
            backup.restore(home,next(archives.iterdir()),restored)
            restored.unlink()
            assert snapshot(client).json()["entities"] == before.json()["entities"]
            assert snapshot(client).json()["revision"] == before.json()["revision"]
            assert post(client,before,pending).status_code == 201
            assert balance(v2_env,uid,ident) == 500
        print("FH45_CI_REAL_ENOSPC_BACKUP_AND_FINANCE=PASS")
    finally:
        # Only the two synthetic directories on the proven private mount.
        for directory in (archives,auth_dir):
            for file in directory.iterdir():
                assert file.is_file() and not file.is_symlink()
                file.unlink()
            directory.rmdir()


def test_interrupted_real_encrypted_backup_never_publishes(layout,keyring):
    source, archives, work = layout
    home, fingerprint = keyring
    backup.run_backup(source,archives,work,home,fingerprint)
    prior = {p.name:backup.digest(p) for p in archives.iterdir()}
    context = multiprocessing.get_context("fork")
    encrypted = context.Event()
    release = context.Event()

    def child_work():
        actual_gpg = backup.gpg
        def pause_after_encrypt(home_arg,args):
            actual_gpg(home_arg,args)
            if "--encrypt" in args:
                encrypted.set()
                release.wait(timeout=30)
        backup.gpg = pause_after_encrypt
        backup.run_backup(source,archives,work,home,fingerprint)

    child=context.Process(target=child_work)
    child.start()
    try:
        assert encrypted.wait(timeout=20), "child never reached real encryption completion"
        child.kill()
        child.join(timeout=10)
        assert child.exitcode == -9
        completed = {p.name:backup.digest(p) for p in archives.iterdir() if backup.ARCHIVE.fullmatch(p.name)}
        assert completed == prior
        partials=[p for p in archives.iterdir() if p.name.endswith(".partial")]
        assert len(partials)==1 and partials[0].stat().st_size>0
        now=time.time()
        os.utime(partials[0],(now-1900,now-1900))
        status=monitor.archive_metadata(archives,backup.ARCHIVE,now)
        assert status["abandoned_partial"] and not status["fresh"]
        restored=work/"independent.sqlite3"
        backup.restore(home,archives/next(iter(prior)),restored)
        with closing(sqlite3.connect(restored)) as db:
            assert db.execute("PRAGMA integrity_check").fetchone()==("ok",)
        print("FH45_CI_INTERRUPTED_ENCRYPTED_BACKUP=PASS")
    finally:
        if child.is_alive():
            child.kill()
        child.join(timeout=5)
        child.close()


@pytest.mark.parametrize("failure",["refused","greeting_timeout"])
def test_real_smtp_transport_failure_is_generic(tmp_path,monkeypatch,caplog,failure):
    # Actual smtplib transport, redirected only to a reserved synthetic socket.
    # No external DNS/TLS/SMTP request. The fixture shortens the 12s timeout.
    tmp_path.chmod(0o700)
    store=AuthStore(tmp_path/"auth.sqlite3")
    connected=threading.Event()
    stop=threading.Event()
    with socket.socket(socket.AF_INET,socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1",0))
        port=listener.getsockname()[1]
        thread=None
        if failure=="greeting_timeout":
            listener.listen(1)
            listener.settimeout(3)
            def server():
                try:
                    stream,_=listener.accept()
                    with stream:
                        connected.set()
                        stop.wait(timeout=3)
                except OSError:
                    pass
            thread=threading.Thread(target=server,daemon=True)
            thread.start()
        actual=smtplib.SMTP
        def redirect(host,requested_port,timeout):
            assert host=="127.0.0.1" and requested_port==587 and timeout==12
            return actual("127.0.0.1",port,timeout=0.25)
        monkeypatch.setattr(smtplib,"SMTP",redirect)
        app=create_app(config_for(store.path),store,captcha=lambda *a:True)
        try:
            with TestClient(app,base_url=ORIGIN,raise_server_exceptions=False) as client:
                response=client.post("/api/auth/email/register",
                    headers={"Origin":ORIGIN},json={"email":"fh45-smtp@example.invalid","challenge":"synthetic"})
                assert response.status_code==202
                assert "fh45-smtp@example.invalid" not in response.text
                assert "FH45_EVENT SMTP_FAILURE" in caplog.text
                assert "fh45-smtp@example.invalid" not in caplog.text
                assert "synthetic-password" not in caplog.text
                with closing(sqlite3.connect(store.path)) as db:
                    assert db.execute("SELECT COUNT(*) FROM mail_reservations").fetchone()==(1,)
                if failure=="greeting_timeout":
                    assert connected.is_set()
        finally:
            stop.set()
            if thread is not None:
                thread.join(timeout=4)
                assert not thread.is_alive()
