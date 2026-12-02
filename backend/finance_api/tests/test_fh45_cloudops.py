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
