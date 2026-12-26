"""Tests for humanizer_check.py. Run: python3 plugins/humanizer/tests/test_humanizer_check.py

Each test feeds the hook the payload Claude Code would send and reads what it prints:
nothing means "let it through", JSON means "block" (post) or "deny" (commit).
"""
import contextlib
import importlib.util
import io
import json
import os
import subprocess
import tempfile
import unittest
from unittest import mock

_HOOKS =os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "hooks")
_RUTA = os.path.join(_HOOKS, "humanizer_check.py")
_spec = importlib.util.spec_from_file_location("humanizer_check", _RUTA)
hc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(hc)


def salida(funcion, payload):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        funcion(payload)
    return buf.getvalue().strip()


def commit(cmd):
    return salida(hc.mode_commit, {"tool_input": {"command": cmd}})


class Commit(unittest.TestCase):
    def test_a_real_commit_with_a_dash_is_denied(self):
        self.assertIn("deny", commit('git commit -m "one thing -- another"'))

    def test_a_commit_with_identity_flags_after_cd_is_denied(self):
        cmd = 'cd repo && git -c user.name=A -c user.email=a@b commit -q -m "x -- y"'
        self.assertIn("deny", commit(cmd))

    def test_a_commit_message_from_a_heredoc_is_checked(self):
        cmd = "git commit -q -F - <<'EOF'\nA line — with a dash\nEOF"
        self.assertIn("deny", commit(cmd))

    def test_a_pr_body_is_checked(self):
        self.assertIn("deny", commit('gh pr create --body "it is — done"'))

    def test_humanizer_ok_lets_a_quotation_through(self):
        self.assertEqual("", commit('HUMANIZER_OK=1 git commit -m "a — b"'))

    def test_a_script_that_mentions_git_and_commit_on_one_line_is_not_a_commit(self):
        # 2026-10-21: a python heredoc writing an AGENTS.md line was denied.
        cmd = ("python3 - <<'EOF'\n"
               'l = "git config core.hooksPath .githooks   # runs ruff and mypy before each commit"\n'
               'm = "uv run python -m tests.apoyo.mutar F V N -- tests/x.py"\n'
               "EOF")
        self.assertEqual("", commit(cmd))

    def test_git_log_grepping_for_commit_is_not_a_commit(self):
        self.assertEqual("", commit('git log --grep "commit -- x" --oneline'))


class CommitQuoting(unittest.TestCase):
    """Whether a command is a commit call is read with quotes and heredoc bodies taken
    out; the text checked for tells is still the whole command."""

    def test_a_python_one_liner_printing_a_commit_payload_is_not_a_commit(self):
        # 2026-10-21: denied because `&& git -c ... commit` sat inside the single quotes.
        cmd = ("python3 -c 'import json; print(json.dumps({\"tool_input\": {\"command\": "
               "\"cd r && git -c user.name=A commit -m \\\"a — b\\\"\"}}))'")
        self.assertEqual("", commit(cmd))

    def test_echo_mentioning_git_commit_is_not_a_commit(self):
        self.assertEqual("", commit('echo "run git commit later -- maybe"'))

    def test_a_command_start_inside_double_quotes_is_not_a_commit(self):
        self.assertEqual("", commit('echo "done; git commit -m later -- maybe"'))

    def test_the_quote_escape_idiom_does_not_throw_the_scanner_off(self):
        self.assertEqual("", commit("echo 'it'\\''s; git commit -- later'"))

    def test_a_dollar_single_quoted_string_is_not_a_command(self):
        self.assertEqual("", commit("printf $'a\\'; git commit -- b\\n'"))

    def test_bash_dash_c_is_out_of_scope(self):
        # The inner command is a commit, but the hook does not look inside bash -c
        # strings (it never did). Recorded here so a change is deliberate.
        self.assertEqual("", commit("bash -c 'git commit -m \"a — b\"'"))

    def test_a_heredoc_body_line_starting_with_git_commit_is_not_a_command(self):
        # Heredoc bodies are never read as commands, whatever command takes them.
        cmd = "cat > notes.txt <<'EOF'\ngit commit -m \"a — b\"\nEOF"
        self.assertEqual("", commit(cmd))

    def test_an_unquoted_heredoc_delimiter_is_checked(self):
        self.assertIn("deny", commit("git commit -q -F - <<EOF\nA line — with a dash\nEOF"))

    def test_a_double_quoted_heredoc_delimiter_is_checked(self):
        self.assertIn("deny", commit('git commit -q -F - <<"EOF"\nA line — with a dash\nEOF'))

    def test_a_tab_stripping_heredoc_is_checked(self):
        self.assertIn("deny", commit("git commit -q -F - <<-EOF\n\tA line — with a dash\n\tEOF"))

    def test_a_commit_after_a_heredoc_is_still_a_commit(self):
        cmd = "cat > f <<'EOF'\nnotes\nEOF\ngit commit -m \"a — b\""
        self.assertIn("deny", commit(cmd))

    def test_a_message_from_cat_heredoc_with_quotes_inside_is_checked(self):
        cmd = "git commit -m \"$(cat <<'EOF'\nSay \"hi\" — now, it's done\nEOF\n)\""
        self.assertIn("deny", commit(cmd))

    def test_escaped_double_quotes_in_a_message_are_checked(self):
        self.assertIn("deny", commit('git commit -m "say \\"hi\\" — now"'))

    def test_a_commit_in_command_substitution_is_a_commit(self):
        self.assertIn("deny", commit('x=$(git commit -m "a — b")'))

    def test_a_commit_in_a_subshell_is_a_commit(self):
        self.assertIn("deny", commit('(cd r && git commit -m "a — b")'))

    def test_a_line_continuation_between_git_and_commit_is_a_commit(self):
        self.assertIn("deny", commit('git \\\n  commit -m "a — b"'))

    def test_a_here_string_is_not_a_heredoc(self):
        self.assertEqual("", commit('cat <<<"x; git commit -- y"'))

    def test_unbalanced_quotes_fall_back_to_the_plain_match(self):
        self.assertIn("deny", commit('git commit -m "a — b'))


