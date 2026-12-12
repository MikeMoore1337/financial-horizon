"""Scoped category catalogue and payment reminder preferences, no cash postings."""
from __future__ import annotations

import json
from sqlalchemy import text

from .ledger_service import FinanceCommandError, _reject, _require_revision, _shape, _uuid


def validate_preferences_command(command):
    p = _shape(command["payload"], {"id", "categories", "payment_reminders"},
               {"id", "categories", "payment_reminders"})
    _uuid(p["id"])
    create = command["action"] == "planner.preferences.create"
    if set(command["expected_entity_revisions"]) != (set() if create else {p["id"]}):
        raise _reject("Не указана исходная ревизия настроек")
    categories = p["categories"]
    if (type(categories) is not list or len(categories) > 100 or any(
            type(name) is not str or not 1 <= len(name) <= 100 or name != name.strip()
            or any(ord(char) < 32 or ord(char) == 127 for char in name)
            for name in categories)):
        raise _reject("Некорректный список категорий")
    if len(set(name.lower() for name in categories)) != len(categories):
        raise _reject("Категории повторяются")
    reminders = _shape(p["payment_reminders"], {"enabled", "daysBefore"}, {"enabled", "daysBefore"})
    days = reminders["daysBefore"]
    if (type(reminders["enabled"]) is not bool or type(days) is not list or len(days) > 3
            or any(type(day) is not int or day not in (1, 3, 7) for day in days)
            or len(set(days)) != len(days) or days != sorted(days)):
        raise _reject("Некорректные настройки напоминаний")


def apply_preferences_command(session, scope, command, versions):
    validate_preferences_command(command)
    p = command["payload"]
    profile = scope.profile_id
    target = _uuid(p["id"])
    current = session.execute(text("""
        SELECT id,entity_revision,categories FROM planner_preferences
        WHERE profile_id=:p FOR UPDATE
    """), {"p": profile}).mappings().one_or_none()
    create = command["action"] == "planner.preferences.create"
    if create:
        if current is not None:
            raise FinanceCommandError("semantic_conflict", "Настройки уже существуют", 409)
        from .goal_service import _new_id
        _new_id(session, profile, target)
        revision = 1
    else:
        if current is None or current["id"] != target:
            raise FinanceCommandError("semantic_conflict", "Настройки недоступны", 409)
        _require_revision(versions, target, current["entity_revision"])
        # Do not silently detach a category from an existing planned record.
        removed = set(current["categories"]) - set(p["categories"])
        if removed and session.execute(text("""
            SELECT 1 FROM obligations WHERE profile_id=:p
              AND category=ANY(CAST(:removed AS text[])) LIMIT 1
        """), {"p": profile, "removed": sorted(removed)}).first():
            raise FinanceCommandError("semantic_conflict", "Сначала замените используемую категорию в записях", 409)
        revision = int(current["entity_revision"]) + 1
    params = {"p": profile, "id": target, "revision": revision,
              "categories": json.dumps(p["categories"], ensure_ascii=False),
              "reminders": json.dumps(p["payment_reminders"])}
    if create:
        session.execute(text("""
            INSERT INTO planner_preferences(profile_id,id,entity_revision,categories,payment_reminders)
            VALUES (:p,:id,:revision,CAST(:categories AS jsonb),CAST(:reminders AS jsonb))
        """), params)
    else:
        session.execute(text("""
            UPDATE planner_preferences SET entity_revision=:revision,
                categories=CAST(:categories AS jsonb),payment_reminders=CAST(:reminders AS jsonb)
            WHERE profile_id=:p AND id=:id
        """), params)
    return target, revision, {"entity": {
        "id": str(target), "kind": "planner_preferences", "entity_revision": revision,
        "data": {"categories": p["categories"], "payment_reminders": p["payment_reminders"]},
    }}
