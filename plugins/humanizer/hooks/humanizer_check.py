#!/usr/bin/env python3
"""Flag AI-writing tells in prose Claude writes (humanizer skill, always on).

Modes, picked by the first argument:
  prompt  UserPromptSubmit: inject a one-line reminder of the writing rules.
  post    PostToolUse on Write|Edit|MultiEdit: check the prose just written to a
          .md/.txt/.rst file and feed any tells back so Claude fixes them.
  commit  PreToolUse on Bash: check the message a `git commit` carries (-m, -F, a
          heredoc or here-string feeding it) and the title and body of a `gh pr
          create|edit` (-t, -b, -F, --body-file), and deny the call until the
          strong tells are gone. Only that text is read: the words those options
          take, the heredoc and here-string bodies that feed the call, and the
          files the options name (relative to `git -C`, a leading `cd`, or the
          hook's cwd; a file the command itself writes is skipped, its body having
          been read). A body feeds the call when it sits in the call's own pipeline
          (`git commit -F - <<EOF`, `cat <<EOF | git commit -F -`) or in one that
          writes with > or >> the file the call reads (`cat > m.txt <<EOF`, then
          `git commit -F m.txt`), or anywhere inside a `$( )`, since a variable
          can carry it; a script fed to `python3 - <<EOF` is not read.
          The command's other words, flags and paths are not read, so a
          bare `--` cannot count as a dash; a command that cannot be scanned (an
          unclosed quote) is read whole, flags aside. A `git commit` is also
          denied while a line it adds to a .md/.txt/.rst file has any tell,
          whatever tool wrote it (a Bash heredoc never reaches the post hook); text
          already in HEAD never blocks, and in a merge neither does the text of
          the branches it brings in; a line the resolution writes is checked.
          That covers the lines of a prose file the same commit moves, renames
          or removes, and a line of a changed file whose prose is the same as
          before (only a code span, a URL or the indent differs). The files are
          what the commit would take:
          the index, the working tree for -a or a named path, and whatever a `git
          add` earlier in the command is about to stage, in the repo a `cd` or
          `git -C` leads to. A folder given as a variable cannot be followed, and
          the check then passes. Prefix the command with HUMANIZER_OK=1 to pass a
          message or added lines whose tells are deliberate (a quote).
  stop    Stop: check the closing message of the turn, with code stripped as in
          the other modes, and show any tells to the owner as a systemMessage.
          Claude never sees it and the turn ends as usual. The owner chose this on
          2026-11-03 over a rewrite, which costs a turn and leaves the first
          version on screen.
  file    `humanizer_check.py file PATH`: check one file directly. Prints the
          tells and exits 1 when there are any, exits 0 when the text is clean.

The code that reads a Bash command and asks git what a commit takes is in
commit_scope.py, which the slop-guard mod carries a copy of.

Rules come from this plugin's skills/humanizer/SKILL.md and the "Writing like a
person" section of ~/.claude/CLAUDE.md. English and Spanish.
"""
import json
import os
import re
import subprocess
import sys

# The tests load this file by path, so its folder is not on sys.path by itself.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from commit_scope import (  # noqa: E402 (the path line above has to run first)
    ENV_WORD, SHELL_WORD, added_lines, command_skeleton, commit_files, commit_scopes,
    compared_to, git_call, git_names, index_texts, shell_pipelines, unquote)

PROSE_EXT = {".md", ".markdown", ".mdx", ".txt", ".rst"}
# Files that discuss the tells instead of using them.
SKIP_PATHS = (
    os.path.expanduser("~/.claude/skills/"),
    os.path.expanduser("~/.claude/CLAUDE.md"),
    os.path.expanduser("~/.claude/hooks/"),
)
MAX_HITS = 8

