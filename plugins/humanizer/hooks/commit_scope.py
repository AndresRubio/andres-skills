"""Which files and lines a `git commit` in a Bash command would take.

Shared by the humanizer and slop-guard mods. Each plugin installs as its own folder and
cannot import from another, so each carries this file, and a test in each fails when the
two copies differ. Change both in the same commit and bump both versions.

The module reads a command without running it: it splits the command into simple
commands (quotes, heredocs, here-strings, pipelines), follows `cd` and `git -C`, reads the
options of `git commit` and `git add`, and asks git which lines the commit adds. A commit
that ends a merge has several parents, and it adds only what none of them has.
"""
import codecs
import os
import re
import subprocess
from collections import namedtuple


# One shell word: plain characters, backslash escapes and quoted runs.
SHELL_WORD = r"""(?:[^\s"'\\;&|()<>]|\\.|"(?:[^"\\]|\\.)*"|'[^']*'|\$'(?:[^'\\]|\\.)*')+"""
# The next token of a command: what ends a step, a redirect (2>&1, >, <<<), or a word.
SHELL_TOKEN = re.compile(r"[ \t]*(?:(\n|&&|\|\||[;&|()])|(\d*(?:<<<|[<>]+&?))|(" + SHELL_WORD + "))")
ENV_WORD = re.compile(r"[A-Za-z_]\w*=")
HERE_STRING = re.compile(r"<<<\s*(" + SHELL_WORD + ")")
HEREDOC = re.compile(r"""<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|([^\s;&|()<>'"]+))""")


def unquote(word):
    """The text a shell word stands for, its quotes and backslashes taken off."""
    out, i, n = [], 0, len(word)
    while i < n:
        c = word[i]
        if c == "\\" and i + 1 < n:
            out.append(word[i + 1])
            i += 2
        elif word.startswith("$'", i):
            j = i + 2
            while j < n and word[j] != "'":
                j += 2 if word[j] == "\\" else 1
            raw = word[i + 2:j]
            try:
                # Non-ASCII text becomes \uXXXX first, so a dash survives the decode.
                out.append(raw.encode("latin-1", "backslashreplace").decode("unicode_escape"))
            except UnicodeDecodeError:
                out.append(raw)
            i = j + 1
        elif c == "'":
            j = word.find("'", i + 1)
            j = n if j == -1 else j
            out.append(word[i + 1:j])
            i = j + 1
        elif c == '"':
            j = i + 1
            while j < n and word[j] != '"':
                if word[j] == "\\" and j + 1 < n and word[j + 1] in '"\\$`':
                    out.append(word[j + 1])
                    j += 2
                else:
                    out.append(word[j])
                    j += 1
            i = j + 1
        else:
            out.append(c)
            i += 1
    return "".join(out)


def command_skeleton(cmd, bodies=None, keep_words=False):
    """The command with every quoted string turned into Q, escaped characters into _,
    line continuations into a space and heredoc bodies dropped, so COMMIT_CALL sees
    only real command starts. A heredoc body is never read as a command, whatever
    command takes it (so `bash <<EOF` holding a commit is not caught, like `bash -c`).
    When `bodies` is a list, each heredoc and here-string goes into it in order as
    (offset, label, text). The offset is where its `<<` or `<<<` mark sits in the
    returned text, so shell_pipelines can tell which command the body feeds. With
    `keep_words` quoted strings and escapes stay as written and the heredoc marks go,
    which leaves the shell words for shell_steps.
    Returns None when the command cannot be scanned (an unclosed quote or heredoc)."""
    out, pending, i, n = [], [], 0, len(cmd)
    while i < n:
        c = cmd[i]
        if c == "\\":
            out.append(" " if cmd[i + 1:i + 2] == "\n" else cmd[i:i + 2] if keep_words else "_")
            i += 2
        elif c == "'" or cmd.startswith("$'", i):
            j = i + (2 if c == "$" else 1)
            while j < n and cmd[j] != "'":
                j += 2 if c == "$" and cmd[j] == "\\" else 1
            if j >= n:
                return None
            out.append(cmd[i:j + 1] if keep_words else "Q")
            i = j + 1
        elif c == '"':
            j = i + 1
            while j < n and cmd[j] != '"':
                j += 2 if cmd[j] == "\\" else 1
            if j >= n:
                return None
            out.append(cmd[i:j + 1] if keep_words else "Q")
            i = j + 1
        elif cmd.startswith("<<<", i):  # a here-string: its word is scanned as usual
            if bodies is not None and (m := HERE_STRING.match(cmd, i)):
                bodies.append((len("".join(out)), "the here-string", unquote(m.group(1))))
            out.append("<<<")
            i += 3
        elif c == "<" and (m := HEREDOC.match(cmd, i)):
            word = next(w for w in m.group(2, 3, 4) if w is not None).replace("\\", "")
            pending.append((word, m.group(1) == "-", len("".join(out))))
            out.append("" if keep_words else "H")
            i = m.end()
        elif c == "\n" and pending:
            # The heredoc bodies start on the next line, one after the other.
            i += 1
            for word, strip_tabs, at in pending:
                lines = []
                while True:
                    end = cmd.find("\n", i)
                    line = cmd[i:end if end != -1 else n]
                    i = end + 1 if end != -1 else n
                    if strip_tabs:
                        line = line.lstrip("\t")
                    if line == word:
                        break
                    if end == -1:
                        return None
                    lines.append(line)
                if bodies is not None:
                    bodies.append((at, "the heredoc", "\n".join(lines)))
            pending = []
            out.append("\n")
        else:
            out.append(c)
            i += 1
    return None if pending else "".join(out)


