"""Atomic FH/2 undo. Keep references into the immutable journal, never a budget copy."""
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy import text

from . import excel_roundtrip as x
from .ledger_service import _opaque_etag
from .quick import cash


def stamp(b, ids):
    if not ids:
        return {}
    rows = b.s.execute(text("""
        SELECT t.id, t.entity_revision, a.entity_revision, a.category_id
        FROM ledger_transactions t LEFT JOIN budget_assignments a
          ON a.profile_id=t.profile_id AND a.transaction_id=t.id
        WHERE t.profile_id=:p AND t.id=ANY(CAST(:ids AS uuid[]))
    """), dict(p=b.p, ids=ids))
    return {str(k): [rev, version, str(cat) if cat else None] for k, rev, version, cat in rows}


def record(b, selected, changes, meta, targets, name):
    key = str(uuid4())
    items = [dict(sheet=r["sheet"], line=r["line"], source=r.get("key"), old=r["id"], target=t,
                  delta=(r["values"][3] - (r["now"][3] if r["id"] else 0))
                  if r["sheet"] == x.OPS else None) for r, t in zip(selected, targets, strict=True)]
    safe = all(i["sheet"] == x.OPS and i["target"] for i in items)
    ids = list({k for i in items for k in (i["old"], i["target"]) if k}) if safe else []
    name = "".join(c for c in str(name).replace(chr(92), "/").split("/")[-1] if c.isprintable())
    b.put("upload:"+key, dict(id=key, actor=b.scope.user_id, revision=b.rev, name=name[:100] or "FH.xlsx",
          export=meta["export"], created=sum(not i["old"] for i in items),
          updated=sum(bool(i["old"]) for i in items), skipped=len(changes)-len(items),
          errors=sum(c["status"]=="error" for c in changes), items=items,
          versions=stamp(b, ids), supported=safe))
    return key


def owner(b):
    return b.s.scalar(text("""
        SELECT CASE WHEN profile_type='personal' THEN true
               ELSE finance.family_metadata()->>'role'='owner' END
        FROM finance_profiles WHERE id=:p
    """), dict(p=b.p))


def history(b,writable):
    admin = owner(b)
    rows = b.s.execute(text("""
        SELECT payload,created_at,created_at+interval '720 hours'>clock_timestamp()
        FROM automation_records WHERE profile_id=:p AND record_key LIKE 'upload:%'
        ORDER BY created_at DESC LIMIT 100
    """), dict(p=b.p))
    result = []
    for r, at, fresh in rows:
        mine = r["actor"] == b.scope.user_id
        result.append(dict(id=r["id"], name=r["name"] if mine and writable else "Семейная книга",
            mine=mine, at=at.isoformat(), created=r["created"], updated=r["updated"],
            skipped=r["skipped"], errors=r["errors"], undone=r.get("undone"),
            reason=("Только просмотр" if not writable else "Уже отменено" if r.get("undone") else "Истекли 30 дней" if not fresh else
                    "Нужен владелец или автор" if not (admin or mine) else
                    "Есть изменения планов, лимитов, категорий или частей покупки" if not r["supported"] else "")))
    legacy = b.s.execute(text("""
        SELECT id,actor_user_id,committed_at,operation_count,'Банковская выписка',status
        FROM bank_import_batches WHERE profile_id=:p
        UNION ALL
        SELECT i.id,i.actor_user_id,i.committed_at,count(m.target_id),'Первичный перенос',i.status
        FROM import_batches i LEFT JOIN import_record_map m
          ON m.profile_id=i.profile_id AND m.source_sha256=i.source_sha256
        WHERE i.profile_id=:p AND i.committed_at IS NOT NULL
        GROUP BY i.id,i.profile_id,i.actor_user_id,i.committed_at,i.status
        ORDER BY committed_at DESC LIMIT 100
    """),dict(p=b.p))
    for ident,actor,at,count,name,status in legacy:
        bank = name=="Банковская выписка"
        reason = ("Отменено" if status=="cancelled" else "Проверка отмены в разделе банковских выписок"
                  if bank else "Нет обратимой истории всех связанных записей")
        result.append(dict(id=str(ident),mine=actor==b.scope.user_id,name=name,at=at.isoformat(),
                           linked=not bank,created=count,updated=None,errors=None,skipped=None,reason=reason))
    result.sort(key=lambda i:i["at"], reverse=True)
    return dict(rows=result, revision=b.rev, etag=_opaque_etag(b.p,b.rev))


