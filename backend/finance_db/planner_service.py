"""#238 typed planner changes, using the existing scoped ledger transaction.

Only plan records change; paid facts and cash postings remain immutable.
The authenticated v2 adapter gates this command family to the existing
sync rollout and reset-aware profile. No separate database or write route.
"""
from __future__ import annotations

import json
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import text

from .ledger_service import (
    MAX_MINOR, FinanceCommandError, _date, _integer, _reject, _require_revision,
    _shape, _uuid,
)

PLANNER_ACTIONS = frozenset({
    "planner.obligation.create", "planner.obligation.update", "planner.obligation.archive",
    "planner.obligation.restore", "planner.loan.create", "planner.loan.update",
    "planner.loan.archive", "planner.loan.restore", "planner.loan.schedule",
    "planner.preferences.create", "planner.preferences.update",
    "planner.obligation.payment_methods",
})
_OBLIGATION = {"title", "direction", "amount_minor", "starts_on", "timezone",
               "recurrence_unit", "recurrence_every", "category"}
_LOAN = {"title", "opening_minor", "payment_minor", "apr_basis_points",
         "term_months", "due_day", "as_of_date"}
_SCHEDULE_FIELDS = {"date", "amountCents", "interestCents", "principalCents", "balanceCents"}


def _conflict(message):
    return FinanceCommandError("semantic_conflict", message, 409)


