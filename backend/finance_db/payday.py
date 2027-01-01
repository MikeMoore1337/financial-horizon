"""Payday intentions. Immutable revisions, no future writes or ledger copies."""

from calendar import monthrange
from datetime import timedelta
from uuid import uuid4
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from sqlalchemy import text

from . import distribution as dist
from .excel_roundtrip import digest
from .ledger_service import MAX_MINOR, _date, _integer, _opaque_etag, _uuid
from .quick import check


def attach(session, profile, plans):
    for d in plans.values():
        d.pop("payday", None)
        d.pop("contribution_coverage", None)
    for (record,) in session.execute(text("""
        SELECT payload FROM automation_records WHERE profile_id=:p
        AND record_key LIKE 'pd4:%' AND payload->>'id'=ANY(:ids)
        ORDER BY CAST(payload->>'revision' AS bigint)
    """), dict(p=profile, ids=list(plans))):
        plans[record["id"]].setdefault("payday", []).append(record)
    for (c,) in session.execute(text("""
        SELECT payload FROM automation_records WHERE profile_id=:p
        AND record_key LIKE 'dist:row:%' AND payload->'payday'->>0=ANY(:ids)
        AND payload->>'id'=payload->>'goal' AND CAST(payload->>'saved' AS bigint)>0
        ORDER BY record_key
    """), dict(p=profile, ids=list(plans))):
        plans[c["payday"][0]].setdefault("contribution_coverage", []).append(
            {key: c[key] for key in ("goal","date","saved")})


def effective(d, kind, day, goal=None):
    """A later start wins. Editing an earlier interval leaves later boundaries intact."""
    exact = kind in ("move", "plan")
    found = max((x for x in d.get("payday", []) if x["kind"] == kind
                 and (kind != "contribution" or x["goal"] == goal)
                 and (x["date"] == day if exact else x["date"] <= day)),
                key=lambda x: (x["date"], x["revision"]), default=None)
    if found and found.get("active", True) and (not found.get("end") or day < found["end"]):
        return found


def series(b, ident, direction, day):
    _uuid(ident)
    e = b.entities.get(ident)
    check(e and e["kind"] == "obligation", "Проверьте источник назначения")
    d = e["data"]
    check(not d.get("deleted_at") and d["direction"] == direction
          and dist.occurs(d, _date(day)), "Нет такого повтора")
    return d


def income(b, pay):
    check(type(pay) is list and len(pay) == 2)
    d = series(b, pay[0], "income", pay[1])
    check(dist.label(d), "Проверьте расчётный период дохода")
    return d


def expected(b, pay):
    return (effective(income(b, pay), "plan", pay[1]) or {}).get("expected", pay[1])


def months(day):
    d = _date(day)
    return d.year * 12 + d.month - 1


def target(b, rule, due):
    ident, anchor = rule["target"]
    src = b.entities.get(ident, {}).get("data", {})
    if not src or src.get("deleted_at") or not dist.label(src):
        return None
    if rule["date"] == due:
        return rule["target"] if dist.occurs(src, _date(anchor)) else None
    if "weekly_lag" in rule:
        latest = dist.latest(src, _date(due))
        if not latest:
            return None
        year, month = divmod(months(latest.isoformat()) - rule["weekly_lag"], 12)
        if not 1 <= year <= 9999:
            return None
        start = _date(src["starts_on"])
        candidate = start.replace(year=year, month=month+1, day=min(
            start.day, monthrange(year, month+1)[1]))
    elif src["recurrence_unit"] == "week":
        candidate = dist.latest(src, _date(due))
        if not candidate:
            return None
        candidate -= timedelta(days=rule["offset"])
    else:
        year, month = divmod(months(due) + months(anchor) - months(rule["date"]), 12)
        if not 1 <= year <= 9999:
            return None
        candidate = _date(src["starts_on"]).replace(year=year, month=month+1, day=min(
            _date(src["starts_on"]).day, monthrange(year, month+1)[1]))
    if candidate <= _date(due) and dist.occurs(src, candidate):
        return [ident, candidate.isoformat()]


