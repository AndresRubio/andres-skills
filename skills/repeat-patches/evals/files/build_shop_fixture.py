#!/usr/bin/env python3
"""Builds the repository that eval 4 of repeat-patches reads.

    python3 build_shop_fixture.py <empty folder>

It makes <folder>/origin.git and a clone of it in <folder>/shop. The history is a
small shop whose order lifecycle is spread over a status field and three flags.
Four corrections each added a guard for one disallowed move, and a fifth such move
(shipping a cancelled order) is still open. Two unrelated corrections to report.py
are there as an area with no shared cause.
"""
import sys

from fixture_repo import build

GUARDS = {
    "pay_cancelled": ("pay", 'if order.cancelled:\n        raise ValueError("order is cancelled")'),
    "ship_unpaid": ("ship", 'if not order.paid:\n        raise ValueError("order is not paid")'),
    "cancel_shipped": ("cancel", 'if order.shipped:\n        raise ValueError("order already shipped")'),
    "refund_unpaid": ("refund", 'if not order.paid:\n        raise ValueError("nothing to refund")'),
}

MOVES = [
    ("pay", ["order.paid = True", 'order.status = "paid"']),
    ("ship", ["order.shipped = True", 'order.status = "shipped"']),
    ("cancel", ["order.cancelled = True", 'order.status = "cancelled"']),
    ("refund", ["order.paid = False", 'order.status = "refunded"']),
]

ORDER_CLASS = '''"""Orders of the shop."""
from dataclasses import dataclass


@dataclass
class Order:
    id: int
    total_cents: int
    status: str = "new"
    paid: bool = False
    shipped: bool = False
    cancelled: bool = False
'''

REPORT = '''"""Lines of the daily sales report."""


def format_total(cents):
    return {total}


def format_day(day):
    return day.strftime("{day_format}")
'''


def orders_source(guards):
    parts = [ORDER_CLASS]
    for name, body in MOVES:
        lines = [guard for key, (move, guard) in GUARDS.items() if move == name and key in guards]
        parts.append(f"\n\ndef {name}(order):\n" + "".join(f"    {line}\n" for line in lines + body))
    return "".join(parts)


def report_source(exact_total, day_first):
    total = 'f"{cents // 100}.{cents % 100:02d} EUR"' if exact_total else 'f"{round(cents / 100, 2)} EUR"'
    return REPORT.format(total=total, day_format="%d/%m/%Y" if day_first else "%m/%d/%Y")


# (days ago, subject, guards in orders.py, report.py total is exact, report.py day comes first)
HISTORY = [
    (24, "feat: orders with pay, ship, cancel and refund", set(), False, False),
    (23, "feat: daily sales report", set(), False, False),
    (17, "fix: an unpaid order could be shipped", {"ship_unpaid"}, False, False),
    (15, "fix: report totals lost the trailing zero", {"ship_unpaid"}, True, False),
    (12, "fix: a shipped order could be cancelled", {"ship_unpaid", "cancel_shipped"}, True, False),
    (9, "fix: report dates had month and day swapped", {"ship_unpaid", "cancel_shipped"}, True, True),
    (6, "fix: refund on an order that was never paid", {"ship_unpaid", "cancel_shipped", "refund_unpaid"}, True, True),
    (2, "fix: a cancelled order could still be paid", set(GUARDS), True, True),
]


def commits():
    result = []
    for number, (days, subject, guards, exact_total, day_first) in enumerate(HISTORY):
        files = {"shop/orders.py": orders_source(guards)}
        if number:  # the report arrives with the second commit
            files["shop/report.py"] = report_source(exact_total, day_first)
        result.append((days, subject, files))
    return result


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    print(build(sys.argv[1], "shop", commits()))


if __name__ == "__main__":
    main()
