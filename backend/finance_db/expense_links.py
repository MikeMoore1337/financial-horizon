"""Apply one existing, indivisible debit to a scheduled expense under the profile lock."""
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import text

from .ledger_service import (
    _check_settlement, _date, _payment_fact_sync_entity, _publish_changes, _stage, _uuid,
)


def require_unlinked(b, ident):
    if (b.get("dist:protected:"+ident) or {}).get("active"):
        raise HTTPException(409, "Сначала отмените распределение")
    if b.s.scalar(text("""
        SELECT 1 FROM settlements WHERE profile_id=:p AND expense_transaction_id=:tx AND voided_at IS NULL
    """), dict(p=b.p, tx=_uuid(ident))):
        raise HTTPException(409, "Сначала снимите связь расхода с платежом")


def eligible(b, tx):
    # Recheck the journal and annotations, including those which do not bump
    # the profile revision (family shares). Never trust a client-supplied amount.
    return b.s.execute(text("""
        SELECT t.occurred_on, l.account_id, -l.signed_minor AS amount
        FROM ledger_transactions t JOIN ledger_postings l
          ON l.profile_id=t.profile_id AND l.transaction_id=t.id
        WHERE t.profile_id=:p AND t.id=:tx AND t.kind='expense' AND l.signed_minor<0
          AND (SELECT count(*) FROM ledger_postings WHERE profile_id=:p AND transaction_id=:tx)=1
          AND NOT EXISTS (SELECT 1 FROM ledger_transactions WHERE profile_id=:p AND reversed_transaction_id=:tx)
          AND NOT EXISTS (SELECT 1 FROM ledger_payment_links WHERE profile_id=:p AND transaction_id=:tx)
          AND NOT EXISTS (SELECT 1 FROM bank_import_rows WHERE profile_id=:p AND transaction_id=:tx)
          AND NOT EXISTS (SELECT 1 FROM import_record_map WHERE profile_id=:p AND target_id=:tx)
          AND NOT EXISTS (SELECT 1 FROM goal_events WHERE profile_id=:p AND ledger_transaction_id=:tx)
          AND NOT EXISTS (SELECT 1 FROM reserve_allocations WHERE profile_id=:p AND linked_transaction_id=:tx)
          AND NOT EXISTS (SELECT 1 FROM automation_records WHERE profile_id=:p AND
            (record_key IN ('parts:'||:key,'share:'||:key,'refund-link:'||:key)
             OR (record_key LIKE 'upload:%' AND payload->'items' @>
                  jsonb_build_array(jsonb_build_object('target', CAST(:key AS text))))))
    """), dict(p=b.p, tx=tx, key=str(tx))).one_or_none()


def schedule(b):
    return dict(
        schedule=[e for e in b.entities.values() if e["kind"] == "obligation" or
                  (e["kind"] == "settlement" and not e["data"]["voided_at"])],
        reserved=[e["data"]["obligation_id"] for e in b.entities.values()
                  if e["kind"] == "reserve" and not e["data"]["archived_at"]
                  and e["data"].get("period_months") is not None],
    )


def payment_options(b, args, writable):
    from .quick import options
    result = options(b, {}, False)
    result.update(schedule(b), writable=writable)
    for account in result["accounts"]:
        account["available"] = b.entities[account["id"]]["data"]["available_minor"]
    if "transaction" not in args:
        return result
    tx = _uuid(args["transaction"])
    entry = b.entities[str(tx)]
    if entry["kind"] != "transaction":
        raise HTTPException(422, "Операция недоступна")
    row = entry["data"]
    category = b.s.scalar(text("""
        SELECT c.name FROM budget_assignments a JOIN budget_categories c
          ON c.profile_id=a.profile_id AND c.id=a.category_id
        WHERE a.profile_id=:p AND a.transaction_id=:tx
    """), dict(p=b.p, tx=tx))
    history = [dict(before=item["before"], after=item["after"], at=at.isoformat(),
                    mine=item["actor"] == b.scope.user_id)
               for item, at in b.s.execute(text("""
                   SELECT payload,created_at FROM automation_records
                   WHERE profile_id=:p AND record_key LIKE :prefix ORDER BY created_at DESC
               """), dict(p=b.p, prefix="expense-link:"+str(tx)+":%"))]
    result["transaction"] = dict(
        id=str(tx), kind=row["kind"], day=row["occurred_on"], note=row["note"],
        postings=[dict(amount=p["signed_minor"], account=b.entities[p["account_id"]]["data"]["name"],
                       balance=b.entities[p["account_id"]]["data"]["balance_minor"])
                  for p in row["postings"]],
        category=category, history=history, eligible=writable and eligible(b, tx) is not None,
    )
    return result


