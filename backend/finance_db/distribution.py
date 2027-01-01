"""Occurrence-scoped distribution inside the existing v2 automation transaction."""

from datetime import timedelta
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import text

from .excel_roundtrip import digest
from .expense_links import apply_link, eligible
from .ledger_service import (
    MAX_MINOR,
    _account_sync_entity,
    _date,
    _integer,
    _is_obligation_occurrence,
    _opaque_etag,
    _publish_changes,
    _stage,
    _uuid,
)
from .quick import check


def label(data):
    prefix = "Расчётный период: "
    tags = [
        line[len(prefix) :].strip()
        for line in (data.get("note") or "").split("\n")
        if line.startswith(prefix)
    ]
    return tags[0] if tags in (["Аванс"], ["Зарплата"]) else None


def occurs(d, day):
    return _is_obligation_occurrence(
        _date(d["starts_on"]), d["recurrence_unit"], d["recurrence_every"], day
    )


def latest(d, day):
    first = _date(d["starts_on"])
    if first > day:
        return None
    unit, step = d["recurrence_unit"], d["recurrence_every"]
    if unit == "none":
        return first
    if unit == "week":
        return day - timedelta(days=(day - first).days % (7 * step))
    from calendar import monthrange

    step *= 12 if unit == "year" else 1
    months = (day.year - first.year) * 12 + day.month - first.month
    offset = months - months % step
    for delta in (offset, offset - step):
        year, month = divmod(first.year * 12 + first.month - 1 + delta, 12)
        candidate = first.replace(
            year=year, month=month + 1, day=min(first.day, monthrange(year, month + 1)[1])
        )
        if candidate <= day:
            return candidate


def account(b, ident):
    _uuid(ident)
    e = b.entities[ident]
    d = e["data"]
    check(
        e["kind"] == "account" and not d.get("archived_at") and d["currency"] == "RUB",
        "Выберите действующий рублёвый счёт",
    )
    return d


def row(b, payday, ident, date, *, unwind=False):
    income, day = payday
    _uuid(ident)
    d = b.entities[ident]["data"]
    when = _date(date)
    from . import payday as rules
    if b.entities[ident]["kind"] == "goal":
        return rules.goal_row(b, payday, ident, date, unwind)
    loan = b.entities[ident]["kind"] == "loan"
    check(not d.get("deleted_at"))
    if loan:
        from .distribution_loan import limit

        outstanding = MAX_MINOR if unwind else limit(b, ident, when)
    else:
        check(b.entities[ident]["kind"] == "obligation" and d["direction"] == "expense" and occurs(d, when))
    paid = sum(
        e["data"]["amount_minor"]
        for e in b.entities.values()
        if e["kind"] == "settlement"
        and not e["data"].get("voided_at")
        and e["data"]["obligation_id"] == ident
        and (
            e["data"]["occurrence_on"] == date
            if d["recurrence_unit"] == "week"
            else e["data"]["occurrence_on"][:7] == date[:7]
        )
    )
    key, config, remaining = rules.resolve_row(b, payday, ident, date, d, paid)
    linked = [
        i
        for i, e in b.entities.items()
        if e["kind"] == "reserve"
        and not e["data"]["archived_at"]
        and e["data"]["obligation_id"] == ident
    ]
    reserve = (config or {}).get("reserve") or (linked[0] if linked else None)
    if reserve:
        check(not linked or linked == [reserve], "Сверьте связанные резервы")
    plan = b.entities[reserve]["data"] if reserve else {}
    check(
        not plan.get("archived_at") and (not plan.get("period_months") or plan["target_on"] == date),
        "Изменился цикл резерва",
    )
    check(unwind or not plan.get("period_months") or plan["target_minor"] == d["amount_minor"],
          "Сверьте сумму периодического резерва в накоплениях")
    prepared = plan.get("allocated_minor", 0)
    if config and config.get("goal"):
        check(not reserve)
        prepared = config["saved"]
    return {
        "key": key,
        "id": ident,
        "date": date,
        "title": d["title"],
        "config": config,
        "outstanding": outstanding if loan else remaining,
        "loan": loan,
        "reserve": reserve,
        "prepared": prepared,
        "periodic": bool(plan.get("period_months")),
        "bound": plan.get("account_id"),
        "cycle": plan.get("cycle_number"),
    }


