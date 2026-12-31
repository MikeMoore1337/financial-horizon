"""Read-only, scoped, complete finance snapshots and revision-aligned deltas (#67).

Never query an authenticated profile without its verified user and RLS context.
All mutation paths must serialize through the same finance_profiles FOR UPDATE
lock; readers use FOR SHARE to prevent partial multi-statement snapshots.
"""
from __future__ import annotations

from datetime import date, datetime, timezone
import re
from decimal import Decimal
from typing import Any
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session

from .db import finance_transaction
from .ledger_service import (
    FinanceCommandError, FinanceResult, VerifiedFinanceScope, _opaque_etag,
    _safe_balance, _reserve_pairs, _reserve_history,
)

_MAX_PER_ENTITY = 5_000
_ENTITY_FIELDS = {
    "obligations": ("obligation", (
        "title", "direction", "amount_minor", "starts_on", "timezone",
        "recurrence_unit", "recurrence_every", "category", "deleted_at", "payment_methods", "note",
    )),
    "loans": ("loan", (
        "title", "opening_minor", "payment_minor", "apr_basis_points",
        "term_months", "due_day", "as_of_date", "calculation_version",
        "imported_schedule", "deleted_at", "note",
    )),
    "reserves": ("reserve", (
        "title", "target_minor", "target_on", "archived_at", "allocated_minor",
        "obligation_id", "account_id", "opened_on", "first_due_on",
        "period_months", "due_day", "contribution_mode", "fixed_monthly_minor",
        "opening_reserved_minor", "opening_target_minor", "cycle_number",
    )),
    "ledger_transactions": ("transaction", (
        "kind", "occurred_on", "note", "posted_at", "reversed_transaction_id",
    )),
    "settlements": ("settlement", (
        "obligation_id", "occurrence_on", "paid_on", "amount_minor", "voided_at", "expense_transaction_id",
    )),
    "loan_payments": ("loan_payment", (
        "loan_id", "paid_on", "amount_minor", "strategy", "voided_at",
    )),
    "budget_categories": ("budget_category", ("name", "archived")),
    "budget_rules": ("budget_rule", (
        "category_id", "limit_minor", "recurrence", "from_month",
        "ends_before_month", "archived_from_month",
    )),
    "budget_assignments": ("budget_assignment", ("transaction_id", "category_id")),
    "financial_goals": ("goal", ("account_id", "saved_minor", "event_log")),
    "planner_preferences": ("planner_preferences", ("categories", "payment_reminders")),
}


# Hard-coded SQL projection for each audited table; no dynamic SQL identifiers.
_ENTITY_QUERIES = {
    "obligations": text(
        "SELECT id,entity_revision,title,direction,amount_minor,starts_on,timezone,"
        "recurrence_unit,recurrence_every,category,deleted_at,payment_methods,note "
        "FROM obligations WHERE profile_id=:p AND id>:after ORDER BY id LIMIT :n"
    ),
    "loans": text(
        "SELECT id,entity_revision,title,opening_minor,payment_minor,apr_basis_points,"
        "term_months,due_day,as_of_date,calculation_version,imported_schedule,deleted_at,note "
        "FROM loans WHERE profile_id=:p AND id>:after ORDER BY id LIMIT :n"
    ),
    "reserves": text(
        "SELECT r.id,r.entity_revision,r.title,r.target_minor,r.target_on,r.archived_at, "
        "r.obligation_id,r.account_id,r.opened_on,r.first_due_on,r.period_months,"
        "r.due_day,r.contribution_mode,r.fixed_monthly_minor, "
        "r.opening_reserved_minor,r.opening_target_minor,r.cycle_number, "
        "COALESCE((SELECT SUM(a.delta_minor) FROM reserve_allocations a "
        "WHERE a.profile_id=r.profile_id AND a.reserve_id=r.id),0) AS allocated_minor "
        "FROM reserves r WHERE r.profile_id=:p AND r.id>:after ORDER BY r.id LIMIT :n"
    ),
    "ledger_transactions": text(
        "SELECT id,entity_revision,kind,occurred_on,note,posted_at,reversed_transaction_id "
        "FROM ledger_transactions WHERE profile_id=:p AND id>:after ORDER BY id LIMIT :n"
    ),
    "settlements": text(
        "SELECT id,entity_revision,obligation_id,occurrence_on,paid_on,amount_minor,voided_at,expense_transaction_id "
        "FROM settlements WHERE profile_id=:p AND id>:after ORDER BY id LIMIT :n"
    ),
    "loan_payments": text(
        "SELECT id,entity_revision,loan_id,paid_on,amount_minor,strategy,voided_at "
        "FROM loan_payments WHERE profile_id=:p AND id>:after ORDER BY id LIMIT :n"
    ),
    "budget_categories": text(
        "SELECT id,entity_revision,name,archived "
        "FROM budget_categories WHERE profile_id=:p AND id>:after ORDER BY id LIMIT :n"
    ),
    "budget_rules": text(
        "SELECT id,entity_revision,category_id,limit_minor,recurrence,from_month,"
        "ends_before_month,archived_from_month "
        "FROM budget_rules WHERE profile_id=:p AND id>:after ORDER BY id LIMIT :n"
    ),
    "budget_assignments": text(
        "SELECT id,entity_revision,transaction_id,category_id "
        "FROM budget_assignments WHERE profile_id=:p AND id>:after ORDER BY id LIMIT :n"
    ),
    "financial_goals": text(
        "SELECT g.id,g.entity_revision,g.account_id,"
        "COALESCE((SELECT SUM(e.delta_minor) FROM goal_events e WHERE e.profile_id=g.profile_id "
        "AND e.goal_id=g.id),0) AS saved_minor,"
        "COALESCE((SELECT jsonb_agg(e.event ORDER BY e.ordinal) FROM goal_events e "
        "WHERE e.profile_id=g.profile_id AND e.goal_id=g.id),'[]'::jsonb) AS event_log "
        "FROM financial_goals g WHERE g.profile_id=:p AND g.id>:after ORDER BY g.id LIMIT :n"
    ),
    "planner_preferences": text(
        "SELECT id,entity_revision,categories,payment_reminders "
        "FROM planner_preferences WHERE profile_id=:p AND id>:after ORDER BY id LIMIT :n"
    ),
}