class CommitHeredocOwner(unittest.TestCase):
    """A heredoc or here-string is message text only when it feeds the commit or PR call:
    it sits in the call's own pipeline, or in a pipeline that writes the file the call
    reads with -F or --body-file. A script fed to python3 in the same command is not."""

    PY = "python3 - <<'PY'\nprint('one — two')\nPY\n"

    def setUp(self):
        self.carpeta = tempfile.mkdtemp()

    def escribir(self, nombre, texto):
        with open(os.path.join(self.carpeta, nombre), "w") as f:
            f.write(texto)

    def commit(self, cmd):
        """The hook's output with its dashes written out, so a report can be searched
        for the line it quotes. json.dumps alone would print them as \\u2014."""
        out = salida(hc.mode_commit, {"tool_input": {"command": cmd}, "cwd": self.carpeta})
        return json.dumps(json.loads(out), ensure_ascii=False) if out else out

    def test_a_python_heredoc_next_to_a_commit_file_is_not_the_message(self):
        # 2026-11-06: refused over a dash in a patch script; the message was in cm.txt.
        self.escribir("cm.txt", "Fix the gate\n")
        self.assertEqual("", self.commit(self.PY + "git commit -F cm.txt"))

    def test_the_commit_file_on_disk_is_still_read(self):
        self.escribir("cm.txt", "Fix the gate -- at last\n")
        out = self.commit(self.PY + "git commit -F cm.txt")
        self.assertIn("deny", out)
        self.assertIn("cm.txt", out)
        self.assertNotIn("one — two", out)

    def test_other_heredocs_are_not_the_message(self):
        for cmd in ("node - <<'EOF'\nconsole.log('a — b')\nEOF\ngit commit -m 'Fix it'",
                    "tee other.txt <<'EOF'\na — b\nEOF\ngit commit -m 'Fix it'",
                    "cat > other.txt <<'EOF'\na — b\nEOF\ngit commit -F - <<<'Fix it'",
                    "sort <<'EOF' | uniq && git commit -m 'Fix it'\na — b\nEOF"):
            with self.subTest(cmd=cmd):
                self.assertEqual("", self.commit(cmd))

    def test_a_heredoc_feeding_the_commit_is_the_message(self):
        for cmd in ("git commit -F - <<'EOF'\nFix — it\nEOF",
                    "cat <<'EOF' | git commit -F -\nFix — it\nEOF",
                    "cat <<'EOF' |\nFix — it\nEOF\n  git commit -F -",
                    "gh pr create --title 'Fix it' --body-file - <<'EOF'\nA body — dashed\nEOF"):
            with self.subTest(cmd=cmd):
                self.assertIn("the heredoc:", self.commit(cmd))

    def test_a_heredoc_writing_the_file_the_commit_reads_is_read_not_the_disk(self):
        self.escribir("m.txt", "A clean old message\n")
        for cmd in ("cat > m.txt <<'EOF' && git commit -F m.txt\nFix — it\nEOF",
                    "cat <<'EOF' > ./m.txt\nFix — it\nEOF\ngit commit --file=m.txt",
                    "cat >> m.txt <<'EOF'\nFix — it\nEOF\ngh pr edit 5 --body-file m.txt"):
            with self.subTest(cmd=cmd):
                out = self.commit(cmd)
                self.assertIn("the heredoc:", out)
                self.assertNotIn(os.path.join(self.carpeta, "m.txt"), out)

    def test_only_the_heredoc_that_feeds_the_commit_is_reported(self):
        for cmd in (self.PY + "git commit -F - <<'EOF'\nFix -- it\nEOF",
                    "python3 - <<'PY'; git commit -F - <<'EOF'\nprint('one — two')\nPY\nFix -- it\nEOF"):
            with self.subTest(cmd=cmd):
                out = self.commit(cmd)
                self.assertIn("Fix -- it", out)
                self.assertNotIn("one — two", out)
                self.assertEqual(1, out.count("the heredoc:"))

    def test_a_here_string_counts_only_when_it_feeds_the_commit(self):
        self.assertEqual("", self.commit("grep -q x <<<'a — b' && git commit -m 'Fix it'"))
        self.assertIn("the here-string:", self.commit("git commit -F - <<<'Fix — it'"))

    def test_a_heredoc_in_a_command_substitution_is_the_message(self):
        # The variable can carry the body to the commit, so it counts.
        cmd = self.PY + "msg=$(cat <<'EOF'\nFix -- it\nEOF\n) && git commit -m \"$msg\""
        out = self.commit(cmd)
        self.assertIn("deny", out)
        self.assertEqual(1, out.count("the heredoc:"))
        self.assertIn("Fix -- it", out)
        self.assertNotIn("one — two", out)

    def test_any_heredoc_in_a_substitution_counts_next_to_a_commit(self):
        # The price of the rule: a script whose output lands in a variable is read too.
        cmd = "x=$(python3 - <<'PY'\nprint('one — two')\nPY\n)\ngit commit -m 'Fix it'"
        self.assertIn("one — two", self.commit(cmd))

    def test_a_cat_heredoc_inside_the_message_word_is_still_read(self):
        out = self.commit(self.PY + "git commit -m \"$(cat <<'EOF'\nFix -- it\nEOF\n)\"")
        self.assertIn("the message:", out)
        self.assertIn("Fix -- it", out)
        self.assertNotIn("one — two", out)


def post(ruta, tool_name, tool_input):
    entrada = {"file_path": ruta, **tool_input}
    return salida(hc.mode_post, {"tool_name": tool_name, "tool_input": entrada})


class Post(unittest.TestCase):
    def setUp(self):
        self.carpeta = tempfile.mkdtemp()

    def escribir(self, nombre, texto):
        ruta = os.path.join(self.carpeta, nombre)
        os.makedirs(os.path.dirname(ruta), exist_ok=True)
        with open(ruta, "w") as f:
            f.write(texto)
        return ruta

    def test_prose_with_a_dash_is_blocked(self):
        ruta = self.escribir("doc.md", "Intro.\n\nThe tool works -- mostly.\n")
        self.assertIn("block", post(ruta, "Edit", {"new_string": "The tool works -- mostly.\n"}))

    def test_an_edited_line_inside_a_fenced_block_is_code(self):
        # 2026-10-21: an Edit adding a command line inside ```bash was read as prose.
        linea = "uv run python -m tests.apoyo.mutar F V N -- tests/x.py -q   # exit 0 caught\n"
        ruta = self.escribir("AGENTS.md", f"Commands:\n\n```bash\nuv run pytest\n{linea}```\n\nMore prose.\n")
        self.assertEqual("", post(ruta, "Edit", {"new_string": linea}))

    def test_prose_edited_next_to_a_fenced_block_is_still_checked(self):
        nuevo = "The block above runs it — every time.\n"
        ruta = self.escribir("AGENTS.md", f"```bash\nx -- y\n```\n{nuevo}")
        self.assertIn("block", post(ruta, "Edit", {"new_string": nuevo}))

    def test_multiedit_lines_inside_a_fence_are_code(self):
        linea = "cmd -- arg\n"
        ruta = self.escribir("doc.md", f"Text.\n\n```\n{linea}```\n")
        self.assertEqual("", post(ruta, "MultiEdit", {"edits": [{"new_string": linea}]}))

    def test_a_memory_index_line_keeps_its_prescribed_dash(self):
        # The memory system prescribes `- [Title](file.md) — hook` for MEMORY.md.
        texto = "- [Branches](branches.md) — main = origin; two branches unmerged\n"
        ruta = self.escribir("proyecto/memory/MEMORY.md", texto)
        self.assertEqual("", post(ruta, "Edit", {"new_string": texto}))

    def test_a_dash_inside_a_memory_index_hook_is_still_flagged(self):
        texto = "- [Branches](branches.md) — main is ahead — and nobody knows why\n"
        ruta = self.escribir("proyecto/memory/MEMORY.md", texto)
        self.assertIn("block", post(ruta, "Edit", {"new_string": texto}))

    def test_another_markdown_file_named_memory_is_not_exempt(self):
        texto = "- [Branches](branches.md) — main = origin\n"
        ruta = self.escribir("docs/MEMORY.md", texto)
        self.assertIn("block", post(ruta, "Edit", {"new_string": texto}))

    def test_superpowers_working_notes_are_not_prose(self):
        # SDD ledgers live in the git-ignored .superpowers/ and follow the
        # plugin's own formats, em dash included.
        texto = "# SDD ledger — plan: docs/superpowers/plans/x.md\n"
        ruta = self.escribir(".superpowers/sdd/x/progress.md", texto)
        self.assertEqual("", post(ruta, "Write", {"content": texto}))

    def test_a_session_scratchpad_file_is_not_prose(self):
        texto = "Notas de trabajo — borrador.\n"
        ruta = "/private/tmp/claude-501/una-sesion/scratchpad/notas.md"
        self.assertEqual("", post(ruta, "Write", {"content": texto}))


def git(carpeta, *args, check=True):
    subprocess.run(["git", "-C", carpeta, "-c", "user.name=t", "-c", "user.email=t@t", *args],
                   check=check, capture_output=True)


class CommitRepo(unittest.TestCase):
    """A repository, and the commit hook's answer to a command run in it."""

    MALO = "Intro.\n\nThe tool works -- mostly.\n"
    BUENO = "Intro.\n\nThe tool works, mostly.\n"

    def setUp(self):
        self.repo = tempfile.mkdtemp()
        git(self.repo, "init", "-q")

    def escribir(self, nombre, texto, stage=True):
        ruta = os.path.join(self.repo, nombre)
        os.makedirs(os.path.dirname(ruta), exist_ok=True)
        with open(ruta, "w") as f:
            f.write(texto)
        if stage:
            git(self.repo, "add", nombre)
        return ruta

    def commit(self, cmd='git commit -q -m "add notes"', cwd=None):
        payload = {"tool_input": {"command": cmd}, "cwd": cwd or self.repo}
        return salida(hc.mode_commit, payload)


