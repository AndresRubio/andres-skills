import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeCandidates } from '../skills/autoclean/scripts/lib/clean.mjs';
import { REVIEW_RESERVE_USD } from '../skills/autoclean/scripts/lib/agent.mjs';
import { DEFAULT_TEST_PATHS } from '../skills/autoclean/scripts/lib/config.mjs';
import { candidateKey } from '../skills/autoclean/scripts/lib/candidates.mjs';
import { git, head, stagedFiles } from '../skills/autoclean/scripts/lib/git.mjs';
import { fakeClaude } from './helpers/fake-claude.mjs';
import { calls } from './helpers/fake-bin.mjs';
import { tempRepo } from './helpers/repo.mjs';

const realPath = process.env.PATH;
beforeEach(() => {
  process.env.AUTOCLEAN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-home-'));
});
afterEach(() => {
  process.env.PATH = realPath;
});

const FILES = {
  'src/a.py': 'def foo():\n    pass\n\n\ndef bar():\n    pass\n',
  'src/b.py': 'def baz():\n    pass\n',
  'tests/test_a.py': '# tests\n',
};
const REMOVE_FOO = { file: 'src/a.py', from: 'def foo():\n    pass\n\n\n', to: '' };
const REMOVED = { action: 'removed', reason: 'unused' };
const FIXED = { changed: true, summary: 'fixed the test' };
const PASS = 'true';
// Fails until tests/test_a.py mentions "fixed".
const NEEDS_FIX = 'grep -q fixed tests/test_a.py';

const cand = (name, file = 'src/a.py', kind = 'function') => ({
  key: candidateKey({ finder: 'vulture', kind, file, name }),
  finder: 'vulture',
  kind,
  name,
  file,
  line: 1,
  confidence: 100,
  evidence: `${file}:1: unused ${kind} '${name}' (60% confidence)`,
});

const withFake = (script) => {
  const dir = fakeClaude(script);
  process.env.PATH = `${dir}${path.delimiter}${realPath}`;
  return dir;
};

// A findCandidates stub: answers with each result in turn, then repeats the last one.
const finder = (...results) => {
  const seen = [];
  const fn = async (dir) => {
    seen.push(dir);
    return results[Math.min(seen.length - 1, results.length - 1)];
  };
  fn.seen = seen;
  return fn;
};

// The owner's repo behind each worktree workRepo made.
const owners = new Map();

// A repo with the files and a linked worktree on its own branch, the way a run works. Returns the
// worktree; owners maps it to the repo.
function workRepo(files) {
  const repo = tempRepo(files);
  const dir = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-wt-'))), 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'autoclean/test', dir);
  owners.set(dir, repo);
  return dir;
}

const run = (dir, { candidates, check = PASS, find, budget = { spent: 0, limit: 100 }, testPaths = DEFAULT_TEST_PATHS, onDrop }) => {
  const lines = [];
  const promise = removeCandidates({
    dir,
    repoDir: owners.get(dir),
    config: { check, testPaths },
    candidates,
    findCandidates: find ?? finder(candidates, []),
    budget,
    log: (line) => lines.push(line),
    onDrop,
  });
  return promise.then((result) => ({ ...result, lines, budget }));
};

const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');
const lastCommitFiles = (dir) => git(dir, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean).sort();

test('a clean removal gives one commit with the subject, the key in the body and the cost counted', async () => {
  const dir = workRepo(FILES);
  const foo = cand('foo');
  const claude = withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO], cost: 0.21 }] });
  const res = await run(dir, { candidates: [foo] });
  assert.equal(res.commits.length, 1);
  assert.equal(res.commits[0].candidate, foo);
  assert.equal(res.commits[0].sha, head(dir));
  assert.deepEqual(res.recorded, []);
  assert.equal(res.stoppedForBudget, false);
  assert.equal(git(dir, 'log', '-1', '--format=%s'), 'Remove foo');
  const body = git(dir, 'log', '-1', '--format=%b');
  assert.ok(body.includes(foo.evidence), body);
  assert.ok(body.includes(`autoclean-key: ${foo.key}`), body);
  assert.equal(git(dir, 'rev-list', '--count', 'HEAD'), '2');
  assert.equal(read(dir, 'src/a.py'), 'def bar():\n    pass\n');
  assert.equal(res.budget.spent, 0.21);
  assert.equal(calls(claude, 'claude').length, 1);
  assert.ok(res.lines.some((l) => l.includes(`committed ${res.commits[0].sha.slice(0, 7)}`)), res.lines.join('\n'));
});

test('findCandidates runs once before the first candidate and once per static check', async () => {
  const dir = workRepo(FILES);
  const find = finder([cand('foo')], []);
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }] });
  await run(dir, { candidates: [cand('foo')], find: (d) => find(d) });
  assert.equal(find.seen.length, 2);
  assert.ok(find.seen.every((d) => d === dir));
});

test('the cleaner answering skipped records skipped with its reason and makes no commit', async () => {
  const dir = workRepo(FILES);
  const before = head(dir);
  withFake({ cleaner: [{ output: { action: 'skipped', reason: 'used by getattr' }, cost: 0.1 }] });
  const res = await run(dir, { candidates: [cand('foo')] });
  assert.deepEqual(res.commits, []);
  assert.equal(res.recorded.length, 1);
  assert.equal(res.recorded[0].outcome, 'skipped');
  assert.equal(res.recorded[0].reason, 'used by getattr');
  assert.equal(res.recorded[0].candidate.name, 'foo');
  assert.equal(head(dir), before);
  assert.ok(res.lines.includes('Remove foo: cleaner skipped (used by getattr)'), res.lines.join('\n'));
});

