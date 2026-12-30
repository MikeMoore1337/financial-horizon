"""FH/2 workbook codec. Monetary cells are integers in memory and rubles on disk."""
from datetime import date, datetime
from decimal import Decimal
from io import BytesIO
from time import monotonic
from zipfile import ZipFile
from collections import Counter
import hashlib
import json
import re

from defusedxml.ElementTree import iterparse
from openpyxl import Workbook, load_workbook
from openpyxl.styles import PatternFill, Font
from openpyxl.utils import get_column_letter

OPS, PLAN, LIMIT, PART = "Операции", "План", "Бюджеты", "Распределение"
FIELDS = {
    OPS: "Дата|Тип|Счёт|Изменение, ₽|Категория|Основание|Комментарий|Получатель перевода|Покупка",
    PLAN: "Название|Сумма, ₽|Дата начала|Направление|Категория|Повтор|Интервал|Примечание",
    LIMIT: "Лимит, ₽|Категория|С месяца|Повтор",
    PART: "Категория|Доля, ₽|Покупка",
    "Счета и остатки": "Счёт|Начальный остаток, ₽|Остаток на счёте, ₽|Зарезервировано, ₽|Доступно сейчас, ₽|Срез на",
    "Категории": "Название",
    "Кредиты": "Название|Исходный долг, ₽|Платёж, ₽|Ставка, %|Дата остатка|День платежа|Примечание",
    "Резервы": "Название|Цель, ₽|Выделено, ₽|Срез на",
    "Цели": "Название|Цель, ₽|Накоплено, ₽|Срез на",
}
EDIT = {OPS: 7, PLAN: 8, LIMIT: 1, PART: 2}
KINDS = dict(expense="Расход", income="Доход", transfer="Перевод", payment="Оплата",
             reversal="Компенсация", opening="Начальный остаток", adjustment="Корректировка")
REPEAT = dict(none="Разово", week="Еженедельно", month="Ежемесячно", year="Ежегодно")
DATES = {"Дата", "Дата начала", "С месяца", "Срез на", "Дата остатка"}


def require(ok, message="Проверьте структуру книги"):
    if not ok:
        raise ValueError(message)


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def number(value):
    s = str(value).strip().replace("\xa0", " ").replace("\u202f", " ")
    require(re.fullmatch(r"[+-]?(?:\d{1,15}|\d{1,3}(?: \d{3}){1,4})(?:[.,]\d{1,2})?", s),
            "Введите число с точностью до копейки")
    n = int(Decimal(s.replace(" ", "").replace(",", ".")) * 100)
    require(abs(n) <= 999999999999999, "Слишком большая сумма")
    return n


def normal(field, v):
    if v is None or v == "":
        return ""
    if field in DATES:
        if isinstance(v, datetime):
            require(v.time() == datetime.min.time(), "Укажите только дату")
            v = v.date()
        if isinstance(v, date):
            return v.isoformat()
        return (datetime.strptime(str(v), "%d.%m.%Y").date() if "." in str(v)
                else date.fromisoformat(str(v))).isoformat()
    if "₽" in field or "%" in field:
        return number(v)
    if field in ("Интервал", "День платежа"):
        require(str(v).isdigit() and 1 <= int(v) <= 120)
        return int(v)
    require(len(str(v)) <= 2000)
    return str(v)


