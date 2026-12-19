#!/usr/bin/env python3
"""Catch code slop with fixed rules, on the lines a change adds.

Modes, picked by the first argument:
  post    PostToolUse on Write|Edit|MultiEdit: check the lines the edit added to a code
          file and feed every finding back so Claude fixes it in the same turn.
  commit  PreToolUse on Bash: refuse a `git commit` while a line it adds to a code file
          breaks a strong rule. Weak rules never refuse. The files are what the commit
          would take, worked out by commit_scope.py as in the humanizer mod: the index,
          the working tree for -a or a named path, and what a `git add` earlier in the
          command is about to stage, in the repo a `cd` or `git -C` leads to. Lines
          already in HEAD never count. Prefix the command with SLOP_OK=1 to pass a commit
          whose flagged lines are deliberate.
  diff    `slop_guard.py diff [BASE]`: check the lines the working tree adds since BASE
          (HEAD when left out), untracked files included. For a check script or CI.
  file    `slop_guard.py file PATH`: check one whole file.
          Both print the findings and exit 1 when there are any, 2 when they cannot run.

The commit check lets the commit through when it cannot tell: git fails, the folder is a
shell variable, a file cannot be read, the command cannot be scanned or the hook's input
is no JSON. It checks style, and a broken style check should not stop work.

The rules are in rules/, one module per language. source_text.py decides which files are
read and splits them into code, strings and comments.
"""
import difflib
import json
import os
import subprocess
import sys

# The tests load this file by path, so its folder is not on sys.path by itself.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from commit_scope import (  # noqa: E402 (the path line above has to run first)
    ENV_WORD, added_lines, commit_files, commit_scopes, git_call, git_names, git_top,
    index_texts, run_git, shell_steps)
from rules import check_source, describe  # noqa: E402
from source_text import Source, is_code_file, is_generated, language_of  # noqa: E402

MAX_SHOWN = 8
OK_WORD = "SLOP_OK=1"
GIT_ERRORS = (OSError, ValueError, subprocess.SubprocessError)
REMOVED = ("diff", "--no-renames", "--name-only", "--diff-filter=D", "-z")


def report(findings):
    shown = [describe(f) for f in findings[:MAX_SHOWN]]
    more = len(findings) - len(shown)
    return "\n".join(shown) + (f"\n- ...and {more} more" if more > 0 else "")


def read(path):
    """A file's text, or None when it cannot be read as UTF-8."""
    try:
        with open(path, encoding="utf-8") as f:
            return f.read()
    except (OSError, UnicodeDecodeError):
        return None


def findings_for(path, text, added=None, before=None, strong_only=False):
    """The findings of one file, or none for a file a tool wrote."""
    if is_generated(text):
        return []
    return check_source(Source(path, text, added, before), strong_only)


def new_lines(old, new):
    """The 0-based indexes of the lines of `new` that `old` does not have in place."""
    added = set()
    matcher = difflib.SequenceMatcher(None, old, new, autojunk=False)
    for tag, _, _, start, end in matcher.get_opcodes():
        if tag in ("replace", "insert"):
            added.update(range(start, end))
    return added


def head_text(path):
    """The file as HEAD has it. None when it is new, untracked or outside a repository."""
    folder, name = os.path.split(os.path.abspath(path))
    try:
        return run_git(folder, "show", f"HEAD:./{name}").decode("utf-8", "replace")
    except GIT_ERRORS:
        return None


def edited_lines(text, edits):
    """The line numbers of `text` that the edits added. Each edit is (old, new) text; the
    new text is found in the file as it is now, wherever it sits, and its lines are
    compared with the old text's, so the unchanged lines an edit quotes do not count."""
    added = set()
    for old, new in edits:
        if not new:
            continue
        fresh = new_lines(old.split("\n"), new.split("\n"))
        at = text.find(new)
        while at != -1:
            first = text.count("\n", 0, at) + 1
            added.update(first + k for k in fresh)
            at = text.find(new, at + len(new))
    return added