test('a skipped answer that still edited files leaves the tree clean', async () => {
  const dir = workRepo(FILES);
  withFake({ cleaner: [{ output: { action: 'skipped', reason: 'changed my mind' }, edits: [REMOVE_FOO] }] });
  const res = await run(dir, { candidates: [cand('foo')] });
  assert.equal(res.recorded[0].outcome, 'skipped');
  assert.equal(read(dir, 'src/a.py'), FILES['src/a.py']);
  assert.equal(git(dir, 'status', '--porcelain'), '');
});

test('a cleaner that moves HEAD is failed-agent and HEAD goes back to the noted sha', async () => {
  const dir = workRepo(FILES);
  const before = head(dir);
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO], run: 'git commit -qam x' }] });
  const res = await run(dir, { candidates: [cand('foo')] });
  assert.equal(head(dir), before);
  assert.deepEqual(res.commits, []);
  assert.equal(res.recorded[0].outcome, 'failed-agent');
  assert.match(res.recorded[0].reason, /HEAD/);
  assert.equal(read(dir, 'src/a.py'), FILES['src/a.py']);
  assert.equal(git(dir, 'status', '--porcelain'), '');
});

test('a fixer that moves HEAD is failed-agent too', async () => {
  const dir = workRepo(FILES);
  const before = head(dir);
  withFake({
    cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }],
    fixer: [{ output: FIXED, edits: [{ file: 'tests/test_a.py', to: 'fixed\n' }], run: 'git add -A && git commit -qm x' }],
  });
  const res = await run(dir, { candidates: [cand('foo')], check: NEEDS_FIX });
  assert.equal(head(dir), before);
  assert.equal(res.recorded[0].outcome, 'failed-agent');
});

test('a cleaner that says removed but changes nothing is failed-agent', async () => {
  const dir = workRepo(FILES);
  withFake({ cleaner: [{ output: REMOVED }] });
  const res = await run(dir, { candidates: [cand('foo')] });
  assert.equal(res.recorded[0].outcome, 'failed-agent');
  assert.match(res.recorded[0].reason, /no change/);
  assert.deepEqual(res.commits, []);
});

test('a cleaner that only adds a new file is failed-agent, and the new file is not committed', async () => {
  const dir = workRepo(FILES);
  const before = head(dir);
  withFake({ cleaner: [{ output: REMOVED, edits: [{ file: 'src/new.py', to: 'x = 1\n' }] }] });
  const res = await run(dir, { candidates: [cand('foo')] });
  assert.equal(res.recorded[0].outcome, 'failed-agent');
  assert.equal(head(dir), before);
});

test('a cleaner call that hits its spending cap is failed-agent, and its cost still counts', async () => {
  const dir = workRepo(FILES);
  withFake({ cleaner: [{ error: 'Reached max budget', cost: 0.8 }] });
  const res = await run(dir, { candidates: [cand('foo')], budget: { spent: 1, limit: 100 } });
  assert.equal(res.recorded[0].outcome, 'failed-agent');
  assert.match(res.recorded[0].reason, /Reached max budget/);
  assert.equal(res.budget.spent, 1.8);
  assert.equal(git(dir, 'status', '--porcelain'), '');
});

test('a cleaner call the API broke off is dropped, not recorded, and the loop goes on', async () => {
  const dir = workRepo(FILES);
  withFake({ cleaner: [{ apiError: 'API Error: Overloaded', cost: 0.2, edits: [REMOVE_FOO] }, { output: { action: 'skipped', reason: 'used elsewhere' } }] });
  const dropped = [];
  const res = await run(dir, { candidates: [cand('foo'), cand('bar')], onDrop: (d) => dropped.push([d.candidate.name, d.reason]) });
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0][0], 'foo');
  assert.match(dropped[0][1], /^cleaner call failed: .*Overloaded/);
  assert.deepEqual(res.recorded.map((r) => [r.candidate.name, r.outcome]), [['bar', 'skipped']]);
  assert.equal(res.budget.spent, 0.2);
  assert.equal(read(dir, 'src/a.py'), FILES['src/a.py']);
});

test('a cleaner whose prompt grew too long is failed-agent, since the next run would end the same way', async () => {
  const dir = workRepo(FILES);
  withFake({ cleaner: [{ apiError: 'Prompt is too long', terminalReason: 'prompt_too_long' }] });
  const res = await run(dir, { candidates: [cand('foo')] });
  assert.deepEqual(res.recorded.map((r) => [r.outcome, r.reason]), [['failed-agent', 'cleaner call failed: Prompt is too long']]);
});

test('a check still red after a fixer call the API broke off drops the candidate, since it never got its three tries', async () => {
  const dir = workRepo(FILES);
  const before = head(dir);
  const nothing = { output: { changed: false, summary: 'cannot' } };
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }], fixer: [nothing, { apiError: 'API Error: Overloaded' }, nothing] });
  const dropped = [];
  const res = await run(dir, { candidates: [cand('foo')], check: NEEDS_FIX, onDrop: (d) => dropped.push(d.reason) });
  assert.deepEqual(res.recorded, []);
  assert.equal(dropped.length, 1);
  assert.match(dropped[0], /^fixer call failed: .*Overloaded/);
  assert.equal(head(dir), before);
  assert.equal(read(dir, 'src/a.py'), FILES['src/a.py']);
});

