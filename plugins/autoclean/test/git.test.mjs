import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GitError, git, defaultBase, createWorktree, removeWorktree, trackedFiles, blobHash, head, stageAll, stageTracked, resetHard,
  stagedFiles, unstagedPaths, restoreFromIndex, commit, rebuild, showCommit, gitLimits, untrackedFiles, ignoredPaths, writeTree,
  readTree, statusLines, currentBranchRef, unmergedAutocleanBranches,
} from '../skills/autoclean/scripts/lib/git.mjs';
import { autocleanHome } from '../skills/autoclean/scripts/lib/state.mjs';
import { tempRepo } from './helpers/repo.mjs';
import { hungScript, untilStarted, goneSoon } from './helpers/hung.mjs';

beforeEach(() => {
  process.env.AUTOCLEAN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-home-'));
});

const write = (dir, file, content) => {
  const full = path.join(dir, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
};
const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');

// Commits one file change and returns the new sha.
function commitFile(dir, file, content, msg = `edit ${file}`) {
  write(dir, file, content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD');
}

test('git returns trimmed stdout and throws GitError with the command and stderr', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.throws(
    () => git(dir, 'rev-parse', '--verify', 'no-such-ref'),
    (err) => err instanceof GitError && err.command.includes('rev-parse') && err.stderr.length > 0 && err.message.includes('no-such-ref'),
  );
});

test('defaultBase with a remote fetches and reads origin/HEAD', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' }, { remote: true });
  assert.deepEqual(defaultBase(dir), { remote: true, branch: 'main', ref: 'origin/main' });
});

test('defaultBase sets origin/HEAD itself when it is missing', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' }, { remote: true });
  git(dir, 'remote', 'set-head', 'origin', '-d');
  assert.throws(() => git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD'), GitError);
  assert.deepEqual(defaultBase(dir), { remote: true, branch: 'main', ref: 'origin/main' });
});

test('defaultBase fetches new commits from the remote', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' }, { remote: true });
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-clone-'));
  git(other, 'clone', '-q', git(dir, 'remote', 'get-url', 'origin'), 'c');
  const clone = path.join(other, 'c');
  git(clone, 'config', 'user.name', 'T');
  git(clone, 'config', 'user.email', 't@example.com');
  const sha = commitFile(clone, 'b.txt', 'b\n');
  git(clone, 'push', '-q', 'origin', 'main');
  defaultBase(dir);
  assert.equal(git(dir, 'rev-parse', 'origin/main'), sha);
});

test('defaultBase without a remote is main, else master, else the current branch', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  assert.deepEqual(defaultBase(dir), { remote: false, branch: 'main', ref: 'main' });
  git(dir, 'branch', '-m', 'master');
  assert.deepEqual(defaultBase(dir), { remote: false, branch: 'master', ref: 'master' });
  git(dir, 'branch', '-m', 'trunk');
  assert.deepEqual(defaultBase(dir), { remote: false, branch: 'trunk', ref: 'trunk' });
});

test('createWorktree makes a branch and a worktree under AUTOCLEAN_HOME', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  const wt = createWorktree(dir, 'main', '2026-12-18');
  assert.equal(wt.branch, 'autoclean/2026-12-18');
  assert.equal(wt.path, path.join(autocleanHome(), 'worktrees', `${path.basename(dir)}-2026-12-18`));
  assert.equal(read(wt.path, 'a.txt'), 'a\n');
  assert.equal(git(wt.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'autoclean/2026-12-18');
  assert.equal(head(wt.path), head(dir));
});

test('createWorktree from a remote ref does not set an upstream', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' }, { remote: true });
  const wt = createWorktree(dir, 'origin/main', '2026-12-18');
  assert.throws(() => git(wt.path, 'rev-parse', '--abbrev-ref', '@{upstream}'), GitError);
});

test('a second createWorktree on the same day gets -2, then -3', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  const a = createWorktree(dir, 'main', '2026-12-18');
  const b = createWorktree(dir, 'main', '2026-12-18');
  const c = createWorktree(dir, 'main', '2026-12-18');
  assert.deepEqual([a.branch, b.branch, c.branch], ['autoclean/2026-12-18', 'autoclean/2026-12-18-2', 'autoclean/2026-12-18-3']);
  assert.equal(new Set([a.path, b.path, c.path]).size, 3);
  assert.ok(b.path.endsWith('-2026-12-18-2'));
});

