import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runRepo } from '../skills/autoclean/scripts/lib/run.mjs';
import { sweep } from '../skills/autoclean/scripts/lib/sweep.mjs';
import { loadState } from '../skills/autoclean/scripts/lib/state.mjs';
import { logFile } from '../skills/autoclean/scripts/lib/report.mjs';
import { git } from '../skills/autoclean/scripts/lib/git.mjs';
import { lockFile } from '../skills/autoclean/scripts/lib/lock.mjs';
import { REVIEWERS } from '../skills/autoclean/scripts/lib/agent.mjs';
import { reviewerName } from '../skills/autoclean/scripts/lib/words.mjs';
import { calls } from './helpers/fake-bin.mjs';
import { tempRepo } from './helpers/repo.mjs';
import {
  APP,
  DATE,
  ENTRIES,
  KEY_ONE,
  KEY_TWO,
  NO_PRS,
  OTHER,
  REMOVED,
  autocleanBranches,
  fakeAgents,
  fakeUvx,
  files,
  onPath,
  removeOne,
  removeTwo,
  realPath,
} from './helpers/run-fixture.mjs';

let home;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-home-'));
  process.env.AUTOCLEAN_HOME = home;
});
afterEach(() => {
  process.env.PATH = realPath;
});

const worktreesLeft = () => {
  const dir = path.join(home, 'worktrees');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};
const prNumbered = (number, keys, merged = false) => ({
  number,
  url: `https://github.com/x/y/pull/${number}`,
  headRefName: 'autoclean/2026-12-11',
  body: `text\n\n<!-- autoclean-candidates: ${JSON.stringify(keys)} -->`,
  mergedAt: merged ? '2026-12-12T00:00:00Z' : null,
});

test('the happy path removes both candidates, opens a pull request, leaves no worktree and records nothing', async () => {
  const repo = tempRepo(files(), { remote: true });
  const bins = onPath();
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'pr', res.reason);
  assert.equal(res.repo, path.basename(repo));
  assert.equal(res.url, 'https://github.com/x/y/pull/7');
  assert.equal(res.kept.length, 2);
  assert.deepEqual(res.kept.map((k) => k.candidate.key), [KEY_ONE, KEY_TWO]);
  assert.ok(Math.abs(res.spentUsd - (0.2 + 0.3 + 4 * 0.05)) < 1e-9, String(res.spentUsd));
  const create = calls(bins.gh, 'gh').find((a) => a[0] === 'pr' && a[1] === 'create');
  assert.ok(create, 'gh pr create was called');
  assert.equal(create[create.indexOf('--base') + 1], 'main');
  assert.equal(create[create.indexOf('--title') + 1], 'Remove 2 unused functions');
  assert.deepEqual(worktreesLeft(), []);
  assert.deepEqual(loadState(repo).recorded, {});
  const remoteBranches = git(repo, 'ls-remote', '--heads', 'origin', 'autoclean/*');
  assert.match(remoteBranches, /refs\/heads\/autoclean\/2026-12-18/);
  const log = fs.readFileSync(logFile(DATE, repo), 'utf8');
  assert.match(log, /committed/);
  // The repo's own checkout is untouched.
  assert.equal(fs.readFileSync(path.join(repo, 'app.py'), 'utf8'), APP);
});

test('an open autoclean pull request skips the repo before the finders run', async () => {
  const repo = tempRepo(files(), { remote: true });
  const bins = onPath({ gh: { ...NO_PRS, 'pr list --state open': [prNumbered(4, [])] } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'skipped-open-pr');
  assert.equal(res.url, 'https://github.com/x/y/pull/4');
  assert.deepEqual(calls(bins.uvx, 'uvx'), []);
  assert.deepEqual(calls(bins.claude, 'claude'), []);
});

test('no finder report gives nothing, with no worktree and no model call', async () => {
  const repo = tempRepo(files(), { remote: true });
  const bins = onPath({ entries: [] });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'nothing');
  assert.equal(calls(bins.uvx, 'uvx').length, 1);
  assert.deepEqual(calls(bins.claude, 'claude'), []);
  assert.deepEqual(worktreesLeft(), []);
  assert.deepEqual(autocleanBranches(repo), []);
});