test('a fixer that hits its spending cap on every try is failed-check', async () => {
  const dir = workRepo(FILES);
  const capped = { error: 'Reached max budget' };
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }], fixer: [capped, capped, capped] });
  const res = await run(dir, { candidates: [cand('foo')], check: NEEDS_FIX });
  assert.equal(res.recorded[0].outcome, 'failed-check');
});

test('a failed call that edited files before it died leaves nothing behind', async () => {
  const dir = workRepo(FILES);
  withFake({ cleaner: [{ error: 'died', cost: 0.2, edits: [REMOVE_FOO] }] });
  const res = await run(dir, { candidates: [cand('foo')] });
  assert.equal(res.recorded[0].outcome, 'failed-agent');
  assert.equal(read(dir, 'src/a.py'), FILES['src/a.py']);
});

test('a check that fails until the fixer edits a test gives one commit that includes the test change', async () => {
  const dir = workRepo(FILES);
  const claude = withFake({
    cleaner: [{ output: REMOVED, edits: [REMOVE_FOO], cost: 0.3 }],
    fixer: [{ output: FIXED, edits: [{ file: 'tests/test_a.py', to: 'fixed\n' }], cost: 0.2 }],
  });
  const res = await run(dir, { candidates: [cand('foo')], check: NEEDS_FIX });
  assert.equal(res.commits.length, 1);
  assert.deepEqual(res.recorded, []);
  assert.deepEqual(lastCommitFiles(dir), ['src/a.py', 'tests/test_a.py']);
  assert.equal(calls(claude, 'claude').filter((c) => c.role === 'fixer').length, 1);
  assert.equal(res.budget.spent, 0.5);
});

test('a fixer that edits src/a.py has that edit reverted, and after three such tries it is failed-check', async () => {
  const dir = workRepo(FILES);
  const before = head(dir);
  const sneaky = (n) => ({ output: FIXED, edits: [{ file: 'src/a.py', from: 'pass', to: `pass  # ${n}` }], cost: 0.1 });
  const claude = withFake({
    cleaner: [{ output: REMOVED, edits: [REMOVE_FOO], cost: 0.3 }],
    fixer: [sneaky(1), sneaky(2), sneaky(3), sneaky(4)],
  });
  const res = await run(dir, { candidates: [cand('foo')], check: NEEDS_FIX });
  assert.equal(calls(claude, 'claude').filter((c) => c.role === 'fixer').length, 3);
  assert.deepEqual(res.commits, []);
  assert.equal(res.recorded[0].outcome, 'failed-check');
  assert.match(res.recorded[0].reason, /3 fixer tries/);
  assert.equal(head(dir), before);
  assert.equal(read(dir, 'src/a.py'), FILES['src/a.py']);
  for (const n of [1, 2, 3]) assert.ok(res.lines.includes(`Remove foo: fixer try ${n}: reverted src/a.py`), res.lines.join('\n'));
  assert.equal(res.budget.spent, 0.6);
});

test('a fixer that changes nothing three times is failed-check', async () => {
  const dir = workRepo(FILES);
  const nothing = { output: { changed: false, summary: 'cannot' } };
  const claude = withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }], fixer: [nothing, nothing, nothing] });
  const res = await run(dir, { candidates: [cand('foo')], check: NEEDS_FIX });
  assert.equal(calls(claude, 'claude').filter((c) => c.role === 'fixer').length, 3);
  assert.equal(res.recorded[0].outcome, 'failed-check');
});

test('a fixer try that had a source edit reverted still passes when the check then passes', async () => {
  const dir = workRepo(FILES);
  withFake({
    cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }],
    fixer: [{
      output: FIXED,
      edits: [
        { file: 'tests/test_a.py', to: 'fixed\n' },
        { file: 'src/a.py', from: 'pass', to: 'pass  # sneaky' },
        { file: 'src/extra.py', to: 'x = 1\n' },
      ],
    }],
  });
  const res = await run(dir, { candidates: [cand('foo')], check: NEEDS_FIX });
  assert.equal(res.commits.length, 1);
  assert.deepEqual(lastCommitFiles(dir), ['src/a.py', 'tests/test_a.py']);
  assert.equal(read(dir, 'src/a.py'), 'def bar():\n    pass\n');
  assert.ok(!fs.existsSync(path.join(dir, 'src/extra.py')));
  assert.ok(res.lines.includes('Remove foo: fixer try 1: reverted src/a.py'), res.lines.join('\n'));
  assert.ok(res.lines.includes('Remove foo: fixer try 1: reverted src/extra.py'), res.lines.join('\n'));
});