def lines_since_head(path):
    """The line numbers a tracked file has that HEAD's copy does not, asked of git, which
    stays fast on a long file. Empty when git cannot say."""
    full = os.path.realpath(path)
    try:
        top = git_top(os.path.dirname(full))
        name = os.path.relpath(full, os.path.realpath(top))
        lines = added_lines(top, [name], cached=False)
    except GIT_ERRORS:
        return set()
    return set() if lines is None else lines.get(name, set())


def written_lines(tool_name, tool_input, text, path, before):
    """The line numbers a Write, Edit or MultiEdit added to the file, or None when the
    whole file is new."""
    if tool_name == "Edit":
        return edited_lines(text, [(tool_input.get("old_string", ""), tool_input.get("new_string", ""))])
    if tool_name == "MultiEdit":
        return edited_lines(text, [(e.get("old_string", ""), e.get("new_string", ""))
                                   for e in tool_input.get("edits", [])])
    return None if before is None else lines_since_head(path)


def shown_path(path, cwd):
    """The path as findings name it: from the session's folder when the file is under it, so
    the rules still see a `tests/` folder in it."""
    full = os.path.abspath(path)
    under = os.path.abspath(cwd) + os.sep if cwd else None
    return full[len(under):] if under and full.startswith(under) else full


def mode_post(payload):
    tool_input = payload.get("tool_input") or {}
    path = tool_input.get("file_path", "")
    if not path or not is_code_file(path):
        return
    text = read(path)
    if text is None:
        return
    tool_name = payload.get("tool_name", "")
    # Only a whole-file write and the Python rule on function size need the old text.
    before = head_text(path) if tool_name == "Write" or language_of(path) == "python" else None
    added = written_lines(tool_name, tool_input, text, path, before)
    findings = findings_for(shown_path(path, payload.get("cwd")), text, added, before)
    if not findings:
        return
    print(json.dumps({
        "decision": "block",
        "reason": (
            f"slop-guard on {os.path.basename(path)}: lines you just added break these rules. Fix "
            "them now, or leave one that is deliberate and say why in your reply.\n" + report(findings)),
    }))


def commit_prefixes(cmd):
    """The variable assignments in front of each `git commit` in the command, one list for
    each commit. None when the command cannot be scanned."""
    steps = shell_steps(cmd)
    if steps is None:
        return None
    prefixes = []
    for words in steps:
        count = next((k for k, word in enumerate(words) if not ENV_WORD.match(word)), len(words))
        call = words[count:] and git_call(words[count:], ".")
        if call and call[1] == "commit":
            prefixes.append(words[:count])
    return prefixes


def has_head(top):
    try:
        run_git(top, "rev-parse", "--verify", "--quiet", "HEAD")
    except GIT_ERRORS:
        return False
    return True


def moved_lines(top, takes_index, trees, rev="HEAD"):
    """The lines, indent aside, of every code file the change removes. A moved or renamed
    file is one path removed and another added, so its lines are in `rev` already however
    git pairs the two. `trees` are the (folder, specs) whose working-tree deletions count."""
    gone = git_names(top, *REMOVED, "--cached") if takes_index else []
    for where, specs in trees:
        gone += git_names(where, *REMOVED, rev, "--", *specs)
    gone = [n for n in dict.fromkeys(gone) if is_code_file(os.path.join(top, n))]
    texts = index_texts(top, gone, rev=rev)
    return {line.strip() for text in texts.values() for line in text.split("\n")} - {""}


def new_findings(found, texts, moved):
    """`found` without the findings on a line that a removed file already had. `moved` is
    called only when there is something to drop, since it asks git."""
    if not found:
        return found
    old = moved()
    return [f for f in found if texts[f.path].split("\n")[f.line - 1].strip() not in old]