def goal_data(b, ident):
    from .goal_journal import replay

    e = b.entities[ident]
    check(e["kind"] == "goal")
    return replay(e["data"]["event_log"])


def attach_goal_coverage(session, profile, entities):
    plans = {e["id"]: e["data"] for e in entities if e["kind"] == "obligation"}
    if not plans:
        return
    from .payday import attach, effective
    attach(session, profile, plans)
    for data in plans.values():
        data.pop("goal_coverage", None)
        data.pop("goal_links", None)
    choices = {}
    for (item,) in session.execute(text("""
        SELECT payload FROM automation_records WHERE profile_id=:p
        AND record_key LIKE 'dist:row:%' AND payload->>'id'=ANY(:ids)
        AND payload->>'inactive' IS NULL ORDER BY record_key
    """), dict(p=profile, ids=list(plans))):
        choices.setdefault((item["id"], item["date"]), []).append(item.get("goal"))
        if not item.get("saved"):
            continue
        plans[item["id"]].setdefault("goal_coverage", []).append(
            {key: item[key] for key in ("goal","date","saved")}
        )

    # A recommendation belongs to the whole due date. A choice of "no goal" for
    # one part must not cancel a link on the other. Unconfigured parts inherit.
    for (ident, day), parts in choices.items():
        data = plans[ident]
        inherited = (effective(data, "rule", day) or {}).get("goal")
        split = (effective(data, "move", day) or {}).get("fixed")
        goals = {goal for goal in parts if goal}
        if split and len(parts) == 1 and inherited:
            goals.add(inherited)
        # Freezing an unchanged preference during payment must leave the
        # snapshot identical to the client state reconstructed from the delta.
        if goals != ({inherited} if inherited else set()):
            data.setdefault("goal_links", []).extend(
                dict(date=day, goal=goal) for goal in (sorted(goals) or [None])
            )