class CommitStagedFiles(CommitRepo):
    """A commit is denied while a staged prose file has a tell. The hook reads the index
    (`git show :name`), and the working tree only for -a/--all."""

    def test_a_staged_doc_with_a_dash_is_denied(self):
        self.escribir("docs/notes.md", self.MALO)
        out = self.commit()
        self.assertIn("a line this commit adds to a staged file has AI-writing tells", out)
        self.assertIn("docs/notes.md", out)

    def test_the_repo_comes_from_a_leading_cd(self):
        self.escribir("notes.md", self.MALO)
        cmd = f'cd {self.repo} && git commit -q -m "add notes"'
        self.assertIn("deny", self.commit(cmd, cwd="/"))

    def test_a_clean_staged_doc_passes(self):
        self.escribir("notes.md", self.BUENO)
        self.assertEqual("", self.commit())

    def test_a_staged_code_file_is_not_prose(self):
        self.escribir("tool.py", "x = 1  # works -- mostly\n")
        self.assertEqual("", self.commit())

    def test_only_the_index_counts_without_dash_a(self):
        self.escribir("notes.md", self.BUENO)
        git(self.repo, "commit", "-q", "-m", "clean")
        self.escribir("notes.md", self.MALO, stage=False)
        self.assertEqual("", self.commit())

    def test_dash_a_takes_the_working_tree_version(self):
        self.escribir("notes.md", self.BUENO)
        git(self.repo, "commit", "-q", "-m", "clean")
        self.escribir("notes.md", self.MALO, stage=False)
        self.assertIn("deny", self.commit('git commit -q -a -m "update notes"'))

    def test_double_dash_all_takes_the_working_tree_version(self):
        self.escribir("notes.md", self.BUENO)
        git(self.repo, "commit", "-q", "-m", "clean")
        self.escribir("notes.md", self.MALO, stage=False)
        self.assertIn("deny", self.commit('git commit -q --all -m "update notes"'))

    def test_a_staged_clean_version_passes_even_if_the_working_tree_is_dirty(self):
        self.escribir("notes.md", self.BUENO)
        self.escribir("notes.md", self.MALO, stage=False)
        self.assertEqual("", self.commit())

    def test_a_dash_in_a_fenced_block_is_code(self):
        self.escribir("notes.md", "Run it:\n\n```bash\ntool -- --flag\n```\n")
        self.assertEqual("", self.commit())

    def test_the_message_is_checked_before_the_files(self):
        self.escribir("notes.md", self.MALO)
        out = self.commit('git commit -q -m "add notes -- finally"')
        self.assertIn("the commit message or PR body", out)
        self.assertNotIn("a staged file", out)

    def test_humanizer_ok_skips_the_staged_files(self):
        self.escribir("notes.md", self.MALO)
        self.assertEqual("", self.commit('HUMANIZER_OK=1 git commit -q -m "quote"'))

    def test_a_pr_body_does_not_look_at_staged_files(self):
        self.escribir("notes.md", self.MALO)
        self.assertEqual("", self.commit('gh pr create --title t --body "plain body"'))

    def test_outside_a_repo_the_commit_passes(self):
        fuera = tempfile.mkdtemp()
        self.assertEqual("", self.commit(cwd=fuera))

    def test_a_memory_index_keeps_its_prescribed_dash(self):
        self.escribir("memory/MEMORY.md", "- [Branches](branches.md) — main = origin\n")
        self.assertEqual("", self.commit())

    def test_old_tells_do_not_block_a_clean_addition(self):
        self.escribir("notes.md", self.MALO)
        git(self.repo, "commit", "-q", "-m", "legacy")
        self.escribir("notes.md", self.MALO + "\nA clean new line.\n")
        self.assertEqual("", self.commit())

    def test_a_new_bad_line_in_a_file_with_old_tells_is_denied(self):
        self.escribir("notes.md", self.MALO)
        git(self.repo, "commit", "-q", "-m", "legacy")
        self.escribir("notes.md", self.MALO + "\nAnother thought -- barely.\n")
        out = self.commit()
        self.assertIn("deny", out)
        self.assertIn("Another thought", out)
        self.assertNotIn("works -- mostly", out)

    def test_an_added_line_inside_an_existing_fence_is_code(self):
        self.escribir("notes.md", "Run it:\n\n```bash\ntool --flag\n```\n")
        git(self.repo, "commit", "-q", "-m", "fence")
        self.escribir("notes.md", "Run it:\n\n```bash\ntool --flag\ntool -- --other\n```\n")
        self.assertEqual("", self.commit())

    def test_dash_a_checks_only_the_lines_it_adds(self):
        self.escribir("notes.md", self.MALO)
        git(self.repo, "commit", "-q", "-m", "legacy")
        self.escribir("notes.md", self.MALO + "\nA clean new line.\n", stage=False)
        self.assertEqual("", self.commit('git commit -q -a -m "update notes"'))

    def limpio(self, nombre="notes.md"):
        """A committed clean file, so the next write to it is an unstaged change."""
        self.escribir(nombre, self.BUENO)
        git(self.repo, "commit", "-q", "-m", "clean")

    # From a subfolder: git names files from the repo root, the hook runs in the subfolder.

    def test_a_staged_tell_is_denied_from_a_subfolder(self):
        self.escribir("docs/notes.md", self.MALO)
        out = self.commit(cwd=os.path.join(self.repo, "docs"))
        self.assertIn("deny", out)
        self.assertIn("docs/notes.md", out)

    def test_dash_a_is_denied_from_a_subfolder(self):
        self.limpio("docs/notes.md")
        self.escribir("docs/notes.md", self.MALO, stage=False)
        self.assertIn("deny", self.commit('git commit -a -m "x"', cwd=os.path.join(self.repo, "docs")))

    def test_a_relative_leading_cd_is_followed(self):
        self.escribir("docs/notes.md", self.MALO)
        self.assertIn("deny", self.commit('cd docs && git commit -m "x"'))

    # Combined short flags.

    def test_combined_am_takes_the_working_tree(self):
        self.limpio()
        self.escribir("notes.md", self.MALO, stage=False)
        self.assertIn("deny", self.commit('git commit -am "x"'))
        self.assertIn("deny", self.commit('git commit -qam "x"'))

    def test_a_dash_a_inside_a_message_is_not_the_flag(self):
        self.limpio()
        self.escribir("notes.md", self.MALO, stage=False)
        self.assertEqual("", self.commit('git commit -m "-a"'))
        self.assertEqual("", self.commit("git commit --message=-a"))

    # git add earlier in the same command: the hook runs before the add does.

    def test_git_add_then_commit_checks_the_added_file(self):
        self.limpio()
        self.escribir("notes.md", self.MALO, stage=False)
        for cmd in ('git add notes.md && git commit -m "x"',
                    'git add notes.md; git commit -m "x"',
                    'git add notes.md\ngit commit -m "x"',
                    'git add . && git commit -m "x"',
                    'git add -A && git commit -m "x"',
                    'git add --all && git commit -m "x"',
                    'git add -u && git commit -m "x"',
                    'git add "$F" && git commit -m "x"'):
            self.assertIn("deny", self.commit(cmd), cmd)

    def test_git_add_of_a_new_file_checks_all_of_it(self):
        self.escribir("nuevo.md", self.MALO, stage=False)
        self.limpio()
        self.assertIn("deny", self.commit('git add nuevo.md && git commit -m "x"'))

    def test_git_add_on_a_repo_with_no_commits_checks_the_file(self):
        self.escribir("notes.md", self.MALO, stage=False)
        self.assertIn("deny", self.commit('git add notes.md && git commit -m "x"'))

    def test_git_add_from_a_folder_it_moved_to(self):
        self.limpio("docs/notes.md")
        self.escribir("docs/notes.md", self.MALO, stage=False)
        self.assertIn("deny", self.commit('cd docs && git add notes.md && git commit -m "x"'))

    def test_git_add_of_another_file_leaves_this_one_out(self):
        self.limpio("otro.md")
        self.limpio()
        self.escribir("notes.md", self.MALO, stage=False)
        self.escribir("otro.md", self.BUENO + "More.\n", stage=False)
        self.assertEqual("", self.commit('git add otro.md && git commit -m "x"'))

    def test_git_add_u_leaves_new_files_out(self):
        self.limpio()
        self.escribir("nuevo.md", self.MALO, stage=False)
        self.assertEqual("", self.commit('git add -u && git commit -m "x"'))

    def test_git_add_dot_leaves_ignored_files_out(self):
        self.limpio()
        self.escribir(".gitignore", "secreto.md\n")
        git(self.repo, "commit", "-q", "-m", "ignore")
        self.escribir("secreto.md", self.MALO, stage=False)
        self.assertEqual("", self.commit('git add . && git commit -m "x"'))

    def test_a_dry_run_add_adds_nothing(self):
        self.limpio()
        self.escribir("notes.md", self.MALO, stage=False)
        self.assertEqual("", self.commit('git add -n notes.md && git commit -m "x"'))

    def test_git_add_after_the_commit_does_not_count(self):
        self.limpio()
        self.escribir("notes.md", self.MALO, stage=False)
        self.assertEqual("", self.commit('git commit --allow-empty -m "x" && git add notes.md'))

    def test_git_add_in_another_repo_does_not_count(self):
        otro = tempfile.mkdtemp()
        git(otro, "init", "-q")
        with open(os.path.join(otro, "notes.md"), "w") as f:
            f.write(self.MALO)
        self.assertEqual("", self.commit(f'git -C {otro} add notes.md && git commit --allow-empty -m "x"'))

    def test_a_heredoc_body_is_not_a_git_add(self):
        self.limpio()
        self.escribir("notes.md", self.MALO, stage=False)
        self.assertEqual("", self.commit("git commit --allow-empty -F - <<EOF\ngit add notes.md\nEOF"))

    # Paths named on the commit.

    def test_a_named_path_takes_the_working_tree(self):
        self.limpio()
        self.escribir("notes.md", self.MALO, stage=False)
        self.assertIn("deny", self.commit('git commit notes.md -m "x"'))
        self.assertIn("deny", self.commit('git commit -m "x" -- notes.md'))

    def test_a_named_path_that_is_already_staged_is_checked(self):
        self.limpio()
        self.escribir("notes.md", self.MALO)
        self.assertIn("deny", self.commit('git commit notes.md -m "x"'))

    def test_a_named_path_leaves_other_staged_files_out(self):
        self.limpio("bien.md")
        self.escribir("mal.md", self.MALO)
        self.escribir("bien.md", self.BUENO + "More.\n", stage=False)
        self.assertEqual("", self.commit('git commit bien.md -m "x"'))

    def test_include_keeps_the_staged_files(self):
        self.limpio("bien.md")
        self.escribir("mal.md", self.MALO)
        self.escribir("bien.md", self.BUENO + "More.\n", stage=False)
        self.assertIn("deny", self.commit('git commit -i bien.md -m "x"'))

    def test_flag_values_are_not_paths(self):
        self.escribir("notes.md", self.MALO)
        self.escribir("autor.md", self.BUENO, stage=False)
        self.assertIn("deny", self.commit('git commit --author "autor.md" -m "x"'))

    def test_a_quoted_message_from_a_cat_heredoc_is_not_paths(self):
        self.escribir("notes.md", self.MALO)
        cmd = 'git commit -m "$(cat <<\'EOF\'\nsay "a b" ok\nEOF\n)"'
        self.assertIn("deny", self.commit(cmd))

    def test_a_redirect_is_not_a_path(self):
        self.escribir("notes.md", self.MALO)
        self.assertIn("deny", self.commit('git commit -m "x" 2>&1'))
        self.assertIn("deny", self.commit('git commit -m "x" > salida.txt'))

    def test_a_comment_is_not_a_path(self):
        self.escribir("notes.md", self.MALO)
        self.assertIn("deny", self.commit('git commit -m "x" # notes.md is in it'))

    # git -C.

    def otro_repo(self, nombre="mi repo"):
        otro = os.path.join(tempfile.mkdtemp(), nombre)
        os.makedirs(otro)
        git(otro, "init", "-q")
        return otro

    def test_git_c_reads_the_repo_it_names(self):
        otro = self.otro_repo("otro")
        with open(os.path.join(otro, "notes.md"), "w") as f:
            f.write(self.MALO)
        git(otro, "add", "notes.md")
        self.assertIn("deny", self.commit(f'git -C {otro} commit -m "x"'))

    def test_git_c_with_a_quoted_path(self):
        otro = self.otro_repo()
        with open(os.path.join(otro, "notes.md"), "w") as f:
            f.write(self.MALO)
        git(otro, "add", "notes.md")
        self.assertIn("deny", self.commit(f'git -C "{otro}" commit -m "x"'))

    def test_git_c_ignores_a_tell_staged_in_the_cwd_repo(self):
        otro = self.otro_repo("otro")
        self.escribir("notes.md", self.MALO)
        self.assertEqual("", self.commit(f'git -C {otro} commit --allow-empty -m "x"'))

    def test_a_relative_git_c_is_followed(self):
        self.escribir("docs/notes.md", self.MALO)
        self.assertIn("deny", self.commit('git -C docs commit -m "x"'))

    def test_git_c_add_then_git_c_commit(self):
        otro = self.otro_repo("otro")
        with open(os.path.join(otro, "notes.md"), "w") as f:
            f.write(self.MALO)
        self.assertIn("deny", self.commit(f'git -C {otro} add notes.md && git -C {otro} commit -m "x"'))

    # File names git quotes or treats as patterns.

    def test_odd_file_names_are_still_read(self):
        for nombre in ("con espacio.md", "año.md", "a[1].md", 'co"mi"lla.md'):
            repo = tempfile.mkdtemp()
            git(repo, "init", "-q")
            with open(os.path.join(repo, nombre), "w") as f:
                f.write(self.MALO)
            git(repo, "add", "--", nombre)
            payload = {"tool_input": {"command": 'git commit -m "x"'}, "cwd": repo}
            self.assertIn("deny", salida(hc.mode_commit, payload), nombre)

    def test_a_diff_line_that_looks_like_a_header_is_not_one(self):
        self.limpio()
        self.escribir("notes.md", self.BUENO + "++ b/other.md\ndiff --git a/x b/x\nPlain.\n")
        self.assertEqual("", self.commit())

    def test_each_file_is_judged_on_its_own_added_lines(self):
        self.escribir("a.md", self.MALO)
        self.escribir("b.md", self.BUENO)
        git(self.repo, "commit", "-q", "-m", "legacy")
        self.escribir("a.md", self.MALO + "A clean new line.\n")
        self.escribir("b.md", self.BUENO + "New -- line.\n")
        out = self.commit()
        self.assertIn("b.md", out)
        self.assertNotIn("a.md", out)

    # Git processes per commit, so a large commit stays inside the hook's 10 seconds.

    def test_the_number_of_git_calls_does_not_grow_with_the_files(self):
        for i in range(40):
            self.escribir(f"doc{i}.md", self.BUENO, stage=False)
        git(self.repo, "add", ".")
        with mock.patch.object(hc.subprocess, "run", wraps=subprocess.run) as run:
            self.assertEqual("", self.commit())
        # Six fixed calls whatever the number of files; the sixth reads HEAD's copies in one batch.
        self.assertLessEqual(run.call_count, 6)

    # A moved file: the commit removes the old path, so its text is already in HEAD.

    def legado(self, nombre="docs/old.md", texto=None):
        """A committed file that has a tell, as old docs do."""
        self.escribir(nombre, texto or self.MALO)
        git(self.repo, "commit", "-q", "-m", "legacy")

    def mover(self, viejo, nuevo):
        os.makedirs(os.path.dirname(os.path.join(self.repo, nuevo)), exist_ok=True)
        os.rename(os.path.join(self.repo, viejo), os.path.join(self.repo, nuevo))

    def test_a_file_moved_with_git_mv_does_not_bring_its_old_tells_back(self):
        self.legado()
        os.makedirs(os.path.join(self.repo, "guide"))
        git(self.repo, "mv", "docs/old.md", "guide/new.md")
        self.assertEqual("", self.commit())

    def test_a_move_staged_by_an_add_in_the_same_command_passes_too(self):
        self.legado()
        self.mover("docs/old.md", "guide/new.md")
        for cmd in ('git add -A && git commit -m "move"', 'git add . && git commit -m "move"',
                    'git add docs guide && git commit -m "move"'):
            self.assertEqual("", self.commit(cmd), cmd)

    def test_a_moved_file_is_still_checked_on_the_lines_the_commit_writes(self):
        self.legado()
        os.makedirs(os.path.join(self.repo, "guide"))
        git(self.repo, "mv", "docs/old.md", "guide/new.md")
        self.escribir("guide/new.md", self.MALO + "\nA second point -- also new.\n")
        out = self.commit()
        self.assertIn("deny", out)
        self.assertIn("guide/new.md", out)
        self.assertIn("A second point", out)
        self.assertNotIn("The tool works", out)

    def test_a_moved_file_with_a_new_tell_is_denied_when_an_add_stages_the_move(self):
        self.legado()
        self.mover("docs/old.md", "guide/new.md")
        self.escribir("guide/new.md", self.MALO + "\nA second point -- also new.\n", stage=False)
        out = self.commit('git add -A && git commit -m "move"')
        self.assertIn("A second point", out)
        self.assertNotIn("The tool works", out)

    def test_a_heavily_edited_move_still_passes_on_the_lines_it_kept(self):
        # Too different for git to call it a rename; the kept line is in HEAD all the same.
        self.legado(texto="One.\n\nThe tool works -- mostly.\n\nThree.\n")
        self.mover("docs/old.md", "guide/new.md")
        self.escribir("guide/new.md", "Uno.\n\nThe tool works -- mostly.\n\nTres.\nCuatro.\nCinco.\nSeis.\n")
        git(self.repo, "add", "-A")  # stages the old path's removal as well
        self.assertEqual("", self.commit())

    def test_a_tell_copied_from_a_file_that_stays_is_new_writing(self):
        self.legado()
        self.escribir("guide/new.md", self.MALO)
        self.assertIn("deny", self.commit())

    def test_adding_only_the_new_path_leaves_the_old_file_in_place_so_it_counts(self):
        self.legado()
        self.mover("docs/old.md", "guide/new.md")
        self.assertIn("deny", self.commit('git add guide/new.md && git commit -m "copy"'))

    def test_a_moved_code_file_does_not_excuse_a_prose_line(self):
        self.escribir("src/old.py", "x = 1  # The tool works -- mostly.\n")
        git(self.repo, "commit", "-q", "-m", "legacy")
        git(self.repo, "rm", "-q", "src/old.py")
        self.escribir("notes.md", "x = 1  # The tool works -- mostly.\n")
        self.assertIn("deny", self.commit())

    # A changed line whose prose is the same as before: only a name in a code span moved.

    CON_CODIGO = "Intro.\n\n- `old-name` -- the first command.\n"

    def test_a_line_whose_only_change_is_inside_a_code_span_is_not_new_writing(self):
        self.legado("notes.md", self.CON_CODIGO)
        self.escribir("notes.md", self.CON_CODIGO.replace("old-name", "new-name"))
        self.assertEqual("", self.commit())
        self.escribir("notes.md", self.CON_CODIGO.replace("old-name", "newer-name"), stage=False)
        self.assertEqual("", self.commit('git commit -q -a -m "rename"'))

    def test_a_line_whose_prose_changed_is_checked_even_with_the_same_code(self):
        self.legado("notes.md", self.CON_CODIGO)
        self.escribir("notes.md", self.CON_CODIGO.replace("the first command", "the only command"))
        out = self.commit()
        self.assertIn("deny", out)
        self.assertIn("the only command", out)

    def test_a_moved_file_with_renamed_code_spans_passes(self):
        self.legado("docs/old.md", self.CON_CODIGO)
        self.mover("docs/old.md", "guide/new.md")
        self.escribir("guide/new.md", self.CON_CODIGO.replace("old-name", "new-name"), stage=False)
        self.assertEqual("", self.commit('git add -A && git commit -m "move and rename"'))

    def test_the_same_prose_in_another_file_that_stays_does_not_excuse_a_line(self):
        self.legado("notes.md", self.CON_CODIGO)
        self.escribir("other.md", self.CON_CODIGO.replace("old-name", "new-name"))
        self.assertIn("deny", self.commit())

    def test_a_file_at_this_plugins_skill_path_can_be_committed(self):
        self.escribir("plugins/humanizer/skills/humanizer/SKILL.md", self.MALO)
        self.assertEqual("", self.commit())

    def test_an_unscannable_command_still_checks_what_is_staged(self):
        self.escribir("notes.md", self.MALO)
        self.assertIn("deny", self.commit('git commit -m "x'))


