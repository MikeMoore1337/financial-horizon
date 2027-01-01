"""Pure family report arithmetic. Amounts are signed integer kopecks."""

from .excel_roundtrip import require


def minor(value):
    # Reports cross the JSON / JavaScript integer boundary.
    return type(value) is int and abs(value) <= 2**53 - 1


def reconcile(totals):
    """Match by original stable ID before applying report aliases."""
    remaining = {}
    for user, row in totals.items():
        require(isinstance(user, str) and user.strip() and minor(row["paid"]) and minor(row["part"]))
        balance = row["paid"] - row["part"]
        require(minor(balance))
        remaining[user] = balance

    payers = sorted(u for u, n in remaining.items() if n < 0)
    recipients = sorted(u for u, n in remaining.items() if n > 0)
    expected = sum(remaining[u] for u in recipients)
    require(minor(expected) and expected == -sum(remaining[u] for u in payers))

    pairs = []
    index = 0
    for payer in payers:
        while remaining[payer]:
            recipient = recipients[index]
            amount = min(-remaining[payer], remaining[recipient])
            require(payer != recipient and amount > 0)
            pairs.append((payer, recipient, amount))
            remaining[payer] += amount
            remaining[recipient] -= amount
            if remaining[recipient] == 0:
                index += 1
    require(not any(remaining.values()) and sum(n for _, _, n in pairs) == expected)
    require(len({(p, r) for p, r, _ in pairs}) == len(pairs))
    return pairs