REMINDER = (
    "Writing rules (humanizer, always on): lead with the answer; plain sentences; "
    "no em/en dashes in prose; no 'not X but Y' / 'no es X, sino Y'; no one-line "
    "closers, run-ups, forced triads, bold-label lists or stock AI words; spell out "
    "internal codes for a human reader; never change a fact while smoothing. "
    "Applies to chat replies and to everything written into a repo."
)

# (label, regex, strong). Strong tells also block commit messages.
I = re.IGNORECASE
CHECKS = [
    # An unspaced en dash is a range (January–February, §1–§13b) and stays.
    ("em/en dash in prose (use . , : or parentheses)", re.compile(r"—|\s–|–\s"), True),
    ("spaced double hyphen used as a dash", re.compile(r"(?<=\S) -- (?=\S)"), True),
    ("'not X but Y' contrast", re.compile(
        r"\bnot (?:just|only|merely|simply)\b|\bit'?s not\b[^.\n]{1,60}[,;] it'?s\b"
        r"|\bisn'?t about\b|\bthis (?:does not|doesn't) mean\b", I), True),
    ("'no es X, sino Y' contrast", re.compile(
        r"\bno (?:es|son|era|fue)? ?(?:s[oó]lo|solamente|simplemente|meramente)\b"
        r"|\bno (?:es|son|era|fue)\b[^.\n]{1,60}\bsino\b", I), True),
    ("chatbot wrapper", re.compile(
        r"\b(?:I hope this helps|great question|let me know if you'?d like|"
        r"you'?re absolutely right|espero que (?:esto )?(?:te |le )?(?:ayude|sirva)|"
        r"buena pregunta|tienes toda la raz[oó]n)\b", I), True),
    ("run-up before the point", re.compile(
        r"\b(?:here'?s the thing|let'?s (?:dive|break (?:this|it) down|explore)|"
        r"without further ado|quick note|the thing is|real talk|"
        r"vamos a (?:desglosar|profundizar)|sin m[aá]s pre[aá]mbulos)\b", I), False),
    ("saying that sounds deep", re.compile(
        r"\b(?:at its core|the real question is|what really matters|the heart of the matter|"
        r"en el fondo|la verdadera pregunta es|lo que realmente importa)\b", I), False),
    ("one-line closer", re.compile(
        r"^(?:that(?: is|'s) the (?:real )?(?:win|point|key)|that distinction matters|"
        r"let that sink in|read that again|eso es (?:lo (?:importante|clave)|la clave))\.?$",
        I | re.MULTILINE), False),
    ("stock AI word", re.compile(
        r"\b(?:delve|delves|delving|pivotal|crucial|robust|seamless(?:ly)?|leverag(?:e|es|ing)|"
        r"showcas(?:e|es|ing)|underscor(?:e|es|ing)|testament|tapestry|meticulous(?:ly)?|"
        r"intricate|vibrant|landscape|garner(?:s|ed)?|"
        r"crucial(?:es)?|robust[oa]s?|exhaustiv[oa]s?|minucios[oa]s?|sin fisuras|"
        r"(?:punto|aspecto|factor|pieza|elemento)s? clave|es clave)\b", I), False),
    ("'serves as' / 'stands as' instead of is/has", re.compile(
        r"\b(?:serves|stands|functions) as\b|\bfunciona como\b|\bse erige como\b", I), False),
]
BOLD_LABEL = re.compile(r"^\s*(?:[-*+]|\d+\.)\s+\*\*[^*\n]{1,40}?:?\*\*:?", re.MULTILINE)
MD_LINK = re.compile(r"\[([^\]\n]*)\]\([^)\n]*\)")
# Link text with no spaces that holds a slash or ends in a file extension (and maybe :line).
PATH_TEXT = re.compile(r"\S*/\S*|\S+\.[A-Za-z0-9]{1,8}(?::\d+)?")
# A cell holding only a dash, bounded by a pipe on at least one side. `| a — b |` stays prose.
_DASH_CELL = r"[ \t]*(?:[—–]+|-{2,})[ \t]*"
EMPTY_CELL = re.compile(rf"(?m)(?<=\|){_DASH_CELL}(?=\||$)|^{_DASH_CELL}(?=\|)")