class CommitMerge(CommitRepo):
    """A merge that waits to be committed. What a branch already committed is not new
    writing; what the resolution writes is."""

    def setUp(self):
        super().setUp()
        self.guardar({"shared.md": "Mode zero.\n"})

    def guardar(self, archivos):
        for nombre, texto in archivos.items():
            self.escribir(nombre, texto)
        git(self.repo, "commit", "-q", "-m", "work")

    def rama(self, nombre, archivos):
        """A branch off the current commit, with one commit that writes these files."""
        git(self.repo, "checkout", "-q", "-b", nombre)
        self.guardar(archivos)
        git(self.repo, "checkout", "-q", "-")

    def fusionar(self, *ramas):
        """`git merge --no-commit`, which exits 1 when it stops at a conflict."""
        git(self.repo, "merge", "-q", "--no-commit", "--no-ff", *ramas, check=False)
        with open(os.path.join(self.repo, ".git", "MERGE_HEAD"), encoding="ascii") as f:
            self.assertEqual(len(ramas), len(f.read().split()))

    def conflicto(self, suyo="Mode two.\n"):
        """A merge stopped at shared.md, whose other side also brings a file with a tell."""
        self.rama("other", {"theirs.md": self.MALO, "shared.md": suyo})
        self.guardar({"shared.md": "Mode one.\n"})
        self.fusionar("other")

    def test_what_the_other_branch_committed_passes(self):
        self.conflicto()
        self.escribir("shared.md", "Mode three.\n")
        self.assertEqual("", self.commit())

    def test_a_resolution_staged_by_the_command_passes_too(self):
        self.conflicto()
        self.escribir("shared.md", "Mode three.\n", stage=False)
        for cmd in ('git add shared.md && git commit -m "merge"', 'git add -A && git commit -m "merge"',
                    'git commit -am "merge"'):
            self.assertEqual("", self.commit(cmd), cmd)

    def test_a_tell_the_resolution_writes_is_denied(self):
        self.conflicto()
        self.escribir("shared.md", "Mode three -- the new one.\n", stage=False)
        for cmd in ('git add shared.md && git commit -m "merge"', 'git commit -am "merge"'):
            out = self.commit(cmd)
            self.assertIn("Mode three", out)
            self.assertNotIn("theirs.md", out)
        git(self.repo, "add", "shared.md")
        self.assertIn("Mode three", self.commit())

    def test_a_tell_added_to_a_file_the_other_branch_brought_is_denied(self):
        self.conflicto()
        self.escribir("shared.md", "Mode three.\n")
        self.escribir("theirs.md", self.MALO + "\nA second point -- also new.\n")
        out = self.commit()
        self.assertIn("A second point", out)
        self.assertNotIn("The tool works", out)

    def test_a_bad_resolution_replaced_by_the_command_no_longer_counts(self):
        self.conflicto()
        for limpio in ("Mode one.\n", "Mode two.\n", "Mode three.\n"):  # ours, theirs, neither
            self.escribir("shared.md", self.MALO)
            self.escribir("shared.md", limpio, stage=False)
            self.assertIn("shared.md", self.commit())
            for cmd in ('git add shared.md && git commit -m "merge"', 'git commit -am "merge"'):
                self.assertEqual("", self.commit(cmd), (limpio, cmd))

    def test_a_resolution_that_keeps_both_sides_brings_no_new_writing(self):
        self.conflicto(suyo="Mode two -- theirs.\n")
        self.escribir("shared.md", "Mode one.\nMode two -- theirs.\n")
        self.assertEqual("", self.commit())

    def test_a_bold_label_list_the_other_branch_committed_passes(self):
        self.rama("other", {"theirs.md": "".join(f"- **Label {k}:** text\n" for k in range(3))})
        self.guardar({"ours.md": self.BUENO})
        self.fusionar("other")
        self.assertEqual("", self.commit())

    def test_every_branch_of_an_octopus_merge_counts(self):
        self.rama("one", {"one.md": self.MALO})
        self.rama("two", {"two.md": self.MALO})
        self.guardar({"ours.md": self.BUENO})
        self.fusionar("one", "two")
        self.assertEqual("", self.commit())
        self.escribir("ours.md", self.BUENO + "\nA second point -- also new.\n")
        out = self.commit()
        self.assertIn("A second point", out)
        self.assertNotIn("The tool works", out)

    def test_a_line_that_followed_our_rename_is_not_new_writing(self):
        texto = "".join(f"Line {k}.\n" for k in range(10))
        self.guardar({"before.md": texto})
        self.rama("other", {"before.md": texto + "The tool works -- mostly.\n"})
        git(self.repo, "mv", "before.md", "after.md")
        git(self.repo, "commit", "-q", "-m", "rename")
        self.fusionar("other")
        self.assertEqual("", self.commit())

    def test_a_line_of_theirs_whose_code_span_changed_is_not_new_writing(self):
        self.conflicto(suyo="`old-name` -- the command.\n")
        self.escribir("shared.md", "`new-name` -- the command.\n")
        self.assertEqual("", self.commit())

    def test_a_line_another_branch_has_counts_when_no_merge_waits(self):
        self.rama("other", {"theirs.md": self.MALO})
        git(self.repo, "checkout", "other", "--", "theirs.md")
        self.assertIn("theirs.md", self.commit())