def options(b, writable, goals=False):
    configs, events = [], []
    for key, data in b.s.execute(
        text("""
        SELECT record_key,payload FROM automation_records WHERE profile_id=:p
        AND (record_key LIKE 'dist:row:%' OR record_key LIKE 'dist:event:%')
        ORDER BY created_at DESC,record_key
    """),
        {"p": b.p},
    ):
        if key.startswith("dist:row:"):
            if not data.get("inactive"):
                configs.append(data)
        elif not data.get("cancelled"):
            events.append(data)
    accounts = [
        {"id": i, "name": e["data"]["name"], "available": e["data"]["available_minor"]}
        for i, e in b.entities.items()
        if e["kind"] == "account" and not e["data"]["archived_at"] and e["data"]["currency"] == "RUB"
    ]
    reserves = [
        {
            "id": i,
            "amount": e["data"]["allocated_minor"],
            "account": e["data"]["account_id"],
            "plan": e["data"]["obligation_id"],
            "target": e["data"]["target_minor"],
            "date": e["data"]["target_on"],
        }
        for i, e in b.entities.items()
        if e["kind"] == "reserve" and not e["data"]["archived_at"]
    ]
    matches = []
    reversed_ids = {
        e["data"]["reversed_transaction_id"]
        for e in b.entities.values()
        if e["kind"] == "transaction" and e["data"].get("reversed_transaction_id")
    }
    used = {e["tx"] for e in events}
    # Exclude protected journal entries before truncation, then recheck on write.
    used.update(str(v) for v in b.s.scalars(text("""
        SELECT transaction_id FROM ledger_payment_links WHERE profile_id=:p
        UNION ALL SELECT transaction_id FROM bank_import_rows WHERE profile_id=:p
        UNION ALL SELECT target_id FROM import_record_map WHERE profile_id=:p
        UNION ALL SELECT ledger_transaction_id FROM goal_events WHERE profile_id=:p
        UNION ALL SELECT linked_transaction_id FROM reserve_allocations WHERE profile_id=:p
    """),dict(p=b.p)) if v)
    for key, data in b.s.execute(text("""
        SELECT record_key,payload FROM automation_records WHERE profile_id=:p
        AND split_part(record_key,':',1) IN ('share','parts','refund-link','upload')
    """),dict(p=b.p)):
        if key.startswith("upload:"):
            used.update(x.get("target") for x in data.get("items",[]))
        else:
            used.add(key.split(":",1)[1])
    for i, e in b.entities.items():
        d = e["data"]
        if (
            e["kind"] != "transaction"
            or d["kind"] not in ("expense", "transfer")
            or i in reversed_ids
            or i in used
        ):
            continue
        posts = d["postings"]
        debits = [x for x in posts if x["signed_minor"] < 0]
        credits = [x for x in posts if x["signed_minor"] > 0]
        if len(debits) != 1:
            continue
        matches.append(
            {
                "id": i,
                "kind": d["kind"],
                "day": d["occurred_on"],
                "amount": -debits[0]["signed_minor"],
                "source": debits[0]["account_id"],
                "account": credits[0]["account_id"] if credits else None,
            }
        )
    matches.sort(key=lambda m: m["day"], reverse=True)
    targets = []
    if goals:
        for i, e in b.entities.items():
            if e["kind"] == "goal":
                goal = goal_data(b, i)
                if goal["status"] == "active":
                    targets.append(
                        {
                            "id": i,
                            "title": goal["title"],
                            "account": e["data"]["account_id"],
                            "left": max(0, goal["targetCents"] - goal["saved_minor"]),
                        }
                    )
    return {
        "version": 1,
        "goals": targets,
        "matches": matches[:200],
        "revision": b.rev,
        "etag": _opaque_etag(b.p, b.rev),
        "writable": writable,
        "configs": configs,
        "events": events,
        "accounts": accounts,
        "reserves": reserves,
    }