def strip_code(text):
    """Drop fenced blocks, inline code, URLs and CLI flags so only prose is checked."""
    text = re.sub(r"(?ms)^\s*(```|~~~).*?^\s*\1[^\n]*$", "", text)
    # Placeholders, not empty strings, so `0001`–`0033` stays an unspaced range.
    text = re.sub(r"`[^`\n]*`", "CODE", text)
    text = re.sub(r"https?://\S+", "URL", text)
    return text


def strip_layout(prose):
    """Drop what is layout and not writing: link targets, link text that only names a path,
    and table cells that only hold a dash. Words in a link and dashes beside one stay."""
    prose = MD_LINK.sub(lambda m: "CODE" if PATH_TEXT.fullmatch(m.group(1)) else m.group(1), prose)
    return EMPTY_CELL.sub(" ", prose)


def find_tells(text, strong_only=False):
    prose = strip_code(text)
    written = strip_layout(prose)
    hits = []
    for label, rx, strong in CHECKS:
        if strong_only and not strong:
            continue
        for m in rx.finditer(written):
            start = written.rfind("\n", 0, m.start()) + 1
            end = written.find("\n", m.end())
            line = written[start:end if end != -1 else None].strip()
            hits.append(f"- {label}: \"{line[:140]}\"")
    # Counted before strip_layout: a label too long to match must not start matching
    # because its link target went away.
    if not strong_only and len(BOLD_LABEL.findall(prose)) >= 3:
        hits.append("- bold-label list (3+ items start with **Label:**); turn it into prose if the labels add nothing")
    seen, out = set(), []
    for h in hits:
        if h not in seen:
            seen.add(h)
            out.append(h)
    return out


FENCE = re.compile(r"(?ms)^\s*(```|~~~).*?^\s*\1[^\n]*$")
# The memory system's own index format: `- [Title](file.md) — hook`.
MEMORY_INDEX_DASH = re.compile(r"(?m)^(\s*- \[[^\]\n]*\]\([^)\n]*\)) — ")


def blank_fences(text):
    """Fenced blocks become spaces of the same length, so offsets still line up."""
    return FENCE.sub(lambda m: re.sub(r"[^\n]", " ", m.group(0)), text)


def in_context(fragment, path):
    """An edited fragment as it reads in the file: lines inside a fence there are code,
    even though the fragment alone carries no fence markers."""
    try:
        with open(path, encoding="utf-8") as f:
            whole = f.read()
    except (OSError, UnicodeDecodeError):
        return fragment
    at = whole.find(fragment)
    if not fragment or at == -1:
        return fragment
    return blank_fences(whole)[at:at + len(fragment)]


def written_text(tool_name, tool_input):
    path = tool_input.get("file_path", "")
    if tool_name == "Write":
        return tool_input.get("content", "")
    if tool_name == "Edit":
        return in_context(tool_input.get("new_string", ""), path)
    if tool_name == "MultiEdit":
        return "\n".join(in_context(e.get("new_string", ""), path)
                         for e in tool_input.get("edits", []))
    return ""


def is_memory_index(path):
    full = os.path.abspath(os.path.expanduser(path))
    return os.path.basename(full) == "MEMORY.md" and os.path.basename(os.path.dirname(full)) == "memory"


def is_prose_file(path):
    if not path:
        return False
    full = os.path.abspath(os.path.expanduser(path))
    if any(full.startswith(p) or full == p.rstrip("/") for p in SKIP_PATHS):
        return False
    if "/node_modules/" in full:
        return False
    # This plugin's skill quotes the tells. The hook runs from the install cache, so
    # its own location says nothing about where the repo copy being edited lives.
    if "/plugins/humanizer/skills/humanizer/" in full:
        return False
    # Agent working notes, never a deliverable: SDD ledgers and briefs under a
    # repo's git-ignored .superpowers/, and files in a session's scratchpad.
    if "/.superpowers/" in full:
        return False
    if full.startswith(("/private/tmp/claude-", "/tmp/claude-")):
        return False
    base = os.path.basename(full)
    return os.path.splitext(base)[1].lower() in PROSE_EXT or base == "COMMIT_EDITMSG"