def default(b, d, due):
    name = dist.label(d)
    if not name:
        return None
    candidates = [(when, i) for i, e in b.entities.items() if e["kind"] == "obligation"
                  and (s := e["data"])["direction"] == "income" and not s.get("deleted_at")
                  and dist.label(s) == name and (when := dist.latest(s, _date(due)))]
    if not candidates:
        return None
    day, ident = max(candidates)
    if sum(dt == day for dt, _ in candidates) == 1:
        return [ident, day.isoformat()]


def funding(b, d, day, *, underlying=False):
    move = effective(d, "move", day)
    if move and not underlying:
        return move["target"]
    rule = effective(d, "rule", day)
    if rule:
        return target(b, rule, day)
    return default(b, d, day)


def config(rule, ident, day, pay):
    if rule and rule.get("method"):
        return dict(id=ident, date=day, payday=pay, method=rule["method"],
                    account=rule["account"], source=rule["source"],
                    receiving=rule["receiving"], goal=rule.get("goal"), saved=0)


def goal_row(b, pay, ident, day, unwind):
    source = income(b, pay)
    rule = effective(source, "contribution", day, ident)
    check(b.goals and rule and day == pay[1], "Проверьте срок взноса")
    key = f"dist:row:{ident}:{day}:{pay[0]}"
    c = b.get(key)
    if not c or c.get("inactive"):
        c = config(rule, ident, day, pay)
    goal = dist.goal_data(b, ident)
    check(goal["status"] == "active" and c["account"] == b.entities[ident]["data"]["account_id"],
          "Проверьте счёт и состояние цели")
    return dict(key=key, id=ident, date=day, title=goal["title"], config=c,
                outstanding=rule["amount"], loan=False, reserve=None, prepared=c["saved"],
                periodic=False, bound=c["account"], cycle=None, contribution=True)


def split_paid(b, ident, day, pay):
    return int(b.s.scalar(text("""
        SELECT COALESCE(SUM(CAST(payload->>'total' AS bigint)),0) FROM automation_records
        WHERE profile_id=:p AND record_key LIKE 'dist:event:%' AND payload->>'kind'='pay'
        AND payload->>'cancelled' IS NULL AND payload->'parts'->0->>'id'=:i
        AND payload->'parts'->0->>'date'=:day AND payload->'payday'->>0=:income
        AND payload->'payday'->>1=:on
    """), dict(p=b.p, i=ident, day=day, income=pay[0], on=pay[1])))


def resolve_row(b, pay, ident, day, d, paid):
    move = effective(d, "move", day)
    rule = effective(d, "rule", day)
    fixed = (move or {}).get("fixed", 0)
    rest = bool(fixed and pay == move["target"])
    check(pay == funding(b, d, day) or (fixed and pay == move["original"]),
          "Проверьте дату выплаты")
    income(b, pay)
    key = f"dist:row:{ident}:{day}" + (":rest" if rest else "")
    saved = b.get(key)
    if saved and saved.get("inactive"):
        saved = None
    check(not saved or saved["payday"] == pay, "Сверьте назначение и выплату")
    chosen = saved or config(rule, ident, day, pay)
    if b.entities[ident]["kind"] == "loan":
        return key, chosen, 0  # distribution_loan.limit owns the remaining instalment
    amount = d["amount_minor"]
    if fixed:
        other = split_paid(b, ident, day, move["target"])
        amount, paid = (amount - fixed, other) if rest else (fixed, paid - other)
        check(0 <= paid <= amount, "Сверьте части платежа")
    return key, chosen, max(0, amount - paid)


def facts(b, ident, day, d):
    return {i: e["data"] for i, e in b.entities.items()
            if e["kind"] == "settlement" and e["data"]["obligation_id"] == ident
            and not e["data"].get("voided_at")
            and (e["data"]["occurrence_on"] == day if d["recurrence_unit"] == "week"
                 else e["data"]["occurrence_on"][:7] == day[:7])}


def preference(b, args, allow_goal=True):
    method = args["method"]
    account, source, receiving = [args[k] for k in ("account", "source", "receiving")]
    for item in (account, source, receiving):
        dist.account(b, item)
    check(method in ("pay", "transfer", "save") and (method != "transfer" or account != source))
    goal = args.get("goal")
    if goal:
        _uuid(goal)
        check(allow_goal and b.goals and method == "save"
              and dist.goal_data(b, goal)["status"] == "active"
              and b.entities[goal]["data"]["account_id"] == account, "Проверьте цель и её счёт")
    return dict(method=method, account=account, source=source, receiving=receiving, goal=goal)


