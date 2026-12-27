import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reviewCommits, keepPassing } from '../skills/autoclean/scripts/lib/review.mjs';
import { REVIEWERS } from '../skills/autoclean/scripts/lib/agent.mjs';
import { git, head } from '../skills/autoclean/scripts/lib/git.mjs';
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

const FILES = { 'a.txt': 'one\n', 'b.txt': 'two\n', 'c.txt': 'three\n' };

// Three commits, each deleting one file, with the key in the message like the removal loop does.
function setup() {
  const dir = tempRepo(FILES);
  const baseRef = head(dir);
  const commits = ['a', 'b', 'c'].map((n) => {
    git(dir, 'rm', '-q', `${n}.txt`);
    git(dir, 'commit', '-q', '-m', `Remove ${n}`, '-m', `autoclean-key: key-${n}`);
    return { sha: head(dir), candidate: { key: `key-${n}`, name: n, evidence: `${n}.txt unused` } };
  });
  return { dir, baseRef, commits };
}

const withFake = (script) => {
  const dir = fakeClaude(script);
  process.env.PATH = `${dir}${path.delimiter}${realPath}`;
  return dir;
};

const verdicts = (commits, failing = {}, omit = []) => ({
  output: {
    verdicts: commits
      .filter((c) => !omit.includes(c.sha))
      .map((c) => ({ commit: c.sha, pass: !(c.sha in failing), reason: failing[c.sha] ?? 'fine' })),
  },
  cost: 0.1,
});
const allPass = (commits) => Object.fromEntries(REVIEWERS.map((r) => [r, [verdicts(commits)]]));

test('a failing verdict is reported, and keepPassing drops that commit and keeps the others', async () => {
  const { dir, baseRef, commits } = setup();
  const script = allPass(commits);
  script['stays-on-list'] = [verdicts(commits, { [commits[1].sha]: 'also removed b2' })];
  const claude = withFake(script);
  const budget = { spent: 0, limit: 100 };
  const review = await reviewCommits({ dir, commits, budget });
  assert.equal(review.ok, true);
  assert.deepEqual(review.failed, [{ sha: commits[1].sha, reviewer: 'stays-on-list', reason: 'also removed b2' }]);
  assert.ok(Math.abs(budget.spent - 0.4) < 1e-9);

  const log = calls(claude, 'claude');
  assert.equal(log.length, 4);
  for (const call of log) {
    const model = call.argv[call.argv.indexOf('--model') + 1];
    assert.equal(model, call.role === 'behaviour-unchanged' ? 'opus' : 'sonnet');
  }
  assert.deepEqual(log.map((c) => c.role).sort(), [...REVIEWERS].sort());

  const kept = await keepPassing({ dir, baseRef, commits, failed: review.failed, config: { check: 'true' } });
  assert.equal(kept.status, 'ready');
  assert.deepEqual(kept.kept.map((k) => k.candidate.key), ['key-a', 'key-c']);
  assert.equal(git(dir, 'log', '--format=%H', `${baseRef}..HEAD`).split('\n').length, 2);
  assert.equal(git(dir, 'log', '-1', '--format=%H'), kept.kept[1].sha);
  assert.ok(!fs.existsSync(path.join(dir, 'a.txt')));
  assert.ok(fs.existsSync(path.join(dir, 'b.txt')));
  assert.ok(!fs.existsSync(path.join(dir, 'c.txt')));
});

test('a short sha in a verdict matches, and any fail from one reviewer wins', async () => {
  const { dir, commits } = setup();
  const script = allPass(commits);
  script['only-deletes'] = [{
    output: { verdicts: [
      { commit: commits[0].sha.slice(0, 8), pass: true, reason: 'ok' },
      { commit: commits[0].sha, pass: false, reason: 'bad' },
      { commit: commits[1].sha.slice(0, 8), pass: true, reason: 'ok' },
      { commit: commits[2].sha, pass: true, reason: 'ok' },
      { commit: 'deadbeefdead', pass: false, reason: 'unknown' },
    ] },
  }];
  withFake(script);
  const review = await reviewCommits({ dir, commits, budget: { spent: 0, limit: 100 } });
  assert.deepEqual(review.failed, [{ sha: commits[0].sha, reviewer: 'only-deletes', reason: 'bad' }]);
});