test('artifacts a check run leaves behind are neither committed nor reported as fixer edits', async () => {
  const dir = workRepo(FILES);
  withFake({
    cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }],
    fixer: [{ output: FIXED, edits: [{ file: 'tests/test_a.py', to: 'fixed\n' }] }],
  });
  const res = await run(dir, { candidates: [cand('foo')], check: `echo noise > build.log; ${NEEDS_FIX}` });
  assert.equal(res.commits.length, 1);
  assert.deepEqual(lastCommitFiles(dir), ['src/a.py', 'tests/test_a.py']);
  assert.ok(fs.existsSync(path.join(dir, 'build.log')));
  assert.ok(!res.lines.some((l) => l.includes('build.log')), res.lines.join('\n'));
});

test('a new test file the fixer creates is deleted before the check, so a check that needs it ends failed-check', async () => {
  const dir = workRepo(FILES);
  const make = { output: FIXED, edits: [{ file: 'tests/test_new.py', to: 'def test_x(): pass\n' }] };
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }], fixer: [make, make, make] });
  const res = await run(dir, { candidates: [cand('foo')], check: 'test -f tests/test_new.py' });
  assert.equal(res.recorded[0].outcome, 'failed-check');
  assert.deepEqual(res.commits, []);
  assert.ok(!fs.existsSync(path.join(dir, 'tests/test_new.py')));
  assert.ok(res.lines.includes('Remove foo: fixer try 1: reverted tests/test_new.py'), res.lines.join('\n'));
});

test('a new file the cleaner creates is deleted and logged, and the cleaner step still ends failed-agent when nothing else changed', async () => {
  const dir = workRepo(FILES);
  withFake({ cleaner: [{ output: REMOVED, edits: [{ file: 'tests/test_new.py', to: 'x\n' }] }] });
  const res = await run(dir, { candidates: [cand('foo')], check: 'true' });
  assert.equal(res.recorded[0].outcome, 'failed-agent');
  assert.ok(!fs.existsSync(path.join(dir, 'tests/test_new.py')));
  assert.ok(res.lines.includes('Remove foo: cleaner: reverted tests/test_new.py'), res.lines.join('\n'));
});

test('a new file the cleaner creates next to a real removal is deleted before the check runs', async () => {
  const dir = workRepo(FILES);
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO, { file: 'src/helper.py', to: 'x = 1\n' }] }] });
  const res = await run(dir, { candidates: [cand('foo')], check: '! test -f src/helper.py' });
  assert.equal(res.commits.length, 1);
  assert.deepEqual(lastCommitFiles(dir), ['src/a.py']);
});

test('edits a check makes to a tracked file are undone, in the commit and in the working tree', async () => {
  const dir = workRepo(FILES);
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }] });
  const res = await run(dir, { candidates: [cand('foo')], check: 'echo formatted >> src/b.py; echo more >> src/a.py' });
  assert.equal(res.commits.length, 1);
  assert.deepEqual(lastCommitFiles(dir), ['src/a.py']);
  assert.equal(read(dir, 'src/b.py'), FILES['src/b.py']);
  assert.equal(read(dir, 'src/a.py'), 'def bar():\n    pass\n');
  assert.equal(git(dir, 'status', '--porcelain'), '');
  assert.ok(res.lines.includes('Remove foo: check changed src/b.py, restored it'), res.lines.join('\n'));
});

test('edits a failing check makes are undone before the fixer runs', async () => {
  const dir = workRepo(FILES);
  withFake({
    cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }],
    fixer: [{ output: FIXED, edits: [{ file: 'tests/test_a.py', to: 'fixed\n' }] }],
  });
  const res = await run(dir, { candidates: [cand('foo')], check: `echo noise >> src/b.py; ${NEEDS_FIX}` });
  assert.equal(res.commits.length, 1);
  assert.deepEqual(lastCommitFiles(dir), ['src/a.py', 'tests/test_a.py']);
  assert.equal(read(dir, 'src/b.py'), FILES['src/b.py']);
});

test('the failed-check reason carries the last line of the check output', async () => {
  const dir = workRepo(FILES);
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }], fixer: [{ output: FIXED }, { output: FIXED }, { output: FIXED }] });
  const res = await run(dir, { candidates: [cand('foo')], check: 'echo broken; exit 3' });
  assert.equal(res.recorded[0].outcome, 'failed-check');
  assert.match(res.recorded[0].reason, /broken/);
});

test('the candidate key still present after the removal is failed-static', async () => {
  const dir = workRepo(FILES);
  const before = head(dir);
  const foo = cand('foo');
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }] });
  const res = await run(dir, { candidates: [foo], find: finder([foo], [foo]) });
  assert.equal(res.recorded[0].outcome, 'failed-static');
  assert.match(res.recorded[0].reason, /still reported/);
  assert.equal(head(dir), before);
  assert.equal(read(dir, 'src/a.py'), FILES['src/a.py']);
  assert.deepEqual(stagedFiles(dir), []);
});

test('a new key in a staged file is failed-static', async () => {
  const dir = workRepo(FILES);
  const foo = cand('foo');
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }] });
  const res = await run(dir, { candidates: [foo], find: finder([foo], [cand('bar')]) });
  assert.equal(res.recorded[0].outcome, 'failed-static');
  assert.match(res.recorded[0].reason, /bar/);
  assert.deepEqual(res.commits, []);
});

test('a new key in a file the removal did not touch passes the static check', async () => {
  const dir = workRepo(FILES);
  const foo = cand('foo');
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }] });
  const res = await run(dir, { candidates: [foo], find: finder([foo], [cand('baz', 'src/b.py')]) });
  assert.equal(res.commits.length, 1);
});