class Posting:
    """Stage movements against live entity versions, then publish one revision."""

    def __init__(self, b):
        self.b = b
        self.changes = []
        self.versions = {i: e["entity_revision"] for i, e in b.entities.items()}

    def stage(self, action, **payload):
        b = self.b
        changes = _stage(
            b.s,
            b.scope,
            {"action": action, "payload": payload},
            self.versions,
            b.rev + 1,
            distribution=True,
        )
        for _, ident, rev, data in changes:
            self.versions[str(ident)] = rev
            for acc in data.get("accounts", []):
                self.versions[acc["id"]] = acc["entity_revision"]
        self.changes.extend(changes)
        return str(changes[0][1])

    def touch_plan(self, ident):
        """Publish the same strictly newer entity in both /state and /changes."""
        from .planner_service import _entity
        b = self.b
        kind = b.entities[ident]["kind"]
        check(kind in ("obligation", "loan"))
        update = text("""
            UPDATE obligations SET entity_revision=entity_revision+1, updated_at=now()
            WHERE profile_id=:p AND id=:i
        """) if kind == "obligation" else text("""
            UPDATE loans SET entity_revision=entity_revision+1, updated_at=now()
            WHERE profile_id=:p AND id=:i
        """)
        b.s.execute(update, dict(p=b.p, i=_uuid(ident)))
        fresh = _entity(b.s, b.p, _uuid(ident), kind)
        check(fresh["entity_revision"] == self.versions[ident] + 1)
        self.versions[ident] = fresh["entity_revision"]
        b.entities[ident] = fresh
        self.changes.append(("upsert", _uuid(ident), fresh["entity_revision"], {"entity": fresh}))

    def goal(self, r, delta, undo=None):
        b = self.b
        c = r["config"]
        ident, dest = c["goal"], c["account"]
        check(b.goals and b.entities[ident]["data"]["account_id"] == dest)
        goal = goal_data(b, ident)
        check(goal["status"] == "active" and c["saved"] + delta >= 0)
        if delta < 0 and r.get("contribution"):
            # A voluntary contribution may already have been used outside this
            # checklist. Its historical receipt cannot release another bill's funds.
            protected = b.s.scalar(text("""
                SELECT COALESCE(SUM(CAST(payload->>'saved' AS bigint)),0)
                FROM automation_records WHERE profile_id=:p AND record_key LIKE 'dist:row:%'
                AND payload->>'goal'=:g AND payload->>'id'<>:g AND payload->>'inactive' IS NULL
            """), dict(p=b.p, g=ident))
            check(goal["saved_minor"] + delta >= protected, "Деньги уже использованы или закреплены за платежом")
        if delta > 0 and not undo:
            check(goal["saved_minor"] + delta <= goal["targetCents"], "Взнос превышает остаток цели")
        event = {"id": str(uuid4()), "on": b.today}
        if undo:
            event.update(type="void", eventId=undo, reason="Отмена распределения")
        elif delta > 0:
            event.update(type="contribution", amountCents=delta, funding="virtual")
        else:
            event.update(type="use", amountCents=-delta, usage="virtual-release")
        versions = {i: self.versions[i] for i in (dest, ident)}
        changes = _stage(
            b.s,
            b.scope,
            {
                "action": "goal.append",
                "client_mutation_id": event["id"],
                "payload": {"goal_id": ident, "account_id": dest, "event": event},
            },
            versions,
            b.rev + 1,
            distribution=True,
        )
        for _, i, rev, _ in changes:
            self.versions[str(i)] = rev
        self.changes.extend(changes)
        c["saved"] += delta
        b.put(r["key"], c)
        self.touch_plan(c["payday"][0] if r.get("contribution") else r["id"])
        b.put("dist:protected:" + event["id"], {"active": True})
        r["goalEvent"] = event["id"]

    def allocate(self, r, delta):
        b = self.b
        c = r["config"]
        if c.get("goal"):
            self.goal(r, delta)
            return
        if not r["reserve"]:
            ident = uuid4()
            b.s.execute(
                text("""
                INSERT INTO reserves(profile_id,id,title,target_minor,target_on,opening_target_minor)
                VALUES (:p,:id,:title,:amount,:due,:amount)
            """),
                {
                    "p": b.p,
                    "id": ident,
                    "title": r["title"][:160],
                    "amount": r["outstanding"],
                    "due": r["date"],
                },
            )
            c["reserve"] = r["reserve"] = str(ident)
            b.put(r["key"], c)
            b.put("dist:protected:" + str(ident), {"active": True, "assignment":r["id"]})
            self.versions[str(ident)] = 1
        elif delta > 0 and not r["periodic"]:
            # A partial cash payment may have been reversed since creation.
            b.s.execute(text("""
                UPDATE reserves SET target_minor=GREATEST(target_minor,:amount)
                WHERE profile_id=:p AND id=:rid AND period_months IS NULL
            """), dict(p=b.p,rid=_uuid(r["reserve"]),amount=r["prepared"]+delta))
        self.stage(
            "reserve.allocate",
            reserve_id=r["reserve"],
            account_id=c["account"],
            delta_minor=delta,
            occurred_on=b.today,
        )

    def publish(self):
        b = self.b
        if self.changes:
            b.rev += 1
            _publish_changes(b.s, b.p, "distribution", self.changes, b.rev)


