"""Account-only journal display metadata and non-posting form presets."""
from typing import Literal
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import text

from .db import finance_transaction


class Template(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    version: int = Field(strict=True, ge=0, le=2**53-1)
    account_id: UUID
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


def daily_data(engine, scope, edit: Template | CategoryRule | None = None):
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
            if isinstance(edit, CategoryRule):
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
                        account_id=:account_id,category_id=:category_id,note=:note,version=version+1
                        WHERE profile_id=:p AND id=:id AND version=:version AND NOT archived
                    """), values)
                else:
                    changed = session.execute(text("""
                        INSERT INTO transaction_templates(profile_id,id,account_id,name,kind,amount_minor,category_id,note)
                        SELECT :p,:id,:account_id,:name,:kind,:amount_minor,:category_id,:note
                        WHERE (SELECT count(*) FROM transaction_templates WHERE profile_id=:p AND NOT archived)<100
                        ON CONFLICT DO NOTHING
                    """), values)
            if changed.rowcount != 1:
                raise HTTPException(409)
        if not session.execute(text("SELECT finance.lock_financial_read()")).scalar():
            raise HTTPException(403)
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
            SELECT id,account_id,name,kind,amount_minor,category_id,note,version
            FROM transaction_templates WHERE profile_id=:p AND NOT archived ORDER BY name,id
        """), {"p": p}).mappings()
        categories = session.execute(text("""
            SELECT id,name FROM budget_categories WHERE profile_id=:p AND NOT archived ORDER BY name,id
        """), {"p": p}).mappings()
        rules = session.execute(text("""
            SELECT id,pattern,match_type,category_id,version FROM bank_category_rules
            WHERE profile_id=:p AND NOT archived ORDER BY pattern,id
        """), {"p": p}).mappings()
        return {"authors": authors, "templates": [dict(row) for row in rows],
                "rules": [dict(row) for row in rules], "categories": [dict(row) for row in categories]}