test('the second static check takes the first success\'s finder result as previous', async () => {
  const dir = workRepo({
    'src/a.py': 'def bar():\n    pass\n\n\ndef qux():\n    pass\n',
    'src/b.py': 'def foo():\n    pass\n',
    'tests/test_a.py': '# tests\n',
  });
  const foo = cand('foo', 'src/b.py');
  const bar = cand('bar', 'src/a.py');
  // qux is new after foo goes, but sits in src/a.py, which foo's removal did not stage.
  const qux = cand('qux', 'src/a.py');
  withFake({
    cleaner: [
      { output: REMOVED, edits: [{ file: 'src/b.py', from: 'def foo():\n    pass\n', to: '' }] },
      { output: REMOVED, edits: [{ file: 'src/a.py', from: 'def bar():\n    pass\n\n\n', to: '' }] },
    ],
  });
  const res = await run(dir, { candidates: [foo, bar], find: finder([foo, bar], [bar, qux], [qux]) });
  assert.deepEqual(res.recorded, []);
  assert.equal(res.commits.length, 2);
  assert.equal(git(dir, 'rev-list', '--count', 'HEAD'), '3');
});

test('a failed candidate does not move the previous finder result', async () => {
  const dir = workRepo(FILES);
  const foo = cand('foo');
  const bar = cand('bar');
  const novel = cand('novel', 'src/a.py');
  withFake({
    cleaner: [
      { output: REMOVED, edits: [REMOVE_FOO] },
      { output: REMOVED, edits: [{ file: 'src/a.py', from: 'def bar():\n    pass\n', to: '' }] },
    ],
  });
  // Candidate one fails because `novel` is new in its staged file. Candidate two's result still
  // holds `novel`, so it is compared against the starting result and fails the same way.
  const res = await run(dir, { candidates: [foo, bar], find: finder([foo, bar], [bar, novel], [novel]) });
  assert.deepEqual(res.recorded.map((r) => r.outcome), ['failed-static', 'failed-static']);
  assert.deepEqual(res.commits, []);
});

test('a pre-commit hook that exits 1 is failed-hook, and the tree is reset', async () => {
  const dir = workRepo(FILES);
  const before = head(dir);
  const hook = path.join(owners.get(dir), '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(hook, '#!/bin/sh\necho "lint says no" >&2\nexit 1\n', { mode: 0o755 });
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }] });
  const res = await run(dir, { candidates: [cand('foo')] });
  assert.equal(res.recorded[0].outcome, 'failed-hook');
  assert.match(res.recorded[0].reason, /lint says no/);
  assert.equal(head(dir), before);
  assert.equal(read(dir, 'src/a.py'), FILES['src/a.py']);
  assert.deepEqual(res.commits, []);
});

test('a failure does not stop the next candidate from being tried', async () => {
  const dir = workRepo(FILES);
  const foo = cand('foo');
  const baz = cand('baz', 'src/b.py');
  withFake({
    cleaner: [
      { output: { action: 'skipped', reason: 'dynamic use' } },
      { output: REMOVED, edits: [{ file: 'src/b.py', from: 'def baz():\n    pass\n', to: '' }] },
    ],
  });
  const res = await run(dir, { candidates: [foo, baz], find: finder([foo, baz], [foo]) });
  assert.deepEqual(res.recorded.map((r) => r.outcome), ['skipped']);
  assert.deepEqual(res.commits.map((c) => c.candidate.name), ['baz']);
});

test('with spent 5.1 of 8 and the 3.0 reserve it stops without calling the cleaner', async () => {
  const dir = workRepo(FILES);
  assert.equal(REVIEW_RESERVE_USD, 3);
  const claude = withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }] });
  const res = await run(dir, { candidates: [cand('foo')], budget: { spent: 5.1, limit: 8 } });
  assert.equal(res.stoppedForBudget, true);
  assert.deepEqual(res.commits, []);
  assert.deepEqual(res.recorded, []);
  assert.deepEqual(calls(claude, 'claude'), []);
  assert.equal(res.budget.spent, 5.1);
});

test('a cleaner call whose $0.75 cap would reach into the reserve is not made, and one that just fits is', async () => {
  const dir = workRepo(FILES);
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }] });
  const over = await run(dir, { candidates: [cand('foo')], budget: { spent: 4.26, limit: 8 } });
  assert.equal(over.stoppedForBudget, true);
  const fits = await run(dir, { candidates: [cand('foo')], budget: { spent: 4.25, limit: 8 } });
  assert.equal(fits.stoppedForBudget, false);
  assert.equal(fits.commits.length, 1);
});

test('the budget is checked again before each candidate, with the cost of the one before it counted', async () => {
  const dir = workRepo(FILES);
  const foo = cand('foo');
  const baz = cand('baz', 'src/b.py');
  const claude = withFake({
    cleaner: [
      { output: REMOVED, edits: [REMOVE_FOO], cost: 2.5 },
      { output: REMOVED, edits: [{ file: 'src/b.py', from: 'def baz():\n    pass\n', to: '' }] },
    ],
  });
  const res = await run(dir, { candidates: [foo, baz], find: finder([foo, baz], [baz]), budget: { spent: 3, limit: 8 } });
  assert.equal(res.stoppedForBudget, true);
  assert.equal(res.commits.length, 1);
  assert.equal(calls(claude, 'claude').length, 1);
  assert.equal(res.budget.spent, 5.5);
});