def configure(b, payday, args, posting):
    r = row(b, payday, args["id"], args["date"])
    check(not r.get("contribution"), "Измените правило взноса")
    method, dest, source, receiving = (args[k] for k in ("method", "account", "source", "receiving"))
    for i in (dest, source, receiving):
        account(b, i)
    check(method in ("pay", "transfer", "save") and (method != "transfer" or dest != source))
    check(not r["bound"] or r["bound"] == dest, "Проверьте счёт резерва")
    old = r["config"]
    # A payment may be reversed later. Do not lose the account or goal that
    # must receive its restored coverage even if the current reserve is empty.
    if old and (old["account"] != dest or old.get("goal") != args.get("goal")):
        import json
        check(not b.s.scalar(text("""
            SELECT 1 FROM automation_records WHERE profile_id=:p AND record_key LIKE 'dist:event:%'
            AND payload->>'cancelled' IS NULL AND payload->>'kind'='pay'
            AND CAST(payload->>'used' AS bigint)>0 AND payload->'parts' @> CAST(:part AS jsonb)
        """),dict(p=b.p,part=json.dumps([{"id":r["id"],"date":r["date"]}]))),
              "Сначала отмените оплату из резерва")
    check(
        not old or not r["prepared"] or (old["account"] == dest and old["payday"] == payday),
        "Сначала освободите резерв",
    )
    check(r["outstanding"] > 0)
    goal = args.get("goal")
    if goal is not None:
        _uuid(goal)
        check(b.goals and method == "save" and not r["reserve"] and not r["loan"])
        from .payday import effective, income
        check(not effective(income(b, payday), "contribution", payday[1], goal),
              "У этой выплаты уже есть отдельный взнос в цель")
        check(
            goal_data(b, goal)["status"] == "active" and b.entities[goal]["data"]["account_id"] == dest,
            "Выберите счёт цели и способ «Отложить»",
        )
    check(not old or not r["prepared"] or old.get("goal") == goal)
    c = {
        "goal": goal,
        "saved": (old or {}).get("saved", 0),
        "payday": payday,
        "id": r["id"],
        "date": r["date"],
        "method": method,
        "account": dest,
        "source": source,
        "receiving": receiving,
        "reserve": r["reserve"],
    }
    b.put(r["key"], c)
    posting.touch_plan(r["id"])


def available(b, ident):
    return _account_sync_entity(b.s, b.p, _uuid(ident))["data"]["available_minor"]


def protect(b, tx, active):
    b.put("dist:protected:" + tx, {"active": active})


def transfer_match(b, tx, source, dest, amount):
    data = b.entities[tx]["data"]
    check(
        data["kind"] == "transfer"
        and len(data["postings"]) == 2
        and {p["account_id"]: p["signed_minor"] for p in data["postings"]}
        == {source: -amount, dest: amount}
    )
    check(not (b.get("dist:protected:" + tx) or {}).get("active"))
    check(
        not b.s.scalar(
            text("""
        SELECT 1 FROM ledger_transactions WHERE profile_id=:p AND reversed_transaction_id=:tx
        UNION ALL SELECT 1 FROM bank_import_rows WHERE profile_id=:p AND transaction_id=:tx
        UNION ALL SELECT 1 FROM import_record_map WHERE profile_id=:p AND target_id=:tx
        UNION ALL SELECT 1 FROM goal_events WHERE profile_id=:p AND ledger_transaction_id=:tx
        UNION ALL SELECT 1 FROM automation_records WHERE profile_id=:p AND
        (record_key IN ('share:'||:k,'parts:'||:k,'refund-link:'||:k)
         OR (record_key LIKE 'upload:%' AND payload->'items' @>
             jsonb_build_array(jsonb_build_object('target', CAST(:k AS text)))))
    """),
            {"p": b.p, "tx": _uuid(tx), "k": tx},
        ),
        "Операция недоступна для зачёта",
    )