test('a commit a reviewer leaves out fails with no verdict', async () => {
  const { dir, commits } = setup();
  const script = allPass(commits);
  script['no-leftovers'] = [verdicts(commits, {}, [commits[2].sha])];
  withFake(script);
  const review = await reviewCommits({ dir, commits, budget: { spent: 0, limit: 100 } });
  assert.equal(review.ok, true);
  assert.deepEqual(review.failed, [{ sha: commits[2].sha, reviewer: 'no-leftovers', reason: 'no verdict', noVerdict: true }]);
});

test('a reviewer call that errors makes ok false and its cost still counts', async () => {
  const { dir, commits } = setup();
  const script = allPass(commits);
  script['behaviour-unchanged'] = [{ error: 'budget', cost: 1.5 }];
  withFake(script);
  const budget = { spent: 0, limit: 100 };
  const review = await reviewCommits({ dir, commits, budget });
  assert.equal(review.ok, false);
  assert.ok(Math.abs(budget.spent - 1.8) < 1e-9);
});

const OUTAGE = { apiError: 'API Error: Overloaded', cost: 0.2 };
const callsPerRole = (claude) => {
  const count = Object.fromEntries(REVIEWERS.map((r) => [r, 0]));
  for (const { role } of calls(claude, 'claude')) count[role] += 1;
  return count;
};

test('a reviewer call that broke off is tried once more, and its second answer counts', async () => {
  const { dir, commits } = setup();
  const script = allPass(commits);
  script['behaviour-unchanged'] = [OUTAGE, verdicts(commits, { [commits[1].sha]: 'changes the output' })];
  const claude = withFake(script);
  const budget = { spent: 0, limit: 100 };
  const lines = [];
  const review = await reviewCommits({ dir, commits, budget, log: (line) => lines.push(line) });
  assert.equal(review.ok, true);
  assert.deepEqual(review.errors, []);
  assert.deepEqual(review.failed, [{ sha: commits[1].sha, reviewer: 'behaviour-unchanged', reason: 'changes the output' }]);
  assert.deepEqual(callsPerRole(claude), { 'only-deletes': 1, 'behaviour-unchanged': 2, 'stays-on-list': 1, 'no-leftovers': 1 });
  // Three first answers, the call that broke off, and the second answer.
  assert.ok(Math.abs(budget.spent - 0.6) < 1e-9, String(budget.spent));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /the reviewer checking that behaviour stays the same.*Overloaded.*again/);
});

test('a reviewer call that breaks off twice is not tried a third time', async () => {
  const { dir, commits } = setup();
  const script = allPass(commits);
  script['only-deletes'] = [OUTAGE, { ...OUTAGE, apiError: 'API Error: still down' }, verdicts(commits)];
  const claude = withFake(script);
  const review = await reviewCommits({ dir, commits, budget: { spent: 0, limit: 100 } });
  assert.equal(review.ok, false);
  assert.equal(review.errors.length, 1);
  assert.match(review.errors[0], /still down/);
  assert.equal(callsPerRole(claude)['only-deletes'], 2);
});

test('reviewer calls that crash count at their caps, so a second try cannot take the repo past its budget', async () => {
  // The four caps add up to $3. With $5 of $8 spent, the first round may use up the rest.
  for (const [spent, tries, after] of [[5, 1, 8], [2, 2, 8]]) {
    const { dir, commits } = setup();
    const claude = withFake(Object.fromEntries(REVIEWERS.map((r) => [r, [{ crash: true }, { crash: true }, { crash: true }]])));
    const budget = { spent, limit: 8 };
    const review = await reviewCommits({ dir, commits, budget });
    assert.equal(review.ok, false);
    assert.deepEqual(Object.values(callsPerRole(claude)), Array(4).fill(tries), `$${spent} spent`);
    assert.equal(budget.spent, after, `$${spent} spent`);
  }
});

test('no reviewer is tried again once the others have failed every commit', async () => {
  const { dir, commits } = setup();
  const [a, b, c] = commits.map((commit) => commit.sha);
  const script = allPass(commits);
  script['only-deletes'] = [verdicts(commits, { [a]: 'too much', [b]: 'too much' })];
  script['no-leftovers'] = [verdicts(commits, { [c]: 'left a note' })];
  script['behaviour-unchanged'] = [OUTAGE, verdicts(commits)];
  const claude = withFake(script);
  const lines = [];
  const review = await reviewCommits({ dir, commits, budget: { spent: 0, limit: 100 }, log: (line) => lines.push(line) });
  assert.equal(callsPerRole(claude)['behaviour-unchanged'], 1);
  assert.equal(review.ok, false);
  assert.deepEqual(review.failed.map((f) => f.sha).sort(), [a, b, c].sort());
  assert.match(lines.join('\n'), /not tried again, since every commit already failed review/);
});

