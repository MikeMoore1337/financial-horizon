"""Per-member display settings with optimistic concurrency."""
from typing import Literal
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, model_validator
from sqlalchemy import text
from .db import finance_transaction

Block = Literal["loans", "goals", "reserves", "distribution", "forecast"]


class Layout(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    mode: Literal["simple", "standard", "advanced"]
    order: list[Block]
    hidden: list[Block]

    @model_validator(mode="after")
    def check_blocks(self):
        if len(self.order) != 5 or len(set(self.order)) != 5 or len(set(self.hidden)) != len(self.hidden):
            raise ValueError("Invalid layout")
        return self


def display_data(engine, scope, device, change=None, expected=None):
    if device not in ("desktop", "mobile"):
        raise HTTPException(422)
    args = {"p": scope.profile_id, "u": scope.user_id, "d": device}
    where = "profile_id=:p AND user_id=:u AND device=:d"
    with finance_transaction(engine, verified_user_id=scope.user_id, profile_id=scope.profile_id) as session:
        if change is None:
            row = session.execute(text("SELECT revision,payload FROM display_preferences WHERE " + where), args).mappings().first()
            return dict(row) if row else {"revision": 0, "payload": None}
        args["data"] = change.model_dump_json()
        if expected == "*":
            statement = """
                INSERT INTO display_preferences(profile_id,user_id,device,payload)
                VALUES (:p,:u,:d,CAST(:data AS jsonb)) ON CONFLICT DO NOTHING
                RETURNING revision,payload
            """
        else:
            args["etag"] = expected
            statement = """
                UPDATE display_preferences SET payload=CAST(:data AS jsonb),revision=revision+1
                WHERE profile_id=:p AND user_id=:u AND device=:d AND '"' || revision::text || '"'=:etag
                RETURNING revision,payload
            """
        row = session.execute(text(statement), args).mappings().first()
        if not row:
            raise HTTPException(412)
        return dict(row)
