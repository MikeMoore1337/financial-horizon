"""Mirror version 1 monthly interest, anchored due day and payment limit."""

import re
from calendar import monthrange
from decimal import ROUND_CEILING, Decimal

from .ledger_service import _date
from .quick import check


def month(day):
    return day.year * 12 + day.month


def limit(b, ident, due):
    d = b.entities[ident]["data"]
    start = month(_date(d["as_of_date"]))
    check(d["calculation_version"] == 1 and month(due) >= start)
    check(due.day == min(d["due_day"], monthrange(due.year, due.month)[1]))
    first = re.findall(
        r"^Первый взнос из Excel: (\d{4}-\d{2}-\d{2})\r?\nСрок из Excel: ",
        d.get("note") or "",
        re.MULTILINE,
    )
    if len(first) == 1:
        check(month(due) >= month(_date(first[0])))
    principal, scheduled = d["opening_minor"], d["payment_minor"]
    last, interest, paid = start - 1, 0, 0
    posted = {
        e["data"]["payment_link"]["loan_payment_id"]: e["data"]["posted_at"]
        for e in b.entities.values()
        if e["kind"] == "transaction"
        and e["data"].get("payment_link")
        and e["data"]["payment_link"].get("loan_payment_id")
    }
    history = [
        (e["data"]["paid_on"], posted.get(i, ""), i, e["data"])
        for i, e in b.entities.items()
        if e["kind"] == "loan_payment" and e["data"]["loan_id"] == ident and not e["data"]["voided_at"]
    ]
    for day, _, _, fact in sorted(history):
        current = month(_date(day))
        if current < start:
            continue
        if current > month(due):
            return 0  # Later facts close this slot for new payments, never for release.
        interest += (current - last) * ((principal * d["apr_basis_points"] + 60000) // 120000)
        last = current
        amount = fact["amount_minor"]
        check(amount <= principal + interest)
        principal -= max(0, amount - interest)
        interest = max(0, interest - amount)
        if current == month(due):
            paid += amount
        elif fact["strategy"] == "amount" and principal:
            n = max(1, d["term_months"] - (current - start + 1))
            rate = Decimal(d["apr_basis_points"]) / 120000
            value = principal * rate / (1 - (1 + rate) ** (-n)) if rate else Decimal(principal) / n
            scheduled = int(value.to_integral_value(rounding=ROUND_CEILING))
    accrued = min(1, month(due) - last) * ((principal * d["apr_basis_points"] + 60000) // 120000)
    return min(max(0, scheduled - paid), principal + interest + accrued)
