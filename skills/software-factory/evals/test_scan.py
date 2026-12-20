#!/usr/bin/env python3
"""Script tests for `scan.py`. Run them with the system python3 (3.9):

    python3 skills/software-factory/evals/test_scan.py

Each test builds a small repository in a temporary folder and reads the JSON
that the script prints. Nothing outside the temporary folder is touched.
"""

import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "..", "scripts", "scan.py")
ENV = dict(os.environ, GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_SYSTEM="/dev/null")


def write(root, path, text=""):
    full = os.path.join(root, path)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with open(full, "w", encoding="utf-8") as fh:
        fh.write(text)


def run_scan(root):
    r = subprocess.run([sys.executable, SCRIPT, root], capture_output=True, text=True, env=ENV)
    if r.returncode:
        raise AssertionError(r.stderr)
    return json.loads(r.stdout)


class ScanTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        subprocess.run(["git", "init", "-q", self.root], check=True, env=ENV)

    def tearDown(self):
        self.tmp.cleanup()

    def test_empty_repo_reports_nothing(self):
        result = run_scan(self.root)
        for key in ("languages", "instructions", "checkCommands", "commitHooks", "ci", "linters",
                    "verifySkills", "decisionFolders", "pipeline", "featureFlagLibraries"):
            self.assertEqual(result[key], [], key)

    def test_equipped_typescript_repo(self):
        write(self.root, "AGENTS.md", "# app\n")
        write(self.root, "src/a.ts")
        write(self.root, "src/b.tsx")
        write(self.root, "tools/x.py")
        write(self.root, "package.json", json.dumps({
            "scripts": {"check": "tsc && eslint .", "test": "vitest", "dev": "vite"},
            "dependencies": {"posthog-js": "^1.0.0"},
        }))
        write(self.root, "eslint.config.mjs", 'export default [{rules: {complexity: ["error", 10]}}]\n')
        write(self.root, ".github/workflows/ci.yml", "on: push\n")
        write(self.root, ".github/workflows/pipeline-ship.yml", "on: issues\n")
        write(self.root, ".claude/skills/verify-app/SKILL.md", "---\nname: verify-app\n---\n")
        write(self.root, "docs/adr/0001-storage.md", "# Storage\n")
        write(self.root, "packages/api/docs/specs/login.md", "# Login\n")
        write(self.root, ".husky/pre-commit", "npm run check\n")

        result = run_scan(self.root)

        self.assertEqual(result["languages"][0], {"language": "typescript", "files": 2})
        self.assertEqual(result["instructions"], ["AGENTS.md"])
        self.assertEqual(result["checkCommands"], ["package.json: check", "package.json: test"])
        self.assertEqual(result["commitHooks"], [".husky"])
        self.assertEqual(result["ci"], [".github/workflows/ci.yml", ".github/workflows/pipeline-ship.yml"])
        self.assertEqual(result["linters"],
                         [{"linter": "eslint", "config": "eslint.config.mjs", "complexityRule": True}])
        self.assertEqual(result["verifySkills"], [".claude/skills/verify-app/SKILL.md"])
        self.assertEqual(result["decisionFolders"], ["docs/adr", "packages/api/docs/specs"])
        self.assertEqual(result["pipeline"], [".github/workflows/pipeline-ship.yml"])
        self.assertEqual(result["featureFlagLibraries"], ["posthog"])

    def test_python_linter_without_a_complexity_rule(self):
        write(self.root, "app/main.py")
        write(self.root, "pyproject.toml", '[project]\nname = "complexity-lab"\n\n[tool.ruff]\nline-length = 100\n')
        write(self.root, "Makefile", "test:\n\tpytest\n\nrun:\n\tpython -m app\n")
        write(self.root, "scripts/check.sh", "#!/bin/sh\nmake test\n")

        result = run_scan(self.root)

        self.assertEqual(result["linters"],
                         [{"linter": "ruff", "config": "pyproject.toml", "complexityRule": False}])
        self.assertEqual(result["checkCommands"], ["scripts/check.sh", "Makefile: test"])

    def test_ignored_files_are_left_out(self):
        write(self.root, ".gitignore", "node_modules/\n")
        write(self.root, "node_modules/pkg/.eslintrc.json", "{}")
        write(self.root, "node_modules/pkg/index.js")

        result = run_scan(self.root)

        self.assertEqual(result["linters"], [])
        self.assertEqual(result["languages"], [])

    def test_folder_that_is_not_a_repository(self):
        with tempfile.TemporaryDirectory() as plain:
            write(plain, "main.go")
            write(plain, ".golangci.yml", "linters:\n  enable: [gocyclo]\n")
            write(plain, "node_modules/x/index.js")
            env = dict(ENV, GIT_CEILING_DIRECTORIES=os.path.dirname(os.path.realpath(plain)))
            r = subprocess.run([sys.executable, SCRIPT, plain], capture_output=True, text=True, env=env)
            result = json.loads(r.stdout)

        self.assertEqual(result["languages"], [{"language": "go", "files": 1}])
        self.assertEqual(result["linters"],
                         [{"linter": "golangci-lint", "config": ".golangci.yml", "complexityRule": True}])

    def test_missing_folder_exits_2(self):
        r = subprocess.run([sys.executable, SCRIPT, os.path.join(self.root, "nope")],
                           capture_output=True, text=True, env=ENV)
        self.assertEqual(r.returncode, 2)


if __name__ == "__main__":
    unittest.main()