def stage_quick_undo(b, ident):
    # A quick undo corrects the same day. Trust only the locked snapshot,
    # never the server's UTC calendar day or a replacement date from the client.
    entry = b.entities[ident]["data"]
    accounts = [p["account_id"] for p in entry["postings"]]
    versions = {i: b.entities[i]["entity_revision"] for i in (ident, *accounts)}
    command = dict(action="transaction.reverse", payload=dict(transaction_id=ident, reason="Быстрая отмена"))
    return _stage(b.s, b.scope, command, versions, b.rev, correction_date=_date(entry["occurred_on"]))


def apply_link(b, ident, expected, plan, occurrence, *, draft=None, reverse=False, distribution=False, staged=None):
    """One SQL commit and one indivisible delta, including quick save/undo if requested."""
    tx = _uuid(ident)
    changes = []
    if not distribution and (b.get("dist:protected:"+ident) or {}).get("active"):
        raise HTTPException(409, "Сначала снимите связь в распределении")
    b.rev += 1

    def stage(action, payload, versions):
        changes.extend(_stage(b.s, b.scope, dict(action=action, payload=payload), versions, b.rev))

    if draft is not None:
        account = draft["account"]
        stage("transaction.record", dict(id=ident, occurred_on=draft["day"], account_id=account,
              kind="expense", signed_minor=-draft["amount"], note=draft["note"] or None),
              {account: b.entities[account]["entity_revision"]})
        if draft.get("category"):
            stage("budget.category.assign", dict(transaction_id=ident, category_id=draft["category"]),
                  {ident: 1})
    expense = eligible(b, tx)
    if not expense:
        raise HTTPException(422, "Для связанной или отменённой записи используйте исходный раздел")
    old = b.s.execute(text("""
        SELECT id,obligation_id,occurrence_on FROM settlements
        WHERE profile_id=:p AND expense_transaction_id=:tx AND voided_at IS NULL FOR UPDATE
    """), dict(p=b.p, tx=tx)).one_or_none()
    if (str(old.id) if old else None) != expected:
        raise HTTPException(409, "Связь уже изменилась. Обновите операцию.")
    if (plan is None) != (occurrence is None) or (not old and plan is None):
        raise HTTPException(422, "Укажите платёж и дату")
    before = after = None

    def publish(fact):
        entity = _payment_fact_sync_entity(b.s, b.p, fact, settlement=True)
        changes.append(("upsert", fact, entity["entity_revision"], dict(entity=entity)))

    if old:
        before = dict(plan=str(old.obligation_id), day=old.occurrence_on.isoformat(), fact=str(old.id))
        if before["plan"] == plan and before["day"] == occurrence:
            raise HTTPException(422, "Выберите другой платёж")
        b.s.execute(text("""
            UPDATE settlements SET voided_at=now(),entity_revision=entity_revision+1
            WHERE profile_id=:p AND id=:id AND voided_at IS NULL
        """), dict(p=b.p, id=old.id))
        publish(old.id)
    if plan is not None:
        target = _uuid(plan)
        source, due = _check_settlement(b.s, b.p, {plan: b.entities[plan]["entity_revision"]},
                                        target, dict(occurrence_on=occurrence), expense.amount, distribution=distribution)
        if source["direction"] != "expense":
            raise HTTPException(422, "Выберите расходное обязательство")
        fact = uuid4()
        b.s.execute(text("""
            INSERT INTO settlements(profile_id,id,obligation_id,occurrence_on,paid_on,amount_minor,expense_transaction_id)
            VALUES (:p,:id,:plan,:due,:paid,:amount,:tx)
        """), dict(p=b.p, id=fact, plan=target, due=due, paid=expense.occurred_on, amount=expense.amount, tx=tx))
        after = dict(plan=plan, day=occurrence, fact=str(fact))
        publish(fact)
    if reverse:
        changes.extend(stage_quick_undo(b, ident))
    if staged is None:
        _publish_changes(b.s, b.p, "expense.link", changes, b.rev)
    else:
        staged.extend(changes)
    b.put(f"expense-link:{ident}:{b.rev}", dict(before=before, after=after, actor=b.scope.user_id))
    if staged is not None:
        b.rev -= 1
    return after["fact"] if after else None