def shell_pipelines(cmd, bodies=None):
    """The pipelines of `cmd` in order, as (steps, files written, end, in a substitution).
    A pipeline is the simple commands that `|` joins, up to the next newline, `;`, `&&`,
    `||`, `&` or parenthesis; a `|` at the end of a line carries on to the next line. Each
    step is its list of unquoted words, with redirects and comments dropped. The files
    written are the targets of `>` and `>>`. `end` is the offset in the keep_words
    skeleton where the pipeline stops, which places the heredoc offsets that `bodies`
    receives as in command_skeleton. The last field is true when the innermost open
    parenthesis around the pipeline is a `$(`, so its output may become a variable.
    None when the command cannot be scanned."""
    text = command_skeleton(cmd, bodies, keep_words=True)
    if text is None:
        return None
    pipes, steps, written, opened = [], [[]], set(), []
    pos, redirect_to, piped, dollar_at = 0, None, False, -1
    while pos < len(text):
        m = SHELL_TOKEN.match(text, pos)
        if not m:
            if text[pos:].strip():
                return None
            break
        pos = m.end()
        operator, redirect, word = m.groups()
        if operator:
            redirect_to = None
            if operator == "|":
                steps.append([])
            elif not (piped and operator in "\n&"):  # `|&` and a `|` ending a line go on
                pipes.append((steps, written, m.start(1), bool(opened) and opened[-1]))
                steps, written = [[]], set()
            piped = operator == "|" or (piped and operator == "\n")
            # Each open parenthesis notes whether a `$` sits right before it.
            if operator == "(":
                opened.append(dollar_at == m.start(1))
            elif operator == ")" and opened:
                opened.pop()
            dollar_at = -1
            continue
        piped = False
        dollar_at = pos if word and word.endswith("$") else -1
        if redirect:
            redirect_to = redirect.lstrip("0123456789")
        elif redirect_to is not None:
            if redirect_to in (">", ">>"):
                written.add(unquote(word))
            redirect_to = None
        elif word.startswith("#"):
            end = text.find("\n", pos)
            pos = end if end != -1 else len(text)
        else:
            steps[-1].append(unquote(word))
    pipes.append((steps, written, len(text), bool(opened) and opened[-1]))
    return pipes


def shell_steps(cmd):
    """Each simple command in `cmd`, in order, as its list of unquoted words, with
    redirects and comments dropped. None when the command cannot be scanned."""
    pipes = shell_pipelines(cmd)
    if pipes is None:
        return None
    return [step for steps, *_ in pipes for step in steps if step]


def expands(word):
    """A word the shell fills in, so the hook cannot know what it will be."""
    return "$" in word or "`" in word


def git_call(words, cwd):
    """(folder, subcommand, its arguments) for a git command, else None."""
    if words[0] != "git":
        return None
    i = 1
    while i < len(words):
        word = words[i]
        if word == "-C":
            cwd = os.path.join(cwd, os.path.expanduser(words[i + 1])) if i + 1 < len(words) else cwd
            i += 2
        elif word == "-c":
            i += 2
        elif word.startswith("-"):
            i += 1
        else:
            return cwd, word, words[i + 1:]
    return None


# Options of `git commit` that take the next word as their value.
COMMIT_LONG_VALUES = {"--message", "--file", "--author", "--date", "--template", "--reuse-message",
                      "--reedit-message", "--fixup", "--squash", "--trailer", "--cleanup",
                      "--pathspec-from-file"}
COMMIT_SHORT_VALUES = "mFCct"
# Short options whose optional value can only be stuck to them.
COMMIT_SHORT_STUCK = "Su"


