"""Synthetic HTTP boundary fixtures shared with the real account browser test."""
import os
from uuid import UUID

import pytest
from sqlalchemy import text

from backend.finance_api.tests.test_http import engine, env
from backend.finance_db.db import create_finance_engine, finance_transaction

pytestmark = pytest.mark.skipif(
    os.getenv("FH_FINANCE_CI_ALLOW_BOOTSTRAP") != "yes", reason="Disposable PostgreSQL only",
)


def seed_expenses(db, actor, profile, account, count):
    if (os.getenv("FH_FINANCE_CI_ALLOW_BOOTSTRAP") != "yes"
            or db.url.database != "fh_finance_ci" or db.url.username != "fh_finance_runtime"
            or db.url.host not in ("localhost", "127.0.0.1") or count not in (4998, 4999, 5000)):
        raise ValueError("Expected disposable runtime fixture")
    with finance_transaction(db, verified_user_id=actor, profile_id=UUID(profile)) as session:
        assert session.scalar(text("SELECT current_user")) == "fh_finance_runtime"
        assert session.scalar(text("SELECT count(*) FROM ledger_transactions")) == 0
        session.execute(text("""
            WITH tx AS (
                INSERT INTO ledger_transactions (profile_id,id,kind,occurred_on,actor_user_id)
                SELECT :p,gen_random_uuid(),'expense','2026-12-29',:actor
                FROM generate_series(1,:count) RETURNING id
            )
            INSERT INTO ledger_postings (profile_id,transaction_id,account_id,signed_minor)
            SELECT :p,id,:account,-100 FROM tx
        """), {"p": UUID(profile), "actor": actor, "account": UUID(account), "count": count})


@pytest.mark.parametrize("size,balance", [(4999, 4500200), (5000, 4500100), (5001, 4500000)])
def test_full_state_pages(env, size, balance):
    uid, token = env["first"]
    client = env["client"](token)
    aid = env["account"](uid, opening=5000000)
    profile = str(env["scope"](uid).profile_id)
    seed_expenses(env["engine"], uid, profile, aid, size - 1)
    path = "/api/finance/v1/state"
    headers = {"X-FH-Expected-Actor": uid, "X-FH-Expected-Profile": profile}
    params = {"limit_entities": 5000}
    first = client.get(path, params=params, headers=headers)
    assert first.status_code == (200 if size < 5000 else 206)
    body = first.json()
    entities = body["entities"]
    assert len(entities) == min(size, 5000)
    assert body["profile_id"] == profile
    assert entities[0]["id"] == aid
    assert entities[0]["data"]["available_minor"] == balance
    if size >= 5000:
        params["cursor"] = body["next_cursor"]
        second = client.get(path, params=params, headers=headers)
        assert second.status_code == 200 and not second.json().get("next_cursor")
        assert second.headers["etag"] == first.headers["etag"]
        assert second.json()["revision"] == body["revision"]
        assert len(second.json()["entities"]) == size - 5000
        entities.extend(second.json()["entities"])
        other = env["client"](env["new_user"]()[1])
        assert other.get(path, params=params, headers=headers).status_code == 403
        env["account"](uid)
        stale = client.get(path, params=params, headers=headers)
        assert stale.status_code == 412 and stale.json()["code"] == "stale_revision"
    assert len({e["id"] for e in entities}) == size
    assert 5000000 + sum(e["data"]["postings"][0]["signed_minor"] for e in entities[1:]) == balance


def test_stale_actor_cannot_use_current_profile_or_bootstrap(env):
    uid, token = env["first"]
    client = env["client"](token)
    other, _ = env["new_user"]()
    headers = {"X-FH-Expected-Actor": other,
               "X-FH-Expected-Profile": str(env["scope"](uid).profile_id)}
    assert client.get("/api/finance/v1/state", headers=headers).status_code == 403
    assert client.get("/api/finance/v1/state", headers=[
        ("X-FH-Expected-Actor", uid), ("X-FH-Expected-Actor", uid),
    ]).status_code == 403
    assert client.post("/api/auth/email/finance/session", headers={
        "Origin": "http://127.0.0.1:8791", "X-FH-Expected-Actor": other,
    }, json={}).status_code == 403


def test_snapshot_overflow_is_distinct_from_an_outage():
    from backend.finance_db.finance_router import _finance_response
    from backend.finance_db.ledger_service import FinanceCommandError, FinanceResult

    over = FinanceResult(206, {"entities": [], "payload": "x" * 2_000_000}, '"synthetic"')
    with pytest.raises(FinanceCommandError) as failure:
        _finance_response(over, payment_snapshot=True)
    assert failure.value.code == "snapshot_too_large"
    assert failure.value.status == 503


if __name__ == "__main__":
    import sys
    actor, profile, account, n = sys.argv[1:]
    seed_expenses(create_finance_engine(), actor, profile, account, int(n))
