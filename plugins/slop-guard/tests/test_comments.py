"""Tests for the comment rules, G1 to G7: what each flags and the near misses it leaves alone."""
import unittest

from helpers import lines


def py(comment):
    return f"x = 1\n# {comment}\ny = 2\n"


class PlaceholderTest(unittest.TestCase):
    def test_flags(self):
        for comment in ("... existing code ...", "... rest of the file", "...", "rest of the code remains unchanged",
                        "The rest of the function stays the same.", "existing imports here", "existing code...",
                        "other methods unchanged", "implementation goes here", "Add your code here",
                        "previous handlers omitted", "omitted for brevity", "rest of code", "(existing code)",
                        "[existing code]", "... keep existing code", "... (omitted)", "Keep the rest unchanged",
                        "existing code"):
            self.assertEqual([2], lines("G1", "a.py", py(comment)), comment)

    def test_flags_in_typescript_and_a_unicode_ellipsis(self):
        self.assertEqual([1], lines("G1", "a.ts", "// … existing code …\nconst a = 1;\n"))
        self.assertEqual([2], lines("G1", "a.tsx", "<div>\n  {/* ... rest of the component ... */}\n</div>\n"))

    def test_leaves_prose_alone(self):
        for comment in ("...and the same printed row, ridden as a mount.",
                        "...but every OTHER scroll stays unique",
                        "Other content stays ignored, and must not be read again until its stat changes.",
                        "Where the number sits in the file: stays the same when the file is renamed",
                        "Parse the rest of the file as YAML", "Keeps working with existing code paths",
                        "The remaining retries are spent here, then the job fails loudly",
                        "Existing keys are left unchanged.", "Previous versions are migrated here.",
                        "The payload is truncated for brevity before logging.",
                        "The rest of the row is unchanged.", "Other tests rely on this order"):
            self.assertEqual([], lines("G1", "a.py", py(comment)), comment)

    def test_a_spread_in_a_doc_comment_is_no_placeholder(self):
        text = "/**\n * ...rest props are forwarded to the root element.\n *   ...existing,\n */\nconst a = 1;\n"
        self.assertEqual([], lines("G1", "a.ts", text))

    def test_ellipsis_literal_is_code(self):
        self.assertEqual([], lines("G1", "a.py", "def f():\n    ...\n"))

    def test_placeholder_inside_a_string_is_text(self):
        self.assertEqual([], lines("G1", "a.py", 'HELP = "# ... existing code ..."\n'))


class ChatTest(unittest.TestCase):
    def test_flags(self):
        for comment in ("Here's the updated function", "I've added error handling", "as you requested",
                        "Per your feedback, this now retries", "You're absolutely right, fixed",
                        "Let me know if you want more", "Here" + chr(0x2019) + "s the updated function",
                        "I" + chr(0x2019) + "ve updated the handler", "I added a null check as requested",
                        "Hope this helps!"):
            self.assertEqual([2], lines("G2", "a.py", py(comment)), comment)

    def test_leaves_alone(self):
        for comment in ("Here is the cache the worker reads", "Retry as requested by the Retry-After header",
                        "The right child is visited first", "Here is the new state after the reducer runs.",
                        "I/O added to the queue is flushed last",
                        "p.120: WS6, BS0, I4, A4. 200 pts (I fixed, OLD-77)."):
            self.assertEqual([], lines("G2", "a.py", py(comment)), comment)


