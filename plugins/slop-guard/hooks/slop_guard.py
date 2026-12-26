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
          already in HEAD never count. In a merge a finding that a merged branch already
          has does not count either, and one the resolution writes does. Prefix the command
          with SLOP_OK=1 to pass a commit whose flagged lines are deliberate.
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
from commit_scope import (
    ENV_WORD, added_lines, commit_files, commit_scopes, compared_to, git_call, git_names,
    git_top, in_every, index_texts, run_git, shell_steps)
from rules import check_source, describe
from source_text import Source, is_code_file, is_generated, language_of

MAX_SHOWN = 8
OK_WORD = "SLOP_OK=1"
GIT_ERRORS = (OSError, ValueError, subprocess.SubprocessError)
REMOVED = ("diff", "--no-renames", "--name-only", "--diff-filter=D", "-z")
# A new file is a removed one under another name when this share of the longer file's
# lines is in both, which is how git scores a rename and where it draws the line.
SAME_FILE = 0.5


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
    stays fast on a long file. When git cannot say, the write gets no advice and stderr
    says why."""
    full = os.path.realpath(path)
    try:
        top = git_top(os.path.dirname(full))
        name = os.path.relpath(full, os.path.realpath(top))
        lines = added_lines(top, [name], cached=False)
    except GIT_ERRORS:
        lines = None
    if lines is None:
        print(f"slop-guard: git could not compare {path} with HEAD, so this write was not checked",
              file=sys.stderr)
        return set()
    return lines.get(name, set())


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
    """Whether the repository has a commit. Only git saying no counts as no: a git that
    times out or cannot start raises, and the commit is let through."""
    try:
        run_git(top, "rev-parse", "--verify", "--quiet", "HEAD")
    except subprocess.CalledProcessError:
        return False
    return True


def removed_texts(top, takes_index, trees, rev="HEAD"):
    """{name: its text in `rev`} for every code file the change removes. `trees` are the
    (folder, specs) whose working-tree deletions count."""
    gone = git_names(top, *REMOVED, *compared_to(rev, cached=True)) if takes_index else []
    for where, specs in trees:
        gone += git_names(where, *REMOVED, rev, "--", *specs)
    gone = [n for n in dict.fromkeys(gone) if is_code_file(os.path.join(top, n))]
    return index_texts(top, gone, rev=rev)


def bare_lines(text):
    """A file's lines without their indent, so a file moved into a block still matches."""
    return [line.strip() for line in text.split("\n")]


def shared(old, new):
    """The share of the longer text's lines, blank ones and indent aside, that both have."""
    a, b = ([line for line in bare_lines(text) if line] for text in (old, new))
    if not a or not b:
        return 0.0
    blocks = difflib.SequenceMatcher(None, a, b, autojunk=False).get_matching_blocks()
    return sum(block.size for block in blocks) / max(len(a), len(b))


def moved_from(new, removed):
    """{new name: the text of the removed file it is a move of}. A removed file stands
    for one new file at most, the one it matches best."""
    scored = []
    for name, text in new.items():
        for gone, was in removed.items():
            ratio = shared(was, text)
            if ratio >= SAME_FILE:
                scored.append((ratio, name, gone))
    pairs, used = {}, set()
    for _, name, gone in sorted(scored, reverse=True):
        if name not in pairs and gone not in used:
            pairs[name] = removed[gone]
            used.add(gone)
    return pairs


def new_findings(found, texts, top, removed, check, rev="HEAD"):
    """`found` without the findings a moved or renamed file brought along. Git shows a move
    as one path removed and another added, and it cannot pair the two while the new file is
    still untracked, so the pairing is done here: a flagged file that `rev` does not have is
    matched with the removed file it resembles, and checked again on the lines that file
    did not have. A line that only looks like one in some deleted file stays a finding.
    `removed()` gives the removed files' texts and is called only when there is something
    to drop, since it asks git. `check(name, text, added, before)` runs the rules."""
    names = list(dict.fromkeys(f.path for f in found))
    old = removed() if names else {}
    if not old:
        return found
    known = index_texts(top, names, rev=rev)
    pairs = moved_from({n: texts[n] for n in names if n not in known}, old)
    kept = [f for f in found if f.path not in pairs]
    for name, was in pairs.items():
        added = {k + 1 for k in new_lines(bare_lines(was), bare_lines(texts[name]))}
        kept += check(name, texts[name], added, was)
    return kept


def findings_since(rev, files, texts, takes_index):
    """The strong findings on the lines of a commit's code files that `rev` does not have.
    `files` is what commit_files gives, `texts` holds each file as the commit takes it."""
    cached = added_lines(files.top, files.index, cached=True, rev=rev)
    worked = added_lines(files.top, files.tree, cached=False, rev=rev)
    # Without a HEAD every file is new. With one, a diff that cannot be read says nothing
    # about what the commit adds, and those files are let through.
    first_commit = not has_head(files.top)
    found = []
    for name, text in texts.items():
        lines = cached if name in files.index else worked
        whole = name in files.new or (lines is None and first_commit)
        if lines is None and not whole:
            continue
        found += findings_for(name, text, None if whole else lines.get(name, set()), strong_only=True)
    return new_findings(found, texts, files.top,
                        lambda: removed_texts(files.top, takes_index, files.trees, rev=rev),
                        lambda name, text, added, _: findings_for(name, text, added, strong_only=True),
                        rev=rev)


def scope_findings(where, takes_index, tree_specs, adds):
    """The strong findings one commit would add to code files. A merge has several parents,
    and a finding counts when it is new to each. The findings are compared and not the added
    lines, because a resolution can put a broken handler together from lines of both sides."""
    files = commit_files(where, takes_index, tree_specs, adds, is_code_file)
    texts = {name: read(os.path.join(files.top, name)) for name in files.new + files.tree}
    texts.update(index_texts(files.top, files.index))
    texts = {name: text for name, text in texts.items() if text is not None}
    return in_every([findings_since(rev, files, texts, takes_index) for rev in files.parents])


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
        found = new_findings(found, texts, top,
                             lambda: removed_texts(top, False, [(top, [":/"])], rev=base),
                             findings_for, rev=base)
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
