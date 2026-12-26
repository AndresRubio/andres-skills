"""Tests for the Python rules, P1 to P8."""
import textwrap
import unittest

from helpers import lines


def code(text):
    return textwrap.dedent(text).lstrip("\n")


class OldFormattingTest(unittest.TestCase):
    def test_flags_percent_and_format_on_a_literal(self):
        text = code('''
            a = "value %s" % x
            b = "v {}".format(x)
            c = ("%s and "
                 "%s") % (x, y)
        ''')
        self.assertEqual([1, 2, 3], lines("P1", "a.py", text))

    def test_leaves_alone(self):
        text = code('''
            import logging
            logging.info("value %s", x)
            a = _("value %s") % x
            b = TEMPLATE.format(x)
            c = b"raw %s" % x
            d = 10 % 3
            e = f"value {x}"
            cursor.execute("select * from t where id = %s", (x,))
        ''')
        self.assertEqual([], lines("P1", "a.py", text))


class ErrorTupleTest(unittest.TestCase):
    def test_flags_a_function_that_returns_both_shapes(self):
        text = code('''
            def fetch(url):
                if not url:
                    return None, "no url"
                return get(url), None
        ''')
        self.assertEqual([1], lines("P2", "a.py", text))

    def test_flags_the_caller_that_unpacks_and_tests(self):
        text = code('''
            def use():
                value, err = fetch("a")
                if err:
                    return 1
                data, error = load()
                if error is not None:
                    return 2
        ''')
        self.assertEqual([2, 5], lines("P2", "a.py", text))

    def test_leaves_honest_pairs_alone(self):
        text = code('''
            def bounds(xs):
                if not xs:
                    return None, None
                return min(xs), max(xs)

            def split(name):
                return name, None

            def use():
                low, high = bounds([1])
                if high:
                    return low
                value, err = fetch("a")
                log(value)

            def outer():
                def inner():
                    return None, "x"
                return inner(), None
        ''')
        self.assertEqual([], lines("P2", "a.py", text))


class SwallowedTest(unittest.TestCase):
    def test_flags_catch_all_that_does_nothing(self):
        text = code('''
            try:
                run()
            except Exception:
                pass
            try:
                run()
            except:
                ...
            for x in xs:
                try:
                    run(x)
                except (ValueError, Exception):
                    continue
            try:
                run()
            except BaseException as exc:
                pass
        ''')
        self.assertEqual([3, 7, 12, 16], lines("P3", "a.py", text))

    def test_leaves_alone(self):
        text = code('''
            try:
                run()
            except FileNotFoundError:
                pass
            try:
                run()
            except Exception:
                log.exception("run failed")
            try:
                run()
            except Exception as exc:
                raise RunError("run") from exc
        ''')
        self.assertEqual([], lines("P3", "a.py", text))

    def test_a_comment_in_the_handler_says_why(self):
        text = code('''
            class A:
                def __del__(self):
                    try:
                        self.close()
                    except Exception:
                        # Destructors must not raise.
                        pass
        ''')
        self.assertEqual([], lines("P3", "a.py", text))
        self.assertEqual([], lines("P3", "a.py", "try:\n    run()\nexcept Exception:  # best effort\n    pass\n"))

    def test_a_change_to_the_body_counts_as_a_change_to_the_handler(self):
        text = "try:\n    run()\nexcept Exception:\n    pass\n"
        self.assertEqual([3], lines("P3", "a.py", text, added={4}))
        self.assertEqual([], lines("P3", "a.py", text, added={2}))


class FixedFallbackTest(unittest.TestCase):
    def test_flags(self):
        for value in ("None", "False", "[]", "{}", '""', ""):
            text = f"def f(x):\n    try:\n        return int(x)\n    except Exception:\n        return {value}\n"
            self.assertEqual([4], lines("P4", "a.py", text), value)

    def test_leaves_alone(self):
        text = code('''
            def f(x):
                try:
                    return int(x)
                except ValueError:
                    return None

            def g(x):
                try:
                    return int(x)
                except Exception:
                    return 0

            def h(x):
                try:
                    return int(x)
                except Exception:
                    log.warning("bad %r", x)
                    return None
        ''')
        self.assertEqual([], lines("P4", "a.py", text))


class BareReraiseTest(unittest.TestCase):
    def test_flags_a_handler_that_only_reraises(self):
        self.assertEqual([3], lines("P5", "a.py", "try:\n    run()\nexcept ValueError:\n    raise\n"))

    def test_leaves_alone(self):
        text = code('''
            try:
                run()
            except KeyboardInterrupt:
                raise
            except Exception:
                log.exception("run failed")
            try:
                run()
            except ValueError:
                cleanup()
                raise
        ''')
        self.assertEqual([], lines("P5", "a.py", text))


