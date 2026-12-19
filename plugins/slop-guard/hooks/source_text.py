"""What a source file is to the rules: its language, whether it is checked at all, and its
text split into code, strings and comments.

The split is a scanner per language family, with no parser. It knows line comments, block
comments and string literals, which is enough to keep a `#` inside a string from reading as
a comment and a quoted word from reading as code. A one-line string ends at the end of its
line whatever the scanner thinks, so one misread quote (a regex literal, an apostrophe in
JSX text) costs one line and never the rest of the file.
"""
import os
import re
from collections import namedtuple

# line: the markers that start a comment running to the end of the line.
# block: (start, end) pairs of comments that can span lines.
# quotes: one-line string delimiters. long: string delimiters that can span lines.
# word_hash: `#` starts a comment only at the start of a word, as in shell (`$#` is code).
Syntax = namedtuple("Syntax", "line block quotes long word_hash", defaults=(False,))

C_STYLE = Syntax(("//",), (("/*", "*/"),), ('"', "'"), ())
SYNTAX = {
    "python": Syntax(("#",), (), ('"', "'"), ('"""', "'''")),
    "typescript": Syntax(("//",), (("/*", "*/"),), ('"', "'"), ("`",)),
    "javascript": Syntax(("//",), (("/*", "*/"),), ('"', "'"), ("`",)),
    "shell": Syntax(("#",), (), ('"', "'"), (), True),
    "go": Syntax(("//",), (("/*", "*/"),), ('"', "'"), ("`",)),
    # A lifetime (`'a`) would read as an open string, so single quotes are left as code.
    "rust": Syntax(("//",), (("/*", "*/"),), ('"',), ()),
    "java": C_STYLE,
    "kotlin": C_STYLE,
    "swift": C_STYLE,
    "c": C_STYLE,
    "csharp": C_STYLE,
    "ruby": Syntax(("#",), (), ('"', "'"), ()),
    "php": Syntax(("//", "#"), (("/*", "*/"),), ('"', "'"), ()),
    "sql": Syntax(("--",), (("/*", "*/"),), ("'", '"'), ()),
}

EXTENSIONS = {
    ".py": "python", ".pyi": "python",
    ".ts": "typescript", ".tsx": "typescript", ".mts": "typescript", ".cts": "typescript",
    ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
    ".sh": "shell", ".bash": "shell", ".zsh": "shell",
    ".go": "go", ".rs": "rust", ".java": "java", ".kt": "kotlin", ".kts": "kotlin",
    ".swift": "swift", ".c": "c", ".h": "c", ".cc": "c", ".cpp": "c", ".hpp": "c",
    ".cs": "csharp", ".rb": "ruby", ".php": "php", ".sql": "sql",
}

SKIPPED_FOLDERS = {
    "node_modules", ".venv", "venv", "vendor", "dist", "build", ".next", "__pycache__",
    ".superpowers", "__snapshots__", "fixtures", "testdata",
}
SKIPPED_NAMES = re.compile(r"\.min\.(?:js|mjs|cjs)$|\.d\.[mc]?ts$|_pb2(?:_grpc)?\.py$")
GENERATED = re.compile(r"@generated|DO NOT EDIT")
TEST_FILE = re.compile(r"(?:^|/)(?:tests?|__tests__)/|(?:^|/)test_[^/]*$|_test\.[^/]*$|\.(?:test|spec)\.[^/]*$")


def language_of(path):
    """The language of a file the rules read, by extension. None for any other file."""
    return EXTENSIONS.get(os.path.splitext(path)[1].lower())


def is_skipped(path):
    """Whether a path is left alone whatever its language: installed or built code,
    snapshots and fixtures, agent scratch files, and this mod's own folder, whose tests
    quote the patterns. The hook runs from the install cache, so its own location says
    nothing about where the repo copy being edited lives."""
    full = os.path.abspath(os.path.expanduser(path))
    parts = full.split(os.sep)
    if SKIPPED_FOLDERS.intersection(parts[:-1]):
        return True
    if f"{os.sep}plugins{os.sep}slop-guard{os.sep}" in full:
        return True
    if full.startswith(("/private/tmp/claude-", "/tmp/claude-")):
        return True
    return bool(SKIPPED_NAMES.search(parts[-1]))


