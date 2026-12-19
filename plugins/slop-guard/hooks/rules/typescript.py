"""Rules for TypeScript and JavaScript. Patterns with no parser, read from the file with
its strings emptied, so a quoted `as any` is no finding."""
import re

from . import Hit, Rule

TYPESCRIPT = ("typescript",)
BOTH = ("typescript", "javascript")

# T1. A type thrown away.
NO_TYPE = re.compile(
    r"\bas\s+any\b|:\s*any\b(?!\s*[(.])|<any>|\bas\s+unknown\s+as\b"
    r"|\bRecord<\s*string\s*,\s*any\s*>|\bany\[\]")

# T2. `catch {}` and `catch (e) {}` with nothing between the braces. T3 is the promise form,
# `.catch(() => {})`, which is weak: dropping a rejection is a common way to say "best effort".
# Both are matched with comments blanked, so a commented-out catch is no finding, and a body
# that holds a comment says why the error is dropped and is not empty.
EMPTY_CATCH = re.compile(r"(?<![.])\bcatch\s*(?:\([^(){}]*\))?\s*\{\s*\}")
EMPTY_REJECTION = re.compile(r"[.]catch\(\s*(?:async\s*)?(?:\([^(){}]*\)|[\w$]+)\s*=>\s*\{\s*\}\s*\)")


def _no_type(source):
    if source.is_test:
        return
    for number, line in enumerate(source.code_lines, 1):
        if NO_TYPE.search(line):
            yield Hit(number)


def _empty_body(pattern):
    def check(source):
        for match in pattern.finditer(source.code):
            if source.bare[match.start():match.end()] == match.group():
                yield Hit(source.line_of(match.start()), source.line_of(match.end()))
    return check


RULES = [
    Rule("T1", False, TYPESCRIPT,
         "a type is thrown away with `any` or a double cast. Name the type, or parse the value "
         "where it enters the program.", _no_type),
    Rule("T2", True, BOTH,
         "an empty catch block drops the error. Handle it, or say in a comment inside the block "
         "why it is safe to drop.", _empty_body(EMPTY_CATCH)),
    Rule("T3", False, BOTH,
         "a promise's rejection is dropped. Handle it, or say in a comment inside the handler "
         "why it is safe to drop.", _empty_body(EMPTY_REJECTION)),
]