def history_guard(b, d, ident, day, end):
    """A rule cannot replace an already configured or settled future occurrence."""
    exceptions = {x["date"] for x in d.get("payday", []) if x["kind"] == "move"
                  and effective(d, "move", x["date"])}
    def touched(date):
        return date >= day and (not end or date < end) and date not in exceptions
    for e in b.entities.values():
        item = e["data"]
        if e["kind"] == "settlement" and item["obligation_id"] == ident and not item["voided_at"]:
            at = item["occurrence_on"]
            if d["recurrence_unit"] != "week":
                at = dist.latest(d, _date(at).replace(day=monthrange(_date(at).year, _date(at).month)[1])).isoformat()
            check(not touched(at), "Выберите начало после уже оплаченного срока")
        if e["kind"] == "reserve" and item["obligation_id"] == ident and not item["archived_at"]:
            check(not touched(item["target_on"]), "Срок защищён действующим резервом")
    for (c,) in b.s.execute(text("""
        SELECT payload FROM automation_records WHERE profile_id=:p AND record_key LIKE 'dist:row:%'
        AND payload->>'id'=:i AND payload->>'inactive' IS NULL
    """), dict(p=b.p, i=ident)):
        check(c["date"] == day or not touched(c["date"]),
              "Сначала проверьте отдельную настройку на " + c["date"])
    return sorted(x for x in exceptions if x > day and (not end or x < end))