def undo(b, args):
    key = "upload:"+str(UUID(args["id"]))
    r = b.get(key)
    if not r or not (r["actor"] == b.scope.user_id or owner(b)):
        raise HTTPException(403)
    if r.get("undone"):
        return dict(undone=True, revision=r["undoRevision"])
    if args["revision"] != b.rev or args["etag"] != _opaque_etag(b.p,b.rev):
        raise HTTPException(409, "Повторите сверку")
    if not r["supported"] or not b.s.scalar(text("""
        SELECT created_at + interval '720 hours' > clock_timestamp()
        FROM automation_records WHERE profile_id=:p AND record_key=:k
    """), dict(p=b.p, k=key)):
        raise HTTPException(409, "Отмена недоступна")
    if stamp(b,list(r["versions"])) != r["versions"]:
        raise HTTPException(409, "После загрузки изменены категории или операции")
    ids=list(r["versions"])
    linked=b.s.scalar(text("""
        SELECT EXISTS(
          SELECT 1 FROM bank_import_rows WHERE profile_id=:p AND transaction_id=ANY(CAST(:ids AS uuid[]))
          UNION ALL SELECT 1 FROM goal_events WHERE profile_id=:p AND ledger_transaction_id=ANY(CAST(:ids AS uuid[]))
          UNION ALL SELECT 1 FROM ledger_payment_links WHERE profile_id=:p AND transaction_id=ANY(CAST(:ids AS uuid[]))
          UNION ALL SELECT 1 FROM automation_records WHERE profile_id=:p AND record_key=ANY(CAST(:keys AS text[]))
        )
    """),dict(p=b.p,ids=ids,keys=["share:"+i for i in ids]))
    if linked:
        raise HTTPException(409,"Найдены связанные платежи, цели или распределения")
    reversed_ids={e["data"].get("reversed_transaction_id") for e in b.entities.values()}

    def values(k):
        d=b.entities[k]["data"]
        if k in b.parts or d.get("payment_link") or d["kind"] not in ("expense","income") or len(d["postings"])!=1:
            raise HTTPException(409,"Структура покупки изменилась")
        p=d["postings"][0]
        return dict(account=p["account_id"], amount=abs(p["signed_minor"]), kind=d["kind"],
                    category=r["versions"][k][2], day=d["occurred_on"],note=d.get("note") or "")

    plan = []
    balances = {}
    for item in r["items"]:
        ident, old = item["target"], item["old"]
        if ident in reversed_ids:
            raise HTTPException(409,"Операция уже исправлена или отменена")
        now = values(ident)
        prior = values(old) if old and old != ident else None
        for v, sign in ((now,-1),(prior,1)):
            if not v:
                continue
            acc = b.entities[v["account"]]["data"]
            if acc.get("archived_at"):
                raise HTTPException(409, "Счёт в архиве")
            entry = balances.setdefault(v["account"],dict(name=acc["name"],before=acc["balance_minor"],delta=0))
            entry["delta"] += sign * v["amount"] * (1 if v["kind"]=="income" else -1)
        if prior and prior["category"] and b.entities[prior["category"]]["data"].get("archived"):
            raise HTTPException(409,"Исходная категория в архиве")
        plan.append(dict(line=item["line"], before=now["amount"], after=prior["amount"] if prior else None))
    for account_id, entry in balances.items():
        reserved = b.entities[account_id]["data"]["reserved_minor"]
        if reserved and entry["before"]+entry["delta"]<reserved:
            raise HTTPException(409,"Отмена затронет зарезервированные средства")
    digest = x.digest([b.scope.user_id,key,b.rev,plan,balances])
    if args["action"] == "uploadCheck":
        return dict(items=plan, balances=list(balances.values()), token=digest)
    x.require(args["token"] == digest)
    for item in reversed(r["items"]):
        ident, old = item["target"], item["old"]
        if old:
            cash(b,values(old),ident)
        else:
            acc = values(ident)["account"]
            b.entities[acc]["entity_revision"] = b.s.scalar(text(
                "SELECT entity_revision FROM accounts WHERE profile_id=:p AND id=:i"),dict(p=b.p,i=acc))
            b.run("transaction.reverse",dict(transaction_id=ident,reason="Отмена импорта Excel"),ident,acc)
    used = b.get("used:"+r["export"]) or {}
    for item in r["items"]:
        if item.get("source"):
            used[item["source"]]=False
    b.put("used:"+r["export"],used)
    r.update(undone=b.s.scalar(text("SELECT clock_timestamp()")).isoformat(),
             undoRevision=b.rev, undoActor=b.scope.user_id)
    b.put(key,r)
    return dict(undone=True, revision=b.rev)