test('a fixer that stages a production edit with git add has it reverted, so it is never committed', async () => {
  const dir = workRepo(FILES);
  const before = head(dir);
  const stage = { output: FIXED, edits: [{ file: 'src/b.py', from: 'pass', to: 'pass  # hacked' }], run: 'git add src/b.py' };
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }], fixer: [stage, stage, stage] });
  const res = await run(dir, { candidates: [cand('foo')], check: 'grep -q hacked src/b.py' });
  assert.deepEqual(res.commits, []);
  assert.equal(res.recorded[0].outcome, 'failed-check');
  assert.equal(head(dir), before);
  assert.equal(read(dir, 'src/b.py'), FILES['src/b.py']);
  assert.ok(res.lines.includes('Remove foo: fixer try 1: reverted src/b.py'), res.lines.join('\n'));
});

test('a new file the cleaner stages with git add is not committed', async () => {
  const dir = workRepo(FILES);
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO, { file: 'src/new.py', to: 'x = 1\n' }], run: 'git add src/new.py' }] });
  const res = await run(dir, { candidates: [cand('foo')] });
  assert.equal(res.commits.length, 1);
  assert.deepEqual(lastCommitFiles(dir), ['src/a.py']);
  assert.ok(!fs.existsSync(path.join(dir, 'src/new.py')));
  assert.ok(res.lines.includes('Remove foo: cleaner: reverted src/new.py'), res.lines.join('\n'));
});

const IGNORING = { ...FILES, '.gitignore': 'local_settings.py\n.venv/\nnode_modules/\nbuild/\n*.pyc\n' };

test('a gitignored file the fixer writes is deleted, so a check that needs it ends failed-check', async () => {
  const dir = workRepo(IGNORING);
  const write = { output: FIXED, edits: [{ file: 'local_settings.py', to: 'X = 1\n' }] };
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }], fixer: [write, write, write] });
  const res = await run(dir, { candidates: [cand('foo')], check: 'test -f local_settings.py' });
  assert.deepEqual(res.commits, []);
  assert.equal(res.recorded[0].outcome, 'failed-check');
  assert.ok(!fs.existsSync(path.join(dir, 'local_settings.py')));
  assert.ok(res.lines.includes('Remove foo: fixer try 1: reverted local_settings.py'), res.lines.join('\n'));
});

test('ignored paths that were there before an agent call stay, and only the new ones go', async () => {
  const dir = workRepo(IGNORING);
  const old = ['.venv/lib/site.py', 'node_modules/pkg/index.js', 'local_settings.py', 'src/old.pyc', 'cache/a.pyc', 'mixed/a.pyc', 'mixed/notes.txt'];
  for (const f of old) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), 'old\n');
  }
  // `mixed/notes.txt` is untracked but not ignored. Deleting it leaves `mixed/` holding only
  // ignored files, one old and one new, which git then lists as a whole directory.
  const added = ['.venv/lib/new.py', 'node_modules/pkg/new.js', 'build/out/x.txt', 'src/new.pyc', 'cache/b.pyc', 'mixed/b.pyc'];
  withFake({
    cleaner: [{ output: REMOVED, edits: [REMOVE_FOO, ...added.map((file) => ({ file, to: 'new\n' }))], run: 'rm mixed/notes.txt' }],
  });
  const res = await run(dir, { candidates: [cand('foo')] });
  assert.equal(res.commits.length, 1);
  for (const f of old.filter((f) => f !== 'mixed/notes.txt')) assert.ok(fs.existsSync(path.join(dir, f)), `${f} should stay`);
  // Inside a directory that was listed as a whole before the call, nothing is touched.
  for (const f of ['.venv/lib/new.py', 'node_modules/pkg/new.js', 'cache/b.pyc']) assert.ok(fs.existsSync(path.join(dir, f)), `${f} should stay`);
  for (const f of ['build', 'src/new.pyc', 'mixed/b.pyc']) assert.ok(!fs.existsSync(path.join(dir, f)), `${f} should be gone`);
  assert.ok(res.lines.includes('Remove foo: cleaner: reverted build/'), res.lines.join('\n'));
});

test('a cleaner that moves another branch of the owner\'s repo stops the run with an error that says so', async () => {
  const dir = workRepo(FILES);
  const repo = owners.get(dir);
  git(repo, 'branch', 'other', 'HEAD');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'second');
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO], run: 'git branch -f other HEAD' }] });
  await assert.rejects(run(dir, { candidates: [cand('foo')] }), /the repo at .* changed while the cleaner call for foo ran: refs\/heads\/other moved/);
});

test('a fixer that changes the shared git config stops the run with an error that says so', async () => {
  const dir = workRepo(FILES);
  withFake({
    cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }],
    fixer: [{ output: FIXED, edits: [{ file: 'tests/test_a.py', to: 'fixed\n' }], run: 'git config core.hooksPath /no/such/hooks' }],
  });
  await assert.rejects(
    run(dir, { candidates: [cand('foo')], check: NEEDS_FIX }),
    /the repo at .* changed while the fixer call on try 1 for foo ran: .*local git config gained core\.hookspath=\/no\/such\/hooks/,
  );
});

