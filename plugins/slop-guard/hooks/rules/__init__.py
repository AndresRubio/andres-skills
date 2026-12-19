"""The rule list and the one function that runs it.

A rule is a record: an id, whether it is strong (a strong rule refuses a commit, a weak one
only advises), the languages it reads (None for every language), the sentence the model
reads, and a `check(source)` function that yields a Hit for each place the rule is broken.
Rules read the whole file. `check_source` keeps the hits that touch a line the change adds,
so a rule never needs to know what changed unless it compares with the file as it was.

To add a language, write a module with its rules and add its list to RULES below.
"""
from collections import namedtuple

Rule = namedtuple("Rule", "id strong languages message check")
# line: where the finding is reported. end: the last line of the code it covers, so a hit on
# a whole function counts when the change adds any line of it. detail: text put in front of
# the rule's message, such as a function's name.
Hit = namedtuple("Hit", "line end detail", defaults=(None, ""))
Finding = namedtuple("Finding", "path line rule detail")


def all_rules():
    from . import comments, python_ast, typescript
    return comments.RULES + python_ast.RULES + typescript.RULES


def check_source(source, strong_only=False):
    """The findings for one file, in line order, cut down to the lines the change adds."""
    findings = []
    for rule in all_rules():
        if strong_only and not rule.strong:
            continue
        if rule.languages is not None and source.language not in rule.languages:
            continue
        for hit in rule.check(source):
            end = hit.end if hit.end is not None else hit.line
            if source.added is None or not source.added.isdisjoint(range(hit.line, end + 1)):
                findings.append(Finding(source.path, hit.line, rule, hit.detail))
    return sorted(findings, key=lambda f: (f.line, f.rule.id))


def describe(finding):
    """One finding as the line the model reads."""
    rule = finding.rule
    tag = f"{rule.id} strong" if rule.strong else rule.id
    detail = f"{finding.detail}: " if finding.detail else ""
    return f"- {finding.path}:{finding.line} [{tag}] {detail}{rule.message}"