test('a failing check on the base gives base-failing, no model call, and cleans up the branch', async () => {
  const repo = tempRepo(files({ check: 'echo broken base; false', setup: null }), { remote: true });
  const bins = onPath();
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'base-failing');
  assert.match(res.reason, /broken base/);
  assert.deepEqual(calls(bins.claude, 'claude'), []);
  assert.deepEqual(worktreesLeft(), []);
  assert.deepEqual(autocleanBranches(repo), []);
});

test('a failing setup is an error with its last output line', async () => {
  const repo = tempRepo(files({ check: 'true', setup: 'echo first; echo no lockfile; exit 1' }), { remote: true });
  onPath();
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'setup failed: no lockfile');
  assert.deepEqual(worktreesLeft(), []);
});

test('uvx failing gives error with vulture in the reason', async () => {
  const repo = tempRepo(files(), { remote: true });
  const bins = onPath({ uvxExit: 2 });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'error');
  assert.match(res.reason, /vulture/);
  assert.deepEqual(calls(bins.claude, 'claude'), []);
  assert.deepEqual(worktreesLeft(), []);
});

test('a closed, unmerged pull request records its keys as rejected, once, and the candidate is not proposed again', async () => {
  const repo = tempRepo(files(), { remote: true });
  const gh = { ...NO_PRS, 'pr list --state closed': [prNumbered(3, [KEY_ONE]), prNumbered(2, [KEY_TWO], true)] };
  const bins = onPath({ entries: [ENTRIES[0]], gh });
  const first = await runRepo(repo, { date: DATE });
  assert.equal(first.status, 'nothing');
  const state = loadState(repo);
  assert.deepEqual(Object.keys(state.recorded), [KEY_ONE]);
  assert.equal(state.recorded[KEY_ONE].outcome, 'rejected');
  assert.equal(state.recorded[KEY_ONE].fileHash, git(repo, 'rev-parse', 'origin/main:app.py'));
  assert.deepEqual(state.seenPrs, [3]);
  assert.deepEqual(first.recorded.map((r) => [r.candidate.key, r.candidate.file, r.candidate.name, r.outcome]), [[KEY_ONE, 'app.py', 'old_one', 'rejected']]);

  const second = await runRepo(repo, { date: DATE });
  assert.equal(second.status, 'nothing');
  assert.deepEqual(second.recorded, []);
  assert.deepEqual(loadState(repo).seenPrs, [3]);
  assert.deepEqual(calls(bins.claude, 'claude'), []);
});

test('without a remote the result is a local branch, kept in the repo, and gh is never called', async () => {
  const repo = tempRepo(files());
  const bins = onPath();
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'branch', res.reason);
  assert.equal(res.branch, 'autoclean/2026-12-18');
  assert.deepEqual(autocleanBranches(repo), ['autoclean/2026-12-18']);
  assert.equal(git(repo, 'rev-list', '--count', 'main..autoclean/2026-12-18'), '2');
  assert.deepEqual(calls(bins.gh, 'gh'), []);
  assert.deepEqual(worktreesLeft(), []);
});