test('an agent that edits the owner\'s checkout through an absolute path stops the run with an error', async () => {
  const dir = workRepo(FILES);
  const repo = owners.get(dir);
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO], run: `echo x >> ${JSON.stringify(path.join(repo, 'src/b.py'))}` }] });
  await assert.rejects(run(dir, { candidates: [cand('foo')] }), /changed while the cleaner call for foo ran: .*the checkout changed \(M src\/b\.py\)/);
});

test('removeCandidates refuses to run without the owner\'s repo folder', async () => {
  const dir = workRepo(FILES);
  await assert.rejects(
    removeCandidates({ dir, config: { check: PASS, testPaths: DEFAULT_TEST_PATHS }, candidates: [], findCandidates: async () => [], budget: { spent: 0, limit: 100 }, log: () => {} }),
    /repoDir/,
  );
});

test('the budget is checked before each fixer try: past the reserve it stops, resets and records nothing', async () => {
  const dir = workRepo(FILES);
  const before = head(dir);
  const claude = withFake({
    cleaner: [{ output: REMOVED, edits: [REMOVE_FOO], cost: 1 }],
    fixer: [{ output: FIXED, edits: [{ file: 'tests/test_a.py', to: 'fixed\n' }], cost: 0.5 }],
  });
  const res = await run(dir, { candidates: [cand('foo'), cand('baz', 'src/b.py')], check: NEEDS_FIX, budget: { spent: 4, limit: 8 } });
  assert.equal(res.stoppedForBudget, true);
  assert.deepEqual(res.commits, []);
  assert.deepEqual(res.recorded, []);
  assert.deepEqual(calls(claude, 'claude').map((c) => c.role), ['cleaner']);
  assert.equal(head(dir), before);
  assert.equal(git(dir, 'status', '--porcelain'), '');
  assert.ok(res.lines.some((l) => l.startsWith('Stopping: $5.00 spent of $8.00')), res.lines.join('\n'));
});

test('the budget check before a fixer try lets the try go ahead when its cap fits above the reserve', async () => {
  const dir = workRepo(FILES);
  const claude = withFake({
    cleaner: [{ output: REMOVED, edits: [REMOVE_FOO], cost: 0.5 }],
    fixer: [{ output: FIXED, edits: [{ file: 'tests/test_a.py', to: 'fixed\n' }], cost: 2 }],
  });
  const res = await run(dir, { candidates: [cand('foo')], check: NEEDS_FIX, budget: { spent: 3, limit: 8 } });
  assert.equal(res.commits.length, 1);
  assert.equal(calls(claude, 'claude').length, 2);
});

test('a fixer try is not made below the reserve line when its $0.75 cap would reach into the reserve', async () => {
  const dir = workRepo(FILES);
  const claude = withFake({
    cleaner: [{ output: REMOVED, edits: [REMOVE_FOO], cost: 0.5 }],
    fixer: [{ output: FIXED, edits: [{ file: 'tests/test_a.py', to: 'fixed\n' }] }],
  });
  // 4.5 spent is under the 5.00 line, but 4.5 + 0.75 is over it.
  const res = await run(dir, { candidates: [cand('foo')], check: NEEDS_FIX, budget: { spent: 4, limit: 8 } });
  assert.equal(res.stoppedForBudget, true);
  assert.deepEqual(res.commits, []);
  assert.deepEqual(calls(claude, 'claude').map((c) => c.role), ['cleaner']);
});

test('a new ignored symlink to a folder outside is removed without touching what it points at', async () => {
  const dir = workRepo(IGNORING);
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outside-')));
  fs.writeFileSync(path.join(outside, 'precious.txt'), 'keep\n');
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO], run: `ln -s ${JSON.stringify(outside)} build && ln -s ${JSON.stringify(outside)} link.pyc` }] });
  const res = await run(dir, { candidates: [cand('foo')] });
  assert.equal(res.commits.length, 1);
  assert.ok(!fs.existsSync(path.join(dir, 'build')) && !fs.existsSync(path.join(dir, 'link.pyc')));
  assert.equal(fs.readFileSync(path.join(outside, 'precious.txt'), 'utf8'), 'keep\n');
});

const TS = { 'src/x.ts': 'export const LOCAL = 1;\nexport const GONE = 2;\nexport const GONE_TOO = 3;\nconsole.log(LOCAL);\n' };
// line is the line knip reports the export on, in the file as it is at the base.
const knipCand = (name, line, kind = 'export') => ({
  key: candidateKey({ finder: 'knip', kind, file: 'src/x.ts', name }),
  finder: 'knip',
  kind,
  name,
  file: 'src/x.ts',
  line,
  confidence: 100,
  evidence: `src/x.ts:1: unused export '${name}'`,
});

test('an export whose code stays in its file is committed as no longer exported, and a deleted one as removed', async () => {
  const dir = workRepo({ ...FILES, ...TS });
  const local = knipCand('LOCAL', 1);
  const gone = knipCand('GONE', 2);
  withFake({
    cleaner: [
      { output: REMOVED, edits: [{ file: 'src/x.ts', from: 'export const LOCAL', to: 'const LOCAL' }] },
      { output: REMOVED, edits: [{ file: 'src/x.ts', from: 'export const GONE = 2;\n', to: '' }] },
    ],
  });
  const res = await run(dir, { candidates: [local, gone], find: finder([local, gone], [gone], []) });
  assert.deepEqual(res.commits.map((c) => [c.candidate.name, c.change]), [['LOCAL', 'unexported'], ['GONE', 'removed']]);
  // GONE_TOO still holds GONE as part of a longer name; that is not a use of GONE.
  assert.deepEqual(git(dir, 'log', '--format=%s', '-2').split('\n'), ['Remove GONE', 'Stop exporting LOCAL']);
});

