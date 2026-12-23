"""Profile-scoped automation. Derive commands from server snapshots under a revision lock."""
import json
import uuid
from datetime import datetime, timezone
from uuid import uuid4
from io import BytesIO
from zipfile import BadZipFile
from fastapi import HTTPException, Response
from fastapi.responses import JSONResponse
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from .db import finance_transaction
from .ledger_service import _apply, _profile_lock, FinanceCommandError
from .snapshot import get_finance_snapshot
from . import excel_roundtrip as x

HEADERS = {"Cache-Control": "private, no-store"}


def snapshot(engine, scope):
    entities, cursor = {}, None
    while True:
        result = get_finance_snapshot(engine, scope=scope, cursor=cursor).body
        entities.update({e["id"]: e for e in result["entities"]})
        cursor = result.get("next_cursor")
        if not cursor:
            return result["revision"], entities


def portions(session, p):
    return {key[6:]: payload["parts"] for key, payload in session.execute(text("""
        SELECT record_key,payload FROM automation_records WHERE profile_id=:p AND record_key LIKE 'parts:%'
    """), {"p": p})}


class Batch:
    def __init__(self, session, scope, revision, entities):
        self.s, self.scope, self.rev, self.entities = session, scope, revision, entities
        self.p = scope.profile_id
        self.parts = portions(session, self.p)
        self.today = datetime.now(timezone.utc).date().isoformat()

    def get(self, key, fresh=False):
        return self.s.scalar(text("""
            SELECT payload FROM automation_records WHERE profile_id=:p AND record_key=:k
            AND (NOT :fresh OR created_at > now()-interval '90 days')
        """), dict(p=self.p, k=key, fresh=fresh))

    def put(self, key, data):
        self.s.execute(text("""
            INSERT INTO automation_records(profile_id,record_key,payload) VALUES(:p,:k,CAST(:v AS jsonb))
            ON CONFLICT(profile_id,record_key) DO UPDATE SET payload=EXCLUDED.payload
        """), dict(p=self.p, k=key, v=json.dumps(data, ensure_ascii=False)))

    def find(self, kind, name):
        keys = [k for k, e in self.entities.items() if e["kind"] == kind and
                e["data"].get("name") == name and not e["data"].get("archived_at")
                and not e["data"].get("archived")]
        x.require(len(keys) == 1, "Неоднозначный счёт или категория")
        return keys[0]

    def run(self, action, payload, *ids):
        versions = {i: self.entities[i]["entity_revision"] for i in ids}
        if action == "transaction.record":
            acc = payload["account_id"]
            versions[acc] = self.s.scalar(text(
                "SELECT entity_revision FROM accounts WHERE profile_id=:p AND id=:id"),
                dict(p=self.p, id=acc))
        cmd = dict(action=action, payload=payload, expected_entity_revisions=versions)
        self.rev += 1
        return _apply(self.s, self.scope, cmd, versions, self.rev)

    def assign(self, ident, category, parts=None):
        data = self.entities[ident]["data"]
        x.require(data["kind"] == "expense")
        if parts:
            x.require(2 <= len(parts) <= 64 and len({a["category"] for a in parts}) == len(parts))
            for a in parts:
                c = self.entities[a["category"]]
                x.require(c["kind"] == "budget_category" and not c["data"]["archived"]
                          and type(a["amount"]) is int and a["amount"] > 0)
            x.require(sum(a["amount"] for a in parts) == -data["postings"][0]["signed_minor"],
                      "Сумма долей не совпадает с покупкой")
            category = None
        else:
            x.require(ident not in self.parts)
        self.run("budget.category.assign", dict(transaction_id=ident, category_id=category), ident)
        if parts:
            data = dict(parts=parts, revision=self.rev)
            self.put("parts:"+ident, data)
            self.put("history:"+str(self.rev), dict(data, transaction=ident))

    def plan(self, v, ident=None):
        title, amount, starts, direction, category, repeat, every, note = v
        x.require(starts >= self.today and direction in ("Доход", "Расход") and type(amount) is int and amount > 0)
        x.require(not any(k != ident and e["kind"] == "obligation" and not e["data"].get("deleted_at")
                          and e["data"]["title"].strip().casefold() == title.strip().casefold()
                          and e["data"]["starts_on"] == starts for k, e in self.entities.items()))
        target = ident or str(uuid4())
        payload = dict(id=target, title=title, amount_minor=amount, starts_on=starts,
                       direction="expense" if direction == "Расход" else "income",
                       category=category, recurrence_unit={v:k for k,v in x.REPEAT.items()}[repeat],
                       recurrence_every=every, note=note,
                       timezone=self.entities[ident]["data"]["timezone"] if ident else "Europe/Moscow")
        self.run("planner.obligation." + ("update" if ident else "create"), payload, *([ident] if ident else []))
        self.entities[target] = dict(kind="obligation", data=payload, entity_revision=1)

    def operation(self, row):
        v, ident = row["values"], row["id"]
        day, kind, account, signed, category, title, note = v[:7]
        cat = self.find("budget_category", category) if category else None
        if ident and all(v[i] == row["now"][i] for i in (0, 1, 2, 3, 5, 6)):
            self.assign(ident, cat)
            return
        if ident:
            x.require(ident not in self.parts, "Сначала проверьте распределение в журнале")
            self.run("transaction.reverse", dict(transaction_id=ident, reason="Исправление Excel"), ident)
        new = str(uuid4())
        data = dict(id=new, occurred_on=day, account_id=self.find("account", account),
                    signed_minor=signed, kind="expense" if signed < 0 else "income",
                    note=" · ".join(filter(None, [title, note])) or None)
        self.run("transaction.record", data)
        self.entities[new] = dict(kind="transaction", data=data, entity_revision=1)
        if cat:
            self.assign(new, cat)

    def apply_rows(self, selected, current):
        groups = {}
        for row in selected:
            sheet, ident, v = row["sheet"], row["id"], row["values"]
            if sheet == x.PLAN:
                self.plan(v, ident)
            elif sheet == x.LIMIT:
                self.run("budget.amend", dict(rule_id=ident, replacement_id=ident,
                         effective_from_month=v[2][:7], limit_minor=v[0]), ident)
            elif sheet == x.OPS:
                self.operation(row)
            elif sheet == x.PART:
                matches = [k for k, r in current[x.OPS].items() if r["v"][8] == v[2] and r["write"]]
                x.require(len(matches) == 1)
                key = matches[0]
                group = groups.setdefault(key, list(self.parts[key]))
                part = dict(category=self.find("budget_category", v[0]), amount=v[1])
                if ident:
                    group[int(ident.split(":")[1])] = part
                else:
                    group.append(part)
        for key, parts in groups.items():
            self.assign(key, None, parts)

    def book(self, params, decoded):
        if not decoded:
            start, end = params["from"], params["to"]
            x.require(x.date.fromisoformat(start) <= x.date.fromisoformat(end))
            meta = {"format":"FH/2", "space":str(self.p), "export":str(uuid4()), "revision":self.rev,
                    "utc":datetime.now(timezone.utc).isoformat(), "from":start, "to":end}
            rows = x.project(self.entities, self.parts, start, end, self.today)
            self.put("book:"+meta["export"], dict(meta=meta, rows=rows))
            return meta, rows
        meta, records = decoded
        if meta is None:
            return dict(legacy=True)
        token = meta["export"]
        source = self.get("book:"+token, True)
        x.require(source and source["meta"] == meta, "Другая область или истёк срок выгрузки")
        current = x.project(self.entities, self.parts, meta["from"], meta["to"], self.today)
        used = self.get("used:"+token) or {}
        changes = x.compare(source["rows"], current, records, used)
        preview = x.digest([self.scope.user_id, meta, self.rev, changes])
        if "preview" not in params:
            return dict(preview=preview, revision=self.rev, changes=changes)
        x.require(preview == params["preview"], "Бюджет изменился, повторите проверку")
        indices = params["selected"]
        x.require(indices and len(set(indices)) == len(indices)
                  and all(type(i) is int and 0 <= i < len(changes) for i in indices))
        selected = [changes[i] for i in indices]
        x.require(all(row["status"] in ("new","edit","duplicate","conflict") for row in selected))
        self.apply_rows(selected, current)
        used.update({r["key"]:True for r in selected if "key" in r})
        self.put("used:"+token, used)
        return dict(applied=len(selected), revision=self.rev)


