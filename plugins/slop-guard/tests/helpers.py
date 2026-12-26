"""Shared by the tests: the hooks folder on sys.path, and one way to ask a rule for its lines."""
import os
import sys

HOOKS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "hooks")
sys.path.insert(0, HOOKS)

from rules import check_source  # noqa: E402 (the path line above has to run first)
from source_text import Source  # noqa: E402 (same)


def lines(rule_id, path, text, added=None, before=None):
    """The line numbers where one rule reports, for a file with this name and text."""
    found = check_source(Source(path, text, added, before))
    return [f.line for f in found if f.rule.id == rule_id]
