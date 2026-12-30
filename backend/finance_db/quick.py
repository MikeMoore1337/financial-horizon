"""One confirmed daily operation under the same lock as the ledger."""
from calendar import monthrange
from datetime import date, timedelta
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy import text

from .ledger_service import _opaque_etag, _integer, _date, MAX_MINOR
from .excel_roundtrip import digest
from .expense_links import apply_link, schedule


def check(ok, reason="Проверьте параметры операции"):
    if not ok:
        raise HTTPException(422, reason)


def key(b, token):
    return "quick:" + digest([b.scope.user_id, str(UUID(token))])


def source(b, ident, restoring=False):
    e = b.entities[ident]
    d = e["data"]
    check(e["kind"] == "transaction" and d["kind"] in ("income", "expense")
          and len(d["postings"]) == 1 and not d.get("payment_link"))
    params = dict(p=b.p, i=ident)
    check(not b.s.scalar(text("""
        SELECT 1 FROM bank_import_rows WHERE profile_id=:p AND transaction_id=:i
        UNION ALL SELECT 1 FROM goal_events WHERE profile_id=:p AND ledger_transaction_id=:i
    """), params), "Для связанной записи используйте исходный раздел")
    if not restoring:
        check(not b.s.scalar(text("""
            SELECT 1 FROM ledger_transactions WHERE profile_id=:p AND reversed_transaction_id=:i
        """), params), "Запись уже отменена")
    cat = b.s.scalar(text("""
        SELECT category_id FROM budget_assignments WHERE profile_id=:p AND transaction_id=:i
    """), params)
    post = d["postings"][0]
    return dict(account=post["account_id"], amount=abs(post["signed_minor"]), kind=d["kind"],
                day=d["occurred_on"], note=d.get("note") or "", category=str(cat) if cat else None,
                parts=b.parts.get(ident, []))