def _as_json(value: Any) -> Any:
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, Decimal):
        return _safe_balance(value)
    if isinstance(value, dict):
        return {str(key): _as_json(item) for key, item in value.items()}
    if isinstance(value, (tuple, list)):
        return [_as_json(item) for item in value]
    return value


def _locked_profile(session: Session, scope: VerifiedFinanceScope):
    if not session.execute(text("SELECT finance.lock_financial_read()")).scalar_one():
        raise FinanceCommandError("forbidden", "Нет доступа к финансовому профилю", 403)
    profile = session.execute(text("""
        SELECT id,revision,currency,min_available_revision,profile_type FROM finance_profiles
        WHERE id=:p
    """), {"p": scope.profile_id}).mappings().one_or_none()
    if not profile:
        raise FinanceCommandError("forbidden", "Нет доступа к финансовому профилю", 403)
    return profile


_PAGE_MAX = 5_000
_CURSOR_RE = re.compile(
    r"^(0|[1-9][0-9]{0,18}):(account|obligation|loan|reserve|transaction|settlement|loan_payment|budget_category|budget_rule|budget_assignment|goal|planner_preferences):"
    r"([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$"
)
_KIND_ORDER = ("account",) + tuple(value[0] for value in _ENTITY_FIELDS.values())


def _page_cursor(cursor: str | None, current_revision: int,
                 family_profile: UUID | None = None) -> tuple[str | None, UUID]:
    if cursor is None:
        return None, UUID(int=0)
    if not isinstance(cursor, str) or len(cursor) > 150:
        raise FinanceCommandError("invalid_command", "Неверный курсор финансового снимка", 422)
    if family_profile is not None:
        prefix = str(family_profile) + ":"
        if not cursor.startswith(prefix):
            raise FinanceCommandError("invalid_command", "Курсор другого финансового пространства", 422)
        cursor = cursor[len(prefix):]
    match = _CURSOR_RE.fullmatch(cursor)
    if not match:
        raise FinanceCommandError("invalid_command", "Неверный курсор финансового снимка", 422)
    revision = int(match[1])
    if revision != current_revision:
        raise FinanceCommandError("stale_revision", "Снимок изменён при загрузке страниц", 412, current_revision)
    return match[2], UUID(match[3])