class FileMode(unittest.TestCase):
    """`humanizer_check.py file PATH`: 1 and the tells on stdout, 0 clean, 2 unreadable."""

    def setUp(self):
        self.carpeta = tempfile.mkdtemp()

    def escribir(self, nombre, texto):
        ruta = os.path.join(self.carpeta, nombre)
        os.makedirs(os.path.dirname(ruta), exist_ok=True)
        with open(ruta, "w") as f:
            f.write(texto)
        return ruta

    def archivo(self, ruta):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            codigo = hc.mode_file(ruta)
        return codigo, buf.getvalue()

    def test_a_dash_returns_one_and_names_the_file(self):
        ruta = self.escribir("doc.md", "The tool works -- mostly.\n")
        codigo, out = self.archivo(ruta)
        self.assertEqual(1, codigo)
        self.assertTrue(out.startswith(ruta + ":\n"), out)

    def test_clean_prose_returns_zero_and_prints_nothing(self):
        ruta = self.escribir("doc.md", "The tool works, mostly.\n")
        self.assertEqual((0, ""), self.archivo(ruta))

    def test_a_dash_inside_a_fence_is_code(self):
        ruta = self.escribir("doc.md", "Run:\n\n```\ntool -- x\n```\n")
        self.assertEqual((0, ""), self.archivo(ruta))

    def test_a_missing_file_returns_two(self):
        with contextlib.redirect_stderr(io.StringIO()):
            codigo, out = self.archivo(os.path.join(self.carpeta, "nope.md"))
        self.assertEqual((2, ""), (codigo, out))

    def test_a_memory_index_keeps_its_prescribed_dash(self):
        ruta = self.escribir("memory/MEMORY.md", "- [Branches](branches.md) — main = origin\n")
        self.assertEqual((0, ""), self.archivo(ruta))

    def test_the_cli_exit_code_matches(self):
        ruta = self.escribir("doc.md", "The tool works -- mostly.\n")
        r = subprocess.run(["python3", _RUTA, "file", ruta], capture_output=True, text=True)
        self.assertEqual(1, r.returncode)
        self.assertIn("doc.md:", r.stdout)
        r = subprocess.run(["python3", _RUTA, "file"], capture_output=True, text=True)
        self.assertEqual(2, r.returncode)
        self.assertIn("usage", r.stderr)


