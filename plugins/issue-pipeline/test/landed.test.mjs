import { test } from 'node:test';
import assert from 'node:assert/strict';
import { landedRange } from '../skills/ship/scripts/lib/landed.mjs';
import { git, tempDir, writeFiles } from './helpers/git.mjs';
import { runCli } from './helpers/cli.mjs';

// A base branch, a pull request branch cut from it, and a base commit that arrived after the branch
// last took its base in. Author dates are given, so that no two commits share one by accident and a
// rewritten commit can be told from a new one, as on GitHub.
let clock = Date.UTC(2026, 11, 20, 10);
function commit(root, name, { message = `add ${name}`, sameTime = false } = {}) {
  writeFiles(root, { [`${name}.txt`]: `${name}\n` });
  git(root, ['add', '-A']);
  if (!sameTime) clock += 60_000;
  git(root, ['commit', '-m', message, `--date=${new Date(clock).toISOString()}`]);
  return sha(root);
}
const sha = (root, ref = 'HEAD') => git(root, ['rev-parse', ref]).trim();

// updateAfter: after how many of its commits the branch takes the base in, or null for never. After the
// last one, the head is itself a merge commit, as pipeline-ready leaves it.
function repo({ prCommits = ['one', 'two', 'three'], updateAfter = null } = {}) {
  const root = tempDir('landed-');
  git(root, ['init', '-b', 'main']);
  let forkPoint = commit(root, 'base');
  git(root, ['switch', '-c', 'pipeline/5-x']);
  for (const [i, name] of prCommits.entries()) {
    commit(root, name);
    if (i + 1 !== updateAfter) continue;
    git(root, ['switch', 'main']);
    forkPoint = commit(root, 'early');
    git(root, ['switch', 'pipeline/5-x']);
    git(root, ['merge', '--no-ff', '-m', 'Merge branch main into pipeline/5-x', 'main']);
  }
  const head = sha(root);
  git(root, ['switch', 'main']);
  const tip = commit(root, 'late');
  return { root, head, tip, forkPoint };
}

// What GitHub's three merge buttons leave on the base branch.
const MERGES = {
  merge: ({ root }) => git(root, ['merge', '--no-ff', '-m', 'Merge pull request #7', 'pipeline/5-x']),
  squash: ({ root }) => { git(root, ['merge', '--squash', 'pipeline/5-x']); git(root, ['commit', '-m', 'add one (#7)']); },
  rebase: ({ root }) => {
    git(root, ['switch', '-c', 'rebased', 'pipeline/5-x']);
    git(root, ['rebase', 'main']);
    git(root, ['switch', 'main']);
    git(root, ['merge', '--ff-only', 'rebased']);
  },
};
const UPDATES = { '': null, ' of a branch that had taken its base in': 1, ' of a branch whose last commit takes its base in': 3 };
const LANDED = ['one.txt', 'three.txt', 'two.txt'];

for (const [how, land] of Object.entries(MERGES)) {
  for (const [of, updateAfter] of Object.entries(UPDATES)) {
    test(`landedRange after a ${how}${of}: the whole change and nothing else`, () => {
      const r = repo({ updateAfter });
      land(r);
      const mergeCommit = sha(r.root);
      const range = landedRange(r.root, { mergeCommit, head: r.head, recordedBase: r.forkPoint });
      assert.equal(range.base, r.tip, 'the base tip just before the merge');
      assert.equal(range.mergeCommit, mergeCommit);
      assert.equal(range.forkPoint, r.forkPoint, 'the last base commit the head holds');
      assert.equal(range.lateCommits, 1);
      const files = git(r.root, ['diff', '--name-only', range.base, mergeCommit]).trim().split('\n').sort();
      assert.deepEqual(files, LANDED);
    });
  }
}