def get_finance_snapshot(
    engine: Engine, *, scope: VerifiedFinanceScope, cursor: str | None = None,
    limit_entities: int = 1_000, legacy_payments: bool = False,
) -> FinanceResult:
    """Stable kind+UUID keyset pages pinned to the full finance revision.

    A subsequent page is refused if concurrent edits advanced profile revision.
    Return 206 (not 200) for partial responses so old clients cannot silently
    treat the first page as a complete financial snapshot. The optional cursor
    is a protocol extension gated on #65/#68 acceptance, NOT a live v1 release.
    """
    if type(limit_entities) is not int or not 1 <= limit_entities <= _PAGE_MAX:
        raise FinanceCommandError("invalid_command", "Неверный размер страницы снимка", 422)
    with finance_transaction(engine, verified_user_id=scope.user_id,
                             profile_id=scope.profile_id) as session:
        profile = _locked_profile(session, scope)
        revision = int(profile["revision"])
        family_profile = scope.profile_id if profile['profile_type'] == 'family' else None
        after_kind, after_id = _page_cursor(cursor, revision, family_profile)
        first_kind = _KIND_ORDER.index(after_kind) if after_kind else 0
        entities: list[dict[str, Any]] = []
        last_kind: str | None = None
        last_id: str | None = None
        full_page = False

        def collect(kind: str, rows, convert):
            nonlocal last_kind, last_id, full_page
            remaining = limit_entities - len(entities)
            extra = len(rows) > remaining
            for row in rows[:remaining]:
                item = convert(row)
                entities.append(item)
                last_kind, last_id = kind, item["id"]
            if extra or len(entities) == limit_entities:
                full_page = True

        if first_kind == 0:
            after = after_id if after_kind == "account" else UUID(int=0)
            account_rows = session.execute(text("""
                SELECT a.id,a.entity_revision,a.name,a.kind,a.currency,a.opening_minor,a.archived_at,
                       a.opening_minor+COALESCE(SUM(p.signed_minor),0) AS balance_minor
                FROM accounts a LEFT JOIN ledger_postings p
                    ON p.profile_id=a.profile_id AND p.account_id=a.id
                WHERE a.profile_id=:pid AND a.id>:after
                GROUP BY a.id,a.profile_id,a.entity_revision,a.name,a.kind,a.currency,
                         a.opening_minor,a.archived_at
                ORDER BY a.id LIMIT :n
            """), {"pid": scope.profile_id, "after": after,
                   "n": limit_entities + 1}).mappings().all()
            ids = [a["id"] for a in account_rows[:limit_entities]]
            reserved = session.execute(text("""
                SELECT account_id,COALESCE(SUM(delta_minor),0) AS amount
                FROM account_earmarks WHERE profile_id=:p
                    AND account_id=ANY(:ids)
                GROUP BY account_id
            """), {"p": scope.profile_id, "ids": ids}).mappings().all() if ids else []
            by_account = {r["account_id"]: _safe_balance(r["amount"]) for r in reserved}

            def account_entity(row):
                balance = _safe_balance(row["balance_minor"])
                reserve = by_account.get(row["id"], 0)
                available = _safe_balance(balance - reserve)
                return {
                    "id": str(row["id"]), "entity_revision": int(row["entity_revision"]),
                    "kind": "account",
                    "data": {
                        "name": row["name"], "type": row["kind"],
                        "currency": row["currency"].strip(),
                        "opening_minor": int(row["opening_minor"]),
                        "balance_minor": balance,
                        "reserved_minor": reserve, "available_minor": available,
                        "archived_at": _as_json(row["archived_at"]),
                    },
                }

            collect("account", account_rows, account_entity)

        if not full_page:
            for index, (table, (kind, fields)) in enumerate(_ENTITY_FIELDS.items(), start=1):
                if index < first_kind:
                    continue
                after = after_id if after_kind == kind else UUID(int=0)
                remaining = limit_entities - len(entities)
                rows = session.execute(_ENTITY_QUERIES[table], {
                    "p": scope.profile_id, "after": after, "n": remaining + 1,
                }).mappings().all()
                collect(kind, rows, lambda row, k=kind, cols=fields: {
                    "id": str(row["id"]),
                    "entity_revision": int(row["entity_revision"]),
                    "kind": k,
                    "data": {
                        field: (row[field].isoformat()[:7]
                                if k == "budget_rule" and isinstance(row[field], date)
                                else _as_json(row[field]))
                        for field in cols
                        if field != "expense_transaction_id" or (not legacy_payments and row[field] is not None)
                        if (k not in ("obligation", "loan") or
                            field not in ("payment_methods", "note") or row[field] is not None)
                    },
                })
                if full_page:
                    break

        from .distribution import attach_goal_coverage
        attach_goal_coverage(session, scope.profile_id, entities)

        # Reserve totals alone are not enough to reconstruct which account
        # can safely release which earmarked funds after a 410 re-snapshot.
        reserves = {
            UUID(item["id"]): item
            for item in entities if item["kind"] == "reserve"
        }
        allocations = _reserve_pairs(session, scope.profile_id, list(reserves))
        event_logs = _reserve_history(session, scope.profile_id, list(reserves))
        for reserve_id, item in reserves.items():
            pairs = allocations[reserve_id]
            if sum(pair["allocated_minor"] for pair in pairs) != item["data"]["allocated_minor"]:
                raise FinanceCommandError(
                    "service_unavailable", "Неполное распределение резерва", 503
                )
            item["data"]["allocations_by_account"] = pairs
            item["data"]["event_log"] = event_logs[reserve_id]

        # Only fetch postings and links for the transactions in this page,
        # not every historical transaction. This remains bounded at page_size*2.
        transactions = {
            entity["id"]: entity for entity in entities if entity["kind"] == "transaction"
        }
        transaction_ids = [UUID(txid) for txid in transactions]
        if transaction_ids:
            postings = session.execute(text("""
                SELECT transaction_id,account_id,signed_minor FROM ledger_postings
                WHERE profile_id=:p AND transaction_id=ANY(:ids)
                ORDER BY transaction_id,account_id
            """), {"p": scope.profile_id, "ids": transaction_ids}).mappings().all()
            for posting in postings:
                tx = transactions.get(str(posting["transaction_id"]))
                if tx is None:
                    raise FinanceCommandError("service_unavailable", "Неполный журнал транзакций", 503)
                tx["data"].setdefault("postings", []).append({
                    "account_id": str(posting["account_id"]),
                    "signed_minor": int(posting["signed_minor"]),
                })
            links = session.execute(text("""
                SELECT transaction_id,settlement_id,loan_payment_id FROM ledger_payment_links
                WHERE profile_id=:p AND transaction_id=ANY(:ids)
                ORDER BY transaction_id
            """), {"p": scope.profile_id, "ids": transaction_ids}).mappings().all()
            for link in links:
                tx = transactions.get(str(link["transaction_id"]))
                if tx is None:
                    raise FinanceCommandError("service_unavailable", "Повреждена связь платежа", 503)
                tx["data"]["payment_link"] = {
                    "settlement_id": _as_json(link["settlement_id"]),
                    "loan_payment_id": _as_json(link["loan_payment_id"]),
                }
            if legacy_payments:
                # The original v1 reader can only associate a paid occurrence with
                # a payment transaction. Project the same debit on its own page,
                # never create a payment or a voidable ledger_payment_links row.
                for txid, fact in session.execute(text("""
                    SELECT expense_transaction_id,id FROM settlements
                    WHERE profile_id=:p AND expense_transaction_id=ANY(:ids) AND voided_at IS NULL
                """), {"p": scope.profile_id, "ids": transaction_ids}):
                    data = transactions[str(txid)]["data"]
                    if data["kind"] != "expense" or "payment_link" in data:
                        raise FinanceCommandError("service_unavailable", "Повреждена связь расхода", 503)
                    data["kind"] = "payment"
                    data["payment_link"] = {"settlement_id": str(fact), "loan_payment_id": None}
            reserve_payments = session.execute(text("""
                SELECT id,reserve_id,account_id,delta_minor,
                       linked_transaction_id,reverses_allocation_id
                FROM reserve_allocations
                WHERE profile_id=:p AND linked_transaction_id=ANY(:ids)
                ORDER BY linked_transaction_id
            """), {"p": scope.profile_id, "ids": transaction_ids}).mappings().all()
            for allocation in reserve_payments:
                tx = transactions.get(str(allocation["linked_transaction_id"]))
                if tx is None or "reserve_allocation" in tx["data"]:
                    raise FinanceCommandError("service_unavailable", "Повреждён журнал резерва", 503)
                tx["data"]["reserve_allocation"] = {
                    "id": str(allocation["id"]),
                    "reserve_id": str(allocation["reserve_id"]),
                    "account_id": str(allocation["account_id"]),
                    "delta_minor": int(allocation["delta_minor"]),
                    "reverses_allocation_id": _as_json(allocation["reverses_allocation_id"]),
                }

        body = {
            "schema_version": 1, "profile_id": str(scope.profile_id),
            "revision": revision, "currency": profile["currency"].strip(),
            "entities": entities, "server_at": datetime.now(timezone.utc).isoformat(),
        }
        if full_page and last_kind is not None and last_id is not None:
            prefix = f"{family_profile}:" if family_profile is not None else ""
            body["next_cursor"] = f"{prefix}{revision}:{last_kind}:{last_id}"
        return FinanceResult(206 if "next_cursor" in body else 200,
                             body, _opaque_etag(scope.profile_id, revision))