test('no reviewer is tried again when one of them used up its own cap, since the run ends anyway', async () => {
  const { dir, commits } = setup();
  const script = allPass(commits);
  script['only-deletes'] = [OUTAGE, verdicts(commits)];
  script['behaviour-unchanged'] = [{ error: 'budget', cost: 1.5 }, verdicts(commits)];
  const claude = withFake(script);
  const review = await reviewCommits({ dir, commits, budget: { spent: 0, limit: 100 } });
  assert.equal(review.ok, false);
  assert.equal(review.errors.length, 2);
  assert.deepEqual(Object.values(callsPerRole(claude)), [1, 1, 1, 1]);
});

test('a second try only starts when its cap fits in what is left of the budget', async () => {
  // The first round costs 0.5, and the reviewer that broke off may spend up to 1.5 again.
  for (const [limit, tries] of [[2.1, 2], [1.9, 1]]) {
    const { dir, commits } = setup();
    const script = allPass(commits);
    script['behaviour-unchanged'] = [OUTAGE, verdicts(commits)];
    const claude = withFake(script);
    const lines = [];
    const review = await reviewCommits({ dir, commits, budget: { spent: 0, limit }, log: (line) => lines.push(line) });
    assert.equal(callsPerRole(claude)['behaviour-unchanged'], tries, `limit ${limit}`);
    assert.equal(review.ok, tries === 2, `limit ${limit}`);
    if (tries === 1) assert.match(lines.join('\n'), /budget/);
  }
});

test('a check that fails after the rebuild abandons', async () => {
  const { dir, baseRef, commits } = setup();
  const failed = [{ sha: commits[1].sha, reviewer: 'stays-on-list', reason: 'x' }];
  const result = await keepPassing({ dir, baseRef, commits, failed, config: { check: 'false' } });
  assert.equal(result.status, 'abandoned');
  assert.equal(result.reason, 'the check failed once the commits that failed review were dropped');
});

test('a commit that no longer applies is dropped, the others are kept', async () => {
  const dir = tempRepo({ 'f.txt': 'one\n', 'g.txt': 'g\n' });
  const baseRef = head(dir);
  const commits = [['f.txt', 'two'], ['f.txt', 'three'], ['g.txt', 'gg']].map(([file, text]) => {
    fs.writeFileSync(path.join(dir, file), `${text}\n`);
    git(dir, 'commit', '-q', '-am', `Set ${text}`, '-m', `autoclean-key: key-${text}`);
    return { sha: head(dir), candidate: { key: `key-${text}` } };
  });
  // Dropping the first commit makes the second conflict with the base.
  const failed = [{ sha: commits[0].sha, reviewer: 'only-deletes', reason: 'x' }];
  const result = await keepPassing({ dir, baseRef, commits, failed, config: { check: 'true' } });
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.kept.map((k) => k.candidate.key), ['key-gg']);
  assert.deepEqual(result.dropped, [{ ...commits[1], reason: 'no longer applies once the commits that failed review are dropped' }]);
  assert.equal(git(dir, 'status', '--porcelain'), '');
});

test('nothing left after the rebuild is ready with no kept commits', async () => {
  const dir = tempRepo({ 'f.txt': 'one\n' });
  const baseRef = head(dir);
  const commits = ['two', 'three'].map((text) => {
    fs.writeFileSync(path.join(dir, 'f.txt'), `${text}\n`);
    git(dir, 'commit', '-q', '-am', `Set ${text}`, '-m', `autoclean-key: key-${text}`);
    return { sha: head(dir), candidate: { key: `key-${text}` } };
  });
  const failed = [{ sha: commits[0].sha, reviewer: 'only-deletes', reason: 'x' }];
  const result = await keepPassing({ dir, baseRef, commits, failed, config: { check: 'false' } });
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.kept, []);
  assert.equal(result.dropped.length, 1);
  assert.equal(head(dir), baseRef);
});

test('no failures changes nothing', async () => {
  const { dir, baseRef, commits } = setup();
  const before = head(dir);
  const result = await keepPassing({ dir, baseRef, commits, failed: [], config: { check: 'false' } });
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.kept, commits);
  assert.deepEqual(result.dropped, []);
  assert.equal(head(dir), before);
});
