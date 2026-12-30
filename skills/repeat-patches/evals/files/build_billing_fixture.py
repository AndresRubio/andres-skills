#!/usr/bin/env python3
"""Builds the repository that eval 5 of repeat-patches reads.

    python3 build_billing_fixture.py <empty folder>

It makes <folder>/origin.git and a clone of it in <folder>/billing-app. The history
is a subscription service where what state a subscription is in has to be worked out
from three fields in two modules: `status` and `cancel_at_period_end` in
subscriptions.py, and `paused_until` in settings.py. Six corrections, spread over
charging.py, emails.py, trials.py and subscriptions.py, each taught one function about
one of those fields. Others are still open: a trial converts during a pause, and a
renewal reminder goes to a customer who is paused or leaving.

Two corrections to invoices.py share a second cause, a stored total that each change
to an invoice has to keep in step with its lines, and remove_line still doesn't. Two
corrections to export.py share none.

In the templates below, a line that ends in `#@name` is in the file once the commit
named `name` has landed, and one that ends in `#@!name` is there until then. A line
that ends in both, `#@first #@!second`, is there from the first until the second.
"""
import re
import sys

from fixture_repo import build

MARKS = re.compile(r"\s*((?:#@!?\w+\s*)+)$")
MARK = re.compile(r"#@(!?)(\w+)")

SUBSCRIPTIONS = '''"""Subscriptions and what a customer can do with one."""
from dataclasses import dataclass
from datetime import date


@dataclass
class Subscription:
    id: int
    customer_id: int
    plan: str
    period_end: date
    status: str = "trial"
    cancel_at_period_end: bool = False  #@leave


def activate(sub):
    sub.status = "active"


def cancel(sub):
    sub.status = "cancelled"
#@leave
#@leave
def request_cancel(sub):  #@leave
    sub.cancel_at_period_end = True  #@leave
#@leave
#@leave
def reactivate(sub):  #@leave
    sub.status = "active"  #@leave
    sub.cancel_at_period_end = False  #@fix_comeback
'''

SETTINGS = '''"""Settings a customer changes from the account page."""
from dataclasses import dataclass
from datetime import date
from typing import Optional


@dataclass
class AccountSettings:
    customer_id: int
    paused_until: Optional[date] = None


def pause(settings, customer_id, until):
    settings.setdefault(customer_id, AccountSettings(customer_id)).paused_until = until


def on_pause(settings, customer_id, today):
    found = settings.get(customer_id)
    return bool(found and found.paused_until and today < found.paused_until)
'''

TRIALS = '''"""Free trials."""
from dataclasses import dataclass
from datetime import date

from billing.subscriptions import activate


@dataclass
class Trial:
    subscription_id: int
    ends_on: date


def convert_due(trials, subs, today):
    converted = []
    for trial in trials:
        sub = subs[trial.subscription_id]
        if sub.status != "trial" or trial.ends_on > today:
            continue
        if sub.cancel_at_period_end:  #@fix_trial_left
            sub.status = "cancelled"  #@fix_trial_left
            continue  #@fix_trial_left
        activate(sub)
        converted.append(sub.id)
    return converted
'''

CHARGING = '''"""The charge run."""
from datetime import timedelta

from billing.plans import PRICE_CENTS
from billing.settings import on_pause  #@fix_charge_pause


def charge_due(subs, today, gateway):  #@!fix_charge_pause
def charge_due(subs, settings, today, gateway):  #@fix_charge_pause
    charged = []
    for sub in subs.values():
        if sub.status != "active" or sub.period_end > today:
            continue
        if on_pause(settings, sub.customer_id, today):  #@fix_charge_pause
            continue  #@fix_charge_pause
        if sub.cancel_at_period_end:  #@fix_charge_left
            sub.status = "cancelled"  #@fix_charge_left
            continue  #@fix_charge_left
        gateway.charge(sub.customer_id, PRICE_CENTS[sub.plan])
        sub.period_end = today + timedelta(days=30)
        charged.append(sub.id)
    return charged
'''

EMAILS = '''"""Emails the nightly run queues."""
from datetime import timedelta

from billing.settings import on_pause  #@fix_notice_pause


def renewal_reminders(subs, today):
    queued = []
    for sub in subs.values():
        if sub.status == "cancelled":  #@fix_reminder_closed
            continue  #@fix_reminder_closed
        if sub.period_end - today == timedelta(days=3):
            queued.append((sub.customer_id, "renewal"))
    return queued


def trial_ending_notices(trials, subs, today):  #@!fix_notice_pause
def trial_ending_notices(trials, subs, settings, today):  #@fix_notice_pause
    queued = []
    for trial in trials:
        sub = subs[trial.subscription_id]
        if sub.status != "trial":
            continue
        if on_pause(settings, sub.customer_id, today):  #@fix_notice_pause
            continue  #@fix_notice_pause
        if trial.ends_on - today == timedelta(days=2):
            queued.append((sub.customer_id, "trial_ending"))
    return queued
'''