def report(hits):
    shown = hits[:MAX_HITS]
    more = len(hits) - len(shown)
    return "\n".join(shown) + (f"\n- ...and {more} more" if more > 0 else "")


def mode_prompt():
    print(json.dumps({"hookSpecificOutput": {
        "hookEventName": "UserPromptSubmit", "additionalContext": REMINDER}}))


def mode_post(payload):
    tool_input = payload.get("tool_input") or {}
    path = tool_input.get("file_path", "")
    if not is_prose_file(path):
        return
    text = written_text(payload.get("tool_name", ""), tool_input)
    if is_memory_index(path):
        text = MEMORY_INDEX_DASH.sub(r"\1: ", text)
    hits = find_tells(text)
    if not hits:
        return
    print(json.dumps({
        "decision": "block",
        "reason": (
            f"Humanizer check on {os.path.basename(path)}: the text you just wrote has AI-writing tells. "
            "Rewrite those sentences now (keep every fact; quotations, titles and established "
            "project terms can stay):\n" + report(hits)),
    }))


# `git commit` or `gh pr create|edit` where a command starts (line start, or after
# ; & | ( or env assignments), with git's own -c/-C options allowed in between.
# A line that only mentions git and commit, such as a string in a script, is no call.
COMMIT_CALL = re.compile(
    r"(?m)(?:^|[;&|(])\s*(?:[A-Za-z_]\w*=\S*\s+)*"
    r"(?:git(?:\s+-[cC]\s+\S+)*\s+commit\b|gh\s+pr\s+(?:create|edit)\b)")


def file_text(path):
    """The file's prose, with the memory index's own dashes left alone."""
    with open(path, encoding="utf-8") as f:
        text = f.read()
    if is_memory_index(path):
        text = MEMORY_INDEX_DASH.sub(r"\1: ", text)
    return text


LEADING_CD = re.compile(r"^\s*cd\s+(?:\"([^\"]+)\"|'([^']+)'|(\S+))\s*(?:&&|;)")


MAX_PARENT_FILES = 500


def prose_form(line):
    """A line as the checks read it: inline code, URLs and link targets are placeholders,
    and the indent is gone. Two lines with the same form say the same thing in prose."""
    return strip_layout(strip_code(line)).strip()


def parent_prose(rev, files, takes_index):
    """What `rev`, a parent of the commit, already says, as prose forms: (the lines of every
    prose file the commit removes, {name: the lines `rev` has for a file the commit changes}).
    A moved or renamed file is one path removed and another added, so its text is already in
    `rev` however git pairs the two; and a line whose only change is inside a code span is no
    new writing. `files` is what commit_files gives. Both are empty when git cannot answer."""
    top, kept = files.top, files.tree + files.index
    gone = []
    base = ("diff", "--no-renames", "--name-only", "--diff-filter=D", "-z")
    try:
        if takes_index:
            gone += git_names(top, *base, *compared_to(rev, cached=True))
        for where, specs in files.trees:
            gone += git_names(where, *base, rev, "--", *specs)
        gone = [n for n in dict.fromkeys(gone) if is_prose_file(os.path.join(top, n))]
        names = list(dict.fromkeys(gone + kept))[:MAX_PARENT_FILES]
        texts = index_texts(top, names, rev=rev)
    except (OSError, ValueError, subprocess.SubprocessError):
        return set(), {}

    def forms(text):
        return {f for f in map(prose_form, text.split("\n")) if f}

    moved = set().union(*(forms(texts[n]) for n in gone if n in texts))
    return moved, {n: forms(texts[n]) for n in kept if n in texts}