test('a leftover directory at the first path is skipped', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  const leftover = path.join(autocleanHome(), 'worktrees', `${path.basename(dir)}-2026-12-18`);
  fs.mkdirSync(leftover, { recursive: true });
  fs.writeFileSync(path.join(leftover, 'junk'), 'x');
  const wt = createWorktree(dir, 'main', '2026-12-18');
  assert.equal(wt.branch, 'autoclean/2026-12-18-2');
  assert.notEqual(wt.path, leftover);
  assert.ok(fs.existsSync(path.join(leftover, 'junk')), 'the leftover is not touched');
});

test('a leftover branch with no worktree is skipped too', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  git(dir, 'branch', 'autoclean/2026-12-18');
  const wt = createWorktree(dir, 'main', '2026-12-18');
  assert.equal(wt.branch, 'autoclean/2026-12-18-2');
});

test('a worktree whose folder was deleted by hand does not block the next one', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  const a = createWorktree(dir, 'main', '2026-12-18');
  fs.rmSync(a.path, { recursive: true, force: true });
  const b = createWorktree(dir, 'main', '2026-12-18');
  assert.ok(fs.existsSync(path.join(b.path, 'a.txt')));
  assert.notEqual(b.branch, a.branch);
});

test('removeWorktree removes the folder and prunes, keeping or deleting the branch', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  const a = createWorktree(dir, 'main', '2026-12-18');
  write(a.path, 'dirty.txt', 'uncommitted');
  removeWorktree(dir, a.path, { deleteBranch: null });
  assert.equal(fs.existsSync(a.path), false);
  assert.ok(!git(dir, 'worktree', 'list').includes(a.path));
  assert.ok(git(dir, 'branch', '--list', a.branch).includes(a.branch));

  const b = createWorktree(dir, 'main', '2026-12-18');
  removeWorktree(dir, b.path, { deleteBranch: b.branch });
  assert.equal(fs.existsSync(b.path), false);
  assert.equal(git(dir, 'branch', '--list', b.branch), '');
});

test('removeWorktree copes with a folder that is already gone', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  const a = createWorktree(dir, 'main', '2026-12-18');
  fs.rmSync(a.path, { recursive: true, force: true });
  removeWorktree(dir, a.path, { deleteBranch: a.branch });
  assert.equal(git(dir, 'branch', '--list', a.branch), '');
  assert.ok(!git(dir, 'worktree', 'list').includes(a.path));
});

test('trackedFiles lists tracked files only', () => {
  const dir = tempRepo({ 'a.txt': 'a\n', 'src/b.py': 'b\n' });
  write(dir, 'untracked.txt', 'u');
  assert.deepEqual(trackedFiles(dir), new Set(['a.txt', 'src/b.py']));
});

test('trackedFiles keeps unusual names intact', () => {
  const dir = tempRepo({ 'sp ace/é.py': 'x\n' });
  assert.deepEqual(trackedFiles(dir), new Set(['sp ace/é.py']));
});

test('blobHash gives the HEAD blob, ignoring working tree edits, and null for a missing file', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  const expected = git(dir, 'hash-object', 'a.txt');
  assert.equal(blobHash(dir, 'a.txt'), expected);
  write(dir, 'a.txt', 'changed\n');
  assert.equal(blobHash(dir, 'a.txt'), expected);
  assert.equal(blobHash(dir, 'nope.txt'), null);
  assert.equal(blobHash(dir, '.'), null);
});

test('blobHash takes a ref and hashes that version of the file', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' }, { remote: true });
  const baseHash = git(dir, 'hash-object', 'a.txt');
  commitFile(dir, 'a.txt', 'local change\n');
  commitFile(dir, 'local-only.txt', 'x\n');
  assert.notEqual(blobHash(dir, 'a.txt'), baseHash);
  assert.equal(blobHash(dir, 'a.txt', 'origin/main'), baseHash);
  assert.equal(blobHash(dir, 'a.txt', 'HEAD~2'), baseHash);
  assert.equal(blobHash(dir, 'local-only.txt', 'origin/main'), null);
  assert.equal(blobHash(dir, 'a.txt', 'no-such-ref'), null);
});