def get_finance_delta(
    engine: Engine, *, scope: VerifiedFinanceScope, since_revision: int,
    page_revisions: int = 100, legacy_payments: bool = False,
) -> FinanceResult:
    """Page at revision boundaries, never drop or split multi-row revisions."""
    if type(since_revision) is not int or since_revision < 0:
        raise FinanceCommandError("invalid_command", "Неверная исходная ревизия", 422)
    if type(page_revisions) is not int or not 1 <= page_revisions <= 200:
        raise FinanceCommandError("invalid_command", "Неверный размер страницы", 422)
    with finance_transaction(engine, verified_user_id=scope.user_id,
                             profile_id=scope.profile_id) as session:
        profile = _locked_profile(session, scope)
        current = int(profile["revision"])
        minimum = int(profile["min_available_revision"])
        if since_revision < minimum:
            raise FinanceCommandError("snapshot_required", "Необходим новый снимок", 410, current)
        if since_revision > current:
            raise FinanceCommandError("invalid_command", "Ревизия опережает сервер", 422)
        revs = session.execute(text("""
            SELECT DISTINCT revision FROM change_log
            WHERE profile_id=:p AND revision>:since
            ORDER BY revision LIMIT :n
        """), {"p": scope.profile_id, "since": since_revision,
               "n": page_revisions + 1}).scalars().all()
        selected = revs[:page_revisions]
        has_more = len(revs) > page_revisions
        upper = int(selected[-1]) if selected else since_revision
        if (any(int(rev) != since_revision + index
                for index, rev in enumerate(selected, start=1))
            or (not has_more and upper < current)):
            # A non-empty selected page can still hide a missing *tail*:
            # profile revision=3, journal=[1] would incorrectly claim
            # has_more=false and tempt #68 clients to stop at revision 1.
            # On a final page we MUST have reached the authoritative
            # profile revision, not merely the last available log row.
            # Never acknowledge an incomplete committed journal.
            raise FinanceCommandError("service_unavailable", "Журнал содержит пропуск", 503)
        # Bound pages containing repeated full-size QR metadata before loading
        # their JSON payloads. Never split a revision or skip the cursor.
        if len(selected) > 1:
            sizes = session.execute(text("""
                SELECT revision,sum(octet_length(payload::text)+512) AS bytes
                FROM change_log WHERE profile_id=:p AND revision>:low AND revision<=:high
                GROUP BY revision ORDER BY revision
            """), {"p": scope.profile_id, "low": since_revision, "high": upper}).all()
            used = 0
            for index, (_, size) in enumerate(sizes):
                if index > 0 and used + int(size) > 1_900_000:
                    selected = selected[:index]
                    upper = int(selected[-1])
                    has_more = True
                    break
                used += int(size)
        rows = session.execute(text("""
            SELECT revision,ordinal,schema_version,kind,entity_id,payload
            FROM change_log WHERE profile_id=:p AND revision>:low AND revision<=:high
            ORDER BY revision,ordinal
        """), {"p": scope.profile_id, "low": since_revision,
               "high": upper}).mappings().all()
        if len(rows) > 2_000:
            raise FinanceCommandError("service_unavailable", "Страница журнала превышает лимит", 503)
        changes = []
        next_ordinal = {int(rev): 0 for rev in selected}
        for item in rows:
            rev = int(item["revision"])
            ordinal = int(item["ordinal"])
            payload = item["payload"]
            if (rev not in next_ordinal or ordinal != next_ordinal[rev]
                or item["schema_version"] != 1
                or item["kind"] not in ("upsert", "tombstone", "ledger_posted")
                or not isinstance(item["entity_id"], UUID)
                or not isinstance(payload, dict)):
                raise FinanceCommandError("service_unavailable", "Журнал изменений повреждён", 503)
            next_ordinal[rev] += 1
            entity = payload.get("entity")
            if (legacy_payments and isinstance(entity, dict) and entity.get("kind") == "settlement"
                    and isinstance(entity.get("data"), dict) and entity["data"].get("expense_transaction_id")):
                # An old reader cannot apply a fact-only delta to an existing debit.
                raise FinanceCommandError("snapshot_required", "Необходим новый снимок", 410, current)
            payload = dict(payload)
            entity_revision = payload.pop("_entity_revision", None)
            if type(entity_revision) is not int or not 1 <= entity_revision <= 2**53 - 1:
                raise FinanceCommandError("service_unavailable", "Ревизия события отсутствует", 503)
            changes.append({
                "revision": rev,
                "ordinal": ordinal,
                "kind": item["kind"],
                "entity_id": str(item["entity_id"]),
                "entity_revision": entity_revision,
                "payload": _as_json(payload),
            })
        if any(count == 0 for count in next_ordinal.values()):
            raise FinanceCommandError("service_unavailable", "Неполный журнал изменений", 503)
        return FinanceResult(200, {
            "schema_version": 1, "from_revision": since_revision,
            "to_revision": current, "next_since_revision": upper,
            "has_more": has_more, "changes": changes,
        }, _opaque_etag(scope.profile_id, current))