def _title(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 160 or "\x00" in value:
        raise _reject("Некорректное название")
    return value.strip()


def validate_planner_payload(command):
    action = command["action"]
    if action not in PLANNER_ACTIONS:
        raise _reject()
    p = command["payload"]
    kind, operation = action.split(".")[1:]
    if kind == "preferences":
        from .planner_preferences import validate_preferences_command
        validate_preferences_command(command)
        return
    fields = {"id"}
    if operation in ("create", "update"):
        fields |= _OBLIGATION if kind == "obligation" else _LOAN
    elif operation == "schedule":
        fields.add("imported_schedule")
    elif operation == "payment_methods":
        fields.add("payment_methods")
    _shape(p, fields | ({"note"} if operation in ("create", "update") else set()), fields)
    _uuid(p["id"])
    versions = command["expected_entity_revisions"]
    if set(versions) != (set() if operation == "create" else {p["id"]}):
        raise _reject("Не указана исходная ревизия записи")
    if operation in ("create", "update"):
        _title(p["title"])
        note = p.get("note")
        if note is not None and (not isinstance(note, str) or len(note) > 2000 or "\x00" in note):
            raise _reject("Некорректное примечание")
        if kind == "obligation":
            if p["direction"] not in ("income", "expense") or p["recurrence_unit"] not in ("none", "week", "month", "year"):
                raise _reject()
            _integer(p["amount_minor"], 0, MAX_MINOR)
            _date(p["starts_on"])
            _integer(p["recurrence_every"], 1, 120)
            tz = p["timezone"]
            if not isinstance(tz, str) or not 1 <= len(tz) <= 64:
                raise _reject()
            try:
                ZoneInfo(tz)
            except (ValueError, KeyError, ZoneInfoNotFoundError):
                raise _reject() from None
            category = p["category"]
            if category is not None and (not isinstance(category, str) or len(category) > 100 or "\x00" in category):
                raise _reject()
        else:
            opening = _integer(p["opening_minor"], 1, MAX_MINOR)
            payment = _integer(p["payment_minor"], 1, MAX_MINOR)
            apr = _integer(p["apr_basis_points"], 0, 10000)
            _integer(p["term_months"], 1, 1200)
            _integer(p["due_day"], 1, 31)
            _date(p["as_of_date"])
            # Positive amortization under the existing monthly approximation.
            if payment <= (opening * apr + 60000) // 120000:
                raise _reject("Платёж не покрывает месячные проценты")
    elif operation == "payment_methods":
        from .planner_payment_methods import validate_payment_methods
        validate_payment_methods(p["payment_methods"])
    elif operation == "schedule":
        schedule = p["imported_schedule"]
        if schedule is None:
            return
        if not isinstance(schedule, list) or len(schedule) > 1500:
            raise _reject("Недопустимый график платежей")
        last = None
        for row in schedule:
            _shape(row, _SCHEDULE_FIELDS, {"date", "amountCents"})
            on = _date(row["date"])
            if last is not None and on <= last:
                raise _reject("Даты графика должны быть уникальными и упорядоченными")
            last = on
            _integer(row["amountCents"], 0, MAX_MINOR)
            for key in ("interestCents", "principalCents", "balanceCents"):
                if row.get(key) is not None:
                    _integer(row[key], 0, MAX_MINOR)


def _entity(session, profile, ident, kind):
    if kind == "obligation":
        query = text("""
            SELECT title,direction,amount_minor,starts_on,timezone,recurrence_unit,
                   recurrence_every,category,deleted_at,payment_methods,note,entity_revision
            FROM obligations WHERE profile_id=:p AND id=:id FOR UPDATE
        """)
    else:
        query = text("""
            SELECT title,opening_minor,payment_minor,apr_basis_points,term_months,due_day,
                   as_of_date,calculation_version,imported_schedule,deleted_at,note,entity_revision
            FROM loans WHERE profile_id=:p AND id=:id FOR UPDATE
        """)
    row = session.execute(query, {"p": profile, "id": ident}).mappings().one_or_none()
    if row is None:
        raise _conflict("Запись недоступна")
    # Use the same representation as /state, including database timestamps.
    from .snapshot import _as_json
    data = {key: _as_json(value) for key, value in row.items()
            if key != "entity_revision" and (key not in ("payment_methods", "note") or value is not None)}
    entity = {"id": str(ident), "kind": kind, "entity_revision": int(row["entity_revision"]),
              "data": data}
    from .distribution import attach_goal_coverage
    attach_goal_coverage(session, profile, [entity])
    return entity


def apply_planner_candidate(session, scope, command, versions):
    validate_planner_payload(command)
    kind, operation = command["action"].split(".")[1:]
    if kind == "preferences":
        from .planner_preferences import apply_preferences_command
        return apply_preferences_command(session, scope, command, versions)
    payload = command["payload"]
    target = _uuid(payload["id"])
    p = scope.profile_id
    values = {**payload, "p": p, "id": target}
    if "title" in values:
        values["title"] = _title(values["title"])
    if operation == "create":
        values["note"] = payload.get("note") or None
        # Reuse the global entity-ID uniqueness check under the profile lock.
        from .goal_service import _new_id
        _new_id(session, p, target)
        if kind == "obligation":
            session.execute(text("""
                INSERT INTO obligations (profile_id,id,title,direction,amount_minor,starts_on,
                    timezone,recurrence_unit,recurrence_every,category,note)
                VALUES (:p,:id,:title,:direction,:amount_minor,:starts_on,
                    :timezone,:recurrence_unit,:recurrence_every,:category,:note)
            """), values)
        else:
            session.execute(text("""
                INSERT INTO loans (profile_id,id,title,opening_minor,payment_minor,apr_basis_points,
                    term_months,due_day,as_of_date,note)
                VALUES (:p,:id,:title,:opening_minor,:payment_minor,:apr_basis_points,
                    :term_months,:due_day,:as_of_date,:note)
            """), values)
    else:
        prior = _entity(session, p, target, kind)
        _require_revision(versions, target, prior["entity_revision"])
        old = prior["data"]
        if operation == "update":
            values["note"] = (payload.get("note") or None) if "note" in payload else old.get("note")
        if (old["deleted_at"] is not None) != (operation == "restore"):
            raise _conflict("Запись уже находится в другом состоянии")
        from .distribution import label
        structural = operation == "archive" or (operation == "update" and (
            label(old) != label(values) or any(
                old[key] != payload[key] for key in
                ((_OBLIGATION - {"title", "category"}) if kind=="obligation" else (_LOAN - {"title"}))
            )
        ))
        if structural and kind == "obligation":
            # Never silently reinterpret occurrence keys or migrate paid splits.
            # An amount-only edit still uses the original obligation as its source.
            reanchor = operation == "archive" or label(old) != label(values) or any(
                old[key] != payload[key] for key in _OBLIGATION - {"title", "category", "amount_minor"}
            )
            if session.scalar(text("""
                WITH decisions AS (
                    SELECT payload, row_number() OVER (
                        PARTITION BY payload->>'id', payload->>'kind',
                            CASE WHEN payload->>'kind'='contribution' THEN payload->>'goal'
                                 WHEN payload->>'kind' IN ('move','plan') THEN payload->>'date' END
                        ORDER BY payload->>'date' DESC, CAST(payload->>'revision' AS bigint) DESC
                    ) AS priority
                    FROM automation_records WHERE profile_id=:p AND record_key LIKE 'pd4:%'
                )
                SELECT 1 FROM decisions WHERE priority=1 AND payload->>'active'='true'
                AND (payload->>'id'=:key OR payload->'target'->>0=:key
                     OR payload->'original'->>0=:key)
                AND (:reanchor OR CAST(payload->>'fixed' AS bigint)>0) LIMIT 1
            """), dict(p=p, key=str(target), reanchor=reanchor)):
                raise _conflict("Сначала проверьте правила, даты и перенесённые части в плане выплат")
        if structural:
            records = session.execute(text("""
                SELECT record_key,payload FROM automation_records WHERE profile_id=:p
                AND record_key LIKE 'dist:row:%'
                AND (payload->>'id'=:key OR payload->'payday'->>0=:key)
            """),dict(p=p,key=str(target))).all()
            for key, config in records:
                if config.get("saved") or session.scalar(text("""
                    SELECT 1 FROM reserve_allocations WHERE profile_id=:p AND reserve_id=:rid
                    HAVING SUM(delta_minor)>0
                """),dict(p=p,rid=_uuid(config["reserve"]) if config.get("reserve") else None)) or session.scalar(text("""
                    SELECT 1 FROM automation_records WHERE profile_id=:p AND record_key LIKE 'dist:event:%'
                    AND payload->>'cancelled' IS NULL AND payload->>'kind'='pay'
                    AND payload->'parts' @> CAST(:part AS jsonb)
                """),dict(p=p,part=json.dumps([{"id":config["id"],"date":config["date"]}]))):
                    raise _conflict("Сначала проверьте оплату и подготовленные деньги в распределении")
                session.execute(text("""
                    UPDATE automation_records SET payload=payload || '{"inactive": true}'::jsonb,
                        version=version+1 WHERE profile_id=:p AND record_key=:k
                """),dict(p=p,k=key))
        if kind == "obligation":
            active_reserve = session.execute(text("""
                SELECT 1 FROM reserves WHERE profile_id=:p AND obligation_id=:id
                  AND archived_at IS NULL LIMIT 1
            """), values).first()
            history = session.execute(text("""
                SELECT 1 FROM settlements WHERE profile_id=:p AND obligation_id=:id LIMIT 1
            """), values).first()
            if operation == "archive" and active_reserve:
                raise _conflict("Сначала завершите действующий резерв")
            if operation == "payment_methods":
                from .planner_payment_methods import apply_payment_methods
                apply_payment_methods(session, p, target, old, payload["payment_methods"])
            elif operation == "update":
                if old.get("payment_methods") and (
                    payload["direction"] != "expense" or payload["recurrence_unit"] in ("none","week")
                ):
                    raise _conflict("Сначала удалите способы оплаты")
                # Never reinterpret an existing payment or reserve cycle.
                protected = _OBLIGATION - {"title", "category"}
                if (active_reserve or history) and any(old[key] != payload[key] for key in protected):
                    raise _conflict("Условия оплаченного обязательства или активного резерва нельзя переписать")
                session.execute(text("""
                    UPDATE obligations SET title=:title,direction=:direction,amount_minor=:amount_minor,
                        starts_on=:starts_on,timezone=:timezone,recurrence_unit=:recurrence_unit,
                        recurrence_every=:recurrence_every,category=:category,note=:note,
                        entity_revision=entity_revision+1,updated_at=now()
                    WHERE profile_id=:p AND id=:id
                """), values)
            elif operation == "archive":
                session.execute(text("""
                    UPDATE obligations SET deleted_at=now(),entity_revision=entity_revision+1,updated_at=now()
                    WHERE profile_id=:p AND id=:id
                """), values)
            else:
                session.execute(text("""
                    UPDATE obligations SET deleted_at=NULL,entity_revision=entity_revision+1,updated_at=now()
                    WHERE profile_id=:p AND id=:id
                """), values)
        else:
            if old["calculation_version"] != 1 and operation in ("update", "schedule"):
                raise _conflict("Версия расчёта кредита не поддерживает изменение")
            if operation == "update":
                history = session.execute(text("""
                    SELECT 1 FROM loan_payments WHERE profile_id=:p AND loan_id=:id LIMIT 1
                """), values).first()
                if history and any(old[key] != payload[key] for key in _LOAN - {"title"}):
                    raise _conflict("Изменение условий кредита с историей требует отдельной сверки")
                session.execute(text("""
                    UPDATE loans SET title=:title,opening_minor=:opening_minor,payment_minor=:payment_minor,
                        apr_basis_points=:apr_basis_points,term_months=:term_months,due_day=:due_day,
                        as_of_date=:as_of_date,note=:note,entity_revision=entity_revision+1,updated_at=now()
                    WHERE profile_id=:p AND id=:id
                """), values)
            elif operation == "schedule":
                # Keep the original financial facts; this is reference data only.
                values["schedule"] = (None if payload["imported_schedule"] is None
                                      else json.dumps(payload["imported_schedule"], allow_nan=False))
                session.execute(text("""
                    UPDATE loans SET imported_schedule=CAST(:schedule AS jsonb),
                        entity_revision=entity_revision+1,updated_at=now()
                    WHERE profile_id=:p AND id=:id
                """), values)
            elif operation == "archive":
                session.execute(text("""
                    UPDATE loans SET deleted_at=now(),entity_revision=entity_revision+1,updated_at=now()
                    WHERE profile_id=:p AND id=:id
                """), values)
            else:
                session.execute(text("""
                    UPDATE loans SET deleted_at=NULL,entity_revision=entity_revision+1,updated_at=now()
                    WHERE profile_id=:p AND id=:id
                """), values)
    entity = _entity(session, p, target, kind)
    if kind == "obligation" and operation in ("create", "restore", "update") and entity["data"]["direction"]=="income":
        from .distribution import label, latest
        incoming = entity["data"]
        if label(incoming):
            for config, note in session.execute(text("""
                SELECT a.payload,o.note FROM automation_records a
                JOIN obligations o ON o.profile_id=a.profile_id AND CAST(o.id AS text)=a.payload->'payday'->>0
                WHERE a.profile_id=:p AND a.record_key LIKE 'dist:row:%'
                AND a.payload->>'inactive' IS NULL AND o.id<>:target
            """), dict(p=p,target=target)):
                if label({"note":note}) != label(incoming):
                    continue
                candidate = latest(incoming, _date(config["date"]))
                if candidate and candidate >= _date(config["payday"][1]):
                    raise _conflict("Доход изменит настроенное распределение. Проверьте даты выплат")
    return target, entity["entity_revision"], {"entity": entity}