test('head, stageAll, stagedFiles and resetHard', () => {
  const dir = tempRepo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
  const first = head(dir);
  assert.match(first, /^[0-9a-f]{40}$/);
  write(dir, 'a.txt', 'a2\n');
  write(dir, 'new/c.txt', 'c\n');
  fs.rmSync(path.join(dir, 'b.txt'));
  assert.deepEqual(stagedFiles(dir), []);
  stageAll(dir);
  assert.deepEqual(stagedFiles(dir).sort(), ['a.txt', 'b.txt', 'new/c.txt']);
  git(dir, 'commit', '-q', '-m', 'second');
  assert.notEqual(head(dir), first);
  resetHard(dir, first);
  assert.equal(head(dir), first);
  assert.equal(read(dir, 'a.txt'), 'a\n');
  assert.ok(fs.existsSync(path.join(dir, 'b.txt')));
});

test('stageTracked stages edits and deletions of tracked files and leaves new files alone', () => {
  const dir = tempRepo({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' });
  write(dir, 'a.txt', 'a2\n');
  fs.rmSync(path.join(dir, 'b.txt'));
  write(dir, 'artifact.log', 'left by a check run\n');
  write(dir, 'new/d.txt', 'd\n');
  stageTracked(dir);
  assert.deepEqual(stagedFiles(dir).sort(), ['a.txt', 'b.txt']);
  assert.deepEqual(unstagedPaths(dir).sort(), ['artifact.log', 'new/d.txt']);
});

test('stagedFiles lists both sides of a rename', () => {
  const dir = tempRepo({ 'old.txt': 'some content that stays the same\n' });
  git(dir, 'mv', 'old.txt', 'new.txt');
  assert.deepEqual(stagedFiles(dir).sort(), ['new.txt', 'old.txt']);
});

test('unstagedPaths lists edits and new files, and restoreFromIndex brings back the staged content', () => {
  const dir = tempRepo({ 'src/a.py': 'v0\n' });
  write(dir, 'src/a.py', 'v1\n');
  stageAll(dir);
  write(dir, 'src/a.py', 'v2\n');
  write(dir, 'tests/test_new.py', 'new\n');
  assert.deepEqual(unstagedPaths(dir).sort(), ['src/a.py', 'tests/test_new.py']);
  restoreFromIndex(dir, ['src/a.py']);
  assert.equal(read(dir, 'src/a.py'), 'v1\n');
  assert.deepEqual(unstagedPaths(dir), ['tests/test_new.py']);
  assert.equal(read(dir, 'tests/test_new.py'), 'new\n');
});

test('unstagedPaths is empty for a clean tree and ignores gitignored files', () => {
  const dir = tempRepo({ '.gitignore': 'build/\n', 'a.txt': 'a\n' });
  assert.deepEqual(unstagedPaths(dir), []);
  write(dir, 'build/out.js', 'x');
  assert.deepEqual(unstagedPaths(dir), []);
});

test('restoreFromIndex brings back a tracked file deleted in the working tree', () => {
  const dir = tempRepo({ 'src/a.py': 'v0\n', 'keep.py': 'k\n' });
  fs.rmSync(path.join(dir, 'src/a.py'));
  assert.deepEqual(unstagedPaths(dir), ['src/a.py']);
  restoreFromIndex(dir, ['src/a.py']);
  assert.equal(read(dir, 'src/a.py'), 'v0\n');
  assert.deepEqual(unstagedPaths(dir), []);
});

test('restoreFromIndex deletes a new untracked file inside a new directory, and the empty directory', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  write(dir, 'newdir/deep/x.py', 'x\n');
  write(dir, 'newdir/deep/y.py', 'y\n');
  assert.deepEqual(unstagedPaths(dir).sort(), ['newdir/deep/x.py', 'newdir/deep/y.py']);
  restoreFromIndex(dir, ['newdir/deep/x.py']);
  assert.equal(fs.existsSync(path.join(dir, 'newdir/deep/x.py')), false);
  assert.ok(fs.existsSync(path.join(dir, 'newdir/deep/y.py')));
  restoreFromIndex(dir, ['newdir/deep/y.py']);
  assert.equal(fs.existsSync(path.join(dir, 'newdir')), false);
  assert.deepEqual(unstagedPaths(dir), []);
});

test('restoreFromIndex keeps a directory that still holds tracked files', () => {
  const dir = tempRepo({ 'src/a.py': 'a\n' });
  write(dir, 'src/extra.py', 'e\n');
  restoreFromIndex(dir, ['src/extra.py']);
  assert.ok(fs.existsSync(path.join(dir, 'src/a.py')));
});

test('restoreFromIndex handles a mix, an empty list and a path that is already gone', () => {
  const dir = tempRepo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
  restoreFromIndex(dir, []);
  write(dir, 'a.txt', 'changed\n');
  fs.rmSync(path.join(dir, 'b.txt'));
  write(dir, 'c.txt', 'c\n');
  restoreFromIndex(dir, ['a.txt', 'b.txt', 'c.txt', 'never-existed.txt']);
  assert.equal(read(dir, 'a.txt'), 'a\n');
  assert.equal(read(dir, 'b.txt'), 'b\n');
  assert.equal(fs.existsSync(path.join(dir, 'c.txt')), false);
});

test('restoreFromIndex refuses a path outside the repo', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  const outside = path.join(os.tmpdir(), `autoclean-outside-${process.pid}`);
  fs.writeFileSync(outside, 'keep');
  assert.throws(() => restoreFromIndex(dir, [`../${path.basename(outside)}`]), /outside/);
  assert.ok(fs.existsSync(outside));
  fs.rmSync(outside);
});

