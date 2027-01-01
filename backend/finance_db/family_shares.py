"""Family participation is an annotation, never a ledger command."""
from datetime import date
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import text

from .db import _AUTH_ID
from .family_settlements import minor, reconcile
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


def participant(value):
    return isinstance(value, str) and _AUTH_ID.fullmatch(value)


def posting(entities, key):
    tx = entities[key]
    entries = tx["data"]["postings"]
    require(tx["kind"] == "transaction" and len(entries) == 1)
    account = entities[entries[0]["account_id"]]
    amount = entries[0]["signed_minor"]
    require(account["kind"] == "account" and account["data"]["currency"] == "RUB" and minor(amount))
    return amount


def confirmed(entities, shares, reversed_ids):
    """Check annotations against the locked journal. Never infer a payer from an account."""
    available, portions, problems = {}, {}, {}
    links = []
    for key, share in shares.items():
        if key in reversed_ids:
            continue
        tx = entities[key]["data"]
        if tx["kind"] == "income":
            links.append((tx["occurred_on"], key))
            continue
        if not isinstance(share, dict) or not participant(share.get("payer")):
            problems[key] = "payer"
            continue
        weights, parts = share.get("weights"), share.get("portions")
        amount = share.get("amount")
        if (tx["kind"] != "expense" or "refundOf" in share or not participant(share.get("actor"))
                or not minor(amount) or amount <= 0 or amount != -posting(entities, key)
                or not isinstance(weights, dict) or not weights
                or not all(participant(u) and type(w) is int and w > 0 for u, w in weights.items())
                or not (all(w == 1 for w in weights.values()) or sum(weights.values()) == 10000)
                or not isinstance(parts, dict) or not all(minor(n) for n in parts.values())
                or parts != split(amount, weights)):
            problems[key] = "invalid"
            continue
        available[key] = amount
        portions[key] = parts

    # Process all months in journal order, but attribute each delta only to its own month.
    for day, key in sorted(links):
        share = shares[key]
        original = share.get("refundOf") if isinstance(share, dict) else None
        before = available.get(original) if isinstance(original, str) else None
        if (not before or entities[original]["data"]["occurred_on"] > day
                or entities[key]["data"].get("payment_link")
                or not participant(share.get("actor")) or share.get("payer") != shares[original]["payer"]
                or not minor(share.get("amount")) or share["amount"] != posting(entities, key)
                or not 0 < share["amount"] <= before):
            problems[key] = "refund"
            if before:
                # A subsequent refund cannot safely continue from an unknown remainder.
                del available[original]
            continue
        after = before - share["amount"]
        weights = shares[original]["weights"]
        base, net = split(before, weights), split(after, weights)
        portions[key] = {u: net[u] - base[u] for u in weights}
        available[original] = after
    return available, portions, problems