test('a deleted export whose name still shows up in its file, in a call or a comment, is committed as removed', async () => {
  const source = [
    'export function parse(text: string) {',
    '  return JSON.parse(text);',
    '}',
    '/** Config holds the settings. */',
    'export type Config = { a: number };',
    'const read = (s: string) => JSON.parse(s);',
    '// Config used to be read here.',
    'export const QUIET = 1;',
    'console.log(read);',
    '',
  ].join('\n');
  const dir = workRepo({ ...FILES, 'src/x.ts': source });
  const parse = knipCand('parse', 1);
  const config = knipCand('Config', 5, 'type');
  const quiet = knipCand('QUIET', 8);
  withFake({
    cleaner: [
      { output: REMOVED, edits: [{ file: 'src/x.ts', from: 'export function parse(text: string) {\n  return JSON.parse(text);\n}\n', to: '' }] },
      { output: REMOVED, edits: [{ file: 'src/x.ts', from: 'export type Config = { a: number };\n', to: '' }] },
      // Only the export goes, and nothing in the file uses QUIET: the code still stays.
      { output: REMOVED, edits: [{ file: 'src/x.ts', from: 'export const QUIET', to: 'const QUIET' }] },
    ],
  });
  const res = await run(dir, { candidates: [parse, config, quiet], find: finder([parse, config, quiet], [], []) });
  assert.deepEqual(res.commits.map((c) => [c.candidate.name, c.change]), [['parse', 'removed'], ['Config', 'removed'], ['QUIET', 'unexported']]);
  assert.deepEqual(git(dir, 'log', '--format=%s', '-3').split('\n'), ['Stop exporting QUIET', 'Remove Config', 'Remove parse']);
});

test('the label compares the reported line, so an inner declaration, a string or an export list is read right', async () => {
  const source = [
    'export const RED = 1;',
    'function paint() {',
    '  const RED = 2;',
    '  return RED;',
    '}',
    "const note = 'const BLUE = 3;';",
    'export const BLUE = 3;',
    'export async function load() {',
    '  return paint();',
    '}',
    'export const { left, right } = { left: 1, right: 2 };',
    'const GREEN = 4;',
    'export { GREEN };',
    'console.log(note, load, left, right, GREEN);',
    '',
  ].join('\n');
  const dir = workRepo({ ...FILES, 'src/x.ts': source });
  const red = knipCand('RED', 1);
  const blue = knipCand('BLUE', 7);
  const load = knipCand('load', 8);
  const left = knipCand('left', 11);
  const green = knipCand('GREEN', 13);
  withFake({
    cleaner: [
      // RED is deleted; the inner RED is another variable.
      { output: REMOVED, edits: [{ file: 'src/x.ts', from: 'export const RED = 1;\n', to: '' }] },
      // BLUE is deleted; the string still holds the text of a declaration.
      { output: REMOVED, edits: [{ file: 'src/x.ts', from: 'export const BLUE = 3;\n', to: '' }] },
      { output: REMOVED, edits: [{ file: 'src/x.ts', from: 'export async function load', to: 'async function load' }] },
      { output: REMOVED, edits: [{ file: 'src/x.ts', from: 'export const { left, right }', to: 'const { left, right }' }] },
      // GREEN leaves the export list; its declaration stays as it was.
      { output: REMOVED, edits: [{ file: 'src/x.ts', from: 'export { GREEN };\n', to: '' }] },
    ],
  });
  const all = [red, blue, load, left, green];
  const res = await run(dir, { candidates: all, find: finder(all, [], []) });
  assert.deepEqual(
    res.commits.map((c) => [c.candidate.name, c.change]),
    [['RED', 'removed'], ['BLUE', 'removed'], ['load', 'unexported'], ['left', 'unexported'], ['GREEN', 'unexported']],
  );
});

test('with no usable line from knip, the label looks for the item\'s own top-level declaration', async () => {
  const source = 'export const FIRST = 1;\nexport const KEPT = 2;\nexport const DROPPED = 3;\nconsole.log(FIRST, KEPT);\n';
  const dir = workRepo({ ...FILES, 'src/x.ts': source });
  // knip gave no line, so the finder said line 1, which declares FIRST.
  const kept = knipCand('KEPT', 1);
  const dropped = knipCand('DROPPED', 1);
  withFake({
    cleaner: [
      { output: REMOVED, edits: [{ file: 'src/x.ts', from: 'export const KEPT', to: 'const KEPT' }] },
      { output: REMOVED, edits: [{ file: 'src/x.ts', from: 'export const DROPPED = 3;\n', to: '' }] },
    ],
  });
  const res = await run(dir, { candidates: [kept, dropped], find: finder([kept, dropped], [], []) });
  assert.deepEqual(res.commits.map((c) => [c.candidate.name, c.change]), [['KEPT', 'unexported'], ['DROPPED', 'removed']]);
});