def new_to_every_parent(files, names, cached):
    """{name: the line numbers that no parent of the commit has}. None when git can compare
    with no parent, such as in a repo with no commits: the whole file counts then."""
    diffs = [added_lines(files.top, names, cached, rev) for rev in files.parents]
    diffs = [lines for lines in diffs if lines is not None]
    if not diffs:
        return None
    return {name: set.intersection(*(lines.get(name, set()) for lines in diffs)) for name in names}


def scope_prose(where, takes_index, tree_specs, adds):
    """{(repo, name): the lines the commit would add} for one commit's prose files. The
    working tree's copy wins over the index's for a file a -a, a named path or an add
    will take. Fences are blanked over the whole file first, so an added line inside one
    stays code. Text already in a parent of the commit never comes back, so old tells cannot
    block: that covers the lines of a file the commit moves, which leave one path and arrive
    at another, and in a merge the text of the branches it brings in."""
    files = commit_files(where, takes_index, tree_specs, adds, is_prose_file)
    top, new, tree, index = files.top, files.new, files.tree, files.index
    cached, worked = new_to_every_parent(files, index, True), new_to_every_parent(files, tree, False)
    index_text = index_texts(top, index)
    said_by = [parent_prose(rev, files, takes_index) for rev in files.parents]
    out = {}
    for name in new + tree + index:
        path = os.path.join(top, name)
        try:
            if name in index:
                text = index_text[name]
                if is_memory_index(path):
                    text = MEMORY_INDEX_DASH.sub(r"\1: ", text)
            else:
                text = file_text(path)
        except (OSError, UnicodeDecodeError, KeyError):
            continue
        lines = cached if name in index else worked
        whole = name in new or lines is None
        said = set().union(*(moved | own.get(name, set()) for moved, own in said_by))
        if not whole or said:
            nuevas = None if whole else lines.get(name, set())
            crudas = text.split("\n")
            todas = blank_fences(text).split("\n")
            text = "\n".join(l for i, (l, cruda) in enumerate(zip(todas, crudas), 1)
                             if (nuevas is None or i in nuevas) and prose_form(cruda) not in said)
        out[top, name] = text
    return out


def staged_prose_files(cmd, payload):
    """(name, text) for every prose file the command's commits would take, cut down to the
    lines they add. When git cannot answer for a commit, that commit's files are not read."""
    found = {}
    for scope in commit_scopes(cmd, payload):
        try:
            found.update(scope_prose(*scope))
        except (OSError, ValueError, subprocess.SubprocessError):
            continue
    return [(name, text) for (_, name), text in found.items()]


def deny(reason):
    print(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "deny",
        "permissionDecisionReason": reason,
    }}))


# A commit message, or a PR title or body, given inline as the option's word, which
# may be stuck to a short option (-m"Fix" or -mFix).
INLINE_TEXT = re.compile(
    r"(?<!\S)(?:-[mtb]|--(?:message|title|body)(?![\w-])|-[a-ln-zA-Z]+m)(?:=|\s*)("
    + SHELL_WORD + ")")
# One read from a file; `-` is stdin, which a heredoc or here-string feeds.
TEXT_FILE = re.compile(r"(?<!\S)(?:-F|--file|--body-file)(?:=|\s*)(" + SHELL_WORD + ")")
# A file the command writes (`> file`), whose contents the hook would read stale.
WRITTEN_FILE = re.compile(r">\s*(" + SHELL_WORD + ")")
# The folder a `git -C` names, which the commit's paths are relative to.
GIT_C = re.compile(r"(?<!\S)git(?:\s+-c\s+\S+)*\s+-C\s+(" + SHELL_WORD + ")")


def message_call(words):
    """Whether a step is a `git commit` or a `gh pr create|edit`."""
    while words and ENV_WORD.match(words[0]):
        words = words[1:]
    if words[:1] == ["gh"]:
        return words[1:2] == ["pr"] and words[2:3] in (["create"], ["edit"])
    call = words and git_call(words, ".")
    return bool(call) and call[1] == "commit"


