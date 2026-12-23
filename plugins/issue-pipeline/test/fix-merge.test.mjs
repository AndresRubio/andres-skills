import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { git, makeRepoWithOrigin, tempDir, writeFiles } from './helpers/git.mjs';
import { runCli } from './helpers/cli.mjs';

const BRANCH = 'pipeline/5-x';
const PROGRESS = 'docs/pipeline/5/progress.md';
const IDENTITY = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };

const commitAll = (root, message) => { git(root, ['add', '-A']); git(root, ['commit', '-m', message]); };
const read = (root, file) => readFileSync(path.join(root, file), 'utf8');
const sha = (root, ref = 'HEAD') => git(root, ['rev-parse', ref]).trim();
const status = (root) => git(root, ['status', '--porcelain']).trim();
const merging = (root) => { try { git(root, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']); return true; } catch { return false; } };

// A pipeline branch and a base that has moved on. `ours` and `theirs` are what each side does to the
// files both started from. Most tests want the same conflict, so that one is built once and copied.
let conflict;
function setup(sides) {
  if (sides) return build(sides);
  conflict ??= build();
  const root = path.join(tempDir('merge-'), 'work');
  cpSync(conflict, root, { recursive: true });
  return root;
}

function build({ ours = { 'shared.txt': 'ours\n' }, theirs = { 'shared.txt': 'theirs\n' }, files = {} } = {}) {
  const { root } = makeRepoWithOrigin({ 'shared.txt': 'start\n', 'other.txt': 'start\n', [PROGRESS]: 'start\n', ...files });
  const change = (edits, message) => {
    for (const [file, text] of Object.entries(edits)) {
      if (text === null) rmSync(path.join(root, file));
      else writeFiles(root, { [file]: text });
    }
    commitAll(root, message);
  };
  const main = git(root, ['branch', '--show-current']).trim();
  git(root, ['switch', '-c', BRANCH]);
  change(ours, 'ours');
  git(root, ['switch', main]);
  change(theirs, 'theirs');
  git(root, ['push', 'origin', 'HEAD:main']);
  git(root, ['switch', BRANCH]);
  return root;
}

function message(text) {
  const file = path.join(tempDir('msg-'), 'message.txt');
  writeFiles(path.dirname(file), { 'message.txt': `${text}\n\nCo-Authored-By: Claude Test <noreply@anthropic.com>\n` });
  return file;
}

const start = (cwd, ...more) => runCli(['fix-merge', '--base', 'origin/main', '--message-file', message('fix: review findings'), ...more], { cwd, env: IDENTITY });
const abort = (cwd) => runCli(['fix-merge-abort'], { cwd, env: IDENTITY });
const finish = (cwd) => runCli(['fix-merge-commit', '--message-file', message('merge: take the base in')], { cwd, env: IDENTITY });
function ok(r) {
  assert.equal(r.code, 0, r.stdout + r.stderr);
  return r.json();
}

test('fix-merge commits the fixes before it merges, so an aborted merge keeps them', () => {
  const root = setup();
  writeFiles(root, { 'other.txt': 'fixed\n', 'new.test.txt': 'new\n' });
  const r = ok(start(root));
  assert.equal(r.committed, sha(root));
  assert.match(git(root, ['log', '-1', '--format=%B']), /^fix: review findings\n\nCo-Authored-By: /);
  assert.deepEqual([r.merging, r.conflicts], [true, ['shared.txt']]);
  // What used to lose them: everything staged during the merge, then an abort.
  git(root, ['add', '-A']);
  git(root, ['merge', '--abort']);
  assert.deepEqual([read(root, 'other.txt'), read(root, 'new.test.txt'), read(root, 'shared.txt')], ['fixed\n', 'new\n', 'ours\n']);
});

test('fix-merge with nothing to commit goes straight to the merge', () => {
  const root = setup();
  const before = sha(root);
  assert.deepEqual(ok(start(root)), { committed: null, added: [], merging: true, conflicts: ['shared.txt'], unmarked: [] });
  assert.equal(sha(root), before);
});

test('fix-merge names the new files it committed, and deleting one during the merge takes it out again', () => {
  const root = setup();
  writeFiles(root, { 'other.txt': 'fixed\n', 'test/new.test.txt': 'new\n', 'report.log': 'output\n', 'docs/pipeline/5/notes.md': 'new\n' });
  assert.deepEqual(ok(start(root)).added, ['report.log', 'test/new.test.txt']);
  rmSync(path.join(root, 'report.log'));
  writeFiles(root, { 'shared.txt': 'both\n' });
  ok(finish(root));
  assert.deepEqual(git(root, ['ls-tree', '-r', '--name-only', 'HEAD', '--', 'report.log', 'test']).trim(), 'test/new.test.txt');
});

test('fix-merge leaves the pipeline files uncommitted, and an aborted merge keeps them too', () => {
  const root = setup();
  writeFiles(root, { [PROGRESS]: 'decisions\n', 'docs/pipeline/5/evidence.md': 'new\n' });
  assert.equal(ok(start(root)).committed, null);
  git(root, ['merge', '--abort']);
  assert.deepEqual([read(root, PROGRESS), read(root, 'docs/pipeline/5/evidence.md')], ['decisions\n', 'new\n']);
});

test('fix-merge run from a folder inside the repository still commits every fix', () => {
  const root = setup();
  writeFiles(root, { 'other.txt': 'fixed\n' });
  mkdirSync(path.join(root, 'src'));
  assert.equal(ok(start(path.join(root, 'src'))).committed, sha(root));
});

test('fix-merge lists a conflict that has no markers to find it by', () => {
  const root = setup({ ours: { 'gone.txt': 'ours\n', 'shared.txt': 'ours\n' }, theirs: { 'gone.txt': null, 'shared.txt': 'theirs\n' }, files: { 'gone.txt': 'start\n' } });
  const r = ok(start(root));
  assert.deepEqual([r.conflicts, r.unmarked], [['gone.txt', 'shared.txt'], ['gone.txt']]);
});

test('fix-merge leaves a merge without conflicts open, so the checks run before it is committed', () => {
  const root = setup({ theirs: { 'other.txt': 'theirs\n' } });
  const before = sha(root);
  assert.deepEqual(ok(start(root)), { committed: null, added: [], merging: true, conflicts: [], unmarked: [] });
  assert.deepEqual([sha(root), merging(root)], [before, true]);
  ok(finish(root));
  assert.equal(sha(root, 'HEAD^2'), sha(root, 'origin/main'));
});

test('fix-merge has nothing to merge when the branch already holds its base', () => {
  const root = setup();
  git(root, ['merge', '-X', 'ours', '--no-edit', 'origin/main']);
  assert.deepEqual(ok(start(root)), { committed: null, added: [], merging: false, conflicts: [], unmarked: [] });
});

test('fix-merge refuses while a merge is open, before it commits anything', () => {
  const root = setup();
  ok(start(root));
  const before = sha(root);
  const r = start(root);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /a merge is already open/);
  assert.deepEqual([sha(root), merging(root)], [before, true]);
});

test('fix-merge run again after its merge has nothing to merge and lists no conflict', () => {
  const root = setup();
  ok(start(root));
  writeFiles(root, { 'shared.txt': 'both\n' });
  ok(finish(root));
  assert.deepEqual(ok(start(root)), { committed: null, added: [], merging: false, conflicts: [], unmarked: [] });
});

test('fix-merge does what it says whatever the user configured for merges', () => {
  const root = setup();
  git(root, ['config', 'merge.ff', 'only']);
  git(root, ['config', 'merge.autoStash', 'true']);
  writeFiles(root, { [PROGRESS]: 'decisions\n' });
  assert.equal(ok(start(root)).merging, true);
  assert.equal(read(root, PROGRESS), 'decisions\n', 'not stashed away while the merge is open');
});

test('fix-merge reads a conflict between two symlinks as unmarked, without following them', () => {
  const root = setup();
  const link = (target) => { rmSync(path.join(root, 'shared.txt')); symlinkSync(target, path.join(root, 'shared.txt')); commitAll(root, target); };
  link('docs');
  git(root, ['switch', '--detach', 'origin/main']);
  link('other.txt');
  git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  git(root, ['switch', BRANCH]);
  assert.deepEqual(ok(start(root)).unmarked, ['shared.txt']);
});

test('fix-merge reports a merge git refuses to start as an error', () => {
  const root = setup({ theirs: { [PROGRESS]: 'theirs\n' } });
  writeFiles(root, { [PROGRESS]: 'decisions\n' });
  const r = start(root);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /would be overwritten by merge/);
  assert.deepEqual([read(root, PROGRESS), merging(root)], ['decisions\n', false]);
});

test('fix-merge-commit commits what the checks ran on: the resolved files and the edits they needed elsewhere', () => {
  const root = setup();
  ok(start(root));
  writeFiles(root, { 'shared.txt': 'both\n', 'other.txt': 'adapted\n' });
  const r = ok(finish(root));
  assert.deepEqual(r, { merge: sha(root), resolved: ['shared.txt'], untracked: [] });
  assert.deepEqual([git(root, ['show', 'HEAD:shared.txt']), git(root, ['show', 'HEAD:other.txt'])], ['both\n', 'adapted\n']);
  assert.match(git(root, ['log', '-1', '--format=%B']), /^merge: take the base in\n\nCo-Authored-By: /);
  assert.equal(sha(root, 'HEAD^2'), sha(root, 'origin/main'));
});

test('fix-merge-commit leaves the pipeline files and names the new files it left out', () => {
  const root = setup();
  writeFiles(root, { [PROGRESS]: 'decisions\n' });
  ok(start(root));
  writeFiles(root, { 'shared.txt': 'both\n', 'coverage/out.txt': 'from the checks\n', 'needed.txt': 'staged by name\n', 'docs/pipeline/5/new.md': 'new\n' });
  git(root, ['add', '--', 'needed.txt']);
  assert.deepEqual(ok(finish(root)).untracked, ['coverage/out.txt']);
  assert.equal(git(root, ['show', 'HEAD:needed.txt']), 'staged by name\n');
  assert.equal(git(root, ['show', `HEAD:${PROGRESS}`]), 'start\n');
});

test('fix-merge-commit refuses a file that still has conflict markers, staged or not', () => {
  for (const stage of [false, true]) {
    const root = setup();
    ok(start(root));
    const before = sha(root);
    if (stage) git(root, ['add', 'shared.txt']);
    const r = finish(root);
    assert.equal(r.code, 1, `staged: ${stage}`);
    assert.match(r.stderr, /conflict markers left in shared\.txt/);
    assert.deepEqual([sha(root), merging(root)], [before, true]);
  }
});

test('fix-merge-commit refuses a file with any one marker line left', () => {
  const root = setup();
  ok(start(root));
  for (const line of ['<<<<<<< HEAD', '||||||| 1a2b3c4', '>>>>>>> origin/main']) {
    writeFiles(root, { 'shared.txt': `ours\n${line}\ntheirs\n` });
    assert.match(finish(root).stderr, /conflict markers left in shared\.txt/, line);
  }
});

test('the longer markers of a file both sides renamed are markers too', () => {
  const body = (line) => `${'same\n'.repeat(9)}${line}\n`;
  const root = setup({ files: { 'a.txt': body('start') }, ours: { 'a.txt': null, 'b.txt': body('ours') }, theirs: { 'a.txt': null, 'c.txt': body('theirs') } });
  const r = ok(start(root));
  assert.match(read(root, 'b.txt'), /^<{8} /m);
  assert.deepEqual([r.conflicts, r.unmarked], [['a.txt', 'b.txt', 'c.txt'], ['a.txt']]);
  assert.match(finish(root).stderr, /conflict markers left in b\.txt, c\.txt/);
});

test('fix-merge-commit reads the marker length a file sets with an attribute, shorter or longer', () => {
  const files = { '.gitattributes': '*.md conflict-marker-size=3\n*.txt conflict-marker-size=12\n', 'a.md': 'start\n' };
  const root = setup({ files, ours: { 'a.md': 'ours\n', 'shared.txt': 'ours\n' }, theirs: { 'a.md': 'theirs\n', 'shared.txt': 'theirs\n' } });
  assert.deepEqual(ok(start(root)).unmarked, []);
  assert.match(read(root, 'a.md'), /^<<< /m);
  writeFiles(root, { 'shared.txt': 'A conflict starts with\n<<<<<<< HEAD\n' });
  assert.match(finish(root).stderr, /conflict markers left in a\.md"/);
  writeFiles(root, { 'a.md': 'both\n' });
  assert.deepEqual(ok(finish(root)).resolved, ['a.md', 'shared.txt']);
});

test('fix-merge-commit takes a conflict whose folder the resolution turned into a file', () => {
  const root = setup({ files: { 'lib/a.txt': 'start\n' }, ours: { 'lib/a.txt': 'ours\n' }, theirs: { 'lib/a.txt': 'theirs\n' } });
  ok(start(root));
  rmSync(path.join(root, 'lib'), { recursive: true });
  writeFiles(root, { lib: 'both\n' });
  git(root, ['add', '--', 'lib']);
  assert.deepEqual(ok(finish(root)).resolved, ['lib/a.txt']);
  assert.equal(git(root, ['show', 'HEAD:lib']), 'both\n');
  assert.equal(status(root), '');
});

test('fix-merge-commit says how to choose the commit of a submodule that is not checked out', () => {
  const root = setup();
  const commits = [sha(root, 'HEAD~1'), sha(root), sha(root, 'origin/main')];
  const link = (commit) => git(root, ['update-index', '--add', '--cacheinfo', `160000,${commit},vendor/sub`]);
  const record = (commit) => { link(commit); git(root, ['commit', '-m', 'move the submodule']); };
  git(root, ['switch', '--detach', 'HEAD~1']);
  record(commits[0]);
  const from = sha(root);
  record(commits[1]);
  const theirs = sha(root);
  git(root, ['switch', '-C', BRANCH, from]);
  record(commits[2]);
  git(root, ['push', '--force', 'origin', `${theirs}:main`]);
  git(root, ['fetch', 'origin']);
  assert.deepEqual(ok(start(root)).unmarked, ['vendor/sub']);
  assert.match(finish(root).stderr, /vendor\/sub is a submodule that is not checked out.*git update-index --cacheinfo 160000,<commit>,vendor\/sub/);
  assert.equal(merging(root), true);
  link(commits[1]);
  assert.deepEqual(ok(finish(root)).resolved, ['vendor/sub']);
  assert.match(git(root, ['ls-tree', 'HEAD', 'vendor/sub']), new RegExp(commits[1]));
});

test('fix-merge-commit takes the last edit of a file that was staged before it', () => {
  const root = setup();
  ok(start(root));
  writeFiles(root, { 'shared.txt': 'first try\n' });
  git(root, ['add', 'shared.txt']);
  writeFiles(root, { 'shared.txt': 'both\n' });
  assert.deepEqual(ok(finish(root)).resolved, ['shared.txt']);
  assert.equal(git(root, ['show', 'HEAD:shared.txt']), 'both\n');
});

test('fix-merge-commit takes a conflict that was resolved by deleting the file', () => {
  for (const remove of [(root) => rmSync(path.join(root, 'shared.txt')), (root) => git(root, ['rm', '-q', '-f', 'shared.txt'])]) {
    const root = setup();
    ok(start(root));
    remove(root);
    assert.deepEqual(ok(finish(root)).resolved, ['shared.txt']);
    assert.equal(git(root, ['ls-tree', '--name-only', 'HEAD', 'shared.txt']), '');
  }
});

test('fix-merge-commit takes a file that was removed from the index and written again', () => {
  const root = setup();
  ok(start(root));
  git(root, ['rm', '-q', '-f', 'shared.txt']);
  writeFiles(root, { 'shared.txt': 'both\n' });
  ok(finish(root));
  assert.equal(git(root, ['show', 'HEAD:shared.txt']), 'both\n');
});

test('fix-merge-commit names files with spaces, accents and glob characters as they are', () => {
  const odd = 'días [a]*.txt';
  const root = setup({ files: { [odd]: 'start\n' }, ours: { [odd]: 'ours\n' }, theirs: { [odd]: 'theirs\n' } });
  assert.deepEqual(ok(start(root)).conflicts, [odd]);
  writeFiles(root, { [odd]: 'both\n', 'días ab.txt': 'not part of the merge\n' });
  const r = ok(finish(root));
  assert.deepEqual([r.resolved, r.untracked], [[odd], ['días ab.txt']]);
});

test('fix-merge-commit without an open merge is an error', () => {
  const root = setup();
  const r = finish(root);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /no merge is open/);
});

// git merge --abort refuses each of these: it finds a staged file that was edited again.
test('fix-merge-abort ends the merge whatever was edited during it, and keeps the fixes and the pipeline files', () => {
  const edits = {
    'a file the merge took from the base': (root) => writeFiles(root, { 'late.txt': 'adapted\n' }),
    'a resolved file edited after it was staged': (root) => { git(root, ['add', 'shared.txt']); writeFiles(root, { 'shared.txt': 'again\n' }); },
  };
  for (const [what, edit] of Object.entries(edits)) {
    const root = setup({ theirs: { 'shared.txt': 'theirs\n', 'late.txt': 'theirs\n' } });
    writeFiles(root, { 'other.txt': 'fixed\n', [PROGRESS]: 'decisions\n' });
    const { committed } = ok(start(root));
    edit(root);
    assert.throws(() => git(root, ['merge', '--abort']), /not uptodate/, what);
    assert.deepEqual(ok(abort(root)), { aborted: true, head: committed }, what);
    assert.deepEqual([merging(root), read(root, 'shared.txt'), read(root, 'other.txt'), read(root, PROGRESS)], [false, 'ours\n', 'fixed\n', 'decisions\n'], what);
  }
});

test('fix-merge-abort with no merge open changes nothing and is no error', () => {
  const root = setup();
  writeFiles(root, { 'other.txt': 'fixed\n' });
  assert.deepEqual(ok(abort(root)), { aborted: false, head: sha(root) });
  assert.equal(read(root, 'other.txt'), 'fixed\n');
});

test('both commands need their options', () => {
  const root = setup();
  for (const args of [['fix-merge', '--base', 'origin/main'], ['fix-merge', '--message-file', 'm'], ['fix-merge-commit']]) {
    const r = runCli(args, { cwd: root });
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.stderr, /is required/);
  }
});