def commit_options(args):
    """(-a or --all given, the paths named, -i or --include given) for `git commit`."""
    takes_all, include, paths, i = False, False, [], 0
    while i < len(args):
        word = args[i]
        i += 1
        if word == "--":
            paths += args[i:]
            break
        if word.startswith("--"):
            takes_all = takes_all or word == "--all"
            include = include or word == "--include"
            if word in COMMIT_LONG_VALUES:
                i += 1
        elif word.startswith("-") and len(word) > 1:
            for k, letter in enumerate(word[1:], 2):
                takes_all = takes_all or letter == "a"
                include = include or letter == "i"
                if letter in COMMIT_SHORT_VALUES:
                    # A value stuck to the letter (-mFix) leaves the next word alone.
                    i += 0 if k < len(word) else 1
                    break
                if letter in COMMIT_SHORT_STUCK:
                    break
        else:
            paths.append(word)
    return takes_all, paths, include


def add_options(args):
    """(tracked files only, pathspecs) for `git add`, or None when it stages nothing."""
    tracked_only, whole, specs, literal = False, False, [], False
    for word in args:
        if literal or not word.startswith("-") or word == "-":
            specs.append(":/" if expands(word) else word)
        elif word == "--":
            literal = True
        elif word == "--dry-run":
            return None
        elif word.startswith("--"):
            tracked_only = tracked_only or word == "--update"
            whole = whole or word == "--all" or word.startswith("--pathspec-from-file")
        else:
            if "n" in word:
                return None
            tracked_only = tracked_only or "u" in word
            whole = whole or "A" in word
    if not specs and (whole or tracked_only):
        specs = [":/"]
    return (tracked_only, specs) if specs else None


def commit_scopes(cmd, payload):
    """One (folder, takes the index, working-tree pathspecs, earlier adds) for each commit
    in the command, following `cd` and `git -C`. A `git add` runs after this hook, so what
    it will stage has to be worked out here; each add is (folder, tracked only, pathspecs).
    A command that cannot be read counts as a plain commit in the hook's cwd."""
    start = cwd = os.path.expanduser(payload.get("cwd") or os.getcwd())
    scopes, adds = [], []
    for words in shell_steps(cmd) or []:
        while words and ENV_WORD.match(words[0]):
            words = words[1:]
        if not words:
            continue
        if words[0] == "cd":
            targets = [w for w in words[1:] if not w.startswith("-")]
            if targets and not expands(targets[0]):
                cwd = os.path.join(cwd, os.path.expanduser(targets[0]))
            continue
        call = git_call(words, cwd)
        if call is None:
            continue
        where, subcommand, args = call
        if subcommand == "add":
            add = add_options(args)
            if add:
                adds.append((where, *add))
        elif subcommand == "commit":
            takes_all, named, include = commit_options(args)
            # A word that is no file on disk is no path: a message whose inner quotes
            # split it can leave stray words behind.
            paths = [p for p in named if os.path.exists(os.path.join(where, p))]
            tree = [":/"] if takes_all else paths
            scopes.append((where, takes_all or include or not paths, tree, list(adds)))
    return scopes or [(start, True, [], [])]


def run_git(where, *args, stdin=None):
    """Stdout of `git -C where args`, as bytes. Raises when git fails."""
    return subprocess.run(["git", "-C", where, *args], input=stdin, capture_output=True,
                          timeout=5, check=True).stdout


def git_names(where, *args):
    """The NUL-separated file names a git command prints."""
    return [n for n in run_git(where, *args).decode("utf-8", "replace").split("\0") if n]


def git_top(where):
    return run_git(where, "rev-parse", "--show-toplevel").decode("utf-8", "replace").strip()


def commit_parents(where):
    """(the repo root, the parents of the next commit made there). HEAD is the first. While a
    merge waits to be committed MERGE_HEAD holds the others, one line for each branch."""
    out = run_git(where, "rev-parse", "--show-toplevel", "--git-path", "MERGE_HEAD")
    top, merge_head = out.decode("utf-8", "replace").rstrip("\n").rsplit("\n", 1)
    try:
        with open(os.path.join(where, merge_head), encoding="ascii") as f:
            return top, ["HEAD", *f.read().split()]
    except FileNotFoundError:
        return top, ["HEAD"]


def compared_to(rev, cached):
    """The arguments that make `git diff` compare `rev` with the index (`cached`) or with the
    working tree. For the index HEAD goes without saying: git then reads a repo with no
    commits as an empty one, and fails there when HEAD is named."""
    if not cached:
        return [rev]
    return ["--cached"] if rev == "HEAD" else ["--cached", rev]


def in_every(lists):
    """The items that are in every one of the lists, in the order of the first."""
    first, *rest = lists
    rest = [set(other) for other in rest]
    return [item for item in first if all(item in other for other in rest)]