def is_code_file(path):
    return language_of(path) is not None and not is_skipped(path)


def is_generated(text):
    """A file whose first five lines say a tool wrote it."""
    return bool(GENERATED.search("\n".join(text.split("\n", 5)[:5])))


def is_test_file(path):
    return bool(TEST_FILE.search(path.replace(os.sep, "/")))


def _string_end(text, start, quote, one_line):
    """(the offset just past a string that opens before `start`, whether it was closed).
    An open string stops at the newline when it is a one-line kind, else at the end."""
    j, n = start, len(text)
    while j < n:
        if text[j] == "\\":
            j += 2
        elif text.startswith(quote, j):
            return j + len(quote), True
        elif one_line and text[j] == "\n":
            return j, False
        else:
            j += 1
    return n, False


def _span(text, at, marker, syntax):
    """(kind, first offset of that kind, offset past it, where to scan on) for the comment
    or string that `marker` opens at `at`. None when the marker is code after all."""
    n, inside = len(text), at + len(marker)
    closer = dict(syntax.block).get(marker)
    if closer:
        end = text.find(closer, inside)
        end = n if end == -1 else end + len(closer)
        return "m", at, end, end
    if marker in syntax.line:
        if syntax.word_hash and at > 0 and not text[at - 1].isspace():
            return None
        end = text.find("\n", at)
        end = n if end == -1 else end
        return "m", at, end, end
    end, closed = _string_end(text, inside, marker, one_line=marker not in syntax.long)
    return "s", inside, end - len(marker) if closed else end, end


def classify(text, syntax):
    """One letter per character of `text`: c for code, s for the inside of a string, m for
    a comment (its markers included). Newlines are always c, so every view keeps its lines."""
    kinds = ["c"] * len(text)
    markers = [b[0] for b in syntax.block] + list(syntax.line) + list(syntax.long) + list(syntax.quotes)
    starts = re.compile("|".join(re.escape(m) for m in sorted(markers, key=len, reverse=True)))
    at = 0
    while (found := starts.search(text, at)):
        span = _span(text, found.start(), found.group(), syntax)
        if span is None:
            at = found.end()
            continue
        kind, first, last, at = span
        for k in range(first, last):
            if text[k] != "\n":
                kinds[k] = kind
    return kinds


class Source:
    """One file as the rules read it. `added` is the set of line numbers the change adds,
    or None when the whole file counts. `before` is the text the file had before the change
    (None when it is new or unknown), for rules that compare the two."""

    def __init__(self, path, text, added=None, before=None):
        self.path = path
        self.text = text
        self.added = added
        self.before = before
        self.language = language_of(path)
        self.is_test = is_test_file(path)
        self.lines = text.split("\n")
        kinds = classify(text, SYNTAX[self.language]) if self.language in SYNTAX else ["c"] * len(text)
        # code: strings emptied and comments gone. bare: strings emptied, comments kept.
        self.code = _view(text, kinds, "c")
        self.bare = _view(text, kinds, "cm")
        self.code_lines = self.code.split("\n")
        self.comments = [c.strip() for c in _view(text, kinds, "m").split("\n")]

    def line_of(self, offset):
        """The 1-based line number of a character offset."""
        return self.text.count("\n", 0, offset) + 1


def _view(text, kinds, kept):
    return "".join(c if k in kept or c == "\n" else " " for c, k in zip(text, kinds))


COMMENT_LEAD = re.compile(r"^(?://+|#+|--+|/\*+|\*+/?|<!--)\s?")


def comment_words(comment):
    """A comment's text with its markers taken off both ends."""
    text = COMMENT_LEAD.sub("", comment.strip())
    return re.sub(r"\s*(?:\*+/|-->)$", "", text).strip()