def transfer_capacity(b, payday, source, dest):
    """Deduct non-transfer commitments, then earlier destination groups."""
    capacity = available(b, source)
    groups = {}
    from .payday import configurations
    existing = [c for (c,) in b.s.execute(
        text("""
        SELECT payload FROM automation_records WHERE profile_id=:p
        AND record_key LIKE 'dist:row:%' AND payload->'payday'->>0=:income
        AND payload->'payday'->>1=:day
    """),
        {"p": b.p, "income": payday[0], "day": payday[1]},
    ) if not c.get("inactive")]
    for c in configurations(b, payday, existing):
        if c.get("inactive"):
            continue
        if c.get("goal"):
            if not b.goals:
                continue
            goal = goal_data(b, c["goal"])
            if goal["status"] != "active" or goal["targetCents"] <= goal["saved_minor"]:
                continue
        transfer = c["method"] == "transfer"
        if c["source" if transfer else "account"] != source:
            continue
        if any(i not in b.entities or b.entities[i]["data"].get("archived_at")
               for i in (c["account"], c["receiving"], c["source"])):
            continue
        if c["id"] not in b.entities or b.entities[c["id"]]["data"].get("deleted_at"):
            continue
        active = next((e["data"] for e in b.entities.values() if e["kind"]=="reserve"
                       and not e["data"]["archived_at"] and e["data"]["obligation_id"]==c["id"]),None)
        if active and (active["target_on"]!=c["date"] or
                       active["target_minor"]!=b.entities[c["id"]]["data"]["amount_minor"]):
            continue
        r = row(b, payday, c["id"], c["date"])
        need = max(0, r["outstanding"] - r["prepared"])
        if not need or (c.get("goal") and need > goal["targetCents"] - goal["saved_minor"]):
            continue
        if transfer:
            groups.setdefault(c["account"], []).append((c["date"], need))
        else:
            capacity -= need
    for target in sorted(groups, key=lambda k: (min(groups[k])[0], k)):
        if target == dest:
            return max(0, capacity)
        capacity -= sum(n for _, n in groups[target])
    return 0


def record(b, payday, args, posting):
    kind, parts = args["kind"], args["parts"]
    check(
        kind in ("pay", "transfer", "here", "save", "release")
        and isinstance(parts, list)
        and 1 <= len(parts) <= 64
    )
    rows = []
    for part in parts:
        r = row(b, payday, part["id"], part["date"], unwind=kind == "release")
        c = r["config"]
        check(c and c["payday"] == payday and (not r["bound"] or r["bound"] == c["account"]))
        if r.get("contribution"):
            check(kind in ("save", "release"), "Взнос не является расходом")
        # Freeze inherited preferences only when the owner confirms a movement.
        if not b.get(r["key"]) or b.get(r["key"]).get("inactive"):
            b.put(r["key"], c)
        amount = _integer(part["amount"], 1, MAX_MINOR)
        check(
            amount
            <= (
                r["outstanding"]
                if kind == "pay"
                else r["prepared"]
                if kind == "release"
                else r["outstanding"] - r["prepared"]
            ),
            "Проверьте остаток по назначению",
        )
        check(kind in ("pay", "release") or c["method"] == ("transfer" if kind == "here" else kind))
        rows.append(dict(r, amount=amount))
    check(len({r["key"] for r in rows}) == len(rows))
    total = sum(r["amount"] for r in rows)
    check(_integer(args["total"], 1, MAX_MINOR) == total)
    r = rows[0]
    c = r["config"]
    dest, source = c["account"], c["source"]
    check(all((item["config"]["account"], item["config"]["source"]) == (dest, source) for item in rows))
    account(b, dest)
    for item in rows:
        if kind != "release":
            account(b, item["config"]["receiving"])
            account(b, item["config"]["source"])
    match = args.get("match")
    if match is not None:
        _uuid(match)
        check(kind in ("pay", "transfer"))
    event = {
        "revision": b.rev + 1,
        "token": args["token"],
        "payday": payday,
        "kind": kind,
        "total": total,
        "account": dest,
        "source": source,
        "day": b.today,
        "match": match,
        "tx": None,
        "parts": [],
    }
    if kind == "transfer":
        account(b, source)
        check(source != dest)
        if match:
            transfer_match(b, match, source, dest, total)
            tx = match
        else:
            check(transfer_capacity(b, payday, source, dest) >= total, "Недостаточно свободных средств")
            tx = posting.stage(
                "account.transfer",
                from_account_id=source,
                to_account_id=dest,
                amount_minor=total,
                occurred_on=b.today,
            )
        protect(b, tx, True)
        event["tx"] = tx
    if kind == "pay":
        check(len(rows) == 1)
        used = min(total, r["prepared"])
        event["used"] = used
        if r["loan"]:
            check(
                not match and r["date"][:7] == b.today[:7], "Подтвердите кредитный платёж в месяце списания"
            )
        if match:
            expense = eligible(b, _uuid(match))
            check(
                expense
                and str(expense.account_id) == dest
                and expense.amount == total
                and not r["periodic"]
            )
            link = apply_link(b, match, None, r["id"], r["date"], distribution=True, staged=posting.changes)
            event.update(tx=match, fact=link)
            if used:
                posting.allocate(r, -used)
        else:
            check(available(b, dest) + used >= total, "Недостаточно средств на счёте")
            if used and not r["periodic"]:
                posting.allocate(r, -used)
            tx, fact = str(uuid4()), str(uuid4())
            payload = {
                "transaction_id": tx,
                "fact_id": fact,
                "account_id": dest,
                "amount_minor": total,
                "paid_on": b.today,
            }
            if r["loan"]:
                posting.stage("loan.payment.record", **payload, loan_id=r["id"], strategy="term")
            else:
                posting.stage(
                    "settlement.payment.record",
                    **payload,
                    obligation_id=r["id"],
                    occurrence_on=r["date"],
                    **({"reserve_id": r["reserve"], "reserved_used_minor": used} if r["periodic"] else {}),
                )
            event.update(tx=tx, fact=fact)
        protect(b, event["tx"], True)
    else:
        for item in rows:
            posting.allocate(item, -item["amount"] if kind == "release" else item["amount"])
    for item in rows:
        event["parts"].append(
            dict(
                periodic=item["periodic"],
                goalEvent=item.get("goalEvent"),
                goal=item["config"].get("goal"),
                **{k: item[k] for k in ("id", "date", "amount", "reserve", "cycle", "title")},
            )
        )
    b.put("dist:event:" + args["token"], event)