def project(entities, parts, start, end, today):
    rows = {k: {} for k in FIELDS}
    data = {k: e["data"] for k, e in entities.items()}
    names = {k: v.get("name", "") for k, v in data.items()}
    assigned = {v["transaction_id"]: v.get("category_id") for v in data.values()
                if "transaction_id" in v and "category_id" in v}
    reversed_ids = {v.get("reversed_transaction_id") for v in data.values()}
    linked = {v["expense_transaction_id"] for v in data.values()
              if v.get("expense_transaction_id") and not v.get("voided_at")}
    for key, e in entities.items():
        d, kind = data[key], e["kind"]
        if d.get("deleted_at"):
            continue

        def add(sheet, values, editable=False, ident=key):
            rows[sheet][ident] = dict(v=["" if v is None else v for v in values],
                                      rev=e["entity_revision"], write=editable)

        if kind == "account":
            add("Счета и остатки", [d["name"], d["opening_minor"], d["balance_minor"],
                                  d["reserved_minor"], d["available_minor"], today])
        elif kind == "budget_category" and not d.get("archived"):
            add("Категории", [d["name"]])
        elif kind == "transaction" and start <= d["occurred_on"] <= end:
            postings = sorted(d["postings"], key=lambda x: x["signed_minor"])
            p = postings[0]
            category = names.get(assigned.get(key), "")
            tag = ""
            if key in parts:
                tag = d["occurred_on"] + " · " + key[:12]
                for i, part in enumerate(parts[key]):
                    add(PART, [names[part["category"]], part["amount"], tag],
                        key not in reversed_ids, key + ":" + str(i))
                    rows[PART][key + ":" + str(i)]["group"] = digest(parts[key])
                category = ""
            add(OPS, [d["occurred_on"], KINDS.get(d["kind"], d["kind"]), names[p["account_id"]],
                      p["signed_minor"], category, "", d.get("note"),
                      names[postings[1]["account_id"]] if len(postings) == 2 else "", tag],
                d["kind"] in ("income", "expense") and key not in reversed_ids
                and key not in linked and not d.get("payment_link") and len(postings) == 1)
        elif kind == "obligation" and d["starts_on"] <= end and (
                d["recurrence_unit"] != "none" or d["starts_on"] >= start):
            add(PLAN, [d["title"], d["amount_minor"], d["starts_on"], KINDS[d["direction"]],
                       d.get("category"), REPEAT[d["recurrence_unit"]], d["recurrence_every"],
                       d.get("note")], d["starts_on"] >= today and not d.get("archived_at"))
        elif kind == "budget_rule" and d["from_month"] <= end[:7]:
            add(LIMIT, [d["limit_minor"], names.get(d.get("category_id"), "Общий"),
                        d["from_month"] + "-01", "Разово" if d["recurrence"] == "once" else "Ежемесячно"],
                d["from_month"] >= today[:7] and not d.get("archived_from_month"))
        elif kind == "loan":
            add("Кредиты", [d["title"], d["opening_minor"], d["payment_minor"], d["apr_basis_points"],
                            d["as_of_date"], d["due_day"], d.get("note")])
        elif kind in ("reserve", "goal"):
            if kind == "goal":
                attributes = dict(d["event_log"][0])
                for event in d["event_log"][1:]:
                    attributes.update(event.get("changes", {}))
                d = dict(d, title=attributes["title"], target_minor=attributes["targetCents"])
            add("Резервы" if kind == "reserve" else "Цели",
                [d.get("title", d.get("name")), d.get("target_minor"),
                 d.get("allocated_minor", d.get("saved_minor")), today])
    return rows


