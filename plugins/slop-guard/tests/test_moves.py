"""Tests for the parts of slop_guard.py that decide what a moved file brings along, and
for what it does when git gives no answer."""
import subprocess
import unittest
from unittest import mock

import helpers  # noqa: F401 (puts the hooks folder on sys.path)
import slop_guard

BODY = "".join(f"step_{k}()\n" for k in range(10))


class MovedFromTest(unittest.TestCase):
    def test_a_copy_under_a_new_name_is_a_move(self):
        self.assertEqual({"b.py": BODY}, slop_guard.moved_from({"b.py": BODY}, {"a.py": BODY}))

    def test_a_file_that_shares_a_few_lines_is_no_move(self):
        other = "".join(f"other_{k}()\n" for k in range(10)) + "step_1()\nstep_2()\n"
        self.assertEqual({}, slop_guard.moved_from({"b.py": other}, {"a.py": BODY}))

    def test_a_small_file_inside_a_larger_one_is_no_move(self):
        larger = BODY + "".join(f"other_{k}()\n" for k in range(14))
        self.assertEqual({}, slop_guard.moved_from({"b.py": larger}, {"a.py": BODY}))

    def test_a_removed_file_goes_to_its_best_match(self):
        near = BODY + "extra()\n"
        pairs = slop_guard.moved_from({"near.py": near, "same.py": BODY}, {"a.py": BODY})
        self.assertEqual({"same.py": BODY}, pairs)

    def test_each_new_file_gets_its_own_removed_file(self):
        other = "".join(f"other_{k}()\n" for k in range(10))
        pairs = slop_guard.moved_from({"x.py": BODY, "y.py": other}, {"a.py": BODY, "b.py": other})
        self.assertEqual({"x.py": BODY, "y.py": other}, pairs)


class GitFailsTest(unittest.TestCase):
    def test_no_head_is_only_what_git_says(self):
        refused = subprocess.CalledProcessError(1, "git")
        with mock.patch.object(slop_guard, "run_git", side_effect=refused):
            self.assertFalse(slop_guard.has_head("."))

    def test_a_git_that_times_out_is_not_a_repository_without_commits(self):
        slow = subprocess.TimeoutExpired("git", 5)
        with mock.patch.object(slop_guard, "run_git", side_effect=slow), \
                self.assertRaises(subprocess.TimeoutExpired):
            slop_guard.has_head(".")


if __name__ == "__main__":
    unittest.main()