def intent(b, pay, a):
    """Read-only validation shared by preview and commit, inside the profile lock."""
    src = income(b, pay)
    ident, day, kind = a["id"], a["date"], a["kind"]
    active = a.get("active", True)
    check(type(active) is bool)
    data = dict(id=ident, date=day, kind=kind, active=active, revision=b.rev+1)
    if kind == "plan":
        check([ident, day] == pay)
        _date(a["expected"])
        check(type(a.get("closed", False)) is bool)
        return dict(data, amount=_integer(a["amount"], 1, MAX_MINOR), expected=a["expected"],
                    closed=a.get("closed", False))
    end = a.get("end")
    if end:
        check(_date(end) > _date(day))
        data["end"] = end
    if kind == "contribution":
        check([ident, day] == pay and src["recurrence_unit"] != "none" and b.goals)
        goal = a["goal"]
        _uuid(goal)
        check(b.entities[goal]["kind"] == "goal")
        prior = effective(src, kind, day, goal)
        if not active:
            check(prior)
        following = boundary(src, kind, day, goal)
        stop = min(filter(None, (end, following)), default=None)
        check(not any(x.get("saved") and x["date"] >= day and x["payday"][0] == ident
                      and (not following or x["date"] < following)
                      for x in goal_configs(b, goal)), "Выберите срок после внесённых взносов")
        if not active:
            return dict(data, goal=goal)
        check(not linked_goal(b, pay, goal, stop),
              "Эта цель уже связана с платежом. Проверьте правило платежа")
        prefs = preference(b, a)
        check(prefs["method"] == "save" and prefs["account"] == prefs["source"] == prefs["receiving"])
        amount = _integer(a["amount"], 1, MAX_MINOR)
        g = dist.goal_data(b, goal)
        check(amount <= g["targetCents"] - g["saved_minor"], "Взнос превышает остаток цели")
        return dict(data, **prefs, amount=amount)
    check(kind in ("rule", "move"))
    d = series(b, ident, "expense", day)
    prior = effective(d, "rule", day)
    override = effective(d, "move", day)
    paid = sum(x["amount_minor"] for x in facts(b, ident, day, d).values())
    old = funding(b, d, day)
    check(old == pay or (not old and kind == "rule"), "Источник назначения изменился")
    current = dist.row(b, pay, ident, day) if old else None
    prepared = current["prepared"] if current else 0
    check(not current or not current["periodic"], "Платёж привязан к периодическому резерву")
    if kind == "rule":
        check(d["recurrence_unit"] != "none", "Это разовый платёж")
        check(not paid and not prepared and not override, "Сначала проверьте исполнение или исключение")
        following = boundary(d, kind, day)
        stop = min(filter(None, (end, following)), default=None)
        data["exceptions"] = history_guard(b, d, ident, day, following)
        if not active:
            check(prior)
            return data
        to = a["target"]
        source = income(b, to)
        check(source["recurrence_unit"] != "none" and to[1] <= day and expected(b, to) <= day,
              "Для правила нужна повторяющаяся выплата до срока")
        data.update(preference(b, a) if "method" in a else {
            k: v for k, v in ((current or {}).get("config") or {}).items()
            if k in ("method", "source", "account", "receiving", "goal")})
        latest = dist.latest(source, _date(day))
        offset = (latest - _date(to[1])).days
        if d["recurrence_unit"] == "week" and source["recurrence_unit"] != "week":
            data["weekly_lag"] = months(latest.isoformat()) - months(to[1])
        data.update(target=to, offset=offset)
        if data.get("goal"):
            check(not current or not current["reserve"], "Сначала проверьте резерв платежа")
            for dest in moved_paydays(b, d, data, stop):
                check(not effective(income(b, dest), "contribution", dest[1], data["goal"]),
                      "У перенесённого платежа уже есть взнос в эту цель")
            for contribution, until in windows(source, "contribution", data["goal"]):
                check(not overlap(b, d, data, stop, contribution["date"], until),
                      "У этой выплаты уже есть отдельный взнос. Сначала отключите его")
        return data
    linked = (current["config"] or {}).get("goal")
    check(not active or not linked, "Сначала проверьте связь с целью")
    check(not grouped(b, ident, day), "Сначала проверьте групповой перевод")
    returning = not active
    fixed = (override or {}).get("fixed", 0)
    if returning:
        check(override and not prepared and not split_paid(b, ident, day, pay),
              "Сначала отмените действия на новой выплате")
        check(fixed or not paid, "У платежа есть оплата на новой выплате")
        to = funding(b, d, day, underlying=True)
        check(to and (not fixed or to == override["original"]),
              "Исходное назначение изменилось. Проверьте защищённую часть")
        if linked:
            check(not effective(income(b, to), "contribution", to[1], linked),
                  "У исходной выплаты уже есть отдельный взнос в эту цель")
    else:
        check(not fixed, "Сначала верните остаток по правилу")
        to = a["target"]
        check(to != pay)
        fixed = paid + prepared
    check(0 <= fixed < d["amount_minor"], "Вся сумма уже оплачена или подготовлена")
    late = expected(b, to) > day
    if late and not returning:
        check(a.get("acceptLate") is True or a["action"] == "paydayPreview",
              "Подтвердите риск оплаты после срока")
    check(not late or not returning, "Проверьте дату выплаты по правилу")
    return dict(data, target=to, original=pay, fixed=fixed, paid=paid, prepared=prepared,
                remaining=d["amount_minor"]-fixed, late=late)


def boundary(d, kind, day, goal=None):
    """The following revision boundary also protects a newly truncated tail."""
    return min((x["date"] for x in d.get("payday", [])
                if x["kind"] == kind and x["date"] > day
                and (kind != "contribution" or x["goal"] == goal)), default=None)


def windows(d, kind, goal):
    starts = {x["date"] for x in d.get("payday", []) if x["kind"] == kind
              and (kind != "contribution" or x["goal"] == goal)}
    for day in sorted(starts):
        x = effective(d, kind, day, goal)
        if x and x.get("goal") == goal:
            yield x, min(filter(None, (x.get("end"), boundary(d, kind, day, goal))), default=None)


def moved_paydays(b, d, rule, stop):
    """Exceptions inherit the rule's goal only where no exact B+ choice exists."""
    for x in d.get("payday", []):
        day = x["date"]
        if (x["kind"] != "move" or day < rule["date"] or (stop and day >= stop)
                or effective(d, "move", day) != x):
            continue
        key = f"dist:row:{rule['id']}:{day}"
        for pay, suffix in ([(x["original"], ""), (x["target"], ":rest")] if x.get("fixed")
                            else [(x["target"], "")]):
            exact = b.get(key + suffix)
            if not exact or exact.get("inactive"):
                yield pay