test('a skipped candidate is recorded with its outcome and the file hash of the base', async () => {
  const repo = tempRepo(files(), { remote: true });
  onPath({ script: { cleaner: [{ output: { action: 'skipped', reason: 'used by getattr' } }, removeTwo] } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'pr', res.reason);
  assert.deepEqual(res.kept.map((k) => k.candidate.key), [KEY_TWO]);
  const state = loadState(repo);
  assert.deepEqual(state.recorded[KEY_ONE], { outcome: 'skipped', reason: 'used by getattr', fileHash: git(repo, 'rev-parse', 'origin/main:app.py'), date: DATE });
  assert.deepEqual(res.recorded.map((r) => r.outcome), ['skipped']);
});

test('a commit failing review is recorded failed-review with the reviewer, and the rest goes ahead', async () => {
  const repo = tempRepo(files(), { remote: true });
  onPath({ review: { failKeys: [KEY_ONE] } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'pr', res.reason);
  assert.deepEqual(res.kept.map((k) => k.candidate.key), [KEY_TWO]);
  const entry = loadState(repo).recorded[KEY_ONE];
  assert.equal(entry.outcome, 'failed-review');
  for (const reviewer of REVIEWERS) assert.ok(entry.reason.includes(`${reviewerName(reviewer)} said "removed too much"`), entry.reason);
  assert.equal(loadState(repo).recorded[KEY_TWO], undefined);
});

test('every commit failing review abandons the run with no removal survived and deletes the branch', async () => {
  const repo = tempRepo(files(), { remote: true });
  const bins = onPath({ review: { failKeys: [KEY_ONE, KEY_TWO] } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'abandoned');
  assert.equal(res.reason, 'no removal survived');
  assert.deepEqual(res.kept, []);
  const state = loadState(repo);
  assert.deepEqual(Object.values(state.recorded).map((e) => e.outcome), ['failed-review', 'failed-review']);
  assert.equal(calls(bins.gh, 'gh').some((a) => a[1] === 'create'), false);
  assert.deepEqual(autocleanBranches(repo), []);
  assert.deepEqual(worktreesLeft(), []);
});

test('two repos with the same folder name keep their own state and their own log', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'same-name-'));
  const [first, second] = ['one', 'two'].map((side) => {
    fs.mkdirSync(path.join(parent, side));
    const repo = path.join(parent, side, 'app');
    fs.renameSync(tempRepo(files()), repo);
    return repo;
  });
  onPath({ entries: [ENTRIES[0]], script: { cleaner: [{ output: { action: 'skipped', reason: 'called by name' }, cost: 0.1 }] } });
  const skipped = await runRepo(first, { date: DATE });
  assert.deepEqual(skipped.recorded.map((r) => r.outcome), ['skipped']);
  // The second repo has the same file with the same content, so only the state file tells them apart.
  onPath({ entries: [ENTRIES[0]], script: { cleaner: [removeOne] } });
  const removed = await runRepo(second, { date: DATE });
  assert.equal(removed.status, 'branch', removed.reason);
  assert.deepEqual(removed.kept.map((k) => k.candidate.key), [KEY_ONE]);
  const logs = fs.readdirSync(path.join(home, 'runs', DATE)).filter((name) => name.endsWith('.log'));
  assert.equal(logs.length, 2);
});

test('a repo path that cannot be followed ends the run in error, not in a rejection', async () => {
  const loop = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'loop-')), 'app');
  fs.symlinkSync(loop, loop);
  const res = await runRepo(loop, { date: DATE });
  assert.equal(res.status, 'error');
});