def encode(meta, rows):
    book = Workbook()
    intro = book.active
    intro.title = "Как заполнить"
    intro.column_dimensions["A"].width = 110
    for line in ["Financial Horizon · Редактируемый бюджет", "Голубые поля можно менять. Серые - для сверки.",
                 "Новые операции и планы добавляйте под таблицей. Расходы со знаком минус, доходы с плюсом.",
                 "Укажите дату, тип, счёт, сумму и основание. Сортируйте только целые строки.",
                 "Удаление строк не удаляет данные. Загрузите книгу обратно и проверьте выбор."]:
        intro.append([line])
    for name, entries in rows.items():
        ws = book.create_sheet(name)
        heads = FIELDS[name].split("|") + ["_id", "_rev"]
        ws.append(heads)
        ws.freeze_panes = "A2"
        for j, field in enumerate(heads, 1):
            dim = ws.column_dimensions[get_column_letter(j)]
            dim.width = max(24, len(field)+4)
            dim.hidden = field.startswith("_")
            ws.cell(1, j).fill = PatternFill("solid", fgColor="1958AC")
            ws.cell(1, j).font = Font(color="FFFFFF", bold=True)
        for row_index, (key, entry) in enumerate(entries.items(), 2):
            ws.append([*entry["v"], key, entry["rev"]])
            for i in range(len(heads)):
                cell = ws.cell(row_index, i+1)
                h = heads[i]
                if isinstance(cell.value, str):
                    cell.data_type = "s"
                if cell.value != "" and h in DATES:
                    cell.value = date.fromisoformat(cell.value)
                    cell.number_format = "dd.mm.yyyy"
                if cell.value != "" and ("₽" in h or "%" in h):
                    require(abs(cell.value) <= 999999999999999)
                    cell.value /= 100
                    cell.number_format = "#,##0.00"
                edit = entry["write"] and i < EDIT[name] and not (name == OPS and i == 1)
                cell.fill = PatternFill("solid", fgColor="EAF4FF" if edit else "EFF2F6")
        ws.auto_filter.ref = ws.dimensions
    service = book.create_sheet("_FH")
    service.append(list(meta))
    service.append(list(meta.values()))
    service.sheet_state = "hidden"
    out = BytesIO()
    book.save(out)
    return out.getvalue()


def decode(raw):
    require(len(raw) <= 10*1024**2)
    deadline = monotonic()+15
    with ZipFile(BytesIO(raw)) as z:
        require(len(z.infolist()) <= 500 and len(set(z.namelist())) == len(z.namelist()))
        require(sum(x.file_size for x in z.infolist()) <= 64*1024**2)
        cells = 0
        for path in z.namelist():
            require(not path.lower().endswith(".bin") and "externallinks" not in path.lower())
            if not path.endswith((".xml", ".rels")):
                continue
            with z.open(path) as stream:
                for _, el in iterparse(stream, forbid_dtd=True):
                    require(monotonic() < deadline and el.get("TargetMode") != "External")
                    if el.tag.endswith(("}c", "}si", "}xf")):
                        cells += 1
                        require(cells <= 350000)
                    if el.tag.endswith("}c"):
                        require(re.fullmatch(r"(?:[A-Z]|A[A-Z]|B[A-L])[1-9][0-9]{0,4}",el.get("r","")))
                    if el.tag.endswith("}row"):
                        require(0 < int(el.get("r", "0")) <= 50001)
                    el.clear()
    book = load_workbook(BytesIO(raw), read_only=True, keep_links=False)
    require(len(book.sheetnames) <= 20)
    if "_FH" not in book:
        require(not any("_id" in next(s.values, ()) for s in book))
        return None, []
    require(set(book.sheetnames) <= set(FIELDS) | {"_FH", "Как заполнить"})
    service = list(book["_FH"].iter_rows(max_row=2, max_col=7, values_only=True))
    meta = dict(zip(*service))
    require(meta.get("format") == "FH/2", "Версия книги не поддерживается")
    result = []
    expanded = 0
    for ws in book:
        if ws.title not in FIELDS:
            continue
        ws.reset_dimensions()
        stream = ws.iter_rows()
        heads = [c.value for c in next(stream)]
        fields = FIELDS[ws.title].split("|")
        require(sorted(heads) == sorted(fields + ["_id", "_rev"]))
        for line, row in enumerate(stream, 2):
            require(len(row) <= len(heads) and len(result) < 50000 and monotonic() < deadline)
            if all(c.value is None for c in row):
                continue
            expanded += sum(len(c.value) for c in row if isinstance(c.value,str))
            require(expanded <= 6000000)
            record = dict(zip(heads, row))
            require(all(record[k].data_type not in ("f","e") for k in ("_id","_rev") if k in record))
            key = record["_id"].value if "_id" in record else None
            rev = record["_rev"].value if "_rev" in record else None
            require((not key and rev is None) or (type(key) is str and type(rev) is int))
            values, error = [], ""
            for field in fields:
                try:
                    if field in record and record[field].data_type in ("f","e"):
                        error = "Формула или ошибка в поле «" + field + "»"
                        values.append("")
                    else:
                        values.append(normal(field, record[field].value if field in record else None))
                except (ValueError, ArithmeticError):
                    error = "Проверьте поле «" + field + "»"
                    values.append("")
            result.append((ws.title, line, key, rev, values, error))
    require(monotonic() < deadline)
    return meta, result