def overlap(b, d, rule, stop, first, until):
    """Check actual funding occurrences, not only the two effective start dates."""
    if stop and stop <= first:
        return False
    start = _date(d["starts_on"])
    step = d["recurrence_every"] * (12 if d["recurrence_unit"] == "year" else 1)
    weekly = d["recurrence_unit"] == "week"
    lower = max(rule["date"], first)
    due = dist.latest(d, _date(lower))
    while due and (not stop or due.isoformat() < stop):
        day = due.isoformat()
        if day >= lower:
            pay = target(b, rule, day)
            if pay and until and pay[1] >= until:
                return False
            if pay and pay[1] >= first and not effective(d, "move", day):
                return True
        if weekly:
            if (_date("9999-12-31") - due).days < 7 * step:
                break
            due += timedelta(days=7 * step)
        else:
            year, month = divmod(months(day) + step, 12)
            if year > 9999:
                break
            due = start.replace(year=year, month=month+1,
                                day=min(start.day, monthrange(year, month+1)[1]))
    return False


def linked_goal(b, pay, goal, end):
    """An existing B+ plan remains the sole commitment when linked to a goal."""
    for (c,) in b.s.execute(text("""
        SELECT payload FROM automation_records WHERE profile_id=:p
        AND record_key LIKE 'dist:row:%' AND payload->>'goal'=:g
        AND payload->>'id'<>:g AND payload->>'inactive' IS NULL
    """), dict(p=b.p, g=goal)):
        pair = c["payday"]
        if pair[0] == pay[0] and pair[1] >= pay[1] and (not end or pair[1] < end):
            return True
    for e in b.entities.values():
        d = e["data"]
        if e["kind"] != "obligation" or d.get("deleted_at") or d["direction"] != "expense":
            continue
        for rule, stop in windows(d, "rule", goal):
            if any(dest[0] == pay[0] and pay[1] <= dest[1] and (not end or dest[1] < end)
                   for dest in moved_paydays(b, d, rule, stop)):
                return True
            if rule["target"][0] == pay[0] and overlap(b, d, rule, stop, pay[1], end):
                return True
    return False


def grouped(b, ident, day):
    return any(len(event["parts"]) > 1 and any(x["id"] == ident and x["date"] == day
               for x in event["parts"]) for event in b.s.scalars(text("""
        SELECT payload FROM automation_records WHERE profile_id=:p AND record_key LIKE 'dist:event:%'
        AND payload->>'cancelled' IS NULL AND payload->>'kind'='transfer'
    """), dict(p=b.p)))


def goal_configs(b, goal):
    return b.s.scalars(text("""
        SELECT payload FROM automation_records WHERE profile_id=:p
        AND record_key LIKE 'dist:row:%' AND payload->>'id'=:i
    """), dict(p=b.p, i=goal))


def preview(b, a):
    if a["revision"] != b.rev or a.get("etag") != _opaque_etag(b.p, b.rev):
        raise HTTPException(409, "Изменения не сохранены. Обновите расчёт")
    result = intent(b, a["payday"], a)
    return dict(result, preview=digest([str(b.p), b.rev, a["payday"], result]))


def change(b, a, posting):
    result = preview(b, a)
    check(result.pop("preview") == a.get("preview"), "Предпросмотр устарел")
    ident, day, kind = result["id"], result["date"], result["kind"]
    if kind in ("move", "rule"):
        key = f"dist:row:{ident}:{day}"
        rest = key + ":rest"
        c = b.get(key)
        if kind == "move" and result["fixed"]:
            if result["active"]:
                # Keep the original account and reserve separate from the open tail.
                old = dist.row(b, a["payday"], ident, day)["config"]
                if old:
                    b.put(rest, dict(old, payday=result["target"], reserve=None, saved=0))
            elif b.get(rest):
                b.put(rest, dict(b.get(rest), inactive=True))
        elif c and not c.get("inactive"):
            if kind == "rule":
                b.put(key, dict(c, inactive=True))
            else:
                b.put(key, dict(c, payday=result["target"]))
    if kind == "contribution":
        key = f"dist:row:{result['goal']}:{day}:{ident}"
        c = b.get(key)
        if c and not c.get("saved"):
            b.put(key, dict(c, inactive=True))
    b.put(f"pd4:{ident}:{b.rev+1}", result)
    posting.touch_plan(ident)