test('a reviewer call that fails abandons the run and records nothing for the commits that passed', async () => {
  const repo = tempRepo(files(), { remote: true });
  onPath({ review: { errorRole: 'behaviour-unchanged' } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'abandoned');
  assert.match(res.reason, /^a reviewer call failed: the reviewer checking that behaviour stays the same: .*over budget/);
  assert.deepEqual(loadState(repo).recorded, {});
  assert.deepEqual(autocleanBranches(repo), []);
});

test('a reviewer call that breaks off once does not cost the run its pull request', async () => {
  const repo = tempRepo(files(), { remote: true });
  const bins = onPath({ review: { outageRole: 'stays-on-list' } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'pr', res.reason);
  assert.deepEqual(res.kept.map((k) => k.candidate.key), [KEY_ONE, KEY_TWO]);
  assert.equal(calls(bins.claude, 'claude').filter((c) => c.role === 'stays-on-list').length, 2);
  assert.match(fs.readFileSync(logFile(DATE, repo), 'utf8'), /the reviewer checking that it stays on its own item.*Overloaded.*again/);
});

test('an API outage records no candidate, so the next run tries them all again', async () => {
  const repo = tempRepo(files(), { remote: true });
  const down = { apiError: 'API Error: Overloaded' };
  onPath({ script: { cleaner: [down, down] } });
  const outage = await runRepo(repo, { date: DATE });
  assert.equal(outage.status, 'abandoned');
  assert.deepEqual(outage.recorded.map((r) => [r.candidate.key, r.outcome]), [[KEY_ONE, 'dropped'], [KEY_TWO, 'dropped']]);
  assert.deepEqual(loadState(repo).recorded, {});
  onPath();
  const next = await runRepo(repo, { date: DATE });
  assert.equal(next.status, 'pr');
  assert.deepEqual(next.kept.map((k) => k.candidate.key), [KEY_ONE, KEY_TWO]);
});

test('a cleaner that removes nothing usable abandons the run with no removal survived', async () => {
  const repo = tempRepo(files(), { remote: true });
  const fail = { output: REMOVED, edits: [{ file: 'app.py', from: 'def used', to: 'def gone' }] };
  onPath({ script: { cleaner: [fail, fail], fixer: [] } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'abandoned');
  assert.equal(res.reason, 'no removal survived');
  assert.deepEqual(res.recorded.map((r) => r.outcome), ['failed-static', 'failed-static']);
});

test('a reviewer that commits on the branch abandons the run, and nothing unreviewed is pushed', async () => {
  const repo = tempRepo(files(), { remote: true });
  const bins = onPath({ review: { reviewerRun: 'git commit -q --allow-empty -m unreviewed' } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'abandoned');
  assert.equal(res.reason, 'a reviewer changed the branch or the worktree');
  assert.equal(git(repo, 'ls-remote', '--heads', 'origin', 'autoclean/*'), '');
  assert.equal(calls(bins.gh, 'gh').some((a) => a[1] === 'create'), false);
  assert.deepEqual(autocleanBranches(repo), []);
  assert.deepEqual(loadState(repo).recorded, {});
});

test('a reviewer that leaves a new file in the worktree abandons the run', async () => {
  const repo = tempRepo(files());
  onPath({ review: { reviewerRun: 'echo note > review-notes.txt' } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'abandoned');
  assert.equal(res.reason, 'a reviewer changed the branch or the worktree');
  assert.deepEqual(autocleanBranches(repo), []);
});

test('new ignored files from the reviewers are deleted and the run goes on', async () => {
  const repo = tempRepo({ ...files(), '.gitignore': '__pycache__/\n' });
  onPath({ review: { reviewerRun: 'mkdir -p __pycache__ && touch __pycache__/app.pyc' } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'branch', res.reason);
  const log = fs.readFileSync(logFile(DATE, repo), 'utf8');
  assert.match(log, /reviewers: reverted __pycache__\//);
});

test('a reviewer that changes the owner\'s repo ends the run in error, saying what changed', async () => {
  const repo = tempRepo(files());
  git(repo, 'branch', 'other');
  onPath({ review: { reviewerRun: `git -C ${JSON.stringify(repo)} branch -D other` } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'error');
  assert.match(res.reason, /^the repo at .* changed while the reviewer calls ran: refs\/heads\/other was deleted$/);
  assert.deepEqual(worktreesLeft(), []);
  assert.deepEqual(autocleanBranches(repo), []);
});

test('a commit a reviewer gives no verdict for is left out of the pull request but not recorded', async () => {
  const repo = tempRepo(files(), { remote: true });
  const bins = onPath({ review: { omitKeys: [KEY_ONE], omitRole: 'no-leftovers' } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'pr', res.reason);
  assert.deepEqual(res.kept.map((k) => k.candidate.key), [KEY_TWO]);
  assert.deepEqual(loadState(repo).recorded, {});
  assert.deepEqual(res.recorded.map((r) => [r.candidate.key, r.outcome, r.reason]), [[KEY_ONE, 'dropped', 'no verdict from the reviewer checking that it leaves nothing behind']]);
  const log = fs.readFileSync(logFile(DATE, repo), 'utf8');
  assert.match(log, /Remove old_one: dropped \(no verdict from the reviewer checking that it leaves nothing behind\)/);
  const create = calls(bins.gh, 'gh').find((a) => a[0] === 'pr' && a[1] === 'create');
  assert.ok(create);
});

test('a commit failed by one reviewer and left out by another is recorded failed-review', async () => {
  const repo = tempRepo(files(), { remote: true });
  onPath({ review: { failKeys: [KEY_ONE], omitKeys: [KEY_ONE], omitRole: 'no-leftovers' } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'pr', res.reason);
  const entry = loadState(repo).recorded[KEY_ONE];
  assert.equal(entry.outcome, 'failed-review');
  assert.match(entry.reason, /the reviewer checking that it leaves nothing behind gave no verdict/);
  assert.match(entry.reason, /the reviewer checking that it only deletes said "removed too much"/);
});

test('the pull request is pushed from the last kept commit', async () => {
  const repo = tempRepo(files(), { remote: true });
  onPath();
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'pr', res.reason);
  assert.equal(git(repo, 'rev-parse', 'origin/autoclean/2026-12-18'), res.kept.at(-1).sha);
});

test('without a remote, an unmerged autoclean branch from an earlier run skips the repo before anything runs', async () => {
  const repo = tempRepo(files());
  const bins = onPath();
  const first = await runRepo(repo, { date: DATE });
  assert.equal(first.status, 'branch', first.reason);
  const spent = calls(bins.claude, 'claude').length;
  const uvx = calls(bins.uvx, 'uvx').length;
  const second = await runRepo(repo, { date: '2026-12-25' });
  assert.equal(second.status, 'skipped-open-branch');
  assert.equal(second.branch, 'autoclean/2026-12-18');
  assert.equal(second.reason, 'the branch autoclean/2026-12-18 is not merged into main yet');
  assert.equal(calls(bins.claude, 'claude').length, spent);
  assert.equal(calls(bins.uvx, 'uvx').length, uvx);
  assert.deepEqual(autocleanBranches(repo), ['autoclean/2026-12-18']);
  assert.deepEqual(worktreesLeft(), []);
});

test('without a remote, a merged autoclean branch does not block the next run', async () => {
  const repo = tempRepo(files());
  git(repo, 'branch', 'autoclean/2026-12-11');
  onPath();
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'branch', res.reason);
});

test('the finders run on the base in the worktree, not on the owner\'s checkout', async () => {
  const repo = tempRepo(files(), { remote: true });
  // The owner is on a feature branch that already removed old_two, and has a dirty edit that
  // brings in a new unused function. Neither is on the base.
  git(repo, 'checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(repo, 'other.py'), 'VALUE = 4\n');
  git(repo, 'commit', '-qam', 'feature work');
  fs.writeFileSync(path.join(repo, 'app.py'), `${APP}\n\ndef local_only():\n    return 5\n`);
  const bins = onPath({ entries: [...ENTRIES, { file: 'app.py', line: 13, name: 'local_only' }] });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'pr', res.reason);
  assert.deepEqual(res.kept.map((k) => k.candidate.key), [KEY_ONE, KEY_TWO]);
  const worktrees = path.join(fs.realpathSync(home), 'worktrees');
  for (const call of calls(bins.uvx, 'uvx')) assert.ok(call.cwd.startsWith(worktrees), call.cwd);
  // The owner's checkout is as it was.
  assert.equal(git(repo, 'branch', '--show-current'), 'feature');
  assert.match(fs.readFileSync(path.join(repo, 'app.py'), 'utf8'), /local_only/);
});

test('the config comes from the base, not from the owner\'s checkout', async () => {
  const repo = tempRepo(files({ check: 'true', setup: null }), { remote: true });
  fs.writeFileSync(path.join(repo, '.claude', 'autoclean.json'), JSON.stringify({ check: 'echo local; false', setup: null }));
  onPath();
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'pr', res.reason);
  const log = fs.readFileSync(logFile(DATE, repo), 'utf8');
  assert.match(log, /The \.claude\/autoclean\.json in .* differs from the one on origin\/main; this run uses the one on origin\/main/);
});

function sweepFolder() {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-projects-')));
  fs.renameSync(tempRepo(files()), path.join(folder, 'b-opted-in'));
  fs.renameSync(tempRepo({ 'app.py': APP }), path.join(folder, 'a-plain'));
  fs.mkdirSync(path.join(folder, 'c-not-a-repo', '.claude'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'c-not-a-repo', '.claude', 'autoclean.json'), '{}');
  fs.writeFileSync(path.join(folder, 'd-file.txt'), 'not a folder\n');
  return folder;
}

test('sweep runs only the opted-in repos', async () => {
  const folder = sweepFolder();
  onPath();
  const { results, notStarted } = await sweep(folder, { date: DATE, repoBudgetUsd: 8, sweepBudgetUsd: 40 });
  assert.deepEqual(results.map((r) => [r.repo, r.status]), [['b-opted-in', 'branch']]);
  assert.equal(notStarted, null);
});

test('sweep with a zero sweep budget starts no repo', async () => {
  const folder = sweepFolder();
  const bins = onPath();
  const { results, notStarted } = await sweep(folder, { date: DATE, repoBudgetUsd: 8, sweepBudgetUsd: 0 });
  assert.deepEqual(results, []);
  assert.deepEqual(notStarted, { why: "the sweep's budget was used up", repos: ['b-opted-in'] });
  assert.deepEqual(calls(bins.uvx, 'uvx'), []);
});

test('sweep goes on to the next repo after one ends in error', async () => {
  const folder = sweepFolder();
  fs.renameSync(tempRepo(files()), path.join(folder, 'a-broken'));
  fs.writeFileSync(path.join(folder, 'a-broken', '.claude', 'autoclean.json'), '{ not json');
  git(path.join(folder, 'a-broken'), 'commit', '-qam', 'break the config');
  onPath();
  const { results } = await sweep(folder, { date: DATE, repoBudgetUsd: 8, sweepBudgetUsd: 40 });
  assert.deepEqual(results.map((r) => [r.repo, r.status]), [['a-broken', 'error'], ['b-opted-in', 'branch']]);
});

test('sweep starts no further repo once what is left of its cap is less than a repo needs', async () => {
  const folder = sweepFolder();
  fs.renameSync(tempRepo(files()), path.join(folder, 'e-second'));
  // The cleaner reports more than its cap, which a real call can do by a little.
  const bins = onPath({ script: { cleaner: [{ ...removeOne, cost: 4 }, removeTwo] } });
  const { results, notStarted } = await sweep(folder, { date: DATE, repoBudgetUsd: 8, sweepBudgetUsd: 4 });
  assert.deepEqual(results.map((r) => r.repo), ['b-opted-in']);
  assert.ok(results[0].spentUsd >= 4);
  assert.deepEqual(notStarted, { why: "the sweep's budget was used up", repos: ['e-second'] });
  // In the worktree to select, before the first removal, and after it.
  assert.equal(calls(bins.uvx, 'uvx').length, 3);
  assert.equal(fs.existsSync(logFile(DATE, path.join(folder, 'e-second'))), false);
});

test('sweep gives each repo what is left of the sweep cap when that is less than the repo cap', async () => {
  const folder = sweepFolder();
  fs.renameSync(tempRepo(files()), path.join(folder, 'e-second'));
  onPath({ script: { cleaner: [removeOne, removeTwo, removeOne, removeTwo] } });
  const { results } = await sweep(folder, { date: DATE, repoBudgetUsd: 8, sweepBudgetUsd: 4.5 });
  assert.deepEqual(results.map((r) => [r.repo, r.status]), [['b-opted-in', 'branch'], ['e-second', 'branch']]);
  assert.ok(Math.abs(results[0].spentUsd - 0.7) < 1e-9, String(results[0].spentUsd));
  // e-second gets the $3.80 left: room for one $0.75 cleaner call above the $3.00 reserve, not two.
  assert.equal(results[1].kept.length, 1);
  const log = fs.readFileSync(logFile(DATE, path.join(folder, 'e-second')), 'utf8');
  assert.match(log, /Stopping: \$0\.20 spent of \$3\.80/);
});

test('sweep writes the summary before and after each repo, so a sweep that stops early still leaves one', async () => {
  const folder = sweepFolder();
  fs.renameSync(tempRepo(files()), path.join(folder, 'e-second'));
  const summary = path.join(home, 'runs', DATE, 'summary.md');
  const seen = [];
  // A uvx that copies the summary as it stands when each repo's finders run.
  const bins = onPath();
  const uvx = path.join(bins.uvx, 'uvx');
  const real = fs.readFileSync(uvx, 'utf8');
  fs.writeFileSync(uvx, real.replace("const fs = require('node:fs');", `const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(path.join(bins.uvx, 'seen'))}, (fs.existsSync(${JSON.stringify(summary)}) ? fs.readFileSync(${JSON.stringify(summary)}, 'utf8') : 'none') + '\\n=====\\n');`));
  await sweep(folder, { date: DATE, repoBudgetUsd: 8, sweepBudgetUsd: 40 });
  seen.push(...fs.readFileSync(path.join(bins.uvx, 'seen'), 'utf8').split('\n=====\n').filter(Boolean));
  assert.match(seen[0], /Still running: b-opted-in/);
  const second = seen.find((s) => s.includes('Still running: e-second'));
  assert.ok(second, seen.join('\n---\n'));
  assert.match(second, /## b-opted-in\n\nKept the removals on a local branch/);
  const final = fs.readFileSync(summary, 'utf8');
  assert.match(final, /## e-second/);
  assert.doesNotMatch(final, /Still running/);
});

test('a repo another live run holds the lock on is skipped, and its lock is left alone', async () => {
  const repo = tempRepo(files());
  const bins = onPath();
  const lock = lockFile(repo);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  // The test runner's parent is alive for as long as this test runs.
  const held = JSON.stringify({ pid: process.ppid, startedAt: Date.now(), worktree: null, delivered: false });
  fs.writeFileSync(lock, held);
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'skipped-running');
  assert.match(res.reason, new RegExp(`process ${process.ppid}`));
  assert.equal(fs.readFileSync(lock, 'utf8'), held);
  assert.deepEqual(calls(bins.uvx, 'uvx'), []);
});

test('the worktree and branch of a run that was killed are removed before the next run, so they never block it', async () => {
  const repo = tempRepo(files());
  onPath();
  // What a killed run leaves: a worktree on an autoclean branch with an unreviewed commit, and a
  // lock that names a process that is gone.
  const left = path.join(home, 'worktrees', `${path.basename(repo)}-2026-12-11`);
  git(repo, 'worktree', 'add', '-q', '-b', 'autoclean/2026-12-11', left, 'main');
  fs.writeFileSync(path.join(left, 'app.py'), 'half done\n');
  git(left, 'commit', '-qam', 'unreviewed');
  const lock = lockFile(repo);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: Date.now(), worktree: { path: left, branch: 'autoclean/2026-12-11' }, delivered: false }));
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'branch', res.reason);
  assert.equal(fs.existsSync(left), false);
  assert.deepEqual(autocleanBranches(repo), [res.branch]);
  assert.equal(fs.existsSync(lock), false);
  const log = fs.readFileSync(logFile(DATE, repo), 'utf8');
  assert.match(log, /Cleaning up the worktree .* and the branch autoclean\/2026-12-11, left by an earlier run that did not finish: removed its worktree, deleted its branch/);
});

test('a delivered branch named in a dead run\'s lock is kept, only its worktree goes', async () => {
  const repo = tempRepo(files());
  onPath();
  const left = path.join(home, 'worktrees', `${path.basename(repo)}-2026-12-11`);
  git(repo, 'worktree', 'add', '-q', '-b', 'autoclean/2026-12-11', left, 'main');
  const lock = lockFile(repo);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: Date.now(), worktree: { path: left, branch: 'autoclean/2026-12-11' }, delivered: true }));
  await runRepo(repo, { date: DATE });
  assert.equal(fs.existsSync(left), false);
  assert.ok(autocleanBranches(repo).includes('autoclean/2026-12-11'));
  const log = fs.readFileSync(logFile(DATE, repo), 'utf8');
  assert.match(log, /: removed its worktree, kept its branch, which that run had delivered/);
});

test('a dead run\'s lock that names a folder outside autoclean\'s worktrees is left alone', async () => {
  const repo = tempRepo(files());
  onPath();
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'not-autoclean-')), 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'autoclean/2026-12-11', outside, 'main');
  const lock = lockFile(repo);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: Date.now(), worktree: { path: outside, branch: 'autoclean/2026-12-11' }, delivered: false }));
  const res = await runRepo(repo, { date: DATE });
  // The branch has no commits of its own, so it counts as merged and the run goes ahead.
  assert.equal(res.status, 'branch', res.reason);
  assert.equal(fs.existsSync(outside), true);
  assert.ok(autocleanBranches(repo).includes('autoclean/2026-12-11'));
  const log = fs.readFileSync(logFile(DATE, repo), 'utf8');
  assert.match(log, /Left alone the worktree .* and the branch autoclean\/2026-12-11, left by an earlier run that did not finish, since the folder is not inside autoclean's worktree folder/);
});

