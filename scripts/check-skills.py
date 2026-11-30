#!/usr/bin/env python3
"""Checks each skill under skills/: what scripts/check-mods.sh is for plugins/.

For every skill folder it checks that
  - SKILL.md exists and its frontmatter has `name` (the folder's name) and a `description`,
  - README.md at the root links to skills/<name>/SKILL.md,
  - every relative link in its Markdown points at a file that exists,
  - every .json file parses, every .py file compiles and every .sh file passes `sh -n`,
  - its Python tests (test_*.py outside evals/files/, where the fixture apps live) pass,
  - Markdown files new since the base commit have no humanizer tells. Lines added to an
    older file are checked at commit time by the humanizer mod's commit hook instead.

Files are what git tracks plus untracked files it doesn't ignore, so ignored eval
workspaces and caches are skipped.

  scripts/check-skills.py                  checks every skill
  scripts/check-skills.py cleanup ...      checks only the skills named

The base for "new since" is CHECK_SKILLS_BASE (CI sets it on a push to main), else
where this branch left origin/main.
"""
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HUMANIZER = ROOT / "plugins/humanizer/hooks/humanizer_check.py"

FENCE = re.compile(r"(?ms)^\s*(```|~~~).*?^\s*\1[^\n]*$")
INLINE_CODE = re.compile(r"`[^`\n]*`")
LINK = re.compile(r"\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)")
FRONTMATTER = re.compile(r"\A---\n(.*?)\n---\n", re.S)


def git(*args):
    return subprocess.run(["git", "-C", str(ROOT), *args], capture_output=True, text=True)


def skill_files():
    """{skill name: [paths relative to ROOT]} for files git tracks or would add."""
    out = git("ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "skills/")
    files = {}
    for path in filter(None, out.stdout.split("\0")):
        parts = path.split("/")
        if len(parts) < 3 or not (ROOT / path).is_file():
            continue  # a file loose in skills/, or one deleted from the working tree
        files.setdefault(parts[1], []).append(path)
    return files


def base_commit():
    base = os.environ.get("CHECK_SKILLS_BASE") or git("merge-base", "HEAD", "origin/main").stdout.strip()
    if base and git("cat-file", "-e", f"{base}^{{commit}}").returncode == 0:
        return base
    return None


def check_frontmatter(name, text):
    m = FRONTMATTER.match(text)
    if not m:
        return ["SKILL.md has no frontmatter between --- lines at the top"]
    fields = {}
    for line in m.group(1).splitlines():
        key, sep, value = line.partition(":")
        if sep and not line.startswith((" ", "\t")):
            fields[key.strip()] = value.strip()
    problems = []
    if fields.get("name") != name:
        problems.append(f"frontmatter name is {fields.get('name')!r}, the folder is {name!r}")
    if fields.get("description", "") in ("", '""', "''"):
        problems.append("frontmatter has no description")
    return problems


def check_links(path, text):
    prose = INLINE_CODE.sub("", FENCE.sub("", text))
    problems = []
    for target in LINK.findall(prose):
        if re.match(r"[a-z][a-z0-9+.-]*:", target, re.I) or target.startswith("#"):
            continue  # a URL, mailto:, or an anchor in the same file
        target = re.sub(r"(#.*|:\d+(-\d+)?)$", "", target)
        if target and not (ROOT / path).parent.joinpath(target).exists():
            problems.append(f"{path}: link to {target} points at nothing")
    return problems


def check_syntax(path):
    full = ROOT / path
    if path.endswith(".json"):
        try:
            json.loads(full.read_text())
        except ValueError as exc:
            return [f"{path}: not valid JSON ({exc})"]
    elif path.endswith(".py"):
        try:
            compile(full.read_text(), path, "exec")
        except SyntaxError as exc:
            return [f"{path}: does not compile ({exc.msg}, line {exc.lineno})"]
    elif path.endswith(".sh"):
        first = full.read_text().split("\n", 1)[0]
        shell = "bash" if first.startswith("#!") and "bash" in first else "sh"
        r = subprocess.run([shell, "-n", str(full)], capture_output=True, text=True)
        if r.returncode:
            return [f"{path}: {shell} -n failed: {r.stderr.strip()}"]
    return []


def run_tests(name, paths):
    """Runs each folder of test_*.py files once. Returns (problems, summaries)."""
    folders = sorted({str(Path(p).parent) for p in paths
                      if Path(p).name.startswith("test_") and p.endswith(".py")
                      and f"skills/{name}/evals/files/" not in p})
    problems, summaries = [], []
    env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
    for folder in folders:
        r = subprocess.run([sys.executable, "-m", "unittest", "discover", "-s", folder, "-t", folder, "-p", "test_*.py"],
                           cwd=ROOT, capture_output=True, text=True, env=env)
        ran = next((l for l in r.stderr.splitlines() if l.startswith("Ran ")), "no tests ran")
        if r.returncode:
            print(r.stderr)
            problems.append(f"tests in {folder} failed ({ran})")
        else:
            summaries.append(f"{folder}: {ran}")
    return problems, summaries


def check_prose(paths, base):
    if base is None:
        return []
    problems = []
    for path in paths:
        if not path.endswith(".md") or git("cat-file", "-e", f"{base}:{path}").returncode == 0:
            continue  # not Markdown, or already there at the base
        r = subprocess.run([sys.executable, str(HUMANIZER), "file", str(ROOT / path)], capture_output=True, text=True)
        if r.returncode:
            problems.append(f"{path}: humanizer tells\n{r.stdout.strip()}")
    return problems


def check_skill(name, paths, readme, base):
    skill_md = f"skills/{name}/SKILL.md"
    if skill_md not in paths:
        return ["has no SKILL.md, so it is not a skill (an eval workspace belongs in a *-workspace/ folder)"], []
    problems = check_frontmatter(name, (ROOT / skill_md).read_text())
    if f"({skill_md})" not in readme:
        problems.append(f"README.md has no row linking to {skill_md}")
    for path in paths:
        if path.endswith(".md"):
            problems += check_links(path, (ROOT / path).read_text())
        problems += check_syntax(path)
    test_problems, summaries = run_tests(name, paths)
    problems += test_problems
    problems += check_prose(paths, base)
    return problems, summaries


def main(names):
    files = skill_files()
    for name in names:
        if name not in files:
            print(f"{name}: no such skill under skills/")
            return 1
    base = base_commit()
    if base is None:
        print("Can't find a base commit, so new Markdown files are not checked for humanizer tells. Run: git fetch origin main")
    readme = (ROOT / "README.md").read_text()
    failed = []
    for name in names or sorted(files):
        problems, summaries = check_skill(name, sorted(files[name]), readme, base)
        if problems:
            failed.append(name)
            for p in problems:
                print(f"{name}: FAILED, {p}")
        else:
            tests = f" ({'; '.join(summaries)})" if summaries else ""
            print(f"{name}: passed{tests}")
    if failed:
        print("Failed: " + " ".join(failed))
        return 1
    print(f"All {len(names or files)} skills passed")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
