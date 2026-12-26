"""Tests for the TypeScript and JavaScript rules, T1 to T3."""
import unittest

from helpers import lines


class NoTypeTest(unittest.TestCase):
    def test_flags(self):
        for line in ("const a = JSON.parse(s) as any;", "function f(x: any) {}", "const b = x as unknown as Foo;",
                     "const c: Record<string, any> = {};", "let d: any[] = [];", "const e = <any>x;",
                     "function g(): any { return 1 }"):
            self.assertEqual([1], lines("T1", "a.ts", line + "\n"), line)

    def test_leaves_alone(self):
        for line in ('const s = "as any";', "// cast as any here would hide the bug", "const many = company;",
                     "const a = x as unknown;", "if (list.some((x) => x.any)) {}", "type A = { kind: anyKind };",
                     "const label = `as any ${x}`;"):
            self.assertEqual([], lines("T1", "a.ts", line + "\n"), line)

    def test_skipped_in_test_files_and_in_javascript(self):
        self.assertEqual([], lines("T1", "src/a.test.ts", "const a = x as any;\n"))
        self.assertEqual([], lines("T1", "src/__tests__/a.ts", "const a = x as any;\n"))
        self.assertEqual([], lines("T1", "a.js", "const a = { any: any };\n"))


class EmptyCatchTest(unittest.TestCase):
    def test_flags(self):
        for text in ("try { run() } catch (e) {}\n", "try { run() } catch {}\n",
                     "try {\n  run();\n} catch (err) {\n}\n", "try { run() } catch (e: unknown) { }\n"):
            self.assertEqual(1, len(lines("T2", "a.ts", text)), text)
        self.assertEqual([1], lines("T2", "a.mjs", "try { run() } catch {}\n"))

    def test_reports_the_line_of_the_catch(self):
        self.assertEqual([3], lines("T2", "a.ts", "try {\n  run();\n} catch (err) {\n}\n"))

    def test_a_body_with_a_comment_or_code_passes(self):
        for text in ("try { run() } catch { /* the file may be gone, which is fine */ }\n",
                     "try {\n  run();\n} catch (e) {\n  // best effort\n}\n",
                     "try { run() } catch (e) { log(e) }\n",
                     "// try { run() } catch (e) {}\n",
                     'const s = "catch (e) {}";\n'):
            self.assertEqual([], lines("T2", "a.ts", text), text)

    def test_a_method_named_catch_is_no_catch_clause(self):
        for text in ("const fake = { then() {}, catch() {} };\n", "class Thenable { catch(onRejected) {} }\n"):
            self.assertEqual([], lines("T2", "a.ts", text), text)

    def test_the_promise_form_is_the_weak_rule(self):
        text = "p.catch(() => {});\nq.catch((e) => {});\nr.catch(_ => {});\n"
        self.assertEqual([], lines("T2", "a.ts", text))
        self.assertEqual([1, 2, 3], lines("T3", "a.ts", text))

    def test_a_promise_handler_with_a_comment_or_code_passes(self):
        for text in ("p.catch(() => { /* already closed */ });\n", "p.catch((e) => { log(e) });\n",
                     "p.catch(report);\n"):
            self.assertEqual([], lines("T3", "a.ts", text), text)


if __name__ == "__main__":
    unittest.main()