def changed_names(where, specs, rev="HEAD"):
    """Files under `specs` whose working copy differs from `rev`, named from the repo root.
    A repo with no commits has no HEAD, so there the index and the working tree are asked."""
    base = ("diff", "--name-only", "--diff-filter=ACMR", "-z")
    try:
        return git_names(where, *base, rev, "--", *specs)
    except subprocess.CalledProcessError:
        return git_names(where, *base, "--cached", "--", *specs) + git_names(where, *base, "--", *specs)


def diff_path(field):
    """The file name in a diff's `+++ b/name` line. Git quotes a name with odd characters
    and puts a tab after one with spaces."""
    field = field.rstrip("\t")
    if field.startswith('"'):
        field = codecs.escape_decode(field[1:-1].encode())[0].decode("utf-8", "replace")
    return field[2:] if field.startswith("b/") else field


def added_lines(top, names, cached, rev="HEAD"):
    """{name: the new-file line numbers that `rev` does not have} from one -U0 diff with it
    (of the index with `cached`, of the working tree without). None when the diff cannot be
    read, such as a repo with no commits: the whole file counts then."""
    if not names:
        return {}
    try:
        raw = run_git(top, "-c", "core.quotepath=off", "--literal-pathspecs", "diff", "-U0", "--no-color",
                      "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/",
                      *compared_to(rev, cached), "--", *names).decode("utf-8", "replace")
    except (OSError, subprocess.SubprocessError):
        return None
    lineas, actual, in_header = {}, None, False
    # Every line of a hunk has a prefix, so these three shapes only match real headers.
    for line in raw.split("\n"):
        if line.startswith("diff --git "):
            actual, in_header = None, True
        elif in_header and line.startswith("+++ "):
            actual = diff_path(line[4:])
            lineas[actual] = set()
        elif line.startswith("@@"):
            in_header = False
            m = re.match(r"@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@", line)
            if m and actual is not None:
                inicio = int(m.group(1))
                cuantas = 1 if m.group(2) is None else int(m.group(2))
                lineas[actual].update(range(inicio, inicio + cuantas))
    return lineas


def index_texts(top, names, rev=""):
    """{name: its text in the index, or in `rev`} from one `git cat-file --batch`. A name
    holding a newline cannot be asked for this way and is left out."""
    names = [n for n in names if "\n" not in n]
    if not names:
        return {}
    raw = run_git(top, "cat-file", "--batch", stdin="".join(f"{rev}:{n}\n" for n in names).encode())
    texts, pos = {}, 0
    for name in names:
        end = raw.index(b"\n", pos)
        header = raw[pos:end].split(b" ")
        pos = end + 1
        if len(header) == 3 and header[1] == b"blob":
            size = int(header[2])
            texts[name] = raw[pos:pos + size].decode("utf-8", "replace")
            pos += size + 1
    return texts


CommitFiles = namedtuple("CommitFiles", "top new tree index trees parents")


def commit_files(where, takes_index, tree_specs, adds, wanted):
    """The files one commit would take, from one scope of commit_scopes, as names from the
    repo root: `new` are untracked files an earlier `git add` stages, `tree` the changed
    files whose working copy the commit takes (-a, a named path, an add), `index` the
    staged ones. A name sits in one list only, the first of those three that has it.
    `wanted(path)` picks the files the caller checks. `trees` are the (folder, specs)
    whose working-tree changes the commit takes. `parents` are the commits it will follow
    (see commit_parents); a file that is the same in one of them is in no list, since a merge
    takes it as that parent has it. Raises when git cannot answer."""
    top, parents = commit_parents(where)
    index, new = [], []
    trees = [(where, tree_specs)] if tree_specs else []
    if takes_index:
        index = in_every([git_names(top, "diff", "--name-only", "--diff-filter=ACMR", "-z",
                                    *compared_to(rev, cached=True)) for rev in parents])
    for add_where, tracked_only, specs in adds:
        if git_top(add_where) != top:
            continue
        trees.append((add_where, specs))
        if not tracked_only:
            new += git_names(add_where, "ls-files", "-o", "--exclude-standard", "--full-name", "-z", "--", *specs)

    since = [[n for folder, specs in trees for n in changed_names(folder, specs, rev)] for rev in parents]
    # The commit takes the working copy of all these, so what the index has of them is stale,
    # also when the working copy is the same as in one parent and adds nothing.
    replaced = set().union(*since)

    def pick(names, *taken):
        return [n for n in dict.fromkeys(names)
                if wanted(os.path.join(top, n)) and not any(n in t for t in taken)]

    new = pick(new)
    tree = pick(in_every(since), new)
    index = pick(index, new, replaced)
    return CommitFiles(top, new, tree, index, trees, parents)