LISTA = "Done:\n\n- **One:** a\n- **Two:** b\n- **Three:** c\n"


def parar(**payload):
    return salida(hc.mode_stop, payload)


def hallazgo(out):
    """What the owner is shown. The output holds nothing else, so the turn always ends:
    decision, continue or additionalContext would send it back or stop it."""
    salida_json = json.loads(out)
    assert set(salida_json) == {"systemMessage"}, salida_json
    return salida_json["systemMessage"]


class Stop(unittest.TestCase):
    """The closing message, as the payload's last_assistant_message brings it."""

    def test_a_bold_label_list_is_shown(self):
        self.assertIn("bold-label list", hallazgo(parar(last_assistant_message=LISTA)))

    def test_two_bold_labels_are_not_a_list(self):
        self.assertEqual("", parar(last_assistant_message="- **One:** a\n- **Two:** b\n"))

    def test_a_dash_is_shown_with_its_line(self):
        out = hallazgo(parar(last_assistant_message="All done — it passed.\n"))
        self.assertIn("em/en dash", out)
        self.assertIn("All done", out)

    def test_a_soft_tell_counts_too(self):
        # The commit mode blocks on strong tells only; this one runs every check.
        self.assertIn("stock AI word", hallazgo(parar(last_assistant_message="A robust fix.\n")))

    def test_a_clean_message_passes(self):
        self.assertEqual("", parar(last_assistant_message="The tests pass, and nothing else changed.\n"))

    def test_an_empty_message_passes(self):
        self.assertEqual("", parar(last_assistant_message=""))

    def test_the_finding_says_what_it_checked(self):
        self.assertIn("closing message", hallazgo(parar(last_assistant_message=LISTA)))

    def test_many_tells_are_capped_like_the_other_modes(self):
        texto = "".join(f"Line {i} — with a dash.\n" for i in range(12))
        self.assertIn("...and 4 more", hallazgo(parar(last_assistant_message=texto)))


class StopLoopGuard(unittest.TestCase):
    def test_a_continued_turn_is_not_checked_again(self):
        self.assertEqual("", parar(last_assistant_message=LISTA, stop_hook_active=True))

    def test_a_first_stop_is_checked_when_the_flag_is_false(self):
        self.assertNotEqual("", parar(last_assistant_message=LISTA, stop_hook_active=False))

    def test_a_continued_turn_does_not_read_the_transcript_either(self):
        self.assertEqual("", parar(transcript_path="/no/such/file", stop_hook_active=True))


class StopCode(unittest.TestCase):
    """Code spans and fences are stripped as in the other modes."""

    def test_a_tell_in_inline_code_is_code(self):
        self.assertEqual("", parar(last_assistant_message="The hook flags `a — b` and `x -- y`.\n"))

    def test_a_tell_in_a_fence_is_code(self):
        texto = "Run it:\n\n```bash\ntool -- --flag\necho 'a — b'\n```\n\nThat is all.\n"
        self.assertEqual("", parar(last_assistant_message=texto))

    def test_a_bold_label_list_in_a_fence_is_code(self):
        self.assertEqual("", parar(last_assistant_message=f"Example:\n\n```\n{LISTA}```\n"))

    def test_a_tell_in_a_url_is_code(self):
        self.assertEqual("", parar(last_assistant_message="See https://example.com/a--b/robust for it.\n"))

    def test_prose_next_to_a_fence_is_still_checked(self):
        texto = "```\nok\n```\n\nThe block above runs — every time.\n"
        self.assertNotEqual("", parar(last_assistant_message=texto))

    def test_an_unspaced_range_stays(self):
        self.assertEqual("", parar(last_assistant_message="Loaded enero–febrero and `0001`–`0033`.\n"))


def texto(t):
    return {"type": "text", "text": t}


def llamada():
    return {"type": "tool_use", "name": "Bash", "input": {}}


def asistente(*bloques, lado=False):
    return {"type": "assistant", "isSidechain": lado,
            "message": {"role": "assistant", "content": list(bloques)}}