test('commit returns ok and the sha, with subject and body', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  write(dir, 'a.txt', 'b\n');
  stageAll(dir);
  const r = commit(dir, 'remove thing', 'Because it is unused.');
  assert.equal(r.ok, true);
  assert.equal(r.sha, head(dir));
  assert.equal(git(dir, 'log', '-1', '--format=%s'), 'remove thing');
  assert.equal(git(dir, 'log', '-1', '--format=%b'), 'Because it is unused.');
  assert.equal(git(dir, 'log', '-1', '--format=%an <%ae>'), 'Test User <test@example.com>');
});

test('commit with nothing staged is refused without throwing', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  const r = commit(dir, 'empty', '');
  assert.equal(r.ok, false);
  assert.equal(r.sha, undefined);
  assert.ok(r.output.length > 0);
});

test('commit refused by a pre-commit hook returns ok false with the hook output', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  const hook = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(hook, '#!/bin/sh\necho "lint failed: unused thing" >&2\nexit 1\n', { mode: 0o755 });
  const before = head(dir);
  write(dir, 'a.txt', 'b\n');
  stageAll(dir);
  const r = commit(dir, 'remove thing', 'body');
  assert.equal(r.ok, false);
  assert.match(r.output, /lint failed: unused thing/);
  assert.equal(head(dir), before);
});

test('a passing hook runs on commit', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  const hook = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(hook, `#!/bin/sh\ntouch "${path.join(dir, 'hook-ran')}"\n`, { mode: 0o755 });
  write(dir, 'a.txt', 'b\n');
  stageAll(dir);
  assert.equal(commit(dir, 's', 'b').ok, true);
  assert.ok(fs.existsSync(path.join(dir, 'hook-ran')));
});

test('rebuild keeps the first and third commit and drops the second', () => {
  const dir = tempRepo({ 'one.txt': '1\n', 'two.txt': '2\n', 'three.txt': '3\n' });
  const base = head(dir);
  const c1 = commitFile(dir, 'one.txt', 'one changed\n');
  const c2 = commitFile(dir, 'two.txt', 'two changed\n');
  const c3 = commitFile(dir, 'three.txt', 'three changed\n');
  assert.deepEqual(rebuild(dir, base, [c1, c3]), { picked: [c1, c3], dropped: [] });
  assert.equal(read(dir, 'one.txt'), 'one changed\n');
  assert.equal(read(dir, 'two.txt'), '2\n');
  assert.equal(read(dir, 'three.txt'), 'three changed\n');
  assert.equal(git(dir, 'rev-list', '--count', `${base}..HEAD`), '2');
  assert.deepEqual(git(dir, 'log', '--format=%s', `${base}..HEAD`).split('\n'), ['edit three.txt', 'edit one.txt']);
  assert.equal(git(dir, 'status', '--porcelain'), '');
  assert.notEqual(head(dir), c2);
});

test('rebuild with no shas leaves HEAD at the base', () => {
  const dir = tempRepo({ 'one.txt': '1\n' });
  const base = head(dir);
  commitFile(dir, 'one.txt', 'changed\n');
  assert.deepEqual(rebuild(dir, base, []), { picked: [], dropped: [] });
  assert.equal(head(dir), base);
});

