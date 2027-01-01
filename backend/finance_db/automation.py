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
        self.now = datetime.now(timezone.utc)
        self.today = self.now.date().isoformat()

    def get(self, key, fresh=False):
        return self.s.scalar(text("""
            SELECT payload FROM automation_records WHERE profile_id=:p AND record_key=:k
            AND (NOT :fresh OR created_at > now()-interval '90 days')
        """), dict(p=self.p, k=key, fresh=fresh))

    def put(self, key, data):
        self.s.execute(text("""
            INSERT INTO automation_records(profile_id,record_key,payload) VALUES(:p,:k,CAST(:v AS jsonb))
            ON CONFLICT(profile_id,record_key) DO UPDATE SET payload=EXCLUDED.payload,version=automation_records.version+1
        """), dict(p=self.p, k=key, v=json.dumps(data, ensure_ascii=False)))

    def find(self, kind, name):
        if not hasattr(self,"names"):
            self.names = {}
            for key, e in self.entities.items():
                data = e["data"]
                if e["kind"] in ("account","budget_category") and not data.get("archived_at") and not data.get("archived"):
                    self.names.setdefault((e["kind"],data["name"]),[]).append(key)
        keys = self.names.get((kind,name),[])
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
        if action == "goal.append":
            cmd["client_mutation_id"] = payload["event"]["id"]
        self.rev += 1
        return _apply(self.s, self.scope, cmd, versions, self.rev)

    def assign(self, ident, category, parts=None):
        data = self.entities[ident]["data"]
        x.require(data["kind"] == "expense")
        if parts:
            from .expense_links import require_unlinked
            require_unlinked(self, ident)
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
        return target

    def replace(self, ident, data):
        old = self.entities[ident]["data"]
        x.require(old["kind"] == data["kind"] and old["kind"] in ("income","expense"))
        account = old["postings"][0]["account_id"]
        versions = {ident:self.entities[ident]["entity_revision"]}
        for key in {account,data["account_id"]}:
            versions[key] = self.s.scalar(text(
                "SELECT entity_revision FROM accounts WHERE profile_id=:p AND id=:id"),
                dict(p=self.p,id=key))
        self.rev += 1
        _apply(self.s, self.scope, dict(action="transaction.correct",payload=dict(
            transaction_id=ident,account_id=account,amount_minor=abs(data["signed_minor"]))),
            versions,self.rev,replacement=data)

    def operation(self, row):
        v, ident = row["values"], row["id"]
        day, kind, account, signed, category, title, note = v[:7]
        cat = self.find("budget_category", category) if category else None
        if ident and all(v[i] == row["now"][i] for i in (0, 1, 2, 3, 5, 6)):
            self.assign(ident, cat)
            return
        if ident:
            x.require(ident not in self.parts, "Сначала проверьте распределение в журнале")
        new = str(uuid4())
        data = dict(id=new, occurred_on=day, account_id=self.find("account", account),
                    signed_minor=signed, kind="expense" if signed < 0 else "income",
                    note=" · ".join(filter(None, [title, note])) or None)
        if ident:
            self.replace(ident,data)
        else:
            self.run("transaction.record", data)
        self.entities[new] = dict(kind="transaction", data=data, entity_revision=1)
        if cat:
            self.assign(new, cat)
        return new

    def validate(self, changes, meta, current):
        from collections import Counter, defaultdict
        names = Counter((e["kind"],e["data"].get("name")) for e in self.entities.values()
                        if not e["data"].get("archived") and not e["data"].get("archived_at"))
        groups = defaultdict(list)
        members = defaultdict(dict)
        for i, entry in current[x.PART].items():
            members[entry["v"][2]][i] = entry["v"]
        purchases = {e["v"][8]:-e["v"][3] for e in current[x.OPS].values() if e["write"] and e["v"][8]}
        for index,row in enumerate(changes):
            if row["sheet"] == x.PART and row["status"] == "error":
                group = (row["before"] or row["values"])[2]
                row["group"] = group
                groups[group].append((index,row))
                continue
            if row["status"] in ("same","error"):
                continue
            v = row["values"]
            if row["sheet"] == x.PART:
                row["group"] = v[2]
                groups[v[2]].append((index,row))
                continue
            if row["sheet"] == x.OPS:
                if not meta["from"] <= v[0] <= meta["to"]:
                    row.update(status="error", reason="Дата вне периода выгрузки")
                elif names["account",v[2]] != 1:
                    row.update(status="error", reason="Счёт отсутствует или неоднозначен")
                elif v[4] and names["budget_category",v[4]] != 1:
                    row.update(status="error", reason="Категория отсутствует или неоднозначна")
                elif len(v[5])+len(v[6])+(3 if v[5] and v[6] else 0)>500:
                    row.update(status="error", reason="Сократите основание и комментарий до 500 символов")
                elif v[8]:
                    row.update(status="error", reason="Исправьте разделённую покупку вместе с долями в журнале")
            if row["sheet"] == x.PLAN and (v[2] < self.today or v[2] > meta["to"] or len(v[0])>160 or len(v[4])>100):
                row.update(status="error", reason="Проверьте название, категорию и будущую дату начала")
        for group, edits in groups.items():
            if any(row["status"] == "error" for _, row in edits):
                for _, row in edits:
                    row.update(status="error", reason=row.get("reason","Исправьте все доли этой покупки"))
                continue
            items = members[group].copy()
            for i, row in edits:
                items[row["id"] or i] = row["values"]
            unique = {a[0] for a in items.values()}
            invalid = (len(unique)!=len(items) or len(items)>64 or
                       any(names["budget_category",k]!=1 for k in unique) or
                       sum(a[1] for a in items.values())!=purchases.get(group))
            priority = ["new","edit","duplicate","conflict"]
            status = max((r["status"] for _,r in edits), key=priority.index)
            for _, row in edits:
                if invalid:
                    row.update(status="error", reason="Проверьте категории и сумму всех долей покупки")
                else:
                    row["status"]=status

    def apply_rows(self, selected, current):
        groups = {}
        targets = []
        for row in selected:
            targets.append(None)
            sheet, ident, v = row["sheet"], row["id"], row["values"]
            if sheet == x.PLAN:
                self.plan(v, ident)
            elif sheet == x.LIMIT:
                self.run("budget.amend", dict(rule_id=ident, replacement_id=ident,
                         effective_from_month=v[2][:7], limit_minor=v[0]), ident)
            elif sheet == x.OPS:
                targets[-1] = self.operation(row)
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
        return targets

    def book(self, params, decoded):
        if not decoded:
            start, end = params["from"], params["to"]
            x.require(x.date.fromisoformat(start) <= x.date.fromisoformat(end))
            meta = {"format":"FH/2", "space":str(self.p), "export":str(uuid4()), "revision":self.rev,
                    "utc":datetime.now(timezone.utc).isoformat(), "from":start, "to":end}
            rows = x.project(self.entities, self.parts, start, end, self.today)
            self.s.execute(text("""
                UPDATE automation_records SET payload='{}'::jsonb
                WHERE profile_id=:p AND record_key LIKE 'book:%' AND payload <> '{}'::jsonb
                AND created_at <= now()-interval '90 days'
            """), {"p":self.p})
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
        self.validate(changes, meta, current)
        preview = x.digest([self.scope.user_id, meta, self.rev, changes])
        if "preview" not in params:
            self.put("check:"+preview,
                     dict(preview=preview,until=datetime.now(timezone.utc).timestamp()+900))
            return dict(preview=preview, revision=self.rev, changes=changes,
                        accounts=[r["v"][:5] for k,r in current["Счета и остатки"].items() if not self.entities[k]["data"].get("archived_at")])
        x.require(preview == params["preview"], "Бюджет изменился, повторите проверку")
        check = self.get("check:"+preview)
        if not check or check["preview"]!=preview or check["until"]<=datetime.now(timezone.utc).timestamp():
            raise HTTPException(409, "Повторите сверку книги")
        indices = params["selected"]
        x.require(indices and len(set(indices)) == len(indices)
                  and all(type(i) is int and 0 <= i < len(changes) for i in indices))
        selected = [changes[i] for i in indices]
        x.require(all(row["status"] in ("new","edit","duplicate") for row in selected))
        groups = {r["group"] for r in selected if "group" in r}
        chosen = set(indices)
        x.require(all(i in chosen for i,r in enumerate(changes) if r.get("group") in groups))
        from .import_history import record
        expected = {}
        for row in selected:
            if row["sheet"] == x.OPS:
                if row["id"] and all(row["values"][i]==row["now"][i] for i in (0,1,2,3,5,6)):
                    continue
                for values, direction in ((row["now"],-1),(row["values"],1)):
                    if values:
                        account = self.find("account",values[2])
                        expected.setdefault(account,self.entities[account]["data"]["balance_minor"])
                        expected[account] += direction * values[3]
                        reserve = self.entities[account]["data"]["reserved_minor"]
                        if reserve and expected[account] < reserve:
                            raise HTTPException(409,"Средства уже зарезервированы")
        targets = self.apply_rows(selected, current)
        if expected:
            balances = self.s.execute(text("""
                SELECT a.id, a.opening_minor+COALESCE(SUM(t.signed_minor),0)
                FROM accounts a LEFT JOIN ledger_postings t ON t.profile_id=a.profile_id AND t.account_id=a.id
                WHERE a.profile_id=:p AND a.id=ANY(CAST(:ids AS uuid[]))
                GROUP BY a.id,a.opening_minor
            """),dict(p=self.p,ids=list(expected)))
            x.require({str(k):int(v) for k,v in balances} == expected)
        upload = record(self,selected,changes,meta,targets,params.get("name",""))
        used.update({r["key"]:True for r in selected if "key" in r})
        self.put("used:"+token, used)
        return dict(applied=len(selected), revision=self.rev, upload=upload)