def execute(engine, scope, args, decoded):
    revision, entities = snapshot(engine, scope)
    with finance_transaction(engine, verified_user_id=scope.user_id, profile_id=scope.profile_id) as session:
        if _profile_lock(session, scope.profile_id) != revision:
            raise HTTPException(409)
        if not session.scalar(text("""SELECT 1 FROM finance_profiles WHERE id=:p
            AND (profile_type='personal' OR finance.family_write_allowed())"""), {"p":scope.profile_id}):
            raise HTTPException(403)
        batch = Batch(session, scope, revision, entities)
        action = args["action"]
        if action == "export" or action == "preview":
            x.require((action == "preview") == bool(decoded) and "preview" not in args)
            return batch.book(args, decoded)
        receipt = "retry:"+x.digest([scope.user_id, args, decoded])
        prior = batch.get(receipt)
        if prior:
            return prior
        if args["revision"] != revision:
            raise HTTPException(409)
        if action == "apply" and decoded and args.get("preview"):
            result = batch.book(args, decoded)
        elif action == "categories":
            keys = args["ids"]
            x.require(1 <= len(keys) <= 5000 and len(set(keys)) == len(keys))
            if args.get("parts"):
                x.require(len(keys) == 1)
            else:
                x.require(args.get("category"))
            for key in keys:
                batch.assign(key, args.get("category"), args.get("parts"))
            result = dict(applied=len(keys), revision=batch.rev)
        elif action == "dismiss":
            batch.put("dismiss:"+str(uuid.UUID(args["series"])), {"hidden": True})
            result = dict(applied=1, revision=batch.rev)
        elif action == "regular":
            batch.plan(args["values"])
            result = dict(applied=1, revision=batch.rev)
        else:
            raise HTTPException(422)
        batch.put(receipt, result)
        return result


def handle(engine, scope, body):
    try:
        args = json.loads(body)
        raw = args.pop("file", None)
        decoded = None
        if raw:
            import base64
            try:
                decoded = x.decode(base64.b64decode(raw, validate=True))
            except Exception:
                raise HTTPException(422, "Проверьте структуру XLSX, даты и формулы") from None
        result = execute(engine, scope, args, decoded)
        if isinstance(result, tuple):
            return Response(x.encode(*result), headers=HEADERS,
                            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        return JSONResponse(result, headers=HEADERS)
    except FinanceCommandError as error:
        raise HTTPException(error.status, error.message) from None
    except (ValueError, KeyError, TypeError, IndexError, AttributeError, BadZipFile):
        raise HTTPException(422, "Проверьте значения, принадлежность записей и срок книги") from None
    except SQLAlchemyError:
        raise HTTPException(409, "Изменения не сохранены. Обновите бюджет.") from None
