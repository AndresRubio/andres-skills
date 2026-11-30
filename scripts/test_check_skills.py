"""Tests for scripts/check-skills.py. Each one builds a small repository with one skill,
breaks one thing, and runs the real script against it.

  python3 -m unittest discover -s scripts -p 'test_check_skills.py'
"""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent

GIT_ENV = dict(
    os.environ,
    GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_SYSTEM="/dev/null",
    GIT_AUTHOR_NAME="Fixture", GIT_AUTHOR_EMAIL="fixture@example.com",
    GIT_COMMITTER_NAME="Fixture", GIT_COMMITTER_EMAIL="fixture@example.com",
    PYTHONDONTWRITEBYTECODE="1",
)

SKILL_MD = """---
name: demo
description: "Shows how the check reads a skill."
---

# Demo

See [the notes](references/notes.md) for details.
"""


class CheckSkillsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        (self.root / "scripts").mkdir()
        shutil.copy(HERE / "check-skills.py", self.root / "scripts")
        hooks = self.root / "plugins/humanizer/hooks"
        hooks.mkdir(parents=True)
        shutil.copy(REPO / "plugins/humanizer/hooks/humanizer_check.py", hooks)
        self.write("README.md", "| [`demo`](skills/demo/SKILL.md) | A demo skill. |\n")
        self.write("skills/demo/SKILL.md", SKILL_MD)
        self.write("skills/demo/references/notes.md", "Plain notes.\n")
        self.git("init", "-q", "-b", "main")
        self.git("add", "-A")
        self.git("commit", "-qm", "base")
        self.base = self.git("rev-parse", "HEAD").stdout.strip()

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, path, text):
        full = self.root / path
        full.parent.mkdir(parents=True, exist_ok=True)
        full.write_text(text)

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.root, env=GIT_ENV, capture_output=True, text=True, check=True)

    def check(self, *names):
        env = dict(GIT_ENV, CHECK_SKILLS_BASE=self.base)
        return subprocess.run([sys.executable, str(self.root / "scripts/check-skills.py"), *names],
                              cwd=self.root, env=env, capture_output=True, text=True)

    def assertFails(self, needle):
        r = self.check()
        self.assertEqual(r.returncode, 1, r.stdout)
        self.assertIn(needle, r.stdout)

    def test_a_clean_skill_passes(self):
        r = self.check()
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertIn("demo: passed", r.stdout)

    def test_name_must_match_the_folder(self):
        self.write("skills/demo/SKILL.md", SKILL_MD.replace("name: demo", "name: other"))
        self.assertFails("frontmatter name is 'other', the folder is 'demo'")

    def test_missing_frontmatter_fails(self):
        self.write("skills/demo/SKILL.md", "# Demo\n")
        self.assertFails("no frontmatter")

    def test_empty_description_fails(self):
        self.write("skills/demo/SKILL.md", SKILL_MD.replace('"Shows how the check reads a skill."', '""'))
        self.assertFails("no description")

    def test_readme_must_link_the_skill(self):
        self.write("README.md", "No skills listed.\n")
        self.assertFails("README.md has no row linking to skills/demo/SKILL.md")

    def test_broken_link_fails(self):
        (self.root / "skills/demo/references/notes.md").unlink()
        self.assertFails("link to references/notes.md points at nothing")

    def test_links_in_code_urls_and_anchors_are_skipped(self):
        self.write("skills/demo/references/notes.md",
                   "```markdown\n[example](missing.md)\n```\n"
                   "Inline `[x](gone.md)`, [site](https://example.com), [top](#demo), [line](../SKILL.md:3).\n")
        r = self.check()
        self.assertEqual(r.returncode, 0, r.stdout)

    def test_bad_json_fails(self):
        self.write("skills/demo/evals/evals.json", "{not json")
        self.assertFails("evals.json: not valid JSON")

    def test_python_that_does_not_compile_fails(self):
        self.write("skills/demo/scripts/tool.py", "def broken(:\n")
        self.assertFails("tool.py: does not compile")

    def test_shell_syntax_error_fails(self):
        self.write("skills/demo/scripts/run.sh", "#!/bin/sh\nif then\n")
        self.assertFails("run.sh: sh -n failed")

    def test_failing_test_fails_and_fixture_tests_are_skipped(self):
        failing = "import unittest\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.fail('boom')\n"
        self.write("skills/demo/evals/files/app/tests/test_app.py", failing)
        r = self.check()
        self.assertEqual(r.returncode, 0, r.stdout)
        self.write("skills/demo/evals/test_demo.py", failing)
        self.assertFails("tests in skills/demo/evals failed (Ran 1 test")

    def test_passing_tests_are_reported(self):
        self.write("skills/demo/evals/test_demo.py",
                   "import unittest\nclass T(unittest.TestCase):\n    def test_x(self):\n        pass\n")
        r = self.check()
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertIn("skills/demo/evals: Ran 1 test", r.stdout)

    def test_new_markdown_with_tells_fails_and_older_markdown_is_left_to_the_commit_hook(self):
        dashed = "The check runs — every time.\n"
        self.write("skills/demo/references/new.md", dashed)
        self.assertFails("skills/demo/references/new.md: humanizer tells")
        (self.root / "skills/demo/references/new.md").unlink()
        self.write("skills/demo/references/notes.md", dashed)
        r = self.check()
        self.assertEqual(r.returncode, 0, r.stdout)

    def test_folder_without_skill_md_fails_and_ignored_workspaces_are_skipped(self):
        self.write(".gitignore", "*-workspace/\n")
        self.write("skills/demo-workspace/run1/out.md", "An eval run.\n")
        r = self.check()
        self.assertEqual(r.returncode, 0, r.stdout)
        self.write("skills/stray/notes.md", "Not a skill.\n")
        self.assertFails("stray: FAILED, has no SKILL.md")

    def test_named_skills_only_and_unknown_names_fail(self):
        self.write("skills/other/SKILL.md", "# no frontmatter\n")
        r = self.check("demo")
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertNotIn("other", r.stdout)
        r = self.check("nope")
        self.assertEqual(r.returncode, 1)
        self.assertIn("nope: no such skill", r.stdout)


if __name__ == "__main__":
    unittest.main()