test('a dead run\'s lock that names a branch outside autoclean/ is left alone and logged', async () => {
  const repo = tempRepo(files());
  onPath();
  const left = path.join(home, 'worktrees', `${path.basename(repo)}-2026-12-11`);
  git(repo, 'worktree', 'add', '-q', '-b', 'feature/mine', left, 'main');
  const lock = lockFile(repo);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: Date.now(), worktree: { path: left, branch: 'feature/mine' }, delivered: false }));
  await runRepo(repo, { date: DATE });
  assert.equal(fs.existsSync(left), true);
  assert.match(git(repo, 'branch', '--list', 'feature/mine'), /feature\/mine/);
  const log = fs.readFileSync(logFile(DATE, repo), 'utf8');
  assert.match(log, /Left alone the worktree .* and the branch feature\/mine, .*since the branch is not an autoclean branch/);
});

test('two repos with the same folder name never share a lock', async () => {
  const first = tempRepo(files());
  const second = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'other-parent-')), path.basename(first));
  fs.cpSync(first, second, { recursive: true });
  onPath();
  assert.notEqual(lockFile(first), lockFile(second));
  const lock = lockFile(first);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, startedAt: Date.now(), worktree: null, delivered: false }));
  const res = await runRepo(second, { date: DATE });
  assert.equal(res.status, 'branch', res.reason);
});

test('each kept commit says whether it deleted the item or only took off its export', async () => {
  const repo = tempRepo(files());
  onPath();
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'branch', res.reason);
  assert.deepEqual(res.kept.map((k) => k.change), ['removed', 'removed']);
  assert.deepEqual(git(repo, 'log', '--format=%s', `main..${res.branch}`).split('\n'), ['Remove old_two', 'Remove old_one']);
});
