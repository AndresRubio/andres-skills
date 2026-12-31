"""Keeps the fixture repositories of evals 4 and 5 honest.

Every commit of each history has to import and survive a call to each of its functions,
the bugs the evals count on have to be open in the last one, and `evals.json` has to
list every file a builder needs. If one of these fails, the results in README.md no
longer describe the fixtures."""
import importlib
import inspect
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path

HERE = Path(__file__).parent
FILES = HERE / "files"
sys.path.insert(0, str(FILES))
import build_billing_fixture as billing_fixture  # noqa: E402
import build_shop_fixture as shop_fixture  # noqa: E402

TODAY = date(2026, 12, 1)

# Each snapshot rewrites the same paths within a second. A cached .pyc is matched by the
# source's size and its time in whole seconds, so it could stand in for a later commit.
sys.dont_write_bytecode = True


class Gateway:
    def __init__(self):
        self.charges = []

    def charge(self, customer_id, cents):
        self.charges.append((customer_id, cents))


def load(folder, package):
    """Imports every module of the package from the folder, and nothing from an earlier snapshot."""
    for name in [name for name in sys.modules if name.split(".")[0] == package]:
        del sys.modules[name]
    importlib.invalidate_caches()
    sys.path.insert(0, str(folder))
    try:
        return {path.stem: importlib.import_module(f"{package}.{path.stem}")
                for path in sorted(Path(folder, package).glob("*.py")) if path.stem != "__init__"}
    finally:
        sys.path.remove(str(folder))


def snapshots(commits, package):
    """Yields (subject, modules) with the package as it is after each commit."""
    with tempfile.TemporaryDirectory() as folder:
        for _, subject, files in commits:
            for path, text in files.items():
                target = Path(folder, path)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(text)
            yield subject, load(folder, package)


def billing_values(modules):
    subs = {1: modules["subscriptions"].Subscription(1, 7, "basic", TODAY, "active"),
            2: modules["subscriptions"].Subscription(2, 8, "pro", TODAY)}
    settings = {}
    if "settings" in modules:
        modules["settings"].pause(settings, 8, TODAY + timedelta(days=5))
    invoice = modules["invoices"].new_invoice("A1", [("seat", 1000), ("setup", 500)])
    return {"sub": subs[1], "subs": subs, "trials": [modules["trials"].Trial(2, TODAY)], "settings": settings,
            "customer_id": 7, "until": TODAY + timedelta(days=5), "today": TODAY, "gateway": Gateway(),
            "invoice": invoice, "invoices": [invoice], "number": "A2", "lines": [("seat", 1000)],
            "description": "setup", "cents": 200}


def shop_values(modules):
    return {"order": modules["orders"].Order(1, 1500), "cents": 1500, "day": TODAY}


def call_every_function(modules, values):
    """Calls each function a module defines once, with fresh arguments picked by parameter name."""
    for module in modules.values():
        for _, function in inspect.getmembers(module, inspect.isfunction):
            if function.__module__ != module.__name__:
                continue
            arguments = values(modules)
            try:
                function(*[arguments[parameter] for parameter in inspect.signature(function).parameters])
            except ValueError:
                pass  # a guard that refuses the move


class EveryCommitRuns(unittest.TestCase):
    def check(self, commits, package, values):
        for subject, modules in snapshots(commits, package):
            with self.subTest(commit=subject):
                call_every_function(modules, values)

    def test_billing(self):
        self.check(billing_fixture.commits(), "billing", billing_values)

    def test_shop(self):
        self.check(shop_fixture.commits(), "shop", shop_values)

    def test_billing_marks_name_a_commit(self):
        names = {name for _, name, _ in billing_fixture.HISTORY}
        for path, (template, since) in billing_fixture.FILES.items():
            used = {name for _, name in billing_fixture.MARK.findall(template)} | {since}
            self.assertFalse(used - names, path)


class OpenBugs(unittest.TestCase):
    """What the evals expect a run to find still wrong at the last commit."""

    def test_billing(self):
        *_, (_, modules) = snapshots(billing_fixture.commits(), "billing")

        values = billing_values(modules)
        modules["invoices"].remove_line(values["invoice"], "setup")
        self.assertEqual(values["invoice"].total_cents, 1500, "remove_line leaves the stored total")

        values = billing_values(modules)
        converted = modules["trials"].convert_due(values["trials"], values["subs"], TODAY)
        self.assertEqual(converted, [2], "a trial converts during a pause")

        values = billing_values(modules)
        values["subs"][1].period_end = TODAY + timedelta(days=3)
        modules["settings"].pause(values["settings"], 7, TODAY + timedelta(days=5))
        self.assertIn((7, "renewal"), modules["emails"].renewal_reminders(values["subs"], TODAY),
                      "a paused customer gets the renewal reminder")
        modules["subscriptions"].request_cancel(values["subs"][1])
        self.assertIn((7, "renewal"), modules["emails"].renewal_reminders(values["subs"], TODAY),
                      "a leaving customer gets the renewal reminder")

    def test_shop(self):
        *_, (_, modules) = snapshots(shop_fixture.commits(), "shop")
        orders = modules["orders"]
        order = orders.Order(1, 1500)
        orders.pay(order)
        orders.cancel(order)
        orders.ship(order)
        self.assertTrue(order.cancelled and order.shipped, "a paid then cancelled order still ships")

    def test_the_last_snapshot_is_the_last_commit(self):
        # The fix that swapped day and month kept report.py the same size.
        *_, (_, modules) = snapshots(shop_fixture.commits(), "shop")
        self.assertEqual(modules["report"].format_day(TODAY), "01/12/2026")


class Builders(unittest.TestCase):
    def test_each_builds_a_repository_with_its_whole_history(self):
        for script, clone, history in (("build_billing_fixture.py", "billing-app", billing_fixture.HISTORY),
                                       ("build_shop_fixture.py", "shop", shop_fixture.HISTORY)):
            with self.subTest(script=script), tempfile.TemporaryDirectory() as folder:
                run = subprocess.run([sys.executable, str(FILES / script), folder], capture_output=True, text=True)
                self.assertEqual(run.returncode, 0, run.stderr)
                self.assertEqual(Path(run.stdout.strip()), Path(folder).resolve() / clone)
                # Without git's own variables, which would point it at another repository inside a hook.
                env = {name: value for name, value in os.environ.items() if not name.startswith("GIT_")}
                count = subprocess.run(["git", "-C", run.stdout.strip(), "rev-list", "--count", "origin/main"],
                                       capture_output=True, text=True, env=env)
                self.assertEqual(count.stdout.strip(), str(len(history)), count.stderr)

    def test_evals_list_what_their_builders_import(self):
        for case in json.loads((HERE / "evals.json").read_text())["evals"]:
            for listed in case["files"]:
                imports = re.findall(r"^(?:from|import) (\w+)", (HERE / listed).read_text(), re.M)
                needed = {f"files/{name}.py" for name in imports if (FILES / f"{name}.py").exists()}
                self.assertFalse(needed - set(case["files"]), f"eval {case['id']}")


if __name__ == "__main__":
    unittest.main()