def message_files(words):
    """The files a commit or PR step reads its text from (-F, --file, --body-file)."""
    names = set()
    for k, word in enumerate(words):
        if word in ("-F", "--file", "--body-file"):
            names.update(words[k + 1:k + 2])
        elif word.startswith(("--file=", "--body-file=")):
            names.add(word.split("=", 1)[1])
        elif word.startswith("-F"):
            names.add(word[2:])
    return {os.path.normpath(n) for n in names if n != "-"}


def fed_bodies(cmd):
    """(label, text) for each heredoc and here-string body that feeds a commit or PR.
    A body feeds one when its mark sits in a pipeline that holds the commit or PR call
    (`git commit -F - <<EOF`, `cat <<EOF | git commit -F -`), or in a pipeline that
    writes with > or >> a file such a call reads with -F, --file or --body-file
    (`cat > m.txt <<EOF` and then `git commit -F m.txt`). A body inside a `$( )` counts
    too when the command has a commit or PR call, since a variable can carry it there
    (`msg=$(cat <<EOF)` and then `git commit -m "$msg"`). Any other body, such as a
    script fed to `python3 - <<EOF`, is not message text. A body in a brace group piped
    to the call (`{ cat <<EOF; } | git commit -F -`) is a known miss. When the command
    cannot be split into pipelines every body counts, as before this rule."""
    bodies = []
    pipes = shell_pipelines(cmd, bodies)
    if pipes is None:
        return [(label, text) for _, label, text in bodies]
    calls = [step for steps, *_ in pipes for step in steps if message_call(step)]
    read = set().union(*map(message_files, calls))
    feeds = [any(map(message_call, steps)) or (bool(calls) and in_sub)
             or bool(read & {os.path.normpath(w) for w in written})
             for steps, written, _, in_sub in pipes]
    out = []
    for at, label, text in bodies:
        owner = next(k for k, (_, _, end, _) in enumerate(pipes) if at <= end)
        if feeds[owner]:
            out.append((label, text))
    return out


def message_texts(cmd, payload):
    """(label, text) for each message a commit or PR command carries: the words given
    inline, the heredoc and here-string bodies that feed the call (see fed_bodies), and
    the files it names, read from disk. A relative file is taken from the folder `git
    -C` names, else where a leading `cd` goes, else the hook's cwd; a `cd` later in the
    command is not followed, and a file that cannot be read is skipped. A file the
    command itself writes is skipped too: what is on disk is stale, and the body written
    is scanned as a heredoc or a word."""
    texts = [("the message", unquote(m.group(1))) for m in INLINE_TEXT.finditer(cmd)]
    texts += fed_bodies(cmd)
    written = {os.path.normpath(unquote(m.group(1))) for m in WRITTEN_FILE.finditer(cmd)}
    cwd = os.path.expanduser(payload.get("cwd") or ".")
    cd = LEADING_CD.match(cmd)
    if cd:
        cwd = os.path.join(cwd, os.path.expanduser(next(g for g in cd.groups() if g)))
    for m in TEXT_FILE.finditer(cmd):
        name = unquote(m.group(1))
        if name == "-" or os.path.normpath(name) in written:
            continue
        base = cwd
        git_c = GIT_C.search(cmd, 0, m.start())
        if git_c:
            base = os.path.join(cwd, os.path.expanduser(unquote(git_c.group(1))))
        path = os.path.join(base, os.path.expanduser(name))
        try:
            with open(path, encoding="utf-8") as f:
                texts.append((path, f.read(200_000)))
        except (OSError, ValueError):  # ValueError covers bad UTF-8 and a NUL in the name
            pass
    return texts