def resultado():
    return {"type": "user", "message": {"role": "user", "content": [{"type": "tool_result"}]}}


def pregunta(t="Yes, go on"):
    return {"type": "user", "message": {"role": "user", "content": t}}


class StopTranscript(unittest.TestCase):
    """Without the field the transcript is read, tail first, and the docs warn it can lag:
    only text at the very end of the file counts as the closing message."""

    def setUp(self):
        self.carpeta = tempfile.mkdtemp()

    def transcripcion(self, *registros, extra=""):
        ruta = os.path.join(self.carpeta, "sesion.jsonl")
        with open(ruta, "w", encoding="utf-8") as f:
            for r in registros:
                f.write(json.dumps(r) + "\n")
            f.write(extra)
        return ruta

    def test_without_the_field_the_transcript_is_read(self):
        ruta = self.transcripcion(pregunta(), asistente(texto(LISTA)))
        self.assertIn("bold-label list", hallazgo(parar(transcript_path=ruta)))

    def test_the_field_wins_over_the_transcript(self):
        ruta = self.transcripcion(asistente(texto(LISTA)))
        self.assertEqual("", parar(transcript_path=ruta, last_assistant_message="All clean.\n"))

    def test_an_empty_field_is_an_answer_too(self):
        # The field is there and says the turn ended with no text: nothing to check.
        ruta = self.transcripcion(asistente(texto(LISTA)))
        self.assertEqual("", parar(transcript_path=ruta, last_assistant_message=""))

    def test_a_clean_closing_message_passes(self):
        ruta = self.transcripcion(pregunta(), asistente(texto("All clean.\n")))
        self.assertEqual("", parar(transcript_path=ruta))

    def test_a_message_split_over_records_is_read_whole(self):
        # The transcript stores one record per content block.
        ruta = self.transcripcion(pregunta(),
                                  asistente(texto("- **One:** a\n- **Two:** b\n")),
                                  asistente(texto("- **Three:** c\n")))
        self.assertIn("bold-label list", hallazgo(parar(transcript_path=ruta)))

    def test_records_keep_their_order(self):
        # Read back to front, joined front to back: a fence still opens before it closes.
        ruta = self.transcripcion(asistente(texto("```\na — b\n")), asistente(texto("```\n")))
        self.assertEqual("", parar(transcript_path=ruta))

    def test_text_before_a_tool_call_is_not_the_closing_message(self):
        ruta = self.transcripcion(pregunta(), asistente(texto(LISTA)), asistente(llamada()),
                                  resultado(), asistente(texto("All clean.\n")))
        self.assertEqual("", parar(transcript_path=ruta))

    def test_a_tail_ending_in_a_tool_result_has_no_closing_message_yet(self):
        ruta = self.transcripcion(pregunta(), asistente(texto(LISTA)), asistente(llamada()), resultado())
        self.assertEqual("", parar(transcript_path=ruta))

    def test_a_tail_ending_in_a_tool_call_has_no_closing_message_yet(self):
        ruta = self.transcripcion(pregunta(), asistente(texto(LISTA)), asistente(llamada()))
        self.assertEqual("", parar(transcript_path=ruta))

    def test_an_earlier_turn_is_not_checked_again(self):
        ruta = self.transcripcion(asistente(texto(LISTA)), pregunta())
        self.assertEqual("", parar(transcript_path=ruta))

    def test_a_subagent_record_is_skipped(self):
        ruta = self.transcripcion(pregunta(), asistente(texto("All clean.\n")),
                                  asistente(texto(LISTA), lado=True))
        self.assertEqual("", parar(transcript_path=ruta))

    def test_records_that_are_not_messages_are_skipped(self):
        ruta = self.transcripcion(pregunta(), asistente(texto(LISTA)),
                                  {"type": "system"}, {"type": "custom-title", "customTitle": "x"})
        self.assertNotEqual("", parar(transcript_path=ruta))

    def test_code_in_the_transcript_is_stripped_too(self):
        ruta = self.transcripcion(asistente(texto("The hook flags `a — b`.\n")))
        self.assertEqual("", parar(transcript_path=ruta))

    def test_a_broken_line_does_not_stop_the_read(self):
        ruta = self.transcripcion(asistente(texto(LISTA)), extra="{not json\n")
        self.assertNotEqual("", parar(transcript_path=ruta))

    def test_a_missing_transcript_passes(self):
        self.assertEqual("", parar(transcript_path=os.path.join(self.carpeta, "nope.jsonl")))

    def test_no_field_and_no_path_passes(self):
        self.assertEqual("", parar())

    def test_a_tilde_path_is_expanded(self):
        ruta = self.transcripcion(asistente(texto(LISTA)))
        casa = os.path.expanduser("~")
        previo = os.environ.get("HOME")
        os.environ["HOME"] = self.carpeta
        try:
            self.assertNotEqual("", parar(transcript_path="~/sesion.jsonl"))
        finally:
            os.environ["HOME"] = previo if previo is not None else casa


class StopCli(unittest.TestCase):
    """The command as hooks.json runs it, stdin and all."""

    def correr(self, entrada):
        return subprocess.run(["python3", _RUTA, "stop"], input=entrada, capture_output=True, text=True)

    def test_a_flagged_message_prints_valid_json_and_exits_zero(self):
        r = self.correr(json.dumps({"hook_event_name": "Stop", "stop_hook_active": False,
                                    "last_assistant_message": LISTA}))
        self.assertEqual(0, r.returncode)
        self.assertIn("bold-label list", hallazgo(r.stdout))

    def test_a_clean_message_prints_nothing_and_exits_zero(self):
        r = self.correr(json.dumps({"hook_event_name": "Stop", "stop_hook_active": False,
                                    "last_assistant_message": "All clean.\n"}))
        self.assertEqual((0, "", ""), (r.returncode, r.stdout, r.stderr))

    def test_a_continued_turn_prints_nothing_and_exits_zero(self):
        r = self.correr(json.dumps({"stop_hook_active": True, "last_assistant_message": LISTA}))
        self.assertEqual((0, "", ""), (r.returncode, r.stdout, r.stderr))

    def test_stdin_that_is_not_json_is_ignored(self):
        r = self.correr("this is not json")
        self.assertEqual((0, "", ""), (r.returncode, r.stdout, r.stderr))

    def test_non_ascii_survives_the_round_trip(self):
        r = self.correr(json.dumps({"last_assistant_message": "Terminó — con eñe.\n"}, ensure_ascii=False))
        self.assertEqual(0, r.returncode)
        self.assertIn("Terminó", hallazgo(r.stdout))


