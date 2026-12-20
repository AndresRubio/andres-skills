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


def tracked_files(repo):
    """Paths relative to repo: what git tracks or would add, else a walk of the folder."""
    try:
        r = subprocess.run(["git", "-C", repo, "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
                           capture_output=True, text=True)
    except OSError:
        r = None
    if r is not None and r.returncode == 0:
        return [p for p in r.stdout.split("\0") if p and os.path.isfile(os.path.join(repo, p))]
    found = []
    for folder, dirs, files in os.walk(repo):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        found += [os.path.relpath(os.path.join(folder, f), repo) for f in files]
    return found


def read(repo, path):
    try:
        with open(os.path.join(repo, path), encoding="utf-8", errors="replace") as fh:
            return fh.read()
    except OSError:
        return ""


def matches(name, pattern):
    return name.startswith(pattern[:-1]) if pattern.endswith("*") else name == pattern


def languages(files):
    counts = Counter(LANGUAGES[ext] for ext in (os.path.splitext(f)[1] for f in files) if ext in LANGUAGES)
    return [{"language": lang, "files": n} for lang, n in counts.most_common(4)]


def check_commands(repo, files):
    found = []
    if "scripts/check.sh" in files:
        found.append("scripts/check.sh")
    if "package.json" in files:
        try:
            scripts = json.loads(read(repo, "package.json")).get("scripts", {})
        except (ValueError, AttributeError):
            scripts = {}
        found += [f"package.json: {name}" for name in CHECK_SCRIPTS if name in scripts]
    if "Makefile" in files:
        targets = set(re.findall(r"(?m)^([A-Za-z][\w-]*):", read(repo, "Makefile")))
        found += [f"Makefile: {name}" for name in CHECK_SCRIPTS if name in targets]
    found += [f for f in ("tox.ini", "noxfile.py", "justfile", "Taskfile.yml") if f in files]
    return found


def linters(repo, files):
    """[{linter, config, complexityRule}] for each linter config in the repo."""
    found = []
    for path in files:
        name = os.path.basename(path)
        for pattern, linter in LINTER_FILES.items():
            if matches(name, pattern):
                found.append({"linter": linter, "config": path,
                              "complexityRule": bool(COMPLEXITY.search(read(repo, path)))})
        if name == "pyproject.toml":
            text = read(repo, path)
            for linter, marker in PYPROJECT_LINTERS.items():
                if marker in text:
                    section = text[text.index(marker):]
                    found.append({"linter": linter, "config": path,
                                  "complexityRule": bool(COMPLEXITY.search(section))})
    return sorted(found, key=lambda entry: (entry["config"], entry["linter"]))


def flag_libraries(repo, files):
    text = "\n".join(read(repo, f) for f in files if os.path.basename(f) in MANIFESTS).lower()
    return [lib for lib in FLAG_LIBRARIES if lib in text]


def decision_folders(files):
    """Folders that hold specs or decision records, at the root or inside a package."""
    found = set()
    for path in files:
        for name in DECISION_DIRS:
            at = ("/" + path).find("/" + name + "/")
            if at != -1:
                found.add(path[:at + len(name)])
    return sorted(found)


def scan(repo):
    files = tracked_files(repo)
    file_set = set(files)
    top_dirs = {f.split("/")[0] for f in files if "/" in f}
    workflows = sorted(f for f in files if f.startswith(".github/workflows/") and f.endswith((".yml", ".yaml")))
    return {
        "repo": os.path.abspath(repo),
        "languages": languages(files),
        "instructions": sorted(f for f in ("AGENTS.md", "CLAUDE.md") if f in file_set),
        "checkCommands": check_commands(repo, file_set),
        "commitHooks": [p for p in HOOK_PATHS if p in file_set or p in top_dirs],
        "ci": workflows + [f for f in (".gitlab-ci.yml", ".circleci/config.yml") if f in file_set],
        "linters": linters(repo, files),
        "verifySkills": sorted(f for f in files if re.match(r"\.claude/skills/verify-[^/]+/SKILL\.md$", f)),
        "decisionFolders": decision_folders(files),
        "pipeline": sorted(f for f in files
                           if f == ".claude/pipeline.json" or f.startswith(".github/workflows/pipeline-")),
        "featureFlagLibraries": flag_libraries(repo, files),
    }


def main(argv):
    repo = argv[1] if len(argv) > 1 else "."
    if not os.path.isdir(repo):
        print(f"{repo} is not a folder", file=sys.stderr)
        return 2
    print(json.dumps(scan(repo), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
