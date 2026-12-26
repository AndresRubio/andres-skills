"""hooks/commit_scope.py is shared with the slop-guard mod by copy, since one plugin cannot import
from another. This fails when the two copies differ. Change both in one commit, and bump both
versions."""
import os
import unittest

PLUGINS = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def copy_of(mod):
    with open(os.path.join(PLUGINS, mod, "hooks", "commit_scope.py"), encoding="utf-8") as f:
        return f.read()


class CommitScopeCopyTest(unittest.TestCase):
    def test_both_mods_carry_the_same_file(self):
        self.assertEqual(copy_of("slop-guard"), copy_of("humanizer"))


if __name__ == "__main__":
    unittest.main()