class TableCells(unittest.TestCase):
    """A cell with nothing but a dash is an empty cell. Seen 2026-11-03: all 7 table rows
    flagged in a week of closing messages held exactly that."""

    def test_an_em_dash_cell_is_not_prose(self):
        self.assertEqual([], hc.find_tells("| 1 | Discover | — | agent |\n"))

    def test_an_en_dash_cell_is_not_prose(self):
        self.assertEqual([], hc.find_tells("| 1 | Discover | – | agent |\n"))

    def test_a_double_hyphen_cell_is_not_prose(self):
        self.assertEqual([], hc.find_tells("| 1 | Discover | -- | agent |\n"))

    def test_a_cell_with_no_spaces_is_not_prose(self):
        self.assertEqual([], hc.find_tells("|1|—|agent|\n"))

    def test_two_cells_in_a_row_are_not_prose(self):
        self.assertEqual([], hc.find_tells("| 1 | — | — | agent |\n"))

    def test_a_last_cell_with_no_closing_pipe_is_not_prose(self):
        self.assertEqual([], hc.find_tells("| 1 | agent | —\n"))

    def test_a_first_cell_with_no_opening_pipe_is_not_prose(self):
        self.assertEqual([], hc.find_tells("— | agent | 1\n"))

    def test_a_dash_between_words_in_a_cell_is_prose(self):
        self.assertTrue(hc.find_tells("| 1 | one thing — another | agent |\n"))

    def test_a_cell_opening_with_a_dash_and_words_is_prose(self):
        self.assertTrue(hc.find_tells("| 1 | — and then some | agent |\n"))

    def test_a_cell_closing_with_words_and_a_dash_is_prose(self):
        self.assertTrue(hc.find_tells("| 1 | and then some — | agent |\n"))

    def test_a_real_dash_next_to_an_empty_cell_is_reported(self):
        hits = hc.find_tells("| 1 | — | one thing — another |\n")
        self.assertEqual(1, len(hits))
        self.assertIn("one thing — another", hits[0])

    def test_a_line_with_a_pipe_and_a_dash_in_prose_is_prose(self):
        self.assertTrue(hc.find_tells("Use a | b — it works.\n"))

    def test_a_line_holding_only_a_dash_is_no_table(self):
        self.assertTrue(hc.find_tells("Above.\n\n—\n\nBelow.\n"))

    def test_a_dash_line_right_under_a_table_is_no_cell(self):
        self.assertTrue(hc.find_tells("| a | b |\n—\nBelow.\n"))

    def test_post_passes_an_empty_cell(self):
        tabla = "| a | b |\n|---|---|\n| 1 | — |\n"
        self.assertEqual("", post("/tmp/somewhere/doc.md", "Write", {"content": tabla}))

    def test_stop_passes_an_empty_cell(self):
        self.assertEqual("", parar(last_assistant_message="| a | b |\n|---|---|\n| 1 | — |\n"))

    def test_a_commit_passes_a_staged_empty_cell(self):
        repo = tempfile.mkdtemp()
        git(repo, "init", "-q")
        with open(os.path.join(repo, "notes.md"), "w") as f:
            f.write("| a | b |\n|---|---|\n| 1 | — |\n")
        git(repo, "add", "notes.md")
        self.assertEqual("", salida(hc.mode_commit, {"tool_input": {"command": 'git commit -q -m "notes"'},
                                                     "cwd": repo}))


class Links(unittest.TestCase):
    """A link target is an address and link text that only names a file is a path. Seen
    2026-11-03: all 16 stock-word hits on link lines were `landscape` inside a path."""

    def test_a_stock_word_in_a_target_is_not_prose(self):
        self.assertEqual([], hc.find_tells("Read [the survey](docs/landscape/survey.md) first.\n"))

    def test_a_path_as_link_text_is_not_prose(self):
        self.assertEqual([], hc.find_tells("See [knowledge/landscape/harbor.md](knowledge/landscape/harbor.md).\n"))

    def test_a_file_name_as_link_text_is_not_prose(self):
        self.assertEqual([], hc.find_tells("See [landscape-overview.md](knowledge/landscape/landscape-overview.md).\n"))

    def test_a_file_and_line_as_link_text_is_not_prose(self):
        self.assertEqual([], hc.find_tells("See [robust.py:42](src/robust.py:42).\n"))

    def test_a_double_hyphen_in_a_target_is_not_prose(self):
        self.assertEqual([], hc.find_tells("See [the note](notes/a -- b.md).\n"))

    def test_words_in_link_text_are_prose(self):
        self.assertTrue(hc.find_tells("Read [a robust fix](docs/fix.md).\n"))

    def test_a_bare_stock_word_as_link_text_is_prose(self):
        self.assertTrue(hc.find_tells("Read about the [landscape](docs/fix.md).\n"))

    def test_link_text_with_spaces_and_a_slash_is_prose(self):
        self.assertTrue(hc.find_tells("Read [a robust and/or fine fix](docs/fix.md).\n"))

    def test_link_text_with_spaces_ending_in_an_extension_is_prose(self):
        self.assertTrue(hc.find_tells("Read [the robust notes.md](docs/notes.md).\n"))

    def test_a_dash_in_link_text_is_prose(self):
        self.assertTrue(hc.find_tells("Read [one thing — another](docs/fix.md).\n"))

    def test_a_dash_after_a_link_is_prose(self):
        # Seen 2026-11-03: `- [README.md](README.md) — new table` is a real tell.
        self.assertTrue(hc.find_tells("- [README.md](README.md) — new table naming it.\n"))

    def test_a_stock_word_after_a_link_is_prose(self):
        self.assertTrue(hc.find_tells("The [fix.md](docs/fix.md) looks robust.\n"))

    def test_a_hit_reports_its_own_line_after_a_stripped_link(self):
        # Stripping shifts every offset after it, so the line must come from the same text.
        hits = hc.find_tells("See [a.md](docs/a/rather/long/target/name.md) first.\n\nOne thing — another.\n")
        self.assertEqual(1, len(hits))
        self.assertIn("One thing — another", hits[0])

    def test_a_stock_word_between_two_links_is_prose(self):
        self.assertTrue(hc.find_tells("[a.md](a.md) has a robust check and [b.md](b.md) has none.\n"))

    def test_a_stock_word_in_a_bare_path_is_still_flagged(self):
        # Out of scope, and recorded here so a change is deliberate: only links are exempt.
        self.assertTrue(hc.find_tells("The file knowledge/landscape/harbor.md moved.\n"))

    def test_square_brackets_with_no_link_are_prose(self):
        self.assertTrue(hc.find_tells("The list [a robust one] (and others) stays.\n"))

    def test_links_do_not_move_the_bold_label_count(self):
        # A label over 40 characters never counted. Taking the target out must not start it,
        # or this fix would flag more than it did.
        largas = "".join(f"- **[note-{i}.md](docs/research/2026-09-17-very-long-name-{i}.md):** x\n"
                         for i in range(3))
        self.assertEqual([], hc.find_tells(largas))
        cortas = "".join(f"- **[n{i}.md](n{i}.md):** x\n" for i in range(3))
        self.assertIn("bold-label list", hc.find_tells(cortas)[0])

    def test_post_passes_a_stock_word_in_a_path_link(self):
        texto = "See [harbor.md](knowledge/landscape/harbor.md).\n"
        self.assertEqual("", post("/tmp/somewhere/doc.md", "Write", {"content": texto}))

    def test_stop_passes_a_stock_word_in_a_path_link(self):
        texto = "See [knowledge/landscape/harbor.md](knowledge/landscape/harbor.md).\n"
        self.assertEqual("", parar(last_assistant_message=texto))


class PluginLayout(unittest.TestCase):
    """The hook runs from the install cache and has to know the repo copy of its own files."""

    def test_this_plugins_skill_is_skipped(self):
        for ruta in ("/repo/plugins/humanizer/skills/humanizer/SKILL.md",
                     "/home/x/.claude/plugins/marketplaces/andres-skills/plugins/humanizer/skills/humanizer/SKILL.md"):
            self.assertFalse(hc.is_prose_file(ruta), ruta)

    def test_this_plugins_other_prose_is_still_checked(self):
        self.assertTrue(hc.is_prose_file("/repo/plugins/humanizer/README.md"))

    def test_another_plugins_prose_is_still_checked(self):
        self.assertTrue(hc.is_prose_file("/repo/plugins/check-gate/README.md"))

    def test_a_similar_folder_name_is_still_checked(self):
        self.assertTrue(hc.is_prose_file("/repo/plugins/humanizer-notes/README.md"))

    def test_hooks_json_wires_each_mode_to_its_event(self):
        with open(os.path.join(_HOOKS, "hooks.json"), encoding="utf-8") as f:
            eventos = json.load(f)["hooks"]
        cableado = set()
        prefijo = 'python3 "${CLAUDE_PLUGIN_ROOT}/hooks/humanizer_check.py" '
        for evento, grupos in eventos.items():
            for grupo in grupos:
                for hook in grupo["hooks"]:
                    self.assertTrue(hook["command"].startswith(prefijo), hook["command"])
                    modo = hook["command"][len(prefijo):]
                    cableado.add((evento, grupo.get("matcher"), modo, hook.get("if")))
        self.assertEqual({
            ("UserPromptSubmit", None, "prompt", None),
            ("PostToolUse", "Write|Edit|MultiEdit", "post", None),
            ("PreToolUse", "Bash", "commit", "Bash(git *)"),
            ("PreToolUse", "Bash", "commit", "Bash(gh pr *)"),
            ("Stop", None, "stop", None),
        }, cableado)


if __name__ == "__main__":
    unittest.main()
