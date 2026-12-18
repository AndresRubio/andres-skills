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

const run = (dir, { candidates, check = PASS, find, budget = { spent: 0, limit: 100 }, testPaths = DEFAULT_TEST_PATHS }) => {
  const lines = [];
  const promise = removeCandidates({
    dir,
    config: { check, testPaths },
    candidates,
    findCandidates: find ?? finder(candidates, []),
    budget,
    log: (line) => lines.push(line),
  });
  return promise.then((result) => ({ ...result, lines, budget }));
};

const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');
const lastCommitFiles = (dir) => git(dir, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean).sort();

test('a clean removal gives one commit with the subject, the key in the body and the cost counted', async () => {
  const dir = tempRepo(FILES);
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
  const dir = tempRepo(FILES);
  const find = finder([cand('foo')], []);
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }] });
  await run(dir, { candidates: [cand('foo')], find: (d) => find(d) });
  assert.equal(find.seen.length, 2);
  assert.ok(find.seen.every((d) => d === dir));
});

test('the cleaner answering skipped records skipped with its reason and makes no commit', async () => {
  const dir = tempRepo(FILES);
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
  const dir = tempRepo(FILES);
  withFake({ cleaner: [{ output: { action: 'skipped', reason: 'changed my mind' }, edits: [REMOVE_FOO] }] });
  const res = await run(dir, { candidates: [cand('foo')] });
  assert.equal(res.recorded[0].outcome, 'skipped');
  assert.equal(read(dir, 'src/a.py'), FILES['src/a.py']);
  assert.equal(git(dir, 'status', '--porcelain'), '');
});

test('a cleaner that moves HEAD is failed-agent and HEAD goes back to the noted sha', async () => {
  const dir = tempRepo(FILES);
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
  const dir = tempRepo(FILES);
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
  const dir = tempRepo(FILES);
  withFake({ cleaner: [{ output: REMOVED }] });
  const res = await run(dir, { candidates: [cand('foo')] });
  assert.equal(res.recorded[0].outcome, 'failed-agent');
  assert.match(res.recorded[0].reason, /no change/);
  assert.deepEqual(res.commits, []);
});

test('a cleaner that only adds a new file is failed-agent, and the new file is not committed', async () => {
  const dir = tempRepo(FILES);
  const before = head(dir);
  withFake({ cleaner: [{ output: REMOVED, edits: [{ file: 'src/new.py', to: 'x = 1\n' }] }] });
  const res = await run(dir, { candidates: [cand('foo')] });
  assert.equal(res.recorded[0].outcome, 'failed-agent');
  assert.equal(head(dir), before);
});

test('a failed cleaner call is failed-agent, and the cost it reported still counts', async () => {
  const dir = tempRepo(FILES);
  withFake({ cleaner: [{ error: 'Reached max budget', cost: 0.8 }] });
  const res = await run(dir, { candidates: [cand('foo')], budget: { spent: 1, limit: 100 } });
  assert.equal(res.recorded[0].outcome, 'failed-agent');
  assert.match(res.recorded[0].reason, /Reached max budget/);
  assert.equal(res.budget.spent, 1.8);
  assert.equal(git(dir, 'status', '--porcelain'), '');
});

test('a failed call that edited files before it died leaves nothing behind', async () => {
  const dir = tempRepo(FILES);
  withFake({ cleaner: [{ error: 'died', cost: 0.2, edits: [REMOVE_FOO] }] });
  const res = await run(dir, { candidates: [cand('foo')] });
  assert.equal(res.recorded[0].outcome, 'failed-agent');
  assert.equal(read(dir, 'src/a.py'), FILES['src/a.py']);
});

test('a check that fails until the fixer edits a test gives one commit that includes the test change', async () => {
  const dir = tempRepo(FILES);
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
  const dir = tempRepo(FILES);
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
  const dir = tempRepo(FILES);
  const nothing = { output: { changed: false, summary: 'cannot' } };
  const claude = withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }], fixer: [nothing, nothing, nothing] });
  const res = await run(dir, { candidates: [cand('foo')], check: NEEDS_FIX });
  assert.equal(calls(claude, 'claude').filter((c) => c.role === 'fixer').length, 3);
  assert.equal(res.recorded[0].outcome, 'failed-check');
});