def activity(b, args, writable):
    currency = b.s.scalar(text("SELECT currency FROM finance_profiles WHERE id=:p AND profile_type='family'"),
                          dict(p=b.p))
    if not currency:
        raise HTTPException(403)
    meta = b.s.scalar(text("SELECT finance.family_metadata()"))
    members = [m["user_id"] for m in meta["members"]]
    require(currency.strip() == "RUB" and len(members) == len(set(members)) and all(map(participant, members)))
    month = args["month"]
    require(date.fromisoformat(month+"-01").isoformat()[:7] == month)
    tag = _opaque_etag(b.p,b.rev)
    shares = {key[6:]:payload for key,payload in b.s.execute(text("""
        SELECT record_key,payload FROM automation_records WHERE profile_id=:p AND record_key LIKE 'share:%'
    """),dict(p=b.p))}
    reversed_ids = {t["data"].get("reversed_transaction_id") for t in b.entities.values()}
    available, allocations, problems = confirmed(b.entities, shares, reversed_ids)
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
        if args.get("refundOf"):
            original=str(UUID(args["refundOf"]))
            require(e["kind"]=="transaction" and d["kind"]=="income" and k not in reversed_ids
                    and not d.get("payment_link") and len(d["postings"])==1
                    and d["occurred_on"][:7]==month and original in available
                    and b.entities[original]["data"]["occurred_on"]<=d["occurred_on"])
            amount=d["postings"][0]["signed_minor"]
            require(0<amount<=available[original])
            b.put(key,dict(actor=b.scope.user_id,payer=shares[original]["payer"],refundOf=original,amount=amount))
            b.put("refund-link:"+original,dict(linked=True))
            b.put(receipt,dict(saved=True))
            return dict(saved=True)
        require(e["kind"] == "transaction" and d["kind"]=="expense"
                and d["occurred_on"][:7]==month and len(d["postings"])==1
                and not any(t["data"].get("reversed_transaction_id")==k for t in b.entities.values()))
        from .expense_links import require_unlinked
        require_unlinked(b, k)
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
        SELECT t.id,t.actor_user_id,t.occurred_on,t.kind,t.note,
            EXISTS(SELECT 1 FROM settlements s WHERE s.profile_id=t.profile_id
                   AND s.expense_transaction_id=t.id AND s.voided_at IS NULL)
            OR EXISTS(SELECT 1 FROM automation_records a WHERE a.profile_id=t.profile_id
                   AND a.record_key='dist:protected:'||t.id::text AND a.payload->>'active'='true') AS linked
        FROM ledger_transactions t
        WHERE t.profile_id=:p AND t.occurred_on>=:start AND t.occurred_on<CAST(:start AS date)+interval '1 month'
        ORDER BY t.occurred_on DESC,t.posted_at DESC,t.id
    """), dict(p=b.p, start=start)).all()

    # Keep the existing pseudonyms. Extend a former member's suffix on a prefix collision.
    ids = {user for _, user, *_ in rows if user}
    for ident, *_ in rows:
        key = str(ident)
        if key in allocations:
            ids.update(allocations[key])
            ids.update((shares[key]["actor"], shares[key]["payer"]))
    aliases = {u: digest([str(b.p), u]) for u in ids}
    require(len(set(aliases.values())) == len(aliases))
    former = ids.difference(members)
    size = 6
    while len({aliases[u][:size] for u in former}) != len(former):
        size += 1

    def label(user):
        if not user:
            return "Автор неизвестен"
        if user == b.scope.user_id:
            return "Вы"
        if user in members:
            return "Участник " + str(members.index(user) + 1)
        return "Бывший участник " + aliases[user][:size]

    items, totals = [], {}
    pending = 0
    purchases_this_month, refunded = set(), set()
    for ident, author, day, kind, note, linked in rows:
        k = str(ident)
        row = dict(id=k, author=label(author), day=day.isoformat(), kind=kind, note=note,
                   reversed=k in reversed_ids)
        items.append(row)
        if row["reversed"] or kind not in ("expense", "income"):
            continue
        amount = -posting(b.entities, k)
        if kind == "income":
            if k not in shares:
                if not linked and not b.entities[k]["data"].get("payment_link"):
                    row["credit"] = -amount
                continue
            row["kind"] = "refund"
        else:
            purchases_this_month.add(k)
        row["amount"] = amount
        if linked or k not in allocations:
            row["issue"] = "linked" if linked else problems.get(k, "unassigned")
            if amount > 0:
                pending += amount
            continue
        share, parts = shares[k], allocations[k]
        if kind == "income":
            refunded.add(share["refundOf"])
        require(sum(parts.values()) == amount)
        row.update(payer=label(share["payer"]), allocatedBy=label(share["actor"]),
                   payerId=aliases[share["payer"]], allocations={aliases[u]: n for u, n in parts.items()},
                   parts={label(u): n for u, n in parts.items()})
        for u in set(parts) | {share["payer"]}:
            t = totals.setdefault(u, dict(id=aliases[u], name=label(u), paid=0, part=0))
            t["paid"] += amount if u == share["payer"] else 0
            t["part"] += parts.get(u, 0)

    require(minor(pending) and len({r["id"] for r in items}) == len(items))
    pairs = reconcile(totals)
    if any("issue" in r for r in items):
        state, pairs = "incomplete", []
    elif pairs:
        state = "ready"
    elif not totals:
        state = "reversed" if any(r["kind"] == "expense" and r["reversed"] for r in items) else "empty"
    elif refunded == purchases_this_month and all(t["paid"] == t["part"] == 0 for t in totals.values()):
        state = "returned"
    else:
        state = "balanced"

    settlement = dict(profileId=str(b.p), month=month, currency="RUB", state=state, itemCount=len(items),
                      pairs=[dict(payer=aliases[p], recipient=aliases[r], amount=n) for p, r, n in pairs])
    purchases = [dict(id=k, day=b.entities[k]["data"]["occurred_on"], left=n)
                 for k, n in available.items() if n > 0]
    return dict(purchases=purchases, items=items, totals=[totals[u] for u in sorted(totals)], pending=pending,
                revision=b.rev, etag=tag, writable=writable, members=[dict(id=u, name=label(u)) for u in members],
                settlement=settlement)
