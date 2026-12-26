"""Family participation is an annotation, never a ledger command."""
from datetime import date
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import text

from .excel_roundtrip import digest, require
from .ledger_service import _opaque_etag


def split(total, weights):
    require(type(total) is int and total >= 0 and weights and
            all(type(w) is int and w > 0 for w in weights.values()))
    denominator = sum(weights.values())
    parts = {k: divmod(total*w, denominator) for k, w in weights.items()}
    ranked = sorted(parts, key=lambda k: (-parts[k][1], k))
    extra = set(ranked[:total-sum(q for q, _ in parts.values())])
    return {k: q + int(k in extra) for k, (q, _) in parts.items()}


def activity(b, args, writable):
    if not b.s.scalar(text("SELECT profile_type='family' FROM finance_profiles WHERE id=:p"),dict(p=b.p)):
        raise HTTPException(403)
    meta = b.s.scalar(text("SELECT finance.family_metadata()"))
    members = [m["user_id"] for m in meta["members"]]
    month = args["month"]
    require(date.fromisoformat(month+"-01").isoformat()[:7] == month)
    tag = _opaque_etag(b.p,b.rev)
    if args["action"] == "shareSave":
        if not writable:
            raise HTTPException(403)
        k = str(UUID(args["id"]))
        key = "share:"+k
        receipt = "share-retry:"+digest([b.scope.user_id,args])
        if b.get(receipt):
            return b.get(receipt)
        if args["revision"] != b.rev or args["etag"] != tag or b.get(key):
            raise HTTPException(409)
        e = b.entities[k]
        d = e["data"]
        require(e["kind"] == "transaction" and d["kind"]=="expense"
                and d["occurred_on"][:7]==month and len(d["postings"])==1
                and not any(t["data"].get("reversed_transaction_id")==k for t in b.entities.values()))
        amount = -d["postings"][0]["signed_minor"]
        weights = args["weights"]
        payer = args["payer"]
        require(payer in members and isinstance(weights,dict) and set(weights)<=set(members))
        require((args["mode"]=="equal" and all(v==1 for v in weights.values())) or
                (args["mode"]=="percent" and sum(weights.values())==10000))
        portions = split(amount,weights)
        b.put(key,dict(actor=b.scope.user_id, payer=payer,weights=weights,amount=amount,
                       portions=portions,at=b.s.scalar(text("SELECT clock_timestamp()")).isoformat()))
        result = dict(saved=True)
        b.put(receipt,result)
        return result

    start = date.fromisoformat(month+"-01")
    rows = b.s.execute(text("""
        SELECT t.id,t.actor_user_id,t.occurred_on,t.kind,t.note,a.payload,
            EXISTS(SELECT 1 FROM ledger_transactions r WHERE r.profile_id=t.profile_id
                   AND r.reversed_transaction_id=t.id) AS reversed
        FROM ledger_transactions t
        LEFT JOIN automation_records a ON a.profile_id=t.profile_id AND a.record_key='share:'||t.id::text
        WHERE t.profile_id=:p AND t.occurred_on>=:start AND t.occurred_on<CAST(:start AS date)+interval '1 month'
        ORDER BY t.occurred_on DESC,t.posted_at DESC,t.id
    """),dict(p=b.p,start=start))
    items = []
    totals = {}
    pending = 0

    def label(user):
        if not user:
            return "Автор неизвестен"
        if user==b.scope.user_id:
            return "Вы"
        if user in members:
            return "Участник "+str(members.index(user)+1)
        return "Бывший участник "+digest([str(b.p),user])[:6]

    for ident, author, day, kind, note, share, reversed_tx in rows:
        k = str(ident)
        row = dict(id=k, author=label(author),day=day.isoformat(),kind=kind,note=note,
                   reversed=reversed_tx)
        items.append(row)
        if kind != "expense" or reversed_tx:
            continue
        amount = -b.entities[k]["data"]["postings"][0]["signed_minor"]
        row["amount"] = amount
        if not share:
            pending += amount
            continue
        row.update(payer=label(share["payer"]), allocatedBy=label(share["actor"]),
                   parts={label(u):n for u,n in share["portions"].items()})
        for u in set(share["portions"])|{share["payer"]}:
            t = totals.setdefault(u,dict(name=label(u),paid=0,part=0))
            t["paid"] += amount if u==share["payer"] else 0
            t["part"] += share["portions"].get(u,0)
    return dict(items=items,totals=list(totals.values()),pending=pending,revision=b.rev,
                etag=tag,writable=writable,members=[dict(id=u,name=label(u)) for u in members])