def cancel(b, payday, args, posting):
    key = "dist:event:" + str(_uuid(args["original"]))
    e = b.get(key)
    check(type(args.get("keepTransfer", False)) is bool)
    check(e and not e.get("cancelled") and e["payday"] == payday, "Действие уже отменено")
    dest, tx = e["account"], e["tx"]
    account(b, dest)
    rows = []
    for part in e["parts"]:
        if e["kind"] == "pay" and not e["used"] and not part.get("periodic", bool(part["reserve"])):
            # Use only the original fact and account. A later reserve may have
            # a different due date, and has no financial link to this payment.
            r = dict(id=part["id"], date=part["date"], periodic=False,
                     loan=b.entities[part["id"]]["kind"] == "loan")
        else:
            r = row(b, payday, part["id"], part["date"], unwind=True)
            check(
                r["config"]["account"] == dest
                and r["reserve"] == part["reserve"]
                and (not r["periodic"] or r["cycle"] == part["cycle"])
            )
            check(part.get("goal") == r["config"].get("goal"))
        if r["periodic"] and e["kind"] != "pay":
            check(not b.s.scalar(text("""
                SELECT 1 FROM reserve_events v WHERE v.profile_id=:p AND v.reserve_id=:rid
                AND v.revision>:rev AND v.kind IN ('release','payment')
                AND NOT EXISTS (SELECT 1 FROM reserve_events u WHERE u.profile_id=:p AND u.target_event_id=v.id)
                AND NOT EXISTS (SELECT 1 FROM automation_records a WHERE a.profile_id=:p
                    AND a.record_key='dist:protected:'||CAST(v.id AS text))
            """), dict(p=b.p,rid=_uuid(r["reserve"]),rev=e["revision"])),
                  "Сначала отмените последующее использование резерва")
        r["goalEvent"] = part.get("goalEvent")
        rows.append((r, part["amount"]))
    if e["kind"] != "pay" or e["used"] or rows[0][0]["loan"]:
        for (later,) in b.s.execute(
            text("""
            SELECT payload FROM automation_records WHERE profile_id=:p
            AND record_key LIKE 'dist:event:%' AND payload->>'cancelled' IS NULL
            AND CAST(payload->>'revision' AS bigint)>:rev
        """),
            {"p": b.p, "rev": e["revision"]},
        ):
            check(
                not any(
                    p["id"] == r["id"] and p["date"] == r["date"] for p in later["parts"] for r, _ in rows
                ),
                "Сначала отмените последующее действие по этому назначению",
            )
    if e["kind"] == "pay":
        r = rows[0][0]
        if e["used"]:
            check(r["prepared"] <= r["outstanding"], "Проверьте последующие назначения")
        if e["match"]:
            apply_link(b, tx, e["fact"], None, None, distribution=True, staged=posting.changes)
        else:
            posting.stage(
                "loan.payment.void" if r["loan"] else "settlement.payment.void",
                transaction_id=tx,
                fact_id=e["fact"],
                account_id=dest,
                reason="Отмена оплаты",
                **({"reserve_id": r["reserve"]} if r["periodic"] else {}),
            )
        if e["used"] and not r["periodic"]:
            if r.get("goalEvent"):
                posting.goal(r, e["used"], r["goalEvent"])
            else:
                posting.allocate(r, e["used"])
    else:
        for r, amount in rows:
            if r.get("goalEvent"):
                posting.goal(r, amount if e["kind"] == "release" else -amount, r["goalEvent"])
            elif e["kind"] == "release":
                check(amount <= r["outstanding"] - r["prepared"])
                posting.allocate(r, amount)
            else:
                check(r["prepared"] >= amount, "Деньги уже использованы")
                posting.allocate(r, -amount)
        if tx and not e["match"] and not args.get("keepTransfer"):
            account(b, e["source"])
            check(available(b, dest) >= e["total"])
            posting.stage("transaction.reverse", transaction_id=tx, reason="Отмена перевода")
    if tx:
        protect(b, tx, False)
    b.put(key, dict(e, cancelled=args["token"]))