class GuardLadderTest(unittest.TestCase):
    def test_flags_three_guards(self):
        text = code('''
            def save(name, size, owner):
                """Docstring."""
                if not isinstance(name, str):
                    raise TypeError("name")
                if size is None:
                    raise ValueError("size")
                if not isinstance(owner, str) or owner is None:
                    raise TypeError("owner")
                return name, size, owner
        ''')
        self.assertEqual([3], lines("P6", "a.py", text))

    def test_two_guards_and_real_checks_pass(self):
        text = code('''
            def save(name, size):
                if not isinstance(name, str):
                    raise TypeError("name")
                if size is None:
                    raise ValueError("size")
                return name, size

            def check(a, b, c):
                if a < 0:
                    raise ValueError("a")
                if b < 0:
                    raise ValueError("b")
                if c < 0:
                    raise ValueError("c")
        ''')
        self.assertEqual([], lines("P6", "a.py", text))


class AnyTest(unittest.TestCase):
    def test_flags_any_in_a_union(self):
        text = code('''
            from typing import Any, Optional, Union
            import typing

            def f(a: Optional[Any], b: "str") -> Union[int, Any]:
                c: Any | None = None
                d: dict[str, typing.Optional[typing.Any]] = {}
        ''')
        self.assertEqual([4, 5, 6], lines("P7", "a.py", text))

    def test_leaves_alone(self):
        text = code('''
            from typing import Any, Optional

            def f(a: Any, b: dict[str, Any], c: Optional[int]) -> list[Any]:
                d: int | None = None
                e = a | b
        ''')
        self.assertEqual([], lines("P7", "a.py", text))


def branchy(name, branches, extra=""):
    body = "".join(f"    if x == {k}:\n        return {k}\n" for k in range(branches))
    return f"def {name}(x):\n{body}{extra}    return -1\n"


class GrownTest(unittest.TestCase):
    def test_flags_a_new_function_over_the_complexity_limit(self):
        self.assertEqual([1], lines("P8", "a.py", branchy("route", 10)))
        self.assertEqual([], lines("P8", "a.py", branchy("route", 9)))

    def test_flags_a_new_function_over_the_length_limit(self):
        text = "def long():\n" + "    x = 1\n" * 60
        self.assertEqual([1], lines("P8", "a.py", text))
        self.assertEqual([], lines("P8", "a.py", "def long():\n" + "    x = 1\n" * 59))

    def test_an_old_long_function_that_gains_a_line_stays_quiet(self):
        before = branchy("route", 12)
        after = branchy("route", 12, extra="    log(x)\n")
        self.assertEqual([], lines("P8", "a.py", after, added={26}, before=before))

    def test_a_function_that_crosses_the_limit_is_flagged(self):
        before = branchy("route", 9)
        after = branchy("route", 10)
        self.assertEqual([1], lines("P8", "a.py", after, added={20, 21}, before=before))

    def test_only_a_function_the_change_touches(self):
        text = branchy("route", 10) + "\n\ndef small():\n    return 1\n"
        small_line = text.split("\n").index("def small():") + 2
        self.assertEqual([], lines("P8", "a.py", text, added={small_line}))

    def test_methods_and_nested_functions_are_counted_apart(self):
        inner = textwrap.indent(branchy("inner", 6), "    ")
        text = "def outer(x):\n" + inner + "".join(f"    if x == {k}:\n        return {k}\n" for k in range(6))
        self.assertEqual([], lines("P8", "a.py", text))

    def test_boolean_operators_and_comprehensions_count(self):
        text = "def f(a, b, c, d, e, g, h, i, j, k, m):\n    return a and b and c and d and e and g and h and i and j and k and m\n"
        self.assertEqual([1], lines("P8", "a.py", text))


class BrokenFileTest(unittest.TestCase):
    def test_a_file_that_does_not_parse_skips_the_tree_rules_and_keeps_the_comment_rules(self):
        text = "def f(:\n    pass\n# ... existing code ...\nx = 'a %s' % 1\n"
        self.assertEqual([], lines("P1", "a.py", text))
        self.assertEqual([3], lines("G1", "a.py", text))

    def test_python_rules_do_not_read_other_languages(self):
        self.assertEqual([], lines("P1", "a.ts", 'const a = "value %s" % x;\n'))


if __name__ == "__main__":
    unittest.main()
