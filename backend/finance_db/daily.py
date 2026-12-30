"""Account-only journal display metadata and non-posting form presets."""
import json
from datetime import date, datetime, timezone
from typing import Literal
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import text

from .db import finance_transaction


class Template(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    version: int = Field(strict=True, ge=0, le=2**53-1)
    account_id: UUID
    position: int = Field(default=0, strict=True, ge=-2147483648, le=2147483647)
    name: str = Field(min_length=1, max_length=80)
    kind: Literal["income", "expense"]
    amount_minor: int | None = Field(default=None, strict=True, ge=1, le=10**12)
    category_id: UUID | None = None
    note: str = Field(default="", max_length=500)
    archived: bool = Field(default=False, strict=True)


class CategoryRule(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    id: UUID
    version: int = Field(strict=True, ge=0, le=2**53-1)
    pattern: str = Field(min_length=1, max_length=100, pattern=r"^[^\x00-\x1f]+$")
    match_type: Literal["exact", "contains"]
    category_id: UUID
    archived: bool = Field(default=False, strict=True)


def save_rule(session, values):
    if values["archived"]:
        return session.execute(text("""
            UPDATE bank_category_rules SET archived=true,version=version+1
            WHERE profile_id=:p AND id=:id AND version=:version AND NOT archived
        """), values)
    if not session.execute(text("""
        SELECT 1 FROM budget_categories WHERE profile_id=:p AND id=:category_id AND NOT archived
    """), values).scalar():
        raise HTTPException(409)
    if values["version"]:
        return session.execute(text("""
            UPDATE bank_category_rules SET pattern=:pattern,match_type=:match_type,
                category_id=:category_id,version=version+1
            WHERE profile_id=:p AND id=:id AND version=:version AND NOT archived
        """), values)
    return session.execute(text("""
        INSERT INTO bank_category_rules(profile_id,id,pattern,match_type,category_id)
        SELECT :p,:id,:pattern,:match_type,:category_id
        WHERE (SELECT count(*) FROM bank_category_rules WHERE profile_id=:p AND NOT archived)<100
        ON CONFLICT DO NOTHING
    """), values)


class Planning(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    revision: int = Field(strict=True, ge=0, le=2**53-1)
    version: int = Field(strict=True, ge=0, le=2**53-1)


class Cushion(BaseModel):
    model_config = ConfigDict(extra="forbid")
    assets: list[UUID] = Field(default_factory=list, max_length=128)
    categories: list[UUID] = Field(max_length=256)
    excluded: list[UUID] = Field(max_length=256)
    credit: bool = Field(strict=True)
    goal: int = Field(strict=True, ge=0, le=24)


class Rules(Planning):
    cushion: Cushion | None = None
    mutedServices: list[UUID] = Field(default_factory=list,max_length=256)
    services: dict[UUID, Literal["active","unwanted","paused","ended"]] = Field(default_factory=dict, max_length=256)
    kind: Literal["rules"]
    floor: int = Field(strict=True, ge=0, le=2**53-1)
    incomes: list[UUID] = Field(max_length=32)
    accounts: dict[str, UUID] = Field(max_length=64)
    liquid: list[UUID] = Field(max_length=32)
    months: Literal[3, 6, 12]
    opening: date | None = None
    balances: dict[UUID, int] = Field(default_factory=dict, max_length=64)

    @field_validator("balances", mode="before")
    @classmethod
    def validate_checkpoint(cls, value):
        if not isinstance(value, dict) or any(type(n) is not int or abs(n) >= 2**53 for n in value.values()):
            raise ValueError("Invalid opening balances")
        return value


def save_rules(session, p, edit):
    current = session.execute(text('SELECT revision FROM finance_profiles WHERE id=:p'), {'p': p}).scalar_one()
    if edit.revision != current:
        raise HTTPException(409)
    accounts = set(session.execute(text(
        'SELECT id FROM accounts WHERE profile_id=:p AND archived_at IS NULL'), {'p':p}).scalars())
    flows = dict(session.execute(text(
        'SELECT id,direction FROM obligations WHERE profile_id=:p AND deleted_at IS NULL'), {'p':p}).all())
    sources = {str(key) for key in flows}
    sources.update('loan:' + str(key) for key in session.execute(text(
        'SELECT id FROM loans WHERE profile_id=:p AND deleted_at IS NULL'), {'p':p}).scalars())
    if (any(flows.get(key) != 'income' for key in edit.incomes)
            or any(flows.get(key) != "expense" for key in [*edit.services,*edit.mutedServices])
            or not set(edit.accounts).issubset(sources)
            or not accounts.issuperset(edit.liquid + list(edit.accounts.values()))
            or len(set(edit.liquid)) != len(edit.liquid)
            or len(set(edit.incomes)) != len(edit.incomes)):
        raise HTTPException(422)
    if edit.cushion:
        valid = set(session.scalars(text(
            "SELECT id FROM budget_categories WHERE profile_id=:p AND NOT archived"), {"p": p}))
        if edit.cushion.assets:
            eligible=set(session.scalars(text("""
                SELECT id FROM (SELECT DISTINCT ON (id) id,liquid,archived FROM position_history
                WHERE profile_id=:p ORDER BY id,version DESC) x WHERE liquid AND NOT archived
            """), {"p":p}))
            if not eligible.issuperset(edit.cushion.assets):
                raise HTTPException(422)
        if (not valid.issuperset(edit.cushion.categories)
                or not set(flows).issuperset(edit.cushion.excluded)):
            raise HTTPException(422)
    if edit.balances or edit.opening:
        if not edit.opening or not edit.balances:
            raise HTTPException(422)
        expected = dict(session.execute(text("""
            SELECT a.id, a.opening_minor + COALESCE(sum(j.signed_minor)
                FILTER (WHERE t.occurred_on < :opening),0)
            FROM accounts a LEFT JOIN ledger_postings j ON j.profile_id=a.profile_id AND j.account_id=a.id
            LEFT JOIN ledger_transactions t ON t.profile_id=j.profile_id AND t.id=j.transaction_id
            WHERE a.profile_id=:p GROUP BY a.id,a.opening_minor
        """), {"p": p, "opening": edit.opening}).all())
        if expected != edit.balances:
            raise HTTPException(409)
    # Older clients omit the optional selection. Keep the existing map on update.
    if edit.version and not {"mutedServices","services","cushion"}.issubset(edit.model_fields_set):
        previous = session.execute(text("SELECT payload FROM planning_rules WHERE profile_id=:p"), {"p":p}).scalar_one_or_none()
        if previous:
            edit = edit.model_copy(update={k:previous.get(k,default) for k,default in (("services",{}),("mutedServices",[]),("cushion",None)) if k not in edit.model_fields_set})
    payload = edit.model_dump_json(exclude={'kind', 'version'} | ({"cushion"} if edit.cushion is None else set()))
    args = dict(p=p, payload=payload, version=edit.version)
    if edit.version:
        return session.execute(text("""
            UPDATE planning_rules SET payload=CAST(:payload AS jsonb), version=version+1
            WHERE profile_id=:p AND version=:version
        """), args)
    return session.execute(text("""
        INSERT INTO planning_rules(profile_id,payload) VALUES (:p,CAST(:payload AS jsonb))
        ON CONFLICT DO NOTHING
    """), args)


class Review(Planning):
    historical_count: int = Field(default=0, strict=True, ge=0, le=2**53-1)
    kind: Literal["review"]
    month: str = Field(pattern=r"^[1-9][0-9]{3}-(0[1-9]|1[012])$")


class Scenario(Planning):
    kind: Literal["scenario"]
    id: UUID
    name: str = Field(min_length=1, max_length=80)
    baseline_date: date = Field(strict=True)
    horizon: Literal[1, 3, 6, 12]
    edits: list[dict] = Field(min_length=1, max_length=100)
    archived: bool = Field(strict=True)


    @field_validator("edits")
    @classmethod
    def validate_edits(cls, edits):
        def require(ok):
            if not ok:
                raise ValueError("Invalid scenario assumption")

        def amount(n):
            return type(n) is int and 0 < n < 2**53

        def day(value):
            require(isinstance(value, str) and date.fromisoformat(value).isoformat() == value)

        for e in edits:
            kind = e.get("kind")
            if kind in ("reserve", "add-flow"):
                require(amount(e.get("amountCents")) and isinstance(e.get("monthly"), bool))
                day(e.get("date"))
                if kind == "add-flow":
                    require(e.get("direction") in ("income", "expense"))
            elif kind == "change-flow":
                require(isinstance(e.get("sourceId"), str) and isinstance(e.get("series"), bool))
                day(e.get("anchor"))
                require(e.get("cancelled") is True or "amountCents" in e or "date" in e)
                if "date" in e:
                    day(e["date"])
                if "amountCents" in e:
                    require(amount(e["amountCents"]))
            elif kind == "goal":
                require(isinstance(e.get("goalId"), str) and isinstance(e.get("changes"), dict))
                require(e["changes"] or "savedDeltaCents" in e)
                if "savedDeltaCents" in e:
                    delta = e["savedDeltaCents"]
                    require(type(delta) is int and 0 < abs(delta) < 2**53)
                for key, value in e["changes"].items():
                    if key == "monthlyCents" and value is None:
                        continue
                    if key == "targetDate":
                        day(value)
                    else:
                        require(key in ("targetCents", "monthlyCents") and amount(value))
            elif kind == "loan":
                t, c = e.get("terms"), e.get("change")
                require(isinstance(t, dict) and isinstance(c, dict) and e.get("confirmed") is True)
                require(all(isinstance(e.get(k), str) and e[k] for k in ("loanId", "sourceSignature")))
                require(amount(t.get("principalCents")) and amount(t.get("termMonths")) and t["termMonths"] <= 1200)
                day(t.get("startDate"))
                day(t.get("firstDueDate"))
                require(all(isinstance(t.get(k), str) for k in ("scheduleType", "dayCount", "rounding")))
                require(type(t.get("annualRateMicroPercent")) is int and amount(t.get("dueDayAnchor")))
                if c.get("kind") in ("extra", "payment"):
                    require(amount(c.get("amountCents")))
                elif c.get("kind") == "date":
                    day(c.get("firstDueDate"))
                    require(amount(c.get("dueDayAnchor")) and c["dueDayAnchor"] <= 31)
                else:
                    require(c.get("kind") == "rate" and type(c.get("annualRateMicroPercent")) is int)
            else:
                raise ValueError("Unknown assumption")
        return edits


def save_planning(session, p, edit):
    if isinstance(edit, Review) and edit.month >= datetime.now(timezone.utc).strftime("%Y-%m"):
        raise HTTPException(422)
    current = session.execute(text('SELECT revision FROM finance_profiles WHERE id=:p'), {'p': p}).scalar_one()
    if edit.revision > current or (isinstance(edit, Review) and edit.revision != current):
        raise HTTPException(409)
    if isinstance(edit, Scenario) and any(e.get('kind') not in ('change-flow','add-flow','reserve','goal','loan') for e in edit.edits):
        raise HTTPException(422)
    try:
        values = edit.model_dump(mode='json', exclude={'version','kind'})
        if isinstance(edit, Review):
            historical, unlinked_loans = session.execute(text("""
                SELECT (SELECT count(*) FROM settlements s WHERE s.profile_id=:p AND s.voided_at IS NULL AND s.expense_transaction_id IS NULL
                    AND s.paid_on < CAST(:start AS date)+interval '1 month'
                    AND NOT EXISTS (SELECT 1 FROM ledger_payment_links l
                        WHERE l.profile_id=s.profile_id AND l.settlement_id=s.id)),
                EXISTS (SELECT 1 FROM loan_payments s WHERE s.profile_id=:p AND s.voided_at IS NULL
                    AND s.paid_on < CAST(:start AS date)+interval '1 month'
                    AND NOT EXISTS (SELECT 1 FROM ledger_payment_links l
                        WHERE l.profile_id=s.profile_id AND l.loan_payment_id=s.id))
            """), {"p":p, "start":edit.month+"-01"}).one()
            if unlinked_loans or historical != edit.historical_count:
                raise HTTPException(409)
            values["balances"] = {str(key): [int(start), int(end), count] for key, start, end, count in
                session.execute(text("""
                    SELECT a.id, a.opening_minor + COALESCE(sum(j.signed_minor)
                        FILTER (WHERE t.occurred_on < CAST(:start AS date)),0),
                        a.opening_minor + COALESCE(sum(j.signed_minor)
                        FILTER (WHERE t.occurred_on < CAST(:start AS date)+interval '1 month'),0),
                        count(t.id) FILTER (WHERE t.occurred_on >= CAST(:start AS date)
                         AND t.occurred_on < CAST(:start AS date)+interval '1 month')
                    FROM accounts a LEFT JOIN ledger_postings j ON j.profile_id=a.profile_id AND j.account_id=a.id
                    LEFT JOIN ledger_transactions t ON t.profile_id=j.profile_id AND t.id=j.transaction_id
                    WHERE a.profile_id=:p GROUP BY a.id,a.opening_minor
                """), {"p":p, "start":edit.month+"-01"})}
        payload = json.dumps(values, allow_nan=False)
    except ValueError:
        raise HTTPException(422) from None
    if r'\u0000' in payload:
        raise HTTPException(422)
    args = dict(p=p, k=edit.kind, key=edit.month if isinstance(edit, Review) else str(edit.id),
                payload=payload, version=edit.version)
    if edit.version:
        return session.execute(text("""
            UPDATE planning_records SET payload=CAST(:payload AS jsonb), version=version+1, changed_at=now()
            WHERE profile_id=:p AND kind=:k AND entry_key=:key AND version=:version
        """), args)
    return session.execute(text("""
        INSERT INTO planning_records(profile_id,kind,entry_key,payload)
        SELECT :p,:k,:key,CAST(:payload AS jsonb)
        WHERE (SELECT count(*) FROM planning_records WHERE profile_id=:p AND kind=:k)<500
        ON CONFLICT DO NOTHING
    """), args)


class SignalSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["signals"]
    revision: int = Field(strict=True, ge=0, le=2**53-1)
    version: int = Field(strict=True, ge=0, le=2**53-1)
    hidden: list[str] = Field(max_length=100)
    muted: bool = Field(strict=True)

    @field_validator("hidden")
    @classmethod
    def bounded_keys(cls, keys):
        if any(not k or len(k)>120 or not all(c in "0123456789abcdef:-" for c in k) for k in keys):
            raise ValueError("Invalid signal key")
        return keys


def save_signals(session, p, actor, edit):
    args = dict(p=p, key="condition:"+str(actor), version=edit.version,
                payload=edit.model_dump_json(include={"hidden","muted"}))
    if session.scalar(text("SELECT revision FROM finance_profiles WHERE id=:p"), args) != edit.revision:
        raise HTTPException(412)
    if edit.version:
        return session.execute(text("""
            UPDATE automation_records SET payload=CAST(:payload AS jsonb),version=version+1
            WHERE profile_id=:p AND record_key=:key AND version=:version"""), args)
    return session.execute(text("""
        INSERT INTO automation_records(profile_id,record_key,payload) VALUES(:p,:key,CAST(:payload AS jsonb))
        ON CONFLICT DO NOTHING"""), args)


class Position(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["position"]
    id: UUID
    version: int = Field(strict=True, ge=0, le=1000000)
    revision: int = Field(strict=True, ge=0, le=2**53-1)
    position_type: Literal["Вклад", "Инвестиции", "Недвижимость", "Автомобиль", "Другое", "Долг"]
    effective: date
    amount_minor: int = Field(strict=True, ge=0, le=2**53-1)
    name: str = Field(min_length=1, max_length=80)
    liquid: bool = Field(strict=True)
    archived: bool = Field(strict=True)
    note: str = Field(max_length=300)
    independent: Literal[True]


def save_position(session, values, actor):
    if not values["name"].strip() or any(chr(0) in values[k] for k in ("name","note")):
        raise HTTPException(422)
    if values["effective"] > date.today() or (values["liquid"] and values["position_type"] == "Долг"):
        raise HTTPException(422)
    if session.scalar(text("SELECT revision FROM finance_profiles WHERE id=:p"), values) != values["revision"]:
        raise HTTPException(412)
    last = session.execute(text("""
        SELECT version,effective,archived,position_type FROM position_history
        WHERE profile_id=:p AND id=:id ORDER BY version DESC LIMIT 1"""), values).first()
    if (last.version if last else 0) != values["version"]:
        raise HTTPException(409)
    if last and (last.archived or last.effective > values["effective"]
                 or last.position_type != values["position_type"]):
        raise HTTPException(409)
    if not last and (values["archived"] or session.scalar(text(
            "SELECT count(DISTINCT id) FROM position_history WHERE profile_id=:p"), values) >= 500):
        raise HTTPException(409)
    if session.scalar(text("SELECT count(*) FROM position_history WHERE profile_id=:p"), values) >= 4096:
        raise HTTPException(409)
    if not values["archived"]:
        duplicate = session.scalar(text("""
            SELECT 1 FROM (
              SELECT DISTINCT ON (id) id,name,archived FROM position_history
              WHERE profile_id=:p ORDER BY id,version DESC
            ) recent WHERE id<>:id AND NOT archived AND lower(trim(name))=lower(trim(:name))
            UNION ALL SELECT 1 FROM accounts WHERE profile_id=:p AND archived_at IS NULL
              AND lower(trim(name))=lower(trim(:name))
            UNION ALL SELECT 1 FROM loans WHERE profile_id=:p AND deleted_at IS NULL
              AND lower(trim(title))=lower(trim(:name))
            LIMIT 1"""), values)
        if duplicate:
            raise HTTPException(409)
    return session.execute(text("""
        INSERT INTO position_history(profile_id,id,version,actor,effective,position_type,
            name,amount_minor,liquid,archived,note)
        VALUES (:p,:id,:version+1,:actor,:effective,:position_type,:name,:amount_minor,:liquid,:archived,:note)
        """), dict(values, actor=str(actor)))


def daily_data(engine, scope, edit: Template | CategoryRule | Scenario | Review | Rules | Position | SignalSettings | None = None, *, with_positions=False):
    p = scope.profile_id
    with finance_transaction(engine, verified_user_id=scope.user_id, profile_id=p) as session:
        if edit is not None:
            allowed = session.execute(text("""
                SELECT 1 FROM finance_profiles WHERE id=:p AND
                (profile_type='personal' OR finance.family_write_allowed()) FOR UPDATE
            """), {"p": p}).scalar()
            if not allowed:
                raise HTTPException(403)
            values = dict(edit.model_dump(), p=p)
            if isinstance(edit, SignalSettings):
                changed = save_signals(session, p, scope.user_id, edit)
            elif isinstance(edit, Position):
                changed = save_position(session, values, scope.user_id)
            elif isinstance(edit, Rules):
                changed = save_rules(session, p, edit)
            elif isinstance(edit, Planning):
                changed = save_planning(session, p, edit)
            elif isinstance(edit, CategoryRule):
                changed = save_rule(session, values)
            elif edit.archived:
                changed = session.execute(text("""
                    UPDATE transaction_templates SET archived=true,version=version+1
                    WHERE profile_id=:p AND id=:id AND version=:version AND NOT archived
                """), values)
            else:
                if not edit.name.strip() or any(chr(0) in v for v in (edit.name, edit.note)):
                    raise HTTPException(422)
                if not session.execute(text("""
                    SELECT 1 FROM accounts WHERE profile_id=:p AND id=:account_id AND archived_at IS NULL
                """), values).scalar():
                    raise HTTPException(409)
                if edit.category_id and (edit.kind != "expense" or not session.execute(text("""
                    SELECT 1 FROM budget_categories WHERE profile_id=:p AND id=:category_id AND NOT archived
                """), values).scalar()):
                    raise HTTPException(409)
                if edit.version:
                    changed = session.execute(text("""
                        UPDATE transaction_templates SET name=:name,kind=:kind,amount_minor=:amount_minor,
                        account_id=:account_id,category_id=:category_id,note=:note,position=:position,version=version+1
                        WHERE profile_id=:p AND id=:id AND version=:version AND NOT archived
                    """), values)
                else:
                    changed = session.execute(text("""
                        INSERT INTO transaction_templates(profile_id,id,account_id,name,kind,amount_minor,category_id,note,position,owner_id)
                        SELECT :p,:id,:account_id,:name,:kind,:amount_minor,:category_id,:note,:position,current_setting('fh.user_id')
                        WHERE (SELECT count(*) FROM transaction_templates WHERE profile_id=:p AND NOT archived)<100
                        ON CONFLICT DO NOTHING
                    """), values)
            if changed.rowcount != 1:
                raise HTTPException(409)
        if not session.execute(text("SELECT finance.lock_financial_read()")).scalar():
            raise HTTPException(403)
        corrections = {str(old): str(new) for old, new in session.execute(text("""
            SELECT payload->>'corrects_transaction_id',entity_id FROM change_log
            WHERE profile_id=:p AND kind='ledger_posted' AND payload ? 'corrects_transaction_id'
        """), {"p": p})}
        authors = {}
        if session.execute(text("SELECT finance.family_role()")).scalar():
            members = session.execute(text("SELECT finance.family_metadata()")).scalar_one()["members"]
            aliases = {m["user_id"]: ("Вы" if m["user_id"] == scope.user_id else
                       "Владелец семьи" if m["role"] == "owner" else f"Участник {i}")
                       for i, m in enumerate(members, 1)}
            for tx, actor in session.execute(text("""
                SELECT id,actor_user_id FROM ledger_transactions WHERE profile_id=:p
            """), {"p": p}):
                authors[str(tx)] = aliases.get(actor, "Бывший участник")
        rows = session.execute(text("""
            SELECT id,account_id,name,kind,amount_minor,category_id,note,version,position
            FROM transaction_templates WHERE profile_id=:p AND NOT archived ORDER BY position,name,id
        """), {"p": p}).mappings()
        categories = session.execute(text("""
            SELECT id,name FROM budget_categories WHERE profile_id=:p AND NOT archived ORDER BY name,id
        """), {"p": p}).mappings()
        rules = session.execute(text("""
            SELECT id,pattern,match_type,category_id,version FROM bank_category_rules
            WHERE profile_id=:p AND NOT archived ORDER BY pattern,id
        """), {"p": p}).mappings()
        plans = {"scenarios": [], "reviews": []}
        for kind, payload, version, stamp in session.execute(text("""
            SELECT kind,payload,version,changed_at FROM planning_records
            WHERE profile_id=:p ORDER BY changed_at DESC,entry_key
        """), {"p":p}):
            if kind == 'review':
                payload['reviewed_at'] = stamp
            plans[kind+'s'].append(dict(payload, version=version))
        rule_row = session.execute(text(
            'SELECT payload,version FROM planning_rules WHERE profile_id=:p'), {'p':p}).first()
        if rule_row:
            plans["ruleset"] = dict(rule_row.payload, version=rule_row.version)
        if corrections:
            plans["corrections"] = corrections
        from .automation import portions
        plans["obligations"] = [dict(r) for r in session.execute(text("""
            SELECT id,title,category,starts_on,recurrence_unit,recurrence_every,amount_minor
            FROM obligations WHERE profile_id=:p AND deleted_at IS NULL AND direction='expense'
        """), {"p":p}).mappings()]
        plans["payments"] = [dict(r) for r in session.execute(text("""
            SELECT s.obligation_id,s.paid_on,s.occurrence_on,s.amount_minor,
                   coalesce(l.transaction_id,s.expense_transaction_id) AS transaction_id,b.description,b.account_id
            FROM settlements s LEFT JOIN ledger_payment_links l
              ON l.profile_id=s.profile_id AND l.settlement_id=s.id
            LEFT JOIN bank_import_rows b ON b.profile_id=s.profile_id AND b.transaction_id=l.transaction_id
            WHERE s.profile_id=:p AND s.voided_at IS NULL
        """), {"p":p}).mappings()]
        if with_positions or isinstance(edit, Position):
            positions = session.execute(text("""
                SELECT id,version,effective,position_type,name,amount_minor,liquid,archived,note
                FROM position_history WHERE profile_id=:p ORDER BY id,version LIMIT 4097
            """), {"p":p}).mappings().all()
            if len(positions) > 4096:
                raise HTTPException(409)
            if positions:
                plans["positions"] = [dict(row) for row in positions]
            plans["positionsReady"] = True
        signal = session.execute(text("""
            SELECT payload,version FROM automation_records WHERE profile_id=:p AND record_key=:key
        """), {"p":p, "key":"condition:"+str(scope.user_id)}).first()
        if signal:
            plans["signals"] = dict(signal.payload, version=signal.version)
        plans["parts"] = portions(session, p)
        if plans["parts"] or session.scalar(text(
                "SELECT 1 FROM budget_assignments WHERE profile_id=:p AND category_id IS NULL LIMIT 1"), {"p":p}):
            plans["partsRevision"] = session.scalar(text(
                "SELECT revision FROM finance_profiles WHERE id=:p"), {"p":p})
        plans["dismissed"] = [k[8:] for k in session.scalars(text(
            "SELECT record_key FROM automation_records WHERE profile_id=:p AND record_key LIKE 'dismiss:%'"
        ), {"p":p})]
        for name in ("obligations", "payments", "parts", "dismissed"):
            if not plans[name]:
                del plans[name]
        return {**plans, "authors": authors, "templates": [dict(row) for row in rows],
                "rules": [dict(row) for row in rules], "categories": [dict(row) for row in categories]}