JOBS = '''"""What runs every night, in this order."""
from billing.charging import charge_due
from billing.emails import renewal_reminders, trial_ending_notices
from billing.trials import convert_due


def close_ended(subs, today):  #@leave
    for sub in subs.values():  #@leave
        if sub.cancel_at_period_end and sub.period_end <= today:  #@leave
            sub.status = "cancelled"  #@leave
#@leave
#@leave
def nightly(subs, trials, today, gateway):  #@!fix_charge_pause
def nightly(subs, trials, settings, today, gateway):  #@fix_charge_pause
    convert_due(trials, subs, today)
    charged = charge_due(subs, today, gateway)  #@!fix_charge_pause
    charged = charge_due(subs, settings, today, gateway)  #@fix_charge_pause
    close_ended(subs, today)  #@leave
    emails = renewal_reminders(subs, today)
    emails += trial_ending_notices(trials, subs, today)  #@!fix_notice_pause
    emails += trial_ending_notices(trials, subs, settings, today)  #@fix_notice_pause
    return charged, emails
'''

INVOICES = '''"""Invoices."""
from dataclasses import dataclass, field


@dataclass
class Invoice:
    number: str
    lines: list = field(default_factory=list)
    total_cents: int = 0
    discount_cents: int = 0  #@discounts


def new_invoice(number, lines):
    return Invoice(number, list(lines), sum(cents for _, cents in lines))


def add_line(invoice, description, cents):
    invoice.lines.append((description, cents))
    invoice.total_cents += cents  #@fix_total_line


def remove_line(invoice, description):
    invoice.lines = [line for line in invoice.lines if line[0] != description]
#@discounts
#@discounts
def apply_discount(invoice, cents):  #@discounts
    invoice.total_cents -= cents  #@discounts #@!fix_discount_twice
    invoice.total_cents += invoice.discount_cents - cents  #@fix_discount_twice
    invoice.discount_cents = cents  #@discounts
'''

EXPORT = '''"""CSV export of invoices for the accountant."""
import csv
import io


def export(invoices):
    out = io.StringIO()
    rows = csv.writer(out)  #@!fix_export_separator
    rows = csv.writer(out, delimiter=";")  #@fix_export_separator
    rows.writerow(["number", "total"])
    for invoice in invoices:
        rows.writerow([invoice.number, f"{invoice.total_cents / 100:.2f}"])
    return out.getvalue()  #@!fix_export_accents
    return "\\ufeff" + out.getvalue()  #@fix_export_accents
'''

PLANS = '''"""Plans and their monthly price."""
PRICE_CENTS = {"basic": 900, "pro": 2900}
'''

README = '''# billing-app

Subscriptions, trials, the nightly charge run and invoices for a small service.
`billing/jobs.py` is what the scheduler calls every night.
#@docs
The accountant's export is `billing/export.py`. It opens in a spreadsheet as it is.  #@docs
'''

# path: (template, the commit that adds the file)
FILES = {
    "README.md": (README, "base"),
    "billing/__init__.py": ("", "base"),
    "billing/plans.py": (PLANS, "base"),
    "billing/subscriptions.py": (SUBSCRIPTIONS, "base"),
    "billing/trials.py": (TRIALS, "base"),
    "billing/charging.py": (CHARGING, "base"),
    "billing/emails.py": (EMAILS, "base"),
    "billing/jobs.py": (JOBS, "base"),
    "billing/invoices.py": (INVOICES, "base"),
    "billing/export.py": (EXPORT, "export"),
    "billing/settings.py": (SETTINGS, "pause"),
}

# (days ago, name used in the templates, subject)
HISTORY = [
    (29, "base", "feat: subscriptions, trials, the nightly run and invoices"),
    (27, "export", "feat: csv export of invoices for the accountant"),
    (25, "pause", "feat: holiday pause from the account page"),
    (24, "leave", "feat: leave at the end of the paid period, and come back"),
    (22, "discounts", "feat: discounts on an invoice"),
    (20, "fix_charge_pause", "fix: customer charged while on holiday pause"),
    (18, "fix_export_separator", "fix: export opened as one column in the accountant's spreadsheet"),
    (17, "fix_total_line", "fix: invoice total ignored a line added later"),
    (15, "fix_trial_left", "fix: trial became a paid plan after the user asked to leave"),
    (13, "fix_reminder_closed", "fix: renewal reminder sent to a closed account"),
    (11, "fix_charge_left", "fix: card charged again after the customer asked to leave"),
    (9, "fix_export_accents", "fix: accented names broken in the export"),
    (8, "fix_discount_twice", "fix: changing a discount took it off the total twice"),
    (6, "fix_comeback", "fix: account closed a month after the customer came back"),
    (4, "fix_notice_pause", "fix: trial ending notice sent during a holiday pause"),
    (2, "docs", "docs: where the export lives"),
]


def render(template, landed):
    lines = []
    for line in template.split("\n"):
        marks = MARKS.search(line)
        if marks:
            if any((name in landed) == bool(until) for until, name in MARK.findall(marks.group(1))):
                continue
            line = line[: marks.start()]
        lines.append(line)
    return "\n".join(lines)


def commits():
    landed, before, result = set(), {}, []
    for days, name, subject in HISTORY:
        landed.add(name)
        now = {path: render(template, landed) for path, (template, since) in FILES.items() if since in landed}
        result.append((days, subject, {path: text for path, text in now.items() if before.get(path) != text}))
        before = now
    return result


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    print(build(sys.argv[1], "billing-app", commits()))


if __name__ == "__main__":
    main()