def compare(base, current, records, receipts):
    seen, counts, output = set(), Counter(), []
    signatures = {(s, tuple(item["v"][:4])) for s in (OPS, PLAN) for item in current[s].values()}
    for sheet, line, ident, rev, values, error in records:
        prior = base[sheet].get(ident)
        live = current[sheet].get(ident)
        if ident:
            require(prior and prior["rev"] == rev and (sheet, ident) not in seen,
                    "Повтор или подмена идентификатора")
            seen.add((sheet, ident))
        item = dict(sheet=sheet, line=line, id=ident, before=prior["v"] if prior else [],
                    now=live["v"] if live else [], values=values, status="same")
        output.append(item)
        if error:
            item.update(status="error", reason=error)
            continue
        if prior and (values == prior["v"] or live and values == live["v"]):
            continue
        if not prior:
            token = digest([sheet, values])
            counts[token] += 1
            item["key"] = token + ":" + str(counts[token])
            if receipts.get(item["key"]):
                item["matched"]=True
                continue
            if sheet not in (OPS, PLAN, PART) or (sheet == OPS and any(values[7:])):
                item.update(status="error", reason="Нельзя создавать строки этого типа")
                continue
            sig = (sheet, tuple(values[:4]))
            item["status"] = "duplicate" if sig in signatures or receipts else "new"
            signatures.add(sig)
        elif not live or not live["write"] or not prior["write"] or (
            values[EDIT[sheet]:] != prior["v"][EDIT[sheet]:]) or (
                sheet == OPS and values[1] != prior["v"][1]):
            item.update(status="error", reason="Запись недоступна или поле защищено")
            continue
        else:
            item["status"] = "edit" if prior == live else "conflict"
        if sheet == OPS:
            if (not all(values[:4]) or values[1] not in ("Доход", "Расход")
                    or (values[3] < 0) != (values[1] == "Расход") or (not ident and not values[5])
                    or values[4] and (values[8] or values[1] == "Доход")):
                item.update(status="error", reason="Проверьте тип, знак, счёт, основание и категорию")
        elif sheet == PLAN:
            if not all(values[:7]) or values[1] <= 0 or values[5] not in REPEAT.values() or values[3] not in ("Доход", "Расход"):
                item.update(status="error", reason="Проверьте сумму, направление и период плана")
        elif sheet in (PART, LIMIT) and (not all(values) or values[int(sheet == PART)] <= 0):
            item.update(status="error", reason="Заполните категорию и положительную сумму")
    return output


def _read_worker(raw, output):
    import sys
    if sys.platform.startswith("linux"):
        import resource
        cap = 256 * 1024**2
        resource.setrlimit(resource.RLIMIT_AS, (cap, cap))
    try:
        result = decode(raw)
        output.send_bytes(json.dumps(result,ensure_ascii=False).encode())
    except Exception:
        output.send_bytes(b"null")
    finally:
        output.close()


def isolated_decode(raw):
    """Run the entire parser outside the API worker with a hard wall-clock limit."""
    from multiprocessing import get_context
    ctx = get_context("spawn")
    reader, writer = ctx.Pipe(duplex=False)
    worker = ctx.Process(target=_read_worker, args=(raw, writer), daemon=True)
    worker.start()
    writer.close()
    try:
        require(reader.poll(15))
        result = json.loads(reader.recv_bytes(24*1024**2))
        require(result is not None)
        return result
    finally:
        reader.close()
        if worker.is_alive():
            worker.kill()
        worker.join()