class SuppressionTest(unittest.TestCase):
    def test_python_flags(self):
        for tail in ("# noqa", "# type: ignore", "# pragma: no cover", "#noqa"):
            self.assertEqual([1], lines("G3", "a.py", f"import x  {tail}\n"), tail)

    def test_python_with_a_rule_or_a_reason_passes(self):
        for tail in ("# noqa: E402", "# noqa: E402 (the path line has to run first)", "# type: ignore[arg-type]",
                     "# pragma: no cover - defensivo", "# pragma: no cover: closed set",
                     "# type: ignore  # the stub package lacks this overload"):
            self.assertEqual([], lines("G3", "a.py", f"import x  {tail}\n"), tail)

    def test_typescript_flags(self):
        for comment in ("// @ts-ignore", "// @ts-nocheck", "// @ts-expect-error", "// eslint-disable-next-line",
                        "// eslint-disable-next-line no-console", "/* eslint-disable */",
                        "// oxlint-disable-next-line no-console"):
            self.assertEqual([1], lines("G3", "a.ts", f"{comment}\nconst a = 1;\n"), comment)

    def test_typescript_with_a_reason_passes(self):
        for comment in ("// @ts-expect-error the library's types lag one version",
                        "// @ts-expect-error: upstream bug 4211",
                        "// eslint-disable-next-line no-console -- this file is the CLI",
                        "// eslint-disable-next-line no-console, no-alert -- shown to the operator"):
            self.assertEqual([], lines("G3", "a.ts", f"{comment}\nconst a = 1;\n"), comment)

    def test_a_sentence_that_names_a_directive_is_prose(self):
        self.assertEqual([], lines("G3", "a.ts", "// We use @ts-expect-error instead of @ts-ignore here.\n"))
        self.assertEqual([], lines("G3", "a.py", "x = 1  # a bare # noqa is refused by the hook\n"))

    def test_a_suppression_in_a_string_is_text(self):
        self.assertEqual([], lines("G3", "a.py", 'RULE = "# noqa"\n'))
        self.assertEqual([], lines("G3", "a.ts", 'const rule = "// @ts-ignore";\n'))


class EditNoteTest(unittest.TestCase):
    def test_flags(self):
        for comment in ("Added validation for the input", "Changed to use the new client", "Removed the old cache",
                        "Fixed: off by one", "Updated to match the schema", "New: retries", "retry budget (new)"):
            self.assertEqual([2], lines("G4", "a.py", py(comment)), comment)

    def test_leaves_alone(self):
        for comment in ("Fixed-width buffer for the header", "Added by the migration, never by hand: see 0012",
                        "Removed entries stay in the tombstone list", "Changed rows are written back in one batch"):
            self.assertEqual([], lines("G4", "a.py", py(comment)), comment)


class NarrationTest(unittest.TestCase):
    def test_flags(self):
        for comment in ("Step 1: open the file", "First, we read the header", "Now we close it", "Let's parse it",
                        "Finally, we return"):
            self.assertEqual([2], lines("G5", "a.py", py(comment)), comment)

    def test_leaves_alone(self):
        for comment in ("step 6), whatever started it: a review verdict or red CI", "First row is the header",
                        "Now is read from the clock the test passes in"):
            self.assertEqual([], lines("G5", "a.py", py(comment)), comment)


class BannerTest(unittest.TestCase):
    def test_flags_a_new_banner(self):
        self.assertEqual([1], lines("G6", "a.py", "# ======== Helpers ========\nx = 1\n"))
        self.assertEqual([1], lines("G6", "a.ts", "// ----- data loads\nconst a = 1;\n"))
        self.assertEqual([1], lines("G6", "a.py", "# ---------------------\nx = 1\n", added={1}))

    def test_short_rules_and_block_edges_pass(self):
        self.assertEqual([], lines("G6", "a.py", "# --- short\nx = 1\n"))
        self.assertEqual([], lines("G6", "a.c", "/**********\n * Licence\n **********/\nint x;\n"))

    def test_a_file_with_its_own_banners_keeps_them(self):
        text = "# ----- one -----\nx = 1\n# ----- two -----\ny = 2\n"
        self.assertEqual([], lines("G6", "a.py", text, added={3, 4}))
        self.assertEqual([1, 3], lines("G6", "a.py", text))


class EmojiTest(unittest.TestCase):
    def test_flags_comment_and_log_line(self):
        rocket, check = chr(0x1F680), chr(0x2705)
        self.assertEqual([1], lines("G7", "a.py", f"# ship it {rocket}\n"))
        self.assertEqual([1], lines("G7", "a.py", f'print("done {check}")\n'))
        self.assertEqual([1], lines("G7", "a.ts", f'console.log("done {check}");\n'))

    def test_leaves_ui_text_and_plain_marks_alone(self):
        rocket, cross, arrow = chr(0x1F680), chr(0x2715), chr(0x2192)
        self.assertEqual([], lines("G7", "a.tsx", f'const label = "Launch {rocket}";\n'))
        self.assertEqual([], lines("G7", "a.tsx", f"// Escape closes the dialog, like the {cross} button\n"))
        self.assertEqual([], lines("G7", "a.py", f"# a {arrow} b\n"))


if __name__ == "__main__":
    unittest.main()