def available_plans(b, today):
    paid = {(str(i), month): total for i, month, total in b.s.execute(text("""
        SELECT obligation_id,to_char(occurrence_on,'YYYY-MM-DD'),sum(amount_minor)
        FROM settlements WHERE profile_id=:p AND voided_at IS NULL GROUP BY 1,2
    """), dict(p=b.p))}
    for ident, entity in b.entities.items():
        d = entity["data"]
        if entity["kind"] != "obligation" or d.get("deleted_at"):
            continue
        start = date.fromisoformat(d["starts_on"])
        unit = d["recurrence_unit"]
        due = start
        if unit=="week" and start<today:
            stride=7*d["recurrence_every"]
            due=start+timedelta(days=((today-start).days//stride)*stride)
        elif unit != "none" and start < today:
            period = d["recurrence_every"] * (12 if unit == "year" else 1)
            elapsed = (today.year-start.year)*12 + today.month-start.month
            if elapsed % period:
                continue
            due = today.replace(day=min(start.day, monthrange(today.year, today.month)[1]))
        left = d["amount_minor"] - int(paid.get((ident,due.isoformat()),0) if unit=="week" else sum(n for (i,key),n in paid.items() if i==ident and key[:7]==due.isoformat()[:7]))
        if left > 0:
            yield dict(id=ident, title=d["title"], direction=d["direction"],
                       day=due.isoformat(), repeat=unit, remaining=left)


def options(b, args, goals):
    accounts = [dict(id=i, name=e["data"]["name"]) for i, e in b.entities.items()
                if e["kind"] == "account" and e["data"].get("archived_at") is None]
    recent = b.s.execute(text("""
        SELECT l.account_id,a.category_id FROM ledger_transactions t
        JOIN ledger_postings l ON l.profile_id=t.profile_id AND l.transaction_id=t.id
        LEFT JOIN budget_assignments a ON a.profile_id=t.profile_id AND a.transaction_id=t.id
        WHERE t.profile_id=:p AND t.actor_user_id=:u AND t.kind IN ('expense','income')
        AND NOT EXISTS (SELECT 1 FROM ledger_transactions r WHERE r.profile_id=t.profile_id
          AND r.reversed_transaction_id=t.id)
        ORDER BY t.posted_at DESC LIMIT 30
    """), dict(p=b.p, u=b.scope.user_id)).all()
    plans = list(available_plans(b, _date(args.get("today", b.today))))
    return dict(revision=b.rev, etag=_opaque_etag(b.p,b.rev), accounts=accounts, plans=plans,
                recent=[str(r.account_id) for r in recent], goals=goals,
                categories=list(dict.fromkeys(str(r.category_id) for r in recent if r.category_id)),
                draft=source(b,args["source"]) if args.get("source") else None,
                **(schedule(b) if args.get("withSchedule") else {}))


def cash(b, v, previous=None):
    account, amount, kind = v["account"], v["amount"], v["kind"]
    check(kind in ("expense","income") and b.entities[account]["kind"] == "account")
    if previous:
        check(source(b,previous)["kind"] == kind)
    new = str(uuid4())
    data = dict(id=new, occurred_on=v["day"], account_id=account,
                signed_minor=-amount if kind == "expense" else amount, kind=kind, note=v["note"] or None)
    if previous:
        b.replace(previous, data)
    else:
        b.run("transaction.record",data)
    category, parts = v.get("category"), v.get("parts")
    if category or parts:
        check(kind == "expense" and not (parts and category))
        if parts:
            check(isinstance(parts,list) and len(parts)<=64 and all(
                isinstance(row,dict) and set(row)=={"category","amount"} for row in parts))
        b.entities[new] = dict(kind="transaction",entity_revision=1,
                               data=dict(kind=kind,postings=[data]))
        b.assign(new, category, parts)
    return new


def perform(b, args, goals, *, snapshot_current=True):
    token = args["token"]
    receipt = key(b,token)
    fingerprint = digest(args)
    prior = b.get(receipt)
    if prior:
        if prior["fingerprint"] != fingerprint:
            raise HTTPException(409, "Команда с этим ключом уже обработана")
        result = prior["result"]
        now = int(b.s.scalar(text("SELECT extract(epoch FROM clock_timestamp()) * 1000000")))
        remaining = max(0, (prior["until"] - now)//1000)
        return dict(result, remaining=remaining, undo=result["undo"] and remaining>0)
    # Replay under the write lock even if a concurrent edit invalidated the snapshot.
    # A new command always needs both a current snapshot and matching client versions.
    if (not snapshot_current or type(args["revision"]) is not int
            or args["revision"] != b.rev or args["etag"] != _opaque_etag(b.p,b.rev)):
        raise HTTPException(409, "Бюджет изменился. Обновите данные перед сохранением.")
    undo = None
    target = None
    if args["action"] == "expenseLink":
        check(set(args) == {"action", "revision", "etag", "token", "transaction", "expected", "plan", "occurrence"})
        target = args["transaction"]
        apply_link(b, target, args["expected"], args["plan"], args["occurrence"])
    elif args["action"] == "quickUndo":
        original = b.get(key(b,args["original"]))
        if not original or not original.get("undo") or original["result"]["revision"] != b.rev:
            raise HTTPException(409, "Отмена недоступна после изменения бюджета")
        if b.s.scalar(text("SELECT extract(epoch FROM clock_timestamp()) * 1000000")) > original["until"]:
            raise HTTPException(409, "Время отмены истекло")
        info = original["undo"]
        ident = info["id"]
        if info.get("fact"):
            apply_link(b, ident, info["fact"], None, None, reverse=True)
        elif info["prior"]:
            target = cash(b, source(b,info["prior"],restoring=True), ident)
        else:
            ids = [p["account_id"] for p in b.entities[ident]["data"]["postings"]]
            b.run("transaction.reverse",dict(transaction_id=ident,reason="Быстрая отмена"),ident,*ids)
    else:
        v = args["draft"]
        kind, acc, day = v["kind"], v["account"], v["day"]
        check(b.entities[acc]["kind"]=="account")
        amount = _integer(v["amount"],1,MAX_MINOR)
        _date(day)
        previous = v.get("edit")
        fact = None
        if kind == "expense" and v.get("plan"):
            check(not previous and not v.get("parts"))
            target = str(uuid4())
            fact = apply_link(b, target, None, v["plan"], v["occurrence"], draft=v)
        elif v.get("plan"):
            check(not previous and kind in ("payment","income"))
            plan = v["plan"]
            e = b.entities[plan]
            check(e["kind"]=="obligation" and e["data"]["direction"] ==
                  ("income" if kind=="income" else "expense"))
            b.run("settlement.payment.record",dict(transaction_id=str(uuid4()),fact_id=str(uuid4()),
                  account_id=acc,amount_minor=amount,paid_on=day,obligation_id=plan,
                  occurrence_on=v["occurrence"]),acc,plan)
        elif kind=="goal" and goals and not previous:
            b.run("goal.append",dict(goal_id=str(uuid4()),account_id=acc,event=dict(
                id=str(uuid4()),type="create",on=b.today,title=v["title"],category="other",
                targetCents=amount,targetDate=day,openingCents=0,monthlyCents=None,
                plannedFunding="virtual")),acc)
        elif kind=="transfer" and not previous:
            other = v["to"]
            check(b.entities[other]["kind"]=="account")
            target = b.run("account.transfer",dict(from_account_id=acc,to_account_id=other,
                amount_minor=amount,occurred_on=day),acc,other)[0]["entity_id"]
        else:
            target = cash(b,v,previous)
        if target:
            undo = dict(id=target,prior=previous,fact=fact)
    result = dict(revision=b.rev, etag=_opaque_etag(b.p,b.rev), undo=bool(undo), target=target)
    until = int(b.s.scalar(text("SELECT extract(epoch FROM clock_timestamp()) * 1000000"))) + 15000000
    b.put(receipt,dict(fingerprint=fingerprint,result=result,undo=undo,until=until))
    return dict(result,remaining=15000)