test('landedRange stops at the pull request that was rebased onto the base just before this one', () => {
  const r = repo();
  git(r.root, ['switch', '-c', 'pipeline/6-y', 'main~1']);
  commit(r.root, 'other');
  git(r.root, ['rebase', 'main']);
  git(r.root, ['switch', 'main']);
  git(r.root, ['merge', '--ff-only', 'pipeline/6-y']);
  const tip = sha(r.root);
  MERGES.rebase(r);
  const range = landedRange(r.root, { mergeCommit: sha(r.root), head: r.head, recordedBase: r.forkPoint });
  assert.equal(range.base, tip);
  assert.equal(range.lateCommits, 2);
});

test('landedRange after a rebase counts commits that share their author, time and message one by one', () => {
  const r = repo();
  git(r.root, ['switch', 'pipeline/5-x']);
  git(r.root, ['reset', '--hard', r.forkPoint]);
  for (const name of ['one', 'two', 'three']) commit(r.root, name, { message: 'wip', sameTime: true });
  const head = sha(r.root);
  git(r.root, ['switch', 'main']);
  MERGES.rebase(r);
  const range = landedRange(r.root, { mergeCommit: sha(r.root), head, recordedBase: r.forkPoint });
  assert.deepEqual([range.base, range.commits], [r.tip, 3]);
});

test('landedRange of a one-commit pull request, squashed or rebased', () => {
  for (const how of ['squash', 'rebase']) {
    const r = repo({ prCommits: ['one'] });
    MERGES[how](r);
    assert.equal(landedRange(r.root, { mergeCommit: sha(r.root), head: r.head, recordedBase: r.forkPoint }).base, r.tip, how);
  }
});

// Seen on GitHub (systemd/systemd pull request 45535): an up-to-date branch landed with its commits as
// they were, so nothing in git says where they begin. The head held the base tip then, and that is the
// commit GitHub recorded as the pull request's base.
test('landedRange of commits that landed unchanged starts at the base GitHub recorded', () => {
  for (const updateAfter of Object.values(UPDATES)) {
    const r = repo({ updateAfter });
    const range = landedRange(r.root, { mergeCommit: r.head, head: r.head, recordedBase: r.forkPoint });
    assert.deepEqual([range.base, range.forkPoint, range.lateCommits], [r.forkPoint, r.forkPoint, 0]);
    assert.deepEqual(git(r.root, ['diff', '--name-only', range.base, r.head]).trim().split('\n').sort(), LANDED);
  }
});

test('landedRange fails when it cannot tell where the change begins, and never reviews only a part of it', () => {
  const r = repo();
  // A recorded base that the head does not hold is not where the head was cut from.
  assert.throws(() => landedRange(r.root, { mergeCommit: r.head, head: r.head, recordedBase: r.tip }), /not known/);
  // Pushed to the base together with later commits.
  git(r.root, ['switch', 'pipeline/5-x']);
  const after = commit(r.root, 'more');
  assert.throws(() => landedRange(r.root, { mergeCommit: after, head: r.head, recordedBase: r.forkPoint }), /not known/);
});

test('the CLI prints the range, refuses a SHA that is not one, and fails on a commit it does not have', () => {
  const r = repo();
  MERGES.squash(r);
  const mergeCommit = sha(r.root);
  const ok = runCli(['landed-range', '--merge-commit', mergeCommit, '--head', r.head, '--recorded-base', r.forkPoint, '--cwd', r.root]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.json().base, r.tip);
  assert.equal(runCli(['landed-range', '--merge-commit', '--output=x', '--head', r.head, '--recorded-base', r.forkPoint, '--cwd', r.root]).code, 2);
  assert.equal(runCli(['landed-range', '--merge-commit', 'abc', '--head', r.head, '--recorded-base', r.forkPoint, '--cwd', r.root]).code, 2);
  assert.equal(runCli(['landed-range', '--merge-commit', 'e'.repeat(40), '--head', r.head, '--recorded-base', r.forkPoint, '--cwd', r.root]).code, 1);
});
