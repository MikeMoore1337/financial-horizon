"""Seed only the disposable local PostgreSQL fixture and compare complete financial snapshots."""
import hashlib
import json
import os
import sys
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.engine import make_url

from backend.finance_db.automation import Batch, execute, snapshot
from backend.finance_db.db import finance_transaction, create_finance_engine
from backend.finance_db.family_service import manage_family, issue_invitation, resolve_invitation
from backend.finance_db.ledger_service import VerifiedFinanceScope
from backend.finance_db.tests.test_ledger_service import add_account


def seed(engine, owner, viewer):
    family = manage_family(engine, actor=owner, action="create", name="Общий бюджет")
    third = uuid4().hex
    for user in (viewer, third):
        invite, token = issue_invitation(engine, actor=owner, profile_id=family, recipient=user, role="viewer")
        resolve_invitation(engine, actor=user, profile_id=family, invitation_id=invite, action="accept", secret=token)
    scope = VerifiedFinanceScope(owner, family)
    add_account(engine, scope, name="На каждый день", opening=3000000)
    revision, entities = snapshot(engine, scope)
    two = {owner: 1, viewer: 1}
    three = {**two, third: 1}
    rows = [
        ("2026-12-10", 600000, "Продукты", owner, two),
        ("2026-12-14", 200000, "Товары для дома", viewer, two),
        ("2026-11-05", 120000, "Доставка", None, None),
        ("2026-10-12", 900000, "Продукты", owner, three),
        ("2026-10-15", 300000, "Товары для дома", viewer, three),
        ("2026-09-11", 10000, "Проезд", owner, two),
        ("2026-09-13", 10000, "Кафе", viewer, two),
    ]
    with finance_transaction(engine, verified_user_id=owner, profile_id=family) as session:
        batch = Batch(session, scope, revision, entities)
        ids = [batch.operation(dict(id=None, values=[day, "Расход", "На каждый день", -amount,
                                                    "", title, "", "", ""])) for day, amount, title, *_ in rows]
    for key, (day, _, _, payer, weights) in zip(ids, rows):
        if payer:
            report = execute(engine, scope, dict(action="familyActivity", month=day[:7]), None)
            execute(engine, scope, dict(action="shareSave", month=day[:7], id=key, payer=payer,
                                        mode="equal", weights=weights, revision=report["revision"],
                                        etag=report["etag"]), None)
    return family


def fingerprint(engine, user, profile):
    data = snapshot(engine, VerifiedFinanceScope(user, profile))
    with finance_transaction(engine, verified_user_id=user, profile_id=profile) as session:
        annotations = session.execute(text("""
            SELECT record_key, payload FROM automation_records WHERE profile_id=:p ORDER BY record_key
        """), {"p": profile})
        encoded = json.dumps([data, [list(row) for row in annotations]], sort_keys=True, default=str)
    return hashlib.sha256(encoded.encode()).hexdigest()


if __name__ == "__main__":
    url = make_url(os.environ["FH_FINANCE_DATABASE_URL"])
    if (os.getenv("FH_E2E_REAL_FINANCE") != "yes" or os.getenv("FH_E2E_FAMILY") != "yes"
            or url.host not in ("127.0.0.1", "localhost") or url.database != "fh_finance_ci"):
        raise SystemExit("Requires disposable family PostgreSQL")
    request = json.load(sys.stdin)
    owner, viewer = request["owner"], request["viewer"]
    engine = create_finance_engine()
    try:
        family = UUID(request["family"]) if "family" in request else seed(engine, owner, viewer)
        if request.get("revoke"):
            manage_family(engine, actor=owner, profile_id=family, action="remove", target_user=viewer)
        print(json.dumps(dict(family=str(family), shared=fingerprint(engine, owner, family),
                              personal=fingerprint(engine, owner, UUID(request["personal"])))))
    finally:
        engine.dispose()