test('rebuild skips a conflicting commit and leaves a clean tree with no cherry-pick in progress', () => {
  const dir = tempRepo({ 'f.txt': 'line\n', 'other.txt': 'o\n' });
  const base = head(dir);
  const c1 = commitFile(dir, 'other.txt', 'o changed\n');
  const c2 = commitFile(dir, 'f.txt', 'line two\n');
  const c3 = commitFile(dir, 'f.txt', 'line three\n');
  // c3 depends on c2. Dropping c2 makes c3 conflict, after c1 has already applied.
  assert.deepEqual(rebuild(dir, base, [c1, c3]), { picked: [c1], dropped: [c3] });
  assert.equal(git(dir, 'rev-list', '--count', `${base}..HEAD`), '1');
  assert.equal(git(dir, 'status', '--porcelain'), '');
  assert.equal(fs.existsSync(path.join(dir, '.git', 'CHERRY_PICK_HEAD')), false);
  assert.equal(fs.existsSync(path.join(dir, '.git', 'sequencer')), false);
  assert.equal(read(dir, 'other.txt'), 'o changed\n');
  assert.equal(read(dir, 'f.txt'), 'line\n');
  // The tree is usable afterwards.
  assert.deepEqual(rebuild(dir, base, [c1, c2, c3]), { picked: [c1, c2, c3], dropped: [] });
  assert.equal(read(dir, 'f.txt'), 'line three\n');
});

test('rebuild with a conflicting middle commit still picks the commits on either side', () => {
  const dir = tempRepo({ 'f.txt': 'line\n', 'a.txt': 'a\n', 'z.txt': 'z\n' });
  const base = head(dir);
  const c1 = commitFile(dir, 'a.txt', 'a changed\n');
  const c2 = commitFile(dir, 'f.txt', 'line two\n');
  const c3 = commitFile(dir, 'f.txt', 'line three\n');
  const c4 = commitFile(dir, 'z.txt', 'z changed\n');
  assert.deepEqual(rebuild(dir, base, [c1, c3, c4]), { picked: [c1, c4], dropped: [c3] });
  assert.equal(read(dir, 'a.txt'), 'a changed\n');
  assert.equal(read(dir, 'z.txt'), 'z changed\n');
  assert.equal(read(dir, 'f.txt'), 'line\n');
  assert.equal(git(dir, 'status', '--porcelain'), '');
  assert.notEqual(c2, c3);
});

test('rebuild works inside a linked worktree and leaves it clean after a conflict', () => {
  const repo = tempRepo({ 'f.txt': 'line\n' });
  const wt = createWorktree(repo, 'main', '2026-12-18');
  const base = head(wt.path);
  const c2 = commitFile(wt.path, 'f.txt', 'line two\n');
  const c3 = commitFile(wt.path, 'f.txt', 'line three\n');
  assert.deepEqual(rebuild(wt.path, base, [c3]), { picked: [], dropped: [c3] });
  assert.equal(head(wt.path), base);
  assert.equal(git(wt.path, 'status', '--porcelain'), '');
  const gitDir = git(wt.path, 'rev-parse', '--absolute-git-dir');
  assert.equal(fs.existsSync(path.join(gitDir, 'CHERRY_PICK_HEAD')), false);
  assert.deepEqual(rebuild(wt.path, base, [c2, c3]), { picked: [c2, c3], dropped: [] });
});

test('rebuild drops a pick that comes out empty and leaves nothing in progress', () => {
  const dir = tempRepo({ 'f.txt': 'a\n' });
  const base = head(dir);
  const c1 = commitFile(dir, 'f.txt', 'b\n');
  // Picking c1 twice: the second pick changes nothing.
  assert.deepEqual(rebuild(dir, base, [c1, c1]), { picked: [c1], dropped: [c1] });
  assert.equal(git(dir, 'rev-list', '--count', `${base}..HEAD`), '1');
  assert.equal(git(dir, 'status', '--porcelain'), '');
  assert.equal(fs.existsSync(path.join(dir, '.git', 'CHERRY_PICK_HEAD')), false);
});

test('showCommit returns the message and the patch', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  const sha = commitFile(dir, 'a.txt', 'changed\n', 'remove the old thing');
  const text = showCommit(dir, sha);
  assert.match(text, /remove the old thing/);
  assert.match(text, /\+changed/);
  assert.match(text, /-a$/m);
});

