#!/usr/bin/env python3
"""Lists what a repository has in place for agent-built work, as JSON.

    python3 scan.py [repo]        repo defaults to the current folder

It only reports files and settings it finds. It runs nothing in the repository
and judges nothing: SKILL.md says how to read the result. Works on the system
python3 of a Mac (3.9) with no packages installed.
"""
import json
import os
import re
import subprocess
import sys
from collections import Counter

SKIP_DIRS = {".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "build", "target", "vendor"}

LANGUAGES = {
    ".ts": "typescript", ".tsx": "typescript", ".mts": "typescript",
    ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
    ".py": "python", ".go": "go", ".rs": "rust", ".rb": "ruby", ".java": "java",
    ".kt": "kotlin", ".swift": "swift", ".cs": "csharp", ".php": "php",
}

# Linter config file -> the linter it configures. A name ending in "*" matches by prefix.
LINTER_FILES = {
    "eslint.config.*": "eslint", ".eslintrc*": "eslint",
    "biome.json": "biome", "biome.jsonc": "biome",
    ".oxlintrc.json": "oxlint", "oxlint.config.*": "oxlint",
    "ruff.toml": "ruff", ".ruff.toml": "ruff", ".flake8": "flake8", ".pylintrc": "pylint",
    ".golangci.yml": "golangci-lint", ".golangci.yaml": "golangci-lint", ".golangci.toml": "golangci-lint",
    "clippy.toml": "clippy", ".clippy.toml": "clippy",
    ".rubocop.yml": "rubocop", ".swiftlint.yml": "swiftlint", "detekt.yml": "detekt",
}
PYPROJECT_LINTERS = {"ruff": "[tool.ruff", "pylint": "[tool.pylint", "flake8": "[tool.flake8"}

# A rule that limits how complex or long a function may get, in any of the linters above.
COMPLEXITY = re.compile(
    r"complexity|C901|PLR091|max-lines|max-depth|max-statements|max-params|gocyclo|gocognit|funlen|cyclop"
    r"|cognitive|Metrics/|too-many-",
    re.I)

CHECK_SCRIPTS = ("check", "test", "lint", "typecheck", "type-check", "format")
DECISION_DIRS = ("docs/adr", "docs/adrs", "docs/decisions", "docs/specs", "docs/superpowers/specs",
                 "docs/superpowers/plans", "docs/pipeline", "docs/rfcs", "specs", "adr")
FLAG_LIBRARIES = ("posthog", "launchdarkly", "statsig", "unleash", "growthbook", "flagsmith", "flipper")
MANIFESTS = ("package.json", "pyproject.toml", "requirements.txt", "go.mod", "Cargo.toml", "Gemfile")
HOOK_PATHS = (".pre-commit-config.yaml", ".githooks", ".husky", "lefthook.yml")


def tracked_files(root):
    """(paths relative to root, where they came from): what git tracks or would add,
    else a walk of the folder when root is no repository or git is missing."""
    try:
        r = subprocess.run(["git", "-C", root, "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
                           capture_output=True, text=True)
    except OSError:
        r = None
    if r is not None and r.returncode == 0:
        return [p for p in r.stdout.split("\0") if p and os.path.isfile(os.path.join(root, p))], "git"
    found = []
    for folder, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        found += [os.path.relpath(os.path.join(folder, f), root) for f in files]
    return found, "walk"


class Repo:
    """A repository's file list, plus the files the scan could not read or parse.

    A file that can't be read looks the same as one with nothing in it, so each one is
    kept in `unreadable` and printed: the reader then knows which answers to distrust.
    """

    def __init__(self, root):
        self.root = root
        self.files, self.file_source = tracked_files(root)
        self.unreadable = set()

    def read(self, path):
        try:
            with open(os.path.join(self.root, path), encoding="utf-8", errors="replace") as fh:
                return fh.read()
        except OSError:
            self.unreadable.add(path)
            return ""


def matches(name, pattern):
    return name.startswith(pattern[:-1]) if pattern.endswith("*") else name == pattern


def languages(files):
    counts = Counter(LANGUAGES[ext] for ext in (os.path.splitext(f)[1] for f in files) if ext in LANGUAGES)
    return [{"language": lang, "files": n} for lang, n in counts.most_common(4)]


def package_scripts(repo):
    try:
        scripts = json.loads(repo.read("package.json")).get("scripts", {})
    except (ValueError, AttributeError):
        repo.unreadable.add("package.json")
        return {}
    return scripts if isinstance(scripts, dict) else {}


def check_commands(repo):
    files = set(repo.files)
    found = []
    if "scripts/check.sh" in files:
        found.append("scripts/check.sh")
    if "package.json" in files:
        scripts = package_scripts(repo)
        found += [f"package.json: {name}" for name in CHECK_SCRIPTS if name in scripts]
    if "Makefile" in files:
        targets = set(re.findall(r"(?m)^([A-Za-z][\w-]*):", repo.read("Makefile")))
        found += [f"Makefile: {name}" for name in CHECK_SCRIPTS if name in targets]
    found += [f for f in ("tox.ini", "noxfile.py", "justfile", "Taskfile.yml") if f in files]
    return found


def settings(text):
    """Config text without its whole-line `#` and `//` comments, so a rule that is only
    named in a comment doesn't count as set."""
    return "\n".join(line for line in text.splitlines() if not line.lstrip().startswith(("#", "//")))


def toml_tables(text, marker):
    """The lines of the TOML tables whose header starts with marker: `[tool.ruff` takes
    `[tool.ruff]` and `[tool.ruff.lint]` and stops at the next table."""
    kept, inside = [], False
    for line in text.splitlines():
        if line.lstrip().startswith("["):
            inside = line.lstrip().startswith(marker)
        if inside:
            kept.append(line)
    return "\n".join(kept)


def linters(repo):
    """[{linter, config, complexityRule}] for each linter config in the repo."""
    found = []

    def add(linter, path, text):
        found.append({"linter": linter, "config": path, "complexityRule": bool(COMPLEXITY.search(settings(text)))})

    for path in repo.files:
        name = os.path.basename(path)
        for pattern, linter in LINTER_FILES.items():
            if matches(name, pattern):
                add(linter, path, repo.read(path))
        if name == "pyproject.toml":
            text = repo.read(path)
            for linter, marker in PYPROJECT_LINTERS.items():
                tables = toml_tables(text, marker)
                if tables:
                    add(linter, path, tables)
    return sorted(found, key=lambda entry: (entry["config"], entry["linter"]))


def flag_libraries(repo):
    """Flag libraries named in a manifest as a word of their own: `posthog-js` counts,
    `unleashed` doesn't."""
    text = "\n".join(repo.read(f) for f in repo.files if os.path.basename(f) in MANIFESTS).lower()
    return [lib for lib in FLAG_LIBRARIES if re.search(rf"(?<![a-z0-9]){lib}(?![a-z0-9])", text)]


def decision_folders(files):
    """Folders that hold specs or decision records, at the root or inside a package."""
    found = set()
    for path in files:
        for name in DECISION_DIRS:
            at = ("/" + path).find("/" + name + "/")
            if at != -1:
                found.add(path[:at + len(name)])
    return sorted(found)


def scan(root):
    repo = Repo(root)
    files = repo.files
    file_set = set(files)
    top_dirs = {f.split("/")[0] for f in files if "/" in f}
    workflows = sorted(f for f in files if f.startswith(".github/workflows/") and f.endswith((".yml", ".yaml")))
    found = {
        "repo": os.path.abspath(root),
        "fileSource": repo.file_source,
        "languages": languages(files),
        "instructions": sorted(f for f in ("AGENTS.md", "CLAUDE.md") if f in file_set),
        "checkCommands": check_commands(repo),
        "commitHooks": [p for p in HOOK_PATHS if p in file_set or p in top_dirs],
        "ci": workflows + [f for f in (".gitlab-ci.yml", ".circleci/config.yml") if f in file_set],
        "linters": linters(repo),
        "verifySkills": sorted(f for f in files if re.match(r"\.claude/skills/verify-[^/]+/SKILL\.md$", f)),
        "decisionFolders": decision_folders(files),
        "pipeline": sorted(f for f in files
                           if f == ".claude/pipeline.json" or f.startswith(".github/workflows/pipeline-")),
        "featureFlagLibraries": flag_libraries(repo),
    }
    found["unreadable"] = sorted(repo.unreadable)
    return found


def main(argv):
    repo = argv[1] if len(argv) > 1 else "."
    if not os.path.isdir(repo):
        print(f"{repo} is not a folder", file=sys.stderr)
        return 2
    print(json.dumps(scan(repo), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
