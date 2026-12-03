"""Bounded load and failure probes on the existing real isolated CI stack."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import json
import os
import resource
import time
from urllib.parse import urlsplit
from uuid import uuid4

import pytest

from backend.finance_api.tests.test_http import engine, env, balance
from backend.finance_api.tests.test_http_v2_candidate import v2_env, snapshot, request, post
from ops.load.summary import summarise


def isolated_ci():
    dsn = urlsplit(os.getenv("FH_FINANCE_DATABASE_URL", ""))
    return (os.getenv("GITHUB_ACTIONS") == "true"
            and os.getenv("FH_FINANCE_CI_ALLOW_BOOTSTRAP") == "yes"
            and dsn.scheme == "postgresql+psycopg"
            and dsn.hostname == "127.0.0.1" and dsn.port == 5432
            and dsn.path == "/fh_finance_ci" and dsn.username == "fh_finance_runtime")


pytestmark = pytest.mark.skipif(not isolated_ci(), reason="Dedicated CI PostgreSQL only")


def verify_db(v2_env):
    with v2_env["engine"].connect() as conn:
        assert conn.exec_driver_sql("SELECT current_database()").scalar_one() == "fh_finance_ci"


def test_bounded_two_user_load(v2_env, capsys):
    verify_db(v2_env)
    uid_a, token_a = v2_env["first"]
    uid_b, token_b = v2_env["new_user"]()
    tokens = (token_a, token_b)
    for uid in (uid_a, uid_b):
        v2_env["account"](uid, opening=500)
    with ExitStack() as stack:
        clients = []
        expected = []
        for i in range(8):
            c = v2_env["v2_client"](tokens[i % 2])
            stack.callback(c.close)
            clients.append(c)
            state = snapshot(c).json()
            expected.append((state["profile_id"], state["revision"]))
        assert expected[0][0] != expected[1][0]

        def worker(index, count):
            rows = []
            for _ in range(count):
                begin = time.perf_counter()
                response = clients[index].get("/api/finance/v1/state")
                ms = (time.perf_counter()-begin)*1000
                correct = (response.status_code == 200 and
                           "no-store" in response.headers.get("cache-control", "") and
                           response.headers.get("etag", "").startswith('"'))
                if correct:
                    body = response.json()
                    correct = (body.get("profile_id"), body.get("revision")) == expected[index]
                rows.append({"ms": ms, "status": response.status_code, "correct": correct})
            return rows

        for workers, count in ((2, 12), (8, 8)):
            begin = time.perf_counter()
            with ThreadPoolExecutor(max_workers=workers) as pool:
                rows = [r for f in [pool.submit(worker, i, count) for i in range(workers)]
                        for r in f.result()]
            report = summarise(rows, time.perf_counter()-begin)
            report.update(workers=workers, scenario="isolated_asgi_v1_reads",
                          runner_process_max_rss_kib=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
            with capsys.disabled():
                print("\nFH45_LOAD_JSON=" + json.dumps(report, sort_keys=True))
            assert all(r["correct"] for r in rows)


def test_concurrent_v2_duplicate_and_stale(v2_env):
    verify_db(v2_env)
    uid, token = v2_env["first"]
    with ExitStack() as stack:
        clients = [v2_env["v2_client"](token) for _ in range(2)]
        for c in clients:
            stack.callback(c.close)
        before = snapshot(clients[0])
        ident = str(uuid4())
        body = request(before, "account.create", {
            "id": ident, "name": "Synthetic load", "kind": "cash",
            "currency": "RUB", "opening_minor": 500,
        })
        with ThreadPoolExecutor(max_workers=2) as pool:
            result = list(pool.map(lambda c: post(c, before, body), clients))
        assert sorted(x.status_code for x in result) == [200, 201]
        assert sorted(x.json()["replayed"] for x in result) == [False, True]
        assert {x.json()["revision"] for x in result} == {before.json()["revision"]+1}
        stale = request(before, "account.create", {
            "id": str(uuid4()), "name": "Synthetic stale", "kind": "cash",
            "currency": "RUB", "opening_minor": 500,
        })
        assert post(clients[1], before, stale).status_code == 412
        assert balance(v2_env, uid, ident) == 500
        assert snapshot(clients[0]).json()["revision"] == before.json()["revision"]+1


def test_readiness_pool_exhaustion_and_recovery(v2_env):
    verify_db(v2_env)
    _, token = v2_env["first"]
    client = v2_env["v2_client"](token)
    try:
        assert client.get("/readyz").status_code == 200
        with ExitStack() as held:
            # Existing runtime engine: pool_size=2, max_overflow=1, pool_timeout=3.
            for _ in range(3):
                held.enter_context(v2_env["engine"].connect())
            failed = client.get("/readyz")
            assert failed.status_code == 503
            assert failed.json() == {"status": "unavailable"}
            assert failed.headers["cache-control"] == "no-store"
            assert client.get("/healthz").status_code == 200
        assert client.get("/readyz").status_code == 200
        assert snapshot(client).status_code == 200
    finally:
        client.close()


def test_real_postgres_disconnect_rolls_back_uncommitted_revision(v2_env):
    """Terminate only our own isolated CI runtime connection, never production."""
    import psycopg
    from sqlalchemy import text
    from sqlalchemy.exc import DBAPIError
    from backend.finance_db.db import finance_transaction

    verify_db(v2_env)
    uid, token = v2_env["first"]
    v2_env["account"](uid, opening=500)
    scope = v2_env["scope"](uid)
    client = v2_env["v2_client"](token)
    try:
        before = snapshot(client)
        with pytest.raises(DBAPIError):
            with finance_transaction(v2_env["engine"], verified_user_id=uid,
                                     profile_id=scope.profile_id) as db:
                pid = db.execute(text("SELECT pg_backend_pid()")).scalar_one()
                db.execute(text("UPDATE finance_profiles SET revision=revision+1 WHERE id=:p"),
                           {"p": scope.profile_id})
                # Same literal synthetic credentials as the isolated CI bootstrap.
                with psycopg.connect(host="127.0.0.1", port=5432, dbname="fh_finance_ci",
                                     user="postgres", password="ci_admin_password_only",
                                     autocommit=True, connect_timeout=3) as admin:
                    result = admin.execute(
                        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity "
                        "WHERE pid=%s AND datname='fh_finance_ci' AND usename='fh_finance_runtime'",
                        (pid,)).fetchone()
                    assert result == (True,)
                db.execute(text("SELECT 1"))
        after = snapshot(client)
        assert after.json()["revision"] == before.json()["revision"]
        assert after.json()["entities"] == before.json()["entities"]
        assert client.get("/readyz").status_code == 200
    finally:
        client.close()


def test_real_sqlite_write_lock_never_acknowledges_finance_mutation(v2_env):
    import sqlite3

    verify_db(v2_env)
    uid, token = v2_env["first"]
    client = v2_env["v2_client"](token)
    locked = sqlite3.connect(v2_env["store"].path, timeout=2)
    try:
        before = snapshot(client)
        ident = str(uuid4())
        body = request(before, "account.create", {
            "id": ident, "name": "Synthetic locked auth", "kind": "cash",
            "currency": "RUB", "opening_minor": 500,
        })
        locked.execute("BEGIN IMMEDIATE")
        try:
            denied = post(client, before, body)
            assert denied.status_code >= 400
            assert "Synthetic locked auth" not in denied.text
        finally:
            locked.rollback()
        after = snapshot(client)
        assert after.json()["revision"] == before.json()["revision"]
        assert after.json()["entities"] == before.json()["entities"]
        assert post(client, before, body).status_code == 201
        assert balance(v2_env, uid, ident) == 500
    finally:
        locked.close()
        client.close()


def test_real_transport_unavailability_and_exact_retry(v2_env):
    """Refuse repeated writes across actual refused TCP connections; no live PG stop.

    Only this disposable CI engine is redirected, to a reserved local TCP port
    without a listener. Reconnect to the original real PostgreSQL and prove
    both an acknowledged earlier mutation and a single retry survive.
    """
    import socket
    from sqlalchemy import event
    from sqlalchemy.exc import DBAPIError

    verify_db(v2_env)
    uid, token = v2_env["first"]
    engine = v2_env["engine"]
    client = v2_env["v2_client"](token)
    try:
        initial = snapshot(client)
        confirmed_id = str(uuid4())
        confirmed = request(initial, "account.create", {
            "id": confirmed_id, "name": "Synthetic confirmed before transport fault",
            "kind": "cash", "currency": "RUB", "opening_minor": 500})
        assert post(client, initial, confirmed).status_code == 201
        before = snapshot(client)
        pending_id = str(uuid4())
        pending = request(before, "account.create", {
            "id": pending_id, "name": "Synthetic transport private marker",
            "kind": "cash", "currency": "RUB", "opening_minor": 700})
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as unavailable:
            unavailable.bind(("127.0.0.1", 0))
            port = unavailable.getsockname()[1]
            def disconnect(dialect, _record, args, params):
                # SQLAlchemy may reuse its captured connect parameters after
                # pool disposal. Never mutate the original DSN parameters.
                redirected = dict(params, host="127.0.0.1", port=port)
                redirected.pop("hostaddr", None)
                return dialect.connect(*args, **redirected)

            engine.dispose()
            event.listen(engine, "do_connect", disconnect)
            try:
                with pytest.raises(DBAPIError):
                    with engine.connect():
                        pytest.fail("unexpected TCP listener")
                for _ in range(3):
                    failure = post(client, before, pending)
                    assert 500 <= failure.status_code < 600
                    assert "Synthetic transport private marker" not in failure.text
                    assert "ci_runtime_password_only" not in failure.text
                    assert client.get("/healthz").status_code == 200
                    assert client.get("/readyz").status_code == 503
            finally:
                event.remove(engine, "do_connect", disconnect)
                engine.dispose()
        after = snapshot(client)
        assert after.json()["revision"] == before.json()["revision"]
        assert after.json()["entities"] == before.json()["entities"]
        assert balance(v2_env, uid, confirmed_id) == 500
        assert client.get("/readyz").status_code == 200
        assert post(client, before, pending).status_code == 201
        replay = post(client, before, pending)
        assert replay.status_code == 200 and replay.json()["replayed"] is True
        assert snapshot(client).json()["revision"] == before.json()["revision"]+1
        assert balance(v2_env, uid, pending_id) == 700
    finally:
        client.close()