test('a git call past the time limit is killed, hooks and all, and throws saying it timed out', async () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  const pidFile = path.join(dir, '..', `${path.basename(dir)}-hook.pid`);
  // The hook leaves a grandchild that holds git's output open, which must not hold up the timeout.
  fs.writeFileSync(path.join(dir, '.git', 'hooks', 'pre-commit'), hungScript(pidFile), { mode: 0o755 });
  write(dir, 'a.txt', 'b\n');
  stageAll(dir);
  const saved = gitLimits.timeoutMs;
  let started;
  try {
    started = await untilStarted(pidFile, (limit) => {
      // A commit killed partway leaves the index locked.
      fs.rmSync(path.join(dir, '.git', 'index.lock'), { force: true });
      gitLimits.timeoutMs = limit;
      const timedOut = (err) => err instanceof GitError && /^git commit /.test(err.command) && err.message.includes(`timed out after ${limit} ms`);
      assert.throws(() => commit(dir, 's', 'b'), timedOut);
    });
  } finally {
    gitLimits.timeoutMs = saved;
  }
  assert.ok(started.elapsedMs < started.limitMs + 7000, `took ${started.elapsedMs} ms`);
  assert.equal(await goneSoon(started.pid), true, 'the hook\'s grandchild is still running');
});

test('untrackedFiles leaves out ignored files, and ignoredPaths lists them, a whole ignored directory once', () => {
  const dir = tempRepo({ '.gitignore': '*.log\nbuild/\n', 'src/a.py': 'x\n' });
  write(dir, 'new.py', 'n\n');
  write(dir, 'run.log', 'l\n');
  write(dir, 'build/deep/out.txt', 'o\n');
  write(dir, 'src/trace.log', 't\n');
  assert.deepEqual(untrackedFiles(dir), ['new.py']);
  assert.deepEqual(ignoredPaths(dir).sort(), ['build/', 'run.log', 'src/trace.log']);
  assert.deepEqual(ignoredPaths(dir, 'build/'), ['build/deep/out.txt']);
});

test('readTree puts back the index writeTree recorded, and leaves the working tree alone', () => {
  const dir = tempRepo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
  write(dir, 'a.txt', 'staged\n');
  stageAll(dir);
  const tree = writeTree(dir);
  write(dir, 'b.txt', 'sneaky\n');
  write(dir, 'c.txt', 'new\n');
  git(dir, 'add', 'b.txt', 'c.txt');
  readTree(dir, tree);
  assert.deepEqual(stagedFiles(dir), ['a.txt']);
  assert.deepEqual(unstagedPaths(dir), ['b.txt', 'c.txt']);
  assert.equal(read(dir, 'b.txt'), 'sneaky\n');
});

test('statusLines shows staged, unstaged and untracked changes', () => {
  const dir = tempRepo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
  assert.equal(statusLines(dir), '');
  write(dir, 'a.txt', 'x\n');
  write(dir, 'b.txt', 'y\n');
  git(dir, 'add', 'b.txt');
  write(dir, 'new/c.txt', 'c\n');
  assert.deepEqual(statusLines(dir).split('\0').filter(Boolean).sort(), [' M a.txt', '?? new/c.txt', 'M  b.txt']);
});

test('currentBranchRef names the checked out branch, and is null when HEAD is detached', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  assert.equal(currentBranchRef(dir), 'refs/heads/main');
  git(dir, 'checkout', '-q', '--detach');
  assert.equal(currentBranchRef(dir), null);
});

test('unmergedAutocleanBranches lists only autoclean branches with commits the base lacks', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  git(dir, 'branch', 'autoclean/2026-12-01');
  git(dir, 'checkout', '-q', '-b', 'autoclean/2026-12-08');
  commitFile(dir, 'a.txt', 'b\n');
  git(dir, 'checkout', '-q', '-b', 'feature');
  commitFile(dir, 'a.txt', 'c\n');
  git(dir, 'checkout', '-q', 'main');
  assert.deepEqual(unmergedAutocleanBranches(dir, 'main'), ['autoclean/2026-12-08']);
  git(dir, 'merge', '-q', '--ff-only', 'autoclean/2026-12-08');
  assert.deepEqual(unmergedAutocleanBranches(dir, 'main'), []);
});

test('createWorktree names the worktree and branch to onPlanned before it adds them', () => {
  const dir = tempRepo({ 'a.txt': 'a\n' });
  let planned = null;
  const wt = createWorktree(dir, 'main', '2026-12-18', {
    onPlanned: (p) => {
      planned = { ...p, existed: fs.existsSync(p.path) };
    },
  });
  assert.deepEqual(planned, { path: wt.path, branch: wt.branch, existed: false });
});
