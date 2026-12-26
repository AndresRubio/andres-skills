"""Tests for the four modes of slop_guard.py, run as the hook runs: a process fed JSON,
against real git repositories in a temporary folder."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

from helpers import HOOKS

HOOK = os.path.join(HOOKS, "slop_guard.py")
SWALLOW = "try:\n    run()\nexcept Exception:\n    pass\n"
WEAK = 'label = "value %s" % x\n'
CLEAN = "x = 1\n"
# A file that shares the swallowed handler with old.py and little else.
UNRELATED = (
    "def fetch(url, retries):\n"
    "    client = connect(url)\n"
    "    for attempt in range(retries):\n"
    "        try:\n"
    "            return client.get()\n"
    "        except Exception:\n"
    "            pass\n"
    "        client.reset()\n"
    "    client.close()\n"
    "    return None\n")


def run_hook(mode, payload, cwd):
    stdin = payload if isinstance(payload, str) else json.dumps(payload)
    return subprocess.run([sys.executable, HOOK, mode], input=stdin, capture_output=True, text=True, cwd=cwd)


def git(cwd, *args, check=True):
    subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *args],
                   cwd=cwd, check=check, capture_output=True)


class RepoTest(unittest.TestCase):
    def setUp(self):
        holder = tempfile.TemporaryDirectory()
        self.addCleanup(holder.cleanup)
        self.repo = os.path.realpath(holder.name)
        git(self.repo, "init", "-q")
        self.write("old.py", SWALLOW)
        self.write("notes.md", "# ... existing code ...\n")
        git(self.repo, "add", ".")
        git(self.repo, "commit", "-q", "-m", "start")

    def write(self, name, text, folder=None):
        path = os.path.join(folder or self.repo, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        return path


class PostTest(RepoTest):
    def post(self, tool_name, **tool_input):
        result = run_hook("post", {"tool_name": tool_name, "tool_input": tool_input, "cwd": self.repo}, self.repo)
        self.assertEqual(0, result.returncode, result.stderr)
        if not result.stdout.strip():
            return None
        out = json.loads(result.stdout)
        self.assertEqual("block", out["decision"])
        return out["reason"]

    def test_a_new_file_is_checked_whole(self):
        path = self.write("new.py", SWALLOW + WEAK)
        reason = self.post("Write", file_path=path, content=SWALLOW + WEAK)
        self.assertIn("slop-guard on new.py", reason)
        self.assertIn("new.py:3 [P3 strong]", reason)
        self.assertIn("new.py:5 [P1]", reason)
        self.assertIn("say why in your reply", reason)

    def test_a_clean_write_says_nothing(self):
        path = self.write("new.py", CLEAN)
        self.assertIsNone(self.post("Write", file_path=path, content=CLEAN))

    def test_an_edit_reports_only_the_lines_it_added(self):
        text = SWALLOW + "y = 2\n" + WEAK
        path = self.write("old.py", text)
        reason = self.post("Edit", file_path=path, old_string="y = 2\n", new_string="y = 2\n" + WEAK)
        self.assertIn("old.py:6 [P1]", reason)
        self.assertNotIn("P3", reason)

    def test_an_edit_that_adds_nothing_wrong_says_nothing_about_old_lines(self):
        path = self.write("old.py", SWALLOW + "y = 3\n")
        self.assertIsNone(self.post("Edit", file_path=path, old_string="y = 2", new_string="y = 3"))

    def test_the_lines_an_edit_quotes_unchanged_do_not_count(self):
        text = SWALLOW + "y = 3\n"
        path = self.write("old.py", text)
        self.assertIsNone(self.post("Edit", file_path=path, old_string=SWALLOW + "y = 2\n", new_string=text))

    def test_a_multi_edit_reports_each_added_line(self):
        text = "a = 1\n# I've added the retry here\nb = 2\n" + WEAK
        path = self.write("multi.py", text)
        reason = self.post("MultiEdit", file_path=path, edits=[
            {"old_string": "a = 1\n", "new_string": "a = 1\n# I've added the retry here\n"},
            {"old_string": "b = 2\n", "new_string": "b = 2\n" + WEAK}])
        self.assertIn("multi.py:2 [G2 strong]", reason)
        self.assertIn("multi.py:4 [P1]", reason)

    def test_a_write_over_a_tracked_file_reports_what_differs_from_head(self):
        text = SWALLOW + WEAK
        path = self.write("old.py", text)
        reason = self.post("Write", file_path=path, content=text)
        self.assertIn("old.py:5 [P1]", reason)
        self.assertNotIn("P3", reason)

    def test_the_folder_is_kept_so_test_files_are_known(self):
        text = "const x = y as any;\n"
        path = self.write("src/__tests__/helpers.ts", text)
        self.assertIsNone(self.post("Write", file_path=path, content=text))
        path = self.write("src/app/helpers.ts", text)
        self.assertIn("src/app/helpers.ts:1 [T1]", self.post("Write", file_path=path, content=text))

    def test_a_long_tracked_file_is_diffed_by_git(self):
        body = "".join(f"x{k} = {k}\n" for k in range(6000))
        self.write("long.py", body)
        git(self.repo, "add", "long.py")
        git(self.repo, "commit", "-qm", "long")
        text = body + WEAK
        path = self.write("long.py", text)
        self.assertIn("long.py:6001 [P1]", self.post("Write", file_path=path, content=text))

    def test_a_write_git_cannot_compare_says_so_on_stderr(self):
        path = self.write("old.py", SWALLOW + WEAK)
        with open(os.path.join(self.repo, ".git", "info", "attributes"), "w") as f:
            f.write("*.py diff=boom\n")
        git(self.repo, "config", "diff.boom.textconv", "false")
        payload = {"tool_name": "Write", "tool_input": {"file_path": path}, "cwd": self.repo}
        result = run_hook("post", payload, self.repo)
        self.assertEqual((0, ""), (result.returncode, result.stdout))
        self.assertIn("was not checked", result.stderr)

    def test_files_that_are_not_checked(self):
        for name in ("notes.md", "node_modules/pkg/index.js", "tests/fixtures/bad.py", "data.json"):
            path = self.write(name, SWALLOW)
            self.assertIsNone(self.post("Write", file_path=path, content=SWALLOW), name)

    def test_a_generated_file_is_left_alone(self):
        text = "# @generated by the schema tool\n" + SWALLOW
        path = self.write("schema.py", text)
        self.assertIsNone(self.post("Write", file_path=path, content=text))

    def test_a_file_outside_any_repository_is_checked_whole(self):
        with tempfile.TemporaryDirectory() as folder:
            path = self.write("loose.ts", "try { run() } catch (e) {}\n", folder)
            reason = self.post("Write", file_path=path, content="")
        self.assertIn("loose.ts:1 [T2 strong]", reason)

    def test_a_missing_file_and_bad_input_say_nothing(self):
        self.assertIsNone(self.post("Write", file_path=os.path.join(self.repo, "gone.py"), content=""))
        self.assertIsNone(self.post("Write"))
        for raw in ("not json", "[1, 2]", ""):
            result = run_hook("post", raw, self.repo)
            self.assertEqual((0, ""), (result.returncode, result.stdout), raw)

    def test_long_reports_are_cut_at_eight(self):
        text = WEAK * 11
        path = self.write("many.py", text)
        reason = self.post("Write", file_path=path, content=text)
        self.assertEqual(8, reason.count("[P1]"))
        self.assertIn("...and 3 more", reason)


class CommitRepoTest(RepoTest):
    """A repository, and the commit hook's answer to a command run in it."""

    def decide(self, command, cwd=None):
        cwd = cwd or self.repo
        result = run_hook("commit", {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": cwd}, cwd)
        self.assertEqual(0, result.returncode, result.stderr)
        if not result.stdout.strip():
            return None
        out = json.loads(result.stdout)["hookSpecificOutput"]
        self.assertEqual("deny", out["permissionDecision"])
        return out["permissionDecisionReason"]

    def stage(self, name, text):
        self.write(name, text)
        git(self.repo, "add", name)


class CommitTest(CommitRepoTest):
    def test_a_staged_strong_finding_refuses_the_commit(self):
        self.stage("new.py", SWALLOW)
        reason = self.decide('git commit -m "add new"')
        self.assertIn("new.py:3 [P3 strong]", reason)
        self.assertIn("SLOP_OK=1", reason)
        self.assertIn("stage the file again", reason)

    def test_weak_findings_never_refuse(self):
        self.stage("new.py", WEAK + "# ======== banner ========\n")
        self.assertIsNone(self.decide('git commit -m "add new"'))

    def test_lines_already_in_head_never_refuse(self):
        self.stage("old.py", SWALLOW + "y = 2\n")
        self.assertIsNone(self.decide('git commit -m "touch old"'))

    def test_a_commit_that_is_not_one_is_left_alone(self):
        self.stage("new.py", SWALLOW)
        for command in ("git status", "git log --grep commit", 'echo "git commit -m x"', "ls"):
            self.assertIsNone(self.decide(command), command)

    def test_slop_ok_passes_the_commit(self):
        self.stage("new.py", SWALLOW)
        self.assertIsNone(self.decide('SLOP_OK=1 git commit -m "a fixture that has to swallow"'))

    def test_an_unstaged_file_is_not_in_a_plain_commit(self):
        self.write("new.py", SWALLOW)
        self.assertIsNone(self.decide('git commit -m "nothing staged"'))

    def test_commit_all_takes_tracked_changes(self):
        self.write("old.py", SWALLOW + "try { } catch {}\n# ... rest of the file ...\n")
        reason = self.decide('git commit -am "all"')
        self.assertIn("old.py:6 [G1 strong]", reason)
        self.assertNotIn("old.py:3", reason)

    def test_a_named_path_takes_the_working_copy(self):
        self.write("old.py", SWALLOW + "# I've added a retry\n")
        self.assertIn("old.py:5 [G2 strong]", self.decide('git commit -m "one" old.py'))

    def test_an_add_earlier_in_the_command_is_followed(self):
        self.write("new.ts", "try { run() } catch (e) {}\n")
        self.assertIn("new.ts:1 [T2 strong]", self.decide('git add new.ts && git commit -m "add"'))
        self.assertIn("new.ts:1 [T2 strong]", self.decide('git add -A && git commit -m "add"'))

    def test_cd_and_git_c_lead_to_the_repository(self):
        self.stage("new.py", SWALLOW)
        outside = os.path.dirname(self.repo)
        self.assertIn("new.py:3", self.decide(f'cd "{self.repo}" && git commit -m "add"', cwd=outside))
        self.assertIn("new.py:3", self.decide(f'git -C "{self.repo}" commit -m "add"', cwd=outside))

    def test_a_file_in_a_subfolder_is_named_from_the_root(self):
        self.stage("src/app/new.py", SWALLOW)
        self.assertIn("src/app/new.py:3 [P3 strong]", self.decide('git commit -m "add"'))

    def test_prose_and_skipped_files_are_not_read(self):
        self.stage("more.md", "# ... existing code ...\n")
        self.stage("tests/fixtures/bad.py", SWALLOW)
        self.assertIsNone(self.decide('git commit -m "docs and fixtures"'))

    def test_the_staged_text_is_read_when_the_working_copy_moved_on(self):
        self.stage("new.py", SWALLOW)
        self.write("new.py", CLEAN)
        self.assertIn("new.py:3", self.decide('git commit -m "add"'))

    def test_slop_ok_inside_the_message_is_no_prefix(self):
        self.stage("new.py", SWALLOW)
        self.assertIn("new.py:3", self.decide('git commit -m "do not use SLOP_OK=1 here"'))
        self.assertIsNone(self.decide('GIT_AUTHOR_NAME=t SLOP_OK=1 git commit -m "two prefixes"'))

    def test_a_renamed_file_brings_no_new_lines(self):
        os.makedirs(os.path.join(self.repo, "moved"))
        git(self.repo, "mv", "old.py", "moved/renamed.py")
        self.assertIsNone(self.decide('git commit -m "move"'))

    def test_a_renamed_file_is_still_read_for_what_it_gains(self):
        git(self.repo, "mv", "old.py", "renamed.py")
        self.write("renamed.py", SWALLOW + "# ... existing code ...\n")
        reason = self.decide('git commit -am "move and edit"')
        self.assertIn("renamed.py:5 [G1 strong]", reason)
        self.assertNotIn("renamed.py:3", reason)

    def test_deleting_a_file_does_not_excuse_the_same_line_elsewhere(self):
        git(self.repo, "rm", "-q", "old.py")
        self.stage("fetch.py", UNRELATED)
        self.assertIn("fetch.py:6 [P3 strong]", self.decide('git commit -m "swap"'))

    def test_a_small_removed_file_inside_a_larger_new_one_is_no_move(self):
        git(self.repo, "rm", "-q", "old.py")
        self.stage("big.py", "".join(f"prepare_{k}()\n" for k in range(6)) + SWALLOW)
        self.assertIn("big.py:9 [P3 strong]", self.decide('git commit -m "grow"'))

    def test_a_file_the_commit_only_changes_is_never_a_move(self):
        self.stage("kept.py", CLEAN)
        git(self.repo, "commit", "-q", "-m", "kept")
        git(self.repo, "rm", "-q", "old.py")
        self.stage("kept.py", CLEAN + SWALLOW)
        self.assertIn("kept.py:4 [P3 strong]", self.decide('git commit -m "fold in"'))

    def test_a_removed_file_excuses_one_copy_only(self):
        git(self.repo, "rm", "-q", "old.py")
        self.stage("one.py", SWALLOW)
        self.stage("two.py", SWALLOW)
        reason = self.decide('git commit -m "two copies"')
        self.assertEqual(1, reason.count("[P3 strong]"), reason)

    def test_a_file_moved_by_hand_and_added_in_the_command_is_old_lines(self):
        os.rename(os.path.join(self.repo, "old.py"), os.path.join(self.repo, "renamed.py"))
        self.assertIsNone(self.decide('git add -A && git commit -m "move"'))

    def test_a_moved_file_may_change_its_indent(self):
        git(self.repo, "rm", "-q", "old.py")
        self.stage("renamed.py", "def go():\n" + "".join(f"    {line}\n" for line in SWALLOW.splitlines()))
        self.assertIsNone(self.decide('git commit -m "wrap"'))

    def test_a_diff_git_cannot_make_lets_the_file_through(self):
        self.stage("old.py", SWALLOW + "y = 2\n")
        with open(os.path.join(self.repo, ".git", "info", "attributes"), "w") as f:
            f.write("*.py diff=boom\n")
        git(self.repo, "config", "diff.boom.textconv", "false")
        self.assertIsNone(self.decide('git commit -m "touch old"'))

    def test_it_lets_the_commit_through_when_it_cannot_tell(self):
        self.stage("new.py", SWALLOW)
        with tempfile.TemporaryDirectory() as folder:
            self.assertIsNone(self.decide('git commit -m "no repository here"', cwd=folder))
        self.assertIsNone(self.decide('cd "$SOMEWHERE" && git -C "$REPO" commit -m "a folder in a variable"',
                                      cwd=os.path.dirname(self.repo)))
        self.assertIsNone(self.decide('git commit -m "an unclosed quote'))
        for raw in ("not json", "[]", '{"tool_input": {"command": 7}}'):
            result = run_hook("commit", raw, self.repo)
            self.assertEqual((0, ""), (result.returncode, result.stdout), raw)

    def test_a_repository_with_no_commits_counts_whole_files(self):
        with tempfile.TemporaryDirectory() as folder:
            git(folder, "init", "-q")
            self.write("first.py", SWALLOW, folder)
            git(folder, "add", ".")
            self.assertIn("first.py:3", self.decide('git commit -m "first"', cwd=folder))


class MergeTest(CommitRepoTest):
    """A merge that waits to be committed. What a branch already committed is not new; what
    the resolution writes is."""

    def setUp(self):
        super().setUp()
        self.commit_files({"shared.py": "mode = 0\n"})

    def commit_files(self, files):
        for name, text in files.items():
            self.stage(name, text)
        git(self.repo, "commit", "-q", "-m", "work")

    def branch(self, name, files):
        """A branch off the current commit, with one commit that writes these files."""
        git(self.repo, "checkout", "-q", "-b", name)
        self.commit_files(files)
        git(self.repo, "checkout", "-q", "-")

    def merge(self, *branches, folder=None):
        """`git merge --no-commit`, which exits 1 when it stops at a conflict."""
        folder = folder or self.repo
        git(folder, "merge", "-q", "--no-commit", "--no-ff", *branches, check=False)
        path = subprocess.run(["git", "rev-parse", "--git-path", "MERGE_HEAD"], cwd=folder,
                              capture_output=True, text=True, check=True).stdout.strip()
        with open(os.path.join(folder, path), encoding="ascii") as f:
            self.assertEqual(len(branches), len(f.read().split()))

    def conflict(self, theirs="mode = 2\n"):
        """A merge stopped at shared.py, whose other side also brings a file with a finding."""
        self.branch("other", {"theirs.py": SWALLOW, "shared.py": theirs})
        self.commit_files({"shared.py": "mode = 1\n"})
        self.merge("other")

    def test_what_the_other_branch_committed_never_refuses(self):
        self.conflict()
        self.stage("shared.py", "mode = 3\n")
        self.assertIsNone(self.decide('git commit -m "merge"'))

    def test_a_resolution_staged_by_the_command_never_refuses_either(self):
        self.conflict()
        self.write("shared.py", "mode = 3\n")
        for command in ('git add shared.py && git commit -m "merge"', 'git add -A && git commit -m "merge"',
                        'git commit -am "merge"'):
            self.assertIsNone(self.decide(command), command)

    def test_a_finding_the_resolution_writes_is_refused(self):
        self.conflict()
        self.write("shared.py", "mode = 3\n" + SWALLOW)
        for command in ('git add shared.py && git commit -m "merge"', 'git commit -am "merge"'):
            reason = self.decide(command)
            self.assertIn("shared.py:4 [P3 strong]", reason)
            self.assertNotIn("theirs.py", reason)
        git(self.repo, "add", "shared.py")
        self.assertIn("shared.py:4 [P3 strong]", self.decide('git commit -m "merge"'))

    def test_a_finding_added_to_a_file_the_other_branch_brought_is_refused(self):
        self.conflict()
        self.stage("shared.py", "mode = 3\n")
        self.stage("theirs.py", SWALLOW + "# ... existing code ...\n")
        reason = self.decide('git commit -m "merge"')
        self.assertIn("theirs.py:5 [G1 strong]", reason)
        self.assertNotIn("theirs.py:3", reason)

    def test_a_bad_resolution_replaced_by_the_command_no_longer_counts(self):
        self.conflict()
        for clean in ("mode = 1\n", "mode = 2\n", "mode = 3\n"):  # ours, theirs, neither
            self.stage("shared.py", SWALLOW)
            self.write("shared.py", clean)
            self.assertIn("shared.py:3", self.decide('git commit -m "merge"'))
            for command in ('git add shared.py && git commit -m "merge"', 'git commit -am "merge"'):
                self.assertIsNone(self.decide(command), (clean, command))

    def test_a_resolution_that_keeps_both_sides_brings_no_new_lines(self):
        self.conflict(theirs="mode = 2\n" + SWALLOW)
        self.stage("shared.py", "mode = 1\nmode = 2\n" + SWALLOW)
        self.assertIsNone(self.decide('git commit -m "merge"'))

    def test_a_handler_put_together_from_both_sides_is_refused(self):
        self.branch("other", {"shared.py": "try:\n    run()\nexcept ValueError:\n    pass\n"})
        self.commit_files({"shared.py": "try:\n    run()\nexcept Exception:\n    log()\n"})
        self.merge("other")
        self.stage("shared.py", SWALLOW)
        self.assertIn("shared.py:3 [P3 strong]", self.decide('git commit -m "merge"'))

    def test_every_branch_of_an_octopus_merge_counts(self):
        self.branch("one", {"one.py": SWALLOW})
        self.branch("two", {"two.py": SWALLOW})
        self.commit_files({"ours.py": CLEAN})
        self.merge("one", "two")
        self.assertIsNone(self.decide('git commit -m "merge"'))
        self.stage("ours.py", CLEAN + SWALLOW)
        reason = self.decide('git commit -m "merge"')
        self.assertIn("ours.py:4 [P3 strong]", reason)
        self.assertEqual(1, reason.count("[P3 strong]"), reason)

    def test_a_line_that_followed_our_rename_is_not_new(self):
        body = "".join(f"step_{k}()\n" for k in range(10))
        self.commit_files({"before.py": body + SWALLOW})
        self.branch("other", {"before.py": body + SWALLOW + "# ... existing code ...\n"})
        git(self.repo, "mv", "before.py", "after.py")
        git(self.repo, "commit", "-q", "-m", "rename")
        self.merge("other")
        self.assertIsNone(self.decide('git commit -m "merge"'))

    def test_a_merge_in_a_linked_worktree_is_seen_from_a_subfolder(self):
        self.branch("other", {"theirs.py": SWALLOW})
        self.commit_files({"src/ours.py": CLEAN})
        linked = os.path.join(self.repo, "linked")
        git(self.repo, "worktree", "add", "-q", "-b", "side", linked)
        self.merge("other", folder=linked)
        self.assertIsNone(self.decide('git commit -m "merge"', cwd=os.path.join(linked, "src")))

    def test_a_line_another_branch_has_counts_when_no_merge_waits(self):
        self.branch("other", {"theirs.py": SWALLOW})
        git(self.repo, "checkout", "other", "--", "theirs.py")
        self.assertIn("theirs.py:3 [P3 strong]", self.decide('git commit -m "copy"'))


class DiffAndFileTest(RepoTest):
    def run_mode(self, *args):
        return subprocess.run([sys.executable, HOOK, *args], capture_output=True, text=True, cwd=self.repo)

    def test_diff_reports_added_lines_weak_ones_too(self):
        self.write("old.py", SWALLOW + WEAK)
        self.write("fresh.ts", "const a = x as any;\n")
        result = self.run_mode("diff")
        self.assertEqual(1, result.returncode)
        self.assertIn("old.py:5 [P1]", result.stdout)
        self.assertIn("fresh.ts:1 [T1]", result.stdout)
        self.assertNotIn("old.py:3", result.stdout)

    def test_diff_against_a_base_commit(self):
        self.write("old.py", SWALLOW + WEAK)
        git(self.repo, "commit", "-qam", "second")
        self.assertEqual((0, ""), (self.run_mode("diff").returncode, self.run_mode("diff").stdout))
        result = self.run_mode("diff", "HEAD~1")
        self.assertEqual(1, result.returncode)
        self.assertIn("old.py:5 [P1]", result.stdout)

    def test_diff_knows_what_a_function_was_at_the_base(self):
        ladder = "".join(f"    if x == {k}:\n        return {k}\n" for k in range(12))
        self.write("big.py", f"def route(x):\n{ladder}    return -1\n")
        git(self.repo, "add", ".")
        git(self.repo, "commit", "-qm", "big")
        self.write("big.py", f"def route(x):\n{ladder}    log(x)\n    return -1\n")
        self.assertEqual("", self.run_mode("diff").stdout)

    def test_diff_reads_a_renamed_file_as_old_lines(self):
        git(self.repo, "mv", "old.py", "renamed.py")
        self.assertEqual((0, ""), (self.run_mode("diff").returncode, self.run_mode("diff").stdout))

    def test_diff_still_reads_a_new_file_when_another_is_deleted(self):
        os.remove(os.path.join(self.repo, "old.py"))
        self.write("fetch.py", UNRELATED)
        result = self.run_mode("diff")
        self.assertEqual(1, result.returncode)
        self.assertIn("fetch.py:6 [P3 strong]", result.stdout)

    def test_diff_with_nothing_changed_and_outside_a_repository(self):
        self.assertEqual(0, self.run_mode("diff").returncode)
        with tempfile.TemporaryDirectory() as folder:
            result = subprocess.run([sys.executable, HOOK, "diff"], capture_output=True, text=True, cwd=folder)
        self.assertEqual(2, result.returncode)
        self.assertIn("git cannot answer", result.stderr)

    def test_file_checks_one_whole_file(self):
        result = self.run_mode("file", "old.py")
        self.assertEqual(1, result.returncode)
        self.assertIn("old.py:3 [P3 strong]", result.stdout)
        self.write("fine.py", CLEAN)
        self.assertEqual(0, self.run_mode("file", "fine.py").returncode)
        self.assertEqual(2, self.run_mode("file", "gone.py").returncode)
        self.assertEqual(2, self.run_mode("file").returncode)


if __name__ == "__main__":
    unittest.main()