def receive(b, a, posting):
    """Correct a receipt by compensating its exact linked posting in this same transaction."""
    ident, day = a["payday"]
    d = income(b, a["payday"])
    operation = a["operation"]
    check(operation in ("record", "correct", "void"))
    active = facts(b, ident, day, d)
    if operation != "record":
        fact = a["fact"]
        _uuid(fact)
        check(fact in active, "Поступление уже изменено")
        tx = b.s.scalar(text("""
            SELECT transaction_id FROM ledger_payment_links WHERE profile_id=:p AND settlement_id=:f
        """), dict(p=b.p, f=_uuid(fact)))
        check(tx is not None, "Проверьте исходную операцию в журнале")
        transaction = b.entities[str(tx)]["data"]
        check(transaction["kind"] == "payment" and len(transaction["postings"]) == 1)
        acc = transaction["postings"][0]["account_id"]
        dist.account(b, acc)
        old_amount = active.pop(fact)["amount_minor"]

        def reverse():
            posting.stage("settlement.payment.void", transaction_id=str(tx), fact_id=fact,
                          account_id=acc, reason="Исправление поступления" if operation == "correct"
                          else "Отмена поступления")

        # A same-account replacement must not temporarily withdraw earmarked
        # cash. Both legs still run the ledger's balance checks in one transaction.
        credit_first = operation == "correct" and a["account"] == acc and dist.available(b, acc) < old_amount
        if not credit_first:
            reverse()
    if operation != "void":
        account = a["account"]
        dist.account(b, account)
        amount = _integer(a["amount"], 1, MAX_MINOR)
        check(sum(x["amount_minor"] for x in active.values()) + amount <= MAX_MINOR)
        check(_date(a["paidOn"]) <= b.now.astimezone(ZoneInfo(d["timezone"])).date(),
              "Нельзя подтвердить будущее поступление")
        posting.stage("settlement.payment.record", transaction_id=str(uuid4()), fact_id=str(uuid4()),
                      account_id=account, amount_minor=amount, paid_on=a["paidOn"],
                      obligation_id=ident, occurrence_on=day)
    if operation != "record":
        if credit_first:
            reverse()
        check(dist.available(b, acc) >= 0, "Деньги уже использованы. Проверьте остаток и резервы")


def configurations(b, pay, existing):
    """Count inherited commitments in B+ capacity even before any explicit confirmation."""
    seen = {(c["id"], c["date"]) for c in existing}
    yield from existing
    src = income(b, pay)
    for goal in {x["goal"] for x in src.get("payday", []) if x["kind"] == "contribution"}:
        rule = effective(src, "contribution", pay[1], goal)
        if rule and (goal, pay[1]) not in seen and b.goals:
            yield config(rule, goal, pay[1], pay)
    for ident, e in b.entities.items():
        d = e["data"]
        if e["kind"] != "obligation" or d.get("deleted_at") or d["direction"] != "expense":
            continue
        days = set()
        for x in d.get("payday", []):
            if x["kind"] == "move":
                days.add(x["date"])
            elif x["kind"] == "rule" and x.get("target", [None])[0] == pay[0]:
                if "weekly_lag" in x:
                    step = src["recurrence_every"] * (12 if src["recurrence_unit"] == "year" else 1)
                    first = months(pay[1]) + x["weekly_lag"]
                    for n in range(first, first + step + 1):
                        year, month = divmod(n, 12)
                        if 1 <= year <= 9999:
                            for i in range(1, monthrange(year, month+1)[1]+1):
                                days.add(f"{year:04}-{month+1:02}-{i:02}")
                elif src["recurrence_unit"] == "week":
                    start = _date(pay[1]) + timedelta(days=x["offset"])
                    for i in range(7*src["recurrence_every"]):
                        days.add((start + timedelta(days=i)).isoformat())
                else:
                    year, month = divmod(months(pay[1])+months(x["date"])-months(x["target"][1]),12)
                    if 1 <= year <= 9999:
                        for i in range(1,monthrange(year,month+1)[1]+1):
                            days.add(f"{year:04}-{month+1:02}-{i:02}")
        for day in days:
            if (ident, day) in seen or not dist.occurs(d, _date(day)):
                continue
            if funding(b, d, day) == pay:
                c = config(effective(d, "rule", day), ident, day, pay)
                if c:
                    yield c