def scope_findings(where, takes_index, tree_specs, adds):
    """The strong findings on the lines one commit would add to code files."""
    files = commit_files(where, takes_index, tree_specs, adds, is_code_file)
    cached = added_lines(files.top, files.index, cached=True)
    worked = added_lines(files.top, files.tree, cached=False)
    staged = index_texts(files.top, files.index)
    # Without a HEAD every file is new. With one, a diff that cannot be read says nothing
    # about what the commit adds, and those files are let through.
    first_commit = not has_head(files.top)
    found, texts = [], {}
    for name in files.new + files.tree + files.index:
        text = staged.get(name) if name in files.index else read(os.path.join(files.top, name))
        lines = cached if name in files.index else worked
        whole = name in files.new or (lines is None and first_commit)
        if text is None or (lines is None and not whole):
            continue
        texts[name] = text
        found += findings_for(name, text, None if whole else lines.get(name, set()), strong_only=True)
    return new_findings(found, texts, lambda: moved_lines(files.top, takes_index, files.trees))


def deny(reason):
    print(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "deny",
        "permissionDecisionReason": reason,
    }}))


def mode_commit(payload):
    cmd = (payload.get("tool_input") or {}).get("command", "")
    prefixes = commit_prefixes(cmd) if isinstance(cmd, str) else None
    if not prefixes or any(OK_WORD in prefix for prefix in prefixes):
        return
    found = {}
    for scope in commit_scopes(cmd, payload):
        try:
            for finding in scope_findings(*scope):
                found[finding.path, finding.line, finding.rule.id] = finding
        except GIT_ERRORS:
            continue
    if found:
        deny("slop-guard: this commit adds lines that break a strong rule. Fix them, stage the "
             "file again and run the commit again. Prefix SLOP_OK=1 only when the line is "
             "deliberate.\n" + report(list(found.values())))


def changed_code_files(top, base):
    """(tracked code files that differ from `base`, untracked code files), from the repo root."""
    tracked = git_names(top, "diff", "--name-only", "--diff-filter=ACMR", "-z", base)
    new = git_names(top, "ls-files", "-o", "--exclude-standard", "--full-name", "-z")
    return [[n for n in names if is_code_file(os.path.join(top, n))] for names in (tracked, new)]


def mode_diff(base):
    try:
        top = git_top(".")
        tracked, new = changed_code_files(top, base)
        lines = added_lines(top, tracked, cached=False, rev=base)
        before = index_texts(top, [n for n in tracked if language_of(n) == "python"], rev=base)
        if lines is None:
            raise ValueError(f"no diff against {base}")
        found, texts = [], {}
        for name in tracked + new:
            text = read(os.path.join(top, name))
            if text is None:
                continue
            texts[name] = text
            added = None if name in new else lines.get(name, set())
            found += findings_for(name, text, added, before.get(name))
        found = new_findings(found, texts, lambda: moved_lines(top, False, [(top, [":/"])], rev=base))
    except GIT_ERRORS as exc:
        print(f"slop-guard: git cannot answer here: {exc}", file=sys.stderr)
        return 2
    return print_findings(found)


def mode_file(path):
    text = read(path)
    if text is None:
        print(f"cannot read {path}", file=sys.stderr)
        return 2
    return print_findings(findings_for(path, text))


def print_findings(findings):
    for finding in findings:
        print(describe(finding))
    return 1 if findings else 0


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    if mode == "file":
        if len(sys.argv) < 3:
            print("usage: slop_guard.py file PATH", file=sys.stderr)
            sys.exit(2)
        sys.exit(mode_file(sys.argv[2]))
    if mode == "diff":
        sys.exit(mode_diff(sys.argv[2] if len(sys.argv) > 2 else "HEAD"))
    try:
        payload = json.load(sys.stdin)
    except (ValueError, OSError):
        return
    if not isinstance(payload, dict):
        return
    if mode == "post":
        mode_post(payload)
    elif mode == "commit":
        mode_commit(payload)


if __name__ == "__main__":
    main()