def execute(engine, scope, args, decoded, *, goals=False):
    # A concurrent write can land between the paged snapshot and the profile lock.
    # Retry only this read, with a new complete snapshot and no repeated mutations.
    for attempt in range(3):
        try:
            return _execute(engine, scope, args, decoded, goals=goals)
        except (HTTPException, FinanceCommandError) as exc:
            if (args.get("action") != "distributionOptions" or attempt == 2 or
                    (getattr(exc, "status_code", getattr(exc, "status", None)) != 409 and
                     getattr(exc, "code", None) != "stale_revision")):
                raise


def _execute(engine, scope, args, decoded, *, goals=False):
    quick_write = args.get("action") in ("quickSave", "quickUndo", "expenseLink", "distribution", "paydayChange")
    try:
        revision, entities = snapshot(engine, scope)
    except FinanceCommandError as error:
        if not quick_write or error.code != "stale_revision":
            raise
        # A concurrent write invalidated the cursor. Only a receipt can be read.
        revision, entities = None, {}
    with finance_transaction(engine, verified_user_id=scope.user_id, profile_id=scope.profile_id) as session:
        from .snapshot import _locked_profile
        if args["action"] in ("familyActivity","uploadHistory","paymentOptions","distributionOptions","paydayPreview"):
            locked = _locked_profile(session,scope)["revision"]
        else:
            if args["action"]=="shareSave" and not session.scalar(text("SELECT finance.family_write_allowed()")):
                raise HTTPException(403)
            locked = _profile_lock(session,scope.profile_id)
        if locked != revision and not quick_write:
            raise HTTPException(409)
        writable = bool(session.scalar(text("""SELECT 1 FROM finance_profiles WHERE id=:p
            AND (profile_type='personal' OR finance.family_write_allowed())"""), {"p":scope.profile_id}))
        if args["action"] in ("shareSave","familyActivity"):
            from .family_shares import activity
            return activity(Batch(session,scope,revision,entities),args,writable)
        if args["action"]=="uploadHistory":
            from .import_history import history
            return history(Batch(session,scope,revision,entities),writable)
        if args["action"] == "paymentOptions":
            from .expense_links import payment_options
            return payment_options(Batch(session, scope, revision, entities), args, writable)
        if args["action"] == "distributionOptions":
            from .distribution import options
            result = options(Batch(session,scope,revision,entities),writable,goals)
            if args.get("schema") == 4:
                result["paydayVersion"] = 4
            elif any(x["data"].get("payday") for x in entities.values()):
                raise HTTPException(422, "Обновите приложение для работы с правилами выплат")
            return result
        if not writable:
            raise HTTPException(403)
        batch = Batch(session, scope, locked, entities)
        action = args["action"]
        if action == "distributionResolve":
            from .distribution import resolve
            return resolve(batch,args)
        if action == "paydayPreview":
            from .payday import preview
            batch.goals = goals
            return preview(batch,args)
        if action in ("distribution", "paydayChange"):
            if args.get("schema") != 4 and any(x["data"].get("payday") for x in entities.values()):
                raise HTTPException(422, "Обновите приложение")
            from .distribution import perform
            if decoded is not None:
                raise HTTPException(422)
            return perform(batch,args,locked==revision,goals)
        if action in ("uploadCheck","uploadUndo"):
            from .import_history import undo
            return undo(batch,args)
        if action == "quickOptions" or quick_write:
            from .quick import options, perform
            if decoded is not None:
                raise HTTPException(422)
            if quick_write:
                return perform(batch, args, goals, snapshot_current=locked == revision)
            return options(batch, args, goals)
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
                if args.get("correct"):
                    x.require(key in batch.parts and args.get("parts") and type(args["correct"]) is int and args["correct"]>0)
                    old = entities[key]["data"]
                    data = dict(id=str(uuid4()), account_id=old["postings"][0]["account_id"],
                                signed_minor=-args["correct"], occurred_on=old["occurred_on"],
                                kind="expense",note=old.get("note"))
                    batch.replace(key,data)
                    key = data["id"]
                    entities[key] = dict(data=dict(kind="expense",postings=[data]),entity_revision=1)
                batch.assign(key, args.get("category"), args.get("parts"))
            result = dict(applied=len(keys), revision=batch.rev)
        elif action == "dismiss":
            series = entities[args["series"]]
            x.require(series["kind"] == "transaction" and series["data"]["kind"] == "expense")
            batch.put("dismiss:"+str(uuid.UUID(args["series"])), {"hidden": True})
            result = dict(applied=1, revision=batch.rev)
        elif action == "regular":
            import re
            def normalize(value):
                return re.sub(r"[^а-яёa-z0-9]+", " ", value.lower()).strip()
            series = args["series"]
            source = entities[series]
            x.require(source["kind"] == "transaction" and source["data"]["kind"] == "expense")
            account = source["data"]["postings"][0]["account_id"]
            merchant = normalize(source["data"].get("note") or "")
            series_key = "accepted:" + x.digest([account,merchant])
            x.require(merchant and not batch.get(series_key), "По этой серии уже есть план")
            reversed_ids = {e["data"].get("reversed_transaction_id") for e in entities.values()}
            dates = sorted((x.date.fromisoformat(d["occurred_on"]),key) for key,e in entities.items()
                           if e["kind"] == "transaction" and key not in reversed_ids
                           and (d:=e["data"])["kind"] == "expense"
                           and d["postings"][0]["account_id"] == account
                           and normalize(d.get("note") or "") == merchant)[-3:]
            x.require(len(dates)==3 and dates[-1][1]==series, "Нужно три подтверждённых списания")
            months = [d.year*12+d.month for d,_ in dates]
            days = [d.day for d,_ in dates]
            x.require(months == list(range(months[0],months[0]+3)) and max(days)-min(days)<=3)
            x.require(args["values"][3]=="Расход" and args["values"][5:7]==["Ежемесячно",1])
            title = normalize(args["values"][0])
            x.require(title and not any(e["kind"] == "obligation" and
                      not e["data"].get("deleted_at") and e["data"]["recurrence_unit"] == "month"
                      and e["data"]["direction"] == "expense" and normalize(e["data"]["title"]) in (title,merchant)
                      for e in entities.values()), "Такой регулярный расход уже есть")
            target = batch.plan(args["values"])
            batch.put(series_key, {"obligation":target, "source":series})
            batch.put("dismiss:"+series, {"obligation":target})
            result = dict(applied=1, revision=batch.rev)
        else:
            raise HTTPException(422)
        batch.put(receipt, result)
        return result