def mode_commit(payload):
    cmd = (payload.get("tool_input") or {}).get("command", "")
    skeleton = command_skeleton(cmd)
    # Unscannable: a false deny beats a missed check, so match the raw command.
    call = COMMIT_CALL.search(cmd if skeleton is None else skeleton)
    if not call:
        return
    if re.search(r"(?:^|\s)HUMANIZER_OK=1\s", cmd):
        return
    if skeleton is None:
        # No message can be picked out of a command that cannot be scanned, so the
        # whole of it is read, flags aside.
        texts = [("the command", re.sub(r"(?<!\S)--?[A-Za-z][\w-]*", " ", cmd))]
    else:
        texts = message_texts(cmd, payload)
    blocks = []
    for label, text in texts:
        hits = find_tells(text, strong_only=True)
        if hits:
            blocks.append(f"{label}:\n" + report(hits))
    if blocks:
        deny("Humanizer check: the commit message or PR body has AI-writing tells. Rewrite it and run "
             "the command again (prefix HUMANIZER_OK=1 only if a tell is a deliberate quotation):\n"
             + "\n".join(blocks))
        return
    if "commit" not in call.group(0):
        return
    blocks = []
    for name, staged in staged_prose_files(cmd, payload):
        file_hits = find_tells(staged)
        if file_hits:
            blocks.append(f"{name}:\n" + report(file_hits))
    if blocks:
        deny("Humanizer check: a line this commit adds to a staged file has AI-writing tells. Rewrite "
             "those sentences, stage the file again and run the commit again (keep every fact; prefix "
             "HUMANIZER_OK=1 only if the tells are quotations):\n" + "\n".join(blocks))


def transcript_closing_text(path):
    """The closing message read from the end of the transcript, for a Claude Code that
    sends no last_assistant_message. The file can lag behind the conversation, so only
    assistant text at its very end counts: a tail ending in a tool call or in anything
    from the user means the closing message is not there yet, and gives nothing."""
    try:
        with open(os.path.expanduser(path), encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except OSError:
        return ""
    parts = []
    for line in reversed(lines):
        try:
            record = json.loads(line)
        except ValueError:
            continue
        if not isinstance(record, dict) or record.get("isSidechain"):
            continue
        if record.get("type") == "user":
            break
        if record.get("type") != "assistant":
            continue
        content = (record.get("message") or {}).get("content")
        blocks = content if isinstance(content, list) else []
        if any(b.get("type") == "tool_use" for b in blocks):
            break
        parts[:0] = [b.get("text", "") for b in blocks if b.get("type") == "text"]
    return "\n".join(parts)


def closing_message(payload):
    """The field first: the docs say the transcript may not hold the message at Stop time.
    An empty field is an answer (the turn ended with no text), so only a missing one falls back."""
    text = payload.get("last_assistant_message")
    if isinstance(text, str):
        return text
    return transcript_closing_text(payload.get("transcript_path") or "")


def mode_stop(payload):
    # Set when another Stop hook sent the turn back: this message's turn was already checked.
    if payload.get("stop_hook_active"):
        return
    hits = find_tells(closing_message(payload))
    if hits:
        print(json.dumps({"systemMessage": "Humanizer check on the closing message:\n" + report(hits)}))


def mode_file(path):
    try:
        hits = find_tells(file_text(path))
    except (OSError, UnicodeDecodeError) as exc:
        print(f"cannot read {path}: {exc}", file=sys.stderr)
        return 2
    if hits:
        print(f"{path}:\n" + report(hits))
        return 1
    return 0


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    if mode == "prompt":
        mode_prompt()
        return
    if mode == "file":
        if len(sys.argv) < 3:
            print("usage: humanizer_check.py file PATH", file=sys.stderr)
            sys.exit(2)
        sys.exit(mode_file(sys.argv[2]))
    try:
        payload = json.load(sys.stdin)
    except (ValueError, OSError):
        return
    if mode == "post":
        mode_post(payload)
    elif mode == "commit":
        mode_commit(payload)
    elif mode == "stop":
        mode_stop(payload)


if __name__ == "__main__":
    main()