def get_committed_command_delta(
    engine: Engine, *, scope: VerifiedFinanceScope, mutation_id: str,
) -> FinanceResult:
    """Read exactly one committed command's still-retained journal revision.

    The ordinary cursor watermark still applies to general history. A cursor
    may become stale after an import even while this exact, immutable revision
    remains present. Never reconstruct missing rows from the stored receipt.
    """
    if not isinstance(mutation_id, str) or not re.fullmatch(
        r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", mutation_id,
    ):
        raise FinanceCommandError("invalid_command", "Неверный идентификатор операции", 422)
    with finance_transaction(engine, verified_user_id=scope.user_id,
                             profile_id=scope.profile_id) as session:
        profile = _locked_profile(session, scope)
        current = int(profile["revision"])
        receipt = session.execute(text("""
            SELECT committed_revision,status_code,response_body FROM command_receipts
            WHERE profile_id=:p AND client_mutation_id=:id
        """), {"p": scope.profile_id, "id": UUID(mutation_id)}).mappings().one_or_none()
        body = receipt["response_body"] if receipt else None
        revision = receipt["committed_revision"] if receipt else None
        if (not receipt or receipt["status_code"] != 201 or type(revision) is not int
                or not 1 <= revision <= current or not isinstance(body, dict)
                or body.get("client_mutation_id") != mutation_id or body.get("revision") != revision
                or not isinstance(body.get("changes"), list) or not 1 <= len(body["changes"]) <= 2000):
            raise FinanceCommandError("snapshot_required", "Независимый журнал операции недоступен", 410, current)
        rows = session.execute(text("""
            SELECT revision,ordinal,schema_version,kind,entity_id,payload
            FROM change_log WHERE profile_id=:p AND revision=:r ORDER BY ordinal LIMIT 2001
        """), {"p": scope.profile_id, "r": revision}).mappings().all()
        if len(rows) != len(body["changes"]) or len(rows) > 2000:
            raise FinanceCommandError("snapshot_required", "Независимый журнал операции недоступен", 410, current)
        changes = []
        for ordinal, item in enumerate(rows):
            payload = item["payload"]
            if (item["ordinal"] != ordinal or item["revision"] != revision or item["schema_version"] != 1
                    or item["kind"] not in ("upsert", "tombstone", "ledger_posted")
                    or not isinstance(item["entity_id"], UUID) or not isinstance(payload, dict)):
                raise FinanceCommandError("snapshot_required", "Независимый журнал операции недоступен", 410, current)
            payload = dict(payload)
            entity_revision = payload.pop("_entity_revision", None)
            if type(entity_revision) is not int or not 1 <= entity_revision <= 2**53 - 1:
                raise FinanceCommandError("snapshot_required", "Независимый журнал операции недоступен", 410, current)
            changes.append({"revision": revision, "ordinal": ordinal, "kind": item["kind"],
                            "entity_id": str(item["entity_id"]), "entity_revision": entity_revision,
                            "payload": _as_json(payload)})
        return FinanceResult(200, {"schema_version": 1, "from_revision": revision - 1,
                                  "to_revision": revision, "next_since_revision": revision,
                                  "has_more": False, "changes": changes},
                             _opaque_etag(scope.profile_id, revision))
