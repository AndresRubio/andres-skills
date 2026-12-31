"""Builds a throwaway repository with a dated history, for this skill's eval fixtures."""
import shutil
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path


def _git(cwd, *args, date=None):
    env = {
        "PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
        "HOME": str(cwd),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_AUTHOR_NAME": "Fixture",
        "GIT_AUTHOR_EMAIL": "fixture@example.invalid",
        "GIT_COMMITTER_NAME": "Fixture",
        "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
    }
    if date:
        env["GIT_AUTHOR_DATE"] = env["GIT_COMMITTER_DATE"] = date
    subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True)


def build(root, clone_name, commits):
    """Makes <root>/origin.git and a clone of it in <root>/<clone_name>, and returns the clone.

    `commits` is a list of (days ago, subject, {path: text}), oldest first. Each commit
    writes the files it names and leaves the others as they were. Dates count back from
    today, so the history always falls inside the skill's 30 days.
    """
    root = Path(root).resolve()
    root.mkdir(parents=True, exist_ok=True)
    if any(root.iterdir()):
        sys.exit(f"{root} is not empty")
    work = root / "work"
    work.mkdir()
    _git(work, "init", "-q", "-b", "main")
    now = datetime.now(timezone.utc).replace(hour=10, minute=0, second=0, microsecond=0)
    for days, subject, files in commits:
        for path, text in files.items():
            target = work / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text)
        _git(work, "add", "-A")
        _git(work, "commit", "-q", "-m", subject, date=(now - timedelta(days=days)).isoformat())
    _git(root, "clone", "-q", "--bare", str(work), "origin.git")
    _git(root, "clone", "-q", str(root / "origin.git"), clone_name)
    shutil.rmtree(work)
    return root / clone_name