def resolve(b, args):
    # Under the same write lock, either observe the committed receipt or fence
    # a request still in flight. A later delivery cannot resurrect a cancelled token.
    key = "dist:receipt:" + str(_uuid(args["token"]))
    prior = b.get(key)
    if prior and prior["actor"] != b.scope.user_id:
        raise HTTPException(403)
    if not prior:
        b.put(key, {"actor": b.scope.user_id, "digest": None, "result": None})
    return {"committed": bool(prior and prior["result"]), "revision": b.rev}


def perform(b, args, current, goals=False):
    b.goals = goals
    fingerprint = digest(args)
    key = "dist:receipt:" + str(_uuid(args["token"]))
    prior = b.get(key)
    if prior:
        if prior["digest"] != fingerprint or prior["actor"] != b.scope.user_id:
            raise HTTPException(409, "Команда уже обработана")
        return prior["result"]
    if (
        not current
        or type(args["revision"]) is not int
        or args["revision"] != b.rev
        or args["etag"] != _opaque_etag(b.p, b.rev)
    ):
        raise HTTPException(409, "Обновите бюджет")
    payday = args["payday"]
    check(isinstance(payday, list) and len(payday) == 2)
    _uuid(payday[0])
    _date(payday[1])
    posting = Posting(b)
    action = args["kind"]
    if args["action"] == "paydayChange":
        from .payday import change
        change(b, args, posting)
    elif action == "receipt":
        from .payday import receive
        receive(b, args, posting)
    elif action == "configure":
        configure(b, payday, args, posting)
    elif action == "cancel":
        cancel(b, payday, args, posting)
    else:
        record(b, payday, args, posting)
    check(bool(posting.changes))
    posting.publish()
    result = {"revision": b.rev, "etag": _opaque_etag(b.p, b.rev), "token": args["token"]}
    b.put(key, {"actor": b.scope.user_id, "digest": fingerprint, "result": result})
    return result