test('a fixer try that had a source edit reverted still passes when the check then passes', async () => {
  const dir = tempRepo(FILES);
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
  const dir = tempRepo(FILES);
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
  const dir = tempRepo(FILES);
  const make = { output: FIXED, edits: [{ file: 'tests/test_new.py', to: 'def test_x(): pass\n' }] };
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }], fixer: [make, make, make] });
  const res = await run(dir, { candidates: [cand('foo')], check: 'test -f tests/test_new.py' });
  assert.equal(res.recorded[0].outcome, 'failed-check');
  assert.deepEqual(res.commits, []);
  assert.ok(!fs.existsSync(path.join(dir, 'tests/test_new.py')));
  assert.ok(res.lines.includes('Remove foo: fixer try 1: reverted tests/test_new.py'), res.lines.join('\n'));
});

test('a new file the cleaner creates is deleted and logged, and the cleaner step still ends failed-agent when nothing else changed', async () => {
  const dir = tempRepo(FILES);
  withFake({ cleaner: [{ output: REMOVED, edits: [{ file: 'tests/test_new.py', to: 'x\n' }] }] });
  const res = await run(dir, { candidates: [cand('foo')], check: 'true' });
  assert.equal(res.recorded[0].outcome, 'failed-agent');
  assert.ok(!fs.existsSync(path.join(dir, 'tests/test_new.py')));
  assert.ok(res.lines.includes('Remove foo: cleaner: reverted tests/test_new.py'), res.lines.join('\n'));
});

test('a new file the cleaner creates next to a real removal is deleted before the check runs', async () => {
  const dir = tempRepo(FILES);
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO, { file: 'src/helper.py', to: 'x = 1\n' }] }] });
  const res = await run(dir, { candidates: [cand('foo')], check: '! test -f src/helper.py' });
  assert.equal(res.commits.length, 1);
  assert.deepEqual(lastCommitFiles(dir), ['src/a.py']);
});

test('edits a check makes to a tracked file are undone, in the commit and in the working tree', async () => {
  const dir = tempRepo(FILES);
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
  const dir = tempRepo(FILES);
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
  const dir = tempRepo(FILES);
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }], fixer: [{ output: FIXED }, { output: FIXED }, { output: FIXED }] });
  const res = await run(dir, { candidates: [cand('foo')], check: 'echo broken; exit 3' });
  assert.equal(res.recorded[0].outcome, 'failed-check');
  assert.match(res.recorded[0].reason, /broken/);
});

test('the candidate key still present after the removal is failed-static', async () => {
  const dir = tempRepo(FILES);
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
  const dir = tempRepo(FILES);
  const foo = cand('foo');
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }] });
  const res = await run(dir, { candidates: [foo], find: finder([foo], [cand('bar')]) });
  assert.equal(res.recorded[0].outcome, 'failed-static');
  assert.match(res.recorded[0].reason, /bar/);
  assert.deepEqual(res.commits, []);
});

test('a new key in a file the removal did not touch passes the static check', async () => {
  const dir = tempRepo(FILES);
  const foo = cand('foo');
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }] });
  const res = await run(dir, { candidates: [foo], find: finder([foo], [cand('baz', 'src/b.py')]) });
  assert.equal(res.commits.length, 1);
});

test('the second static check takes the first success\'s finder result as previous', async () => {
  const dir = tempRepo({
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
  const dir = tempRepo(FILES);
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
  const dir = tempRepo(FILES);
  const before = head(dir);
  const hook = path.join(dir, '.git', 'hooks', 'pre-commit');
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
  const dir = tempRepo(FILES);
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
  const dir = tempRepo(FILES);
  assert.equal(REVIEW_RESERVE_USD, 3);
  const claude = withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }] });
  const res = await run(dir, { candidates: [cand('foo')], budget: { spent: 5.1, limit: 8 } });
  assert.equal(res.stoppedForBudget, true);
  assert.deepEqual(res.commits, []);
  assert.deepEqual(res.recorded, []);
  assert.deepEqual(calls(claude, 'claude'), []);
  assert.equal(res.budget.spent, 5.1);
});

test('exactly at the reserve line it stops, and just under it carries on', async () => {
  const dir = tempRepo(FILES);
  withFake({ cleaner: [{ output: REMOVED, edits: [REMOVE_FOO] }] });
  const at = await run(dir, { candidates: [cand('foo')], budget: { spent: 5, limit: 8 } });
  assert.equal(at.stoppedForBudget, true);
  const under = await run(dir, { candidates: [cand('foo')], budget: { spent: 4.99, limit: 8 } });
  assert.equal(under.stoppedForBudget, false);
  assert.equal(under.commits.length, 1);
});

test('the budget is checked again before each candidate, with the cost of the one before it counted', async () => {
  const dir = tempRepo(FILES);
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