def handle(engine, scope, body, *, goals=False, match=None, payday_read=False):
    try:
        args = json.loads(body)
        if payday_read and (args.get("action") not in ("distributionOptions", "paydayPreview")
                            or "file" in args):
            raise HTTPException(422, "Доступен только просмотр распределения")
        raw = args.pop("file", None)
        decoded = None
        if raw:
            import base64
            try:
                decoded = x.isolated_decode(base64.b64decode(raw, validate=True))
            except Exception:
                raise HTTPException(422, "Проверьте структуру XLSX, даты и формулы") from None
        if args.get("action") in ("quickSave", "quickUndo", "expenseLink", "distribution", "paydayPreview", "paydayChange", "uploadUndo", "uploadCheck", "shareSave") and (not match or match != args.get("etag")):
            raise HTTPException(412, "Проверьте версию бюджета")
        result = execute(engine, scope, args, decoded, goals=goals)
        if isinstance(result, tuple):
            return Response(x.encode(*result), headers=HEADERS,
                            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        return JSONResponse(result, headers=HEADERS)
    except FinanceCommandError as error:
        raise HTTPException(error.status, error.message) from None
    except (ValueError, KeyError, TypeError, IndexError, AttributeError, BadZipFile):
        raise HTTPException(422, "Проверьте значения, принадлежность записей и срок книги") from None
    except SQLAlchemyError:
        if args.get("action") in ("distribution", "paydayChange", "distributionResolve"):
            # Connection loss during COMMIT cannot establish a rollback.
            raise HTTPException(503, "Сверьте результат операции перед повтором") from None
        raise HTTPException(409, "Изменения не сохранены. Обновите бюджет.") from None
