import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runRepo } from '../skills/autoclean/scripts/lib/run.mjs';
import { sweep } from '../skills/autoclean/scripts/lib/sweep.mjs';
import { loadState } from '../skills/autoclean/scripts/lib/state.mjs';
import { git } from '../skills/autoclean/scripts/lib/git.mjs';
import { REVIEWERS } from '../skills/autoclean/scripts/lib/agent.mjs';
import { fakeClaude } from './helpers/fake-claude.mjs';
import { calls, fakeGh } from './helpers/fake-bin.mjs';
import { tempRepo } from './helpers/repo.mjs';

const realPath = process.env.PATH;
let home;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-home-'));
  process.env.AUTOCLEAN_HOME = home;
});
afterEach(() => {
  process.env.PATH = realPath;
});

const DATE = '2026-12-18';
// The two candidates sit in different files, so dropping either commit leaves the other one to
// cherry-pick cleanly.
const APP = 'def used():\n    return 1\n\n\ndef old_one():\n    return 2\n\n\nprint(used())\n';
const OTHER = 'def old_two():\n    return 3\n\n\nVALUE = 4\n';
const files = (config = { check: 'true', setup: null }) => ({ 'app.py': APP, 'other.py': OTHER, '.claude/autoclean.json': JSON.stringify(config) });
const ENTRIES = [
  { file: 'app.py', line: 5, name: 'old_one' },
  { file: 'other.py', line: 1, name: 'old_two' },
];
const KEY_ONE = 'vulture:function:app.py:old_one';
const KEY_TWO = 'vulture:function:other.py:old_two';
const REMOVED = { action: 'removed', reason: 'unused' };
const removeOne = { output: REMOVED, edits: [{ file: 'app.py', from: 'def old_one():\n    return 2\n\n\n', to: '' }], cost: 0.2 };
const removeTwo = { output: REMOVED, edits: [{ file: 'other.py', from: 'def old_two():\n    return 3\n\n\n', to: '' }], cost: 0.3 };

// A fake `uvx` that logs its argv and cwd and prints a vulture line for each entry whose `def <name>` is still in its file,
// so the static check after a removal sees it gone. With `exit`, it fails instead.
function fakeUvx(entries, { exit = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-uvx-'));
  const body = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
fs.appendFileSync(${JSON.stringify(path.join(dir, 'uvx.calls'))}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + '\\n');
const exit = ${JSON.stringify(exit)};
if (exit !== null) { process.stderr.write('vulture crashed\\n'); process.exit(exit); }
let out = '';
for (const e of ${JSON.stringify(entries)}) {
  const file = path.join(process.cwd(), e.file);
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('def ' + e.name + '(')) {
    out += e.file + ':' + e.line + ": unused function '" + e.name + "' (60% confidence)\\n";
  }
}
process.stdout.write(out);
process.exit(out ? 3 : 0);
`;
  fs.writeFileSync(path.join(dir, 'uvx'), body, { mode: 0o755 });
  return dir;
}

// A fake `claude` in front of fakeClaude: reviewer calls answer with a verdict for every commit
// named in the prompt (failing those whose key is in failKeys, leaving out those in omitKeys for
// omitRole, and failing the whole call for errorRole). The only-deletes reviewer first runs
// reviewerRun with `sh -c` when it is set. Every other role goes to fakeClaude. Every call is
// logged to <dir>/claude.calls.
function fakeAgents(script, { failKeys = [], errorRole = null, omitKeys = [], omitRole = null, reviewerRun = null } = {}) {
  const inner = fakeClaude(script);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-agents-'));
  const body = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const stdin = fs.readFileSync(0, 'utf8');
const role = (/^autoclean role: (\\S+)/.exec(stdin) || [])[1] || 'unknown';
fs.appendFileSync(${JSON.stringify(path.join(dir, 'claude.calls'))}, JSON.stringify({ role, cwd: process.cwd() }) + '\\n');
if (${JSON.stringify(REVIEWERS)}.includes(role)) {
  const print = (o) => process.stdout.write(JSON.stringify({ type: 'result', result: '', total_cost_usd: 0.05, ...o }) + '\\n');
  if (role === ${JSON.stringify(errorRole)}) { print({ subtype: 'error_max_budget_usd', is_error: true, errors: ['over budget'] }); process.exit(1); }
  if (role === 'only-deletes' && ${JSON.stringify(reviewerRun)}) spawnSync('sh', ['-c', ${JSON.stringify(reviewerRun)}], { stdio: 'ignore' });
  const fail = ${JSON.stringify(failKeys)};
  const omit = role === ${JSON.stringify(omitRole)} ? ${JSON.stringify(omitKeys)} : [];
  const verdicts = [];
  for (const m of stdin.matchAll(/"commit":"([0-9a-f]{40})","key":"([^"]+)"/g)) {
    if (omit.includes(m[2])) continue;
    const bad = fail.includes(m[2]);
    verdicts.push({ commit: m[1], pass: !bad, reason: bad ? 'removed too much' : 'fine' });
  }
  print({ subtype: 'success', is_error: false, structured_output: { verdicts } });
  process.exit(0);
}
const res = spawnSync(${JSON.stringify(path.join(inner, 'claude'))}, process.argv.slice(2), { input: stdin, stdio: ['pipe', 'inherit', 'inherit'] });
process.exit(res.status ?? 1);
`;
  fs.writeFileSync(path.join(dir, 'claude'), body, { mode: 0o755 });
  return dir;
}

const NO_PRS = { 'pr list --state closed': [], 'pr list --state open': [], 'pr create': 'raw:https://github.com/x/y/pull/7\n' };

function onPath({ entries = ENTRIES, uvxExit = null, script = { cleaner: [removeOne, removeTwo] }, review = {}, gh = NO_PRS } = {}) {
  const bins = { uvx: fakeUvx(entries, { exit: uvxExit }), claude: fakeAgents(script, review), gh: fakeGh(gh) };
  process.env.PATH = [bins.uvx, bins.claude, bins.gh, realPath].join(path.delimiter);
  return bins;
}

const worktreesLeft = () => {
  const dir = path.join(home, 'worktrees');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};
const autocleanBranches = (dir) => git(dir, 'branch', '--list', 'autoclean/*', '--format=%(refname:short)').split('\n').filter(Boolean);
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
  assert.deepEqual(loadState(path.basename(repo)).recorded, {});
  const remoteBranches = git(repo, 'ls-remote', '--heads', 'origin', 'autoclean/*');
  assert.match(remoteBranches, /refs\/heads\/autoclean\/2026-12-18/);
  const log = fs.readFileSync(path.join(home, 'runs', DATE, `${path.basename(repo)}.log`), 'utf8');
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
  const state = loadState(path.basename(repo));
  assert.deepEqual(Object.keys(state.recorded), [KEY_ONE]);
  assert.equal(state.recorded[KEY_ONE].outcome, 'rejected');
  assert.equal(state.recorded[KEY_ONE].fileHash, git(repo, 'rev-parse', 'origin/main:app.py'));
  assert.deepEqual(state.seenPrs, [3]);
  assert.deepEqual(first.recorded.map((r) => [r.candidate.key, r.candidate.file, r.candidate.name, r.outcome]), [[KEY_ONE, 'app.py', 'old_one', 'rejected']]);

  const second = await runRepo(repo, { date: DATE });
  assert.equal(second.status, 'nothing');
  assert.deepEqual(second.recorded, []);
  assert.deepEqual(loadState(path.basename(repo)).seenPrs, [3]);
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
  const state = loadState(path.basename(repo));
  assert.deepEqual(state.recorded[KEY_ONE], { outcome: 'skipped', reason: 'used by getattr', fileHash: git(repo, 'rev-parse', 'origin/main:app.py'), date: DATE });
  assert.deepEqual(res.recorded.map((r) => r.outcome), ['skipped']);
});

test('a commit failing review is recorded failed-review with the reviewer, and the rest goes ahead', async () => {
  const repo = tempRepo(files(), { remote: true });
  onPath({ review: { failKeys: [KEY_ONE] } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'pr', res.reason);
  assert.deepEqual(res.kept.map((k) => k.candidate.key), [KEY_TWO]);
  const entry = loadState(path.basename(repo)).recorded[KEY_ONE];
  assert.equal(entry.outcome, 'failed-review');
  for (const reviewer of REVIEWERS) assert.ok(entry.reason.includes(`${reviewer}: removed too much`), entry.reason);
  assert.equal(loadState(path.basename(repo)).recorded[KEY_TWO], undefined);
});

test('every commit failing review abandons the run with no removal survived and deletes the branch', async () => {
  const repo = tempRepo(files(), { remote: true });
  const bins = onPath({ review: { failKeys: [KEY_ONE, KEY_TWO] } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'abandoned');
  assert.equal(res.reason, 'no removal survived');
  assert.deepEqual(res.kept, []);
  const state = loadState(path.basename(repo));
  assert.deepEqual(Object.values(state.recorded).map((e) => e.outcome), ['failed-review', 'failed-review']);
  assert.equal(calls(bins.gh, 'gh').some((a) => a[1] === 'create'), false);
  assert.deepEqual(autocleanBranches(repo), []);
  assert.deepEqual(worktreesLeft(), []);
});

test('a reviewer call that fails abandons the run and records nothing for the commits that passed', async () => {
  const repo = tempRepo(files(), { remote: true });
  onPath({ review: { errorRole: 'behaviour-unchanged' } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'abandoned');
  assert.match(res.reason, /^a reviewer call failed: behaviour-unchanged: .*over budget/);
  assert.deepEqual(loadState(path.basename(repo)).recorded, {});
  assert.deepEqual(autocleanBranches(repo), []);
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
  assert.equal(res.reason, 'a reviewer changed the branch');
  assert.equal(git(repo, 'ls-remote', '--heads', 'origin', 'autoclean/*'), '');
  assert.equal(calls(bins.gh, 'gh').some((a) => a[1] === 'create'), false);
  assert.deepEqual(autocleanBranches(repo), []);
  assert.deepEqual(loadState(path.basename(repo)).recorded, {});
});

test('a reviewer that leaves a new file in the worktree abandons the run', async () => {
  const repo = tempRepo(files());
  onPath({ review: { reviewerRun: 'echo note > review-notes.txt' } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'abandoned');
  assert.equal(res.reason, 'a reviewer changed the branch');
  assert.deepEqual(autocleanBranches(repo), []);
});

test('new ignored files from the reviewers are deleted and the run goes on', async () => {
  const repo = tempRepo({ ...files(), '.gitignore': '__pycache__/\n' });
  onPath({ review: { reviewerRun: 'mkdir -p __pycache__ && touch __pycache__/app.pyc' } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'branch', res.reason);
  const log = fs.readFileSync(path.join(home, 'runs', DATE, `${path.basename(repo)}.log`), 'utf8');
  assert.match(log, /reviewers: reverted __pycache__\//);
});

test('a reviewer that changes the owner\'s repo ends the run in error, saying what changed', async () => {
  const repo = tempRepo(files());
  git(repo, 'branch', 'other');
  onPath({ review: { reviewerRun: `git -C ${JSON.stringify(repo)} branch -D other` } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'error');
  assert.match(res.reason, /^the reviewer calls changed the repo at .*: refs\/heads\/other was deleted$/);
  assert.deepEqual(worktreesLeft(), []);
  assert.deepEqual(autocleanBranches(repo), []);
});

test('a commit a reviewer gives no verdict for is left out of the pull request but not recorded', async () => {
  const repo = tempRepo(files(), { remote: true });
  const bins = onPath({ review: { omitKeys: [KEY_ONE], omitRole: 'no-leftovers' } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'pr', res.reason);
  assert.deepEqual(res.kept.map((k) => k.candidate.key), [KEY_TWO]);
  assert.deepEqual(loadState(path.basename(repo)).recorded, {});
  assert.deepEqual(res.recorded.map((r) => [r.candidate.key, r.outcome, r.reason]), [[KEY_ONE, 'dropped', 'no verdict from no-leftovers']]);
  const log = fs.readFileSync(path.join(home, 'runs', DATE, `${path.basename(repo)}.log`), 'utf8');
  assert.match(log, /Remove old_one: dropped \(no verdict from no-leftovers\)/);
  const create = calls(bins.gh, 'gh').find((a) => a[0] === 'pr' && a[1] === 'create');
  assert.ok(create);
});

test('a commit failed by one reviewer and left out by another is recorded failed-review', async () => {
  const repo = tempRepo(files(), { remote: true });
  onPath({ review: { failKeys: [KEY_ONE], omitKeys: [KEY_ONE], omitRole: 'no-leftovers' } });
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'pr', res.reason);
  const entry = loadState(path.basename(repo)).recorded[KEY_ONE];
  assert.equal(entry.outcome, 'failed-review');
  assert.match(entry.reason, /no-leftovers: no verdict/);
  assert.match(entry.reason, /only-deletes: removed too much/);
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
  const log = fs.readFileSync(path.join(home, 'runs', DATE, `${path.basename(repo)}.log`), 'utf8');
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
  const results = await sweep(folder, { date: DATE, repoBudgetUsd: 8, sweepBudgetUsd: 40 });
  assert.deepEqual(results.map((r) => [r.repo, r.status]), [['b-opted-in', 'branch']]);
});

test('sweep with a zero sweep budget starts no repo', async () => {
  const folder = sweepFolder();
  const bins = onPath();
  const results = await sweep(folder, { date: DATE, repoBudgetUsd: 8, sweepBudgetUsd: 0 });
  assert.deepEqual(results, []);
  assert.deepEqual(calls(bins.uvx, 'uvx'), []);
});

test('sweep goes on to the next repo after one ends in error', async () => {
  const folder = sweepFolder();
  fs.renameSync(tempRepo(files()), path.join(folder, 'a-broken'));
  fs.writeFileSync(path.join(folder, 'a-broken', '.claude', 'autoclean.json'), '{ not json');
  git(path.join(folder, 'a-broken'), 'commit', '-qam', 'break the config');
  onPath();
  const results = await sweep(folder, { date: DATE, repoBudgetUsd: 8, sweepBudgetUsd: 40 });
  assert.deepEqual(results.map((r) => [r.repo, r.status]), [['a-broken', 'error'], ['b-opted-in', 'branch']]);
});

test('sweep starts no further repo once the total spent reaches the sweep cap', async () => {
  const folder = sweepFolder();
  fs.renameSync(tempRepo(files()), path.join(folder, 'e-second'));
  // The cleaner reports more than its cap, which a real call can do by a little.
  const bins = onPath({ script: { cleaner: [{ ...removeOne, cost: 4 }, removeTwo] } });
  const results = await sweep(folder, { date: DATE, repoBudgetUsd: 8, sweepBudgetUsd: 3.5 });
  assert.deepEqual(results.map((r) => r.repo), ['b-opted-in']);
  assert.ok(results[0].spentUsd >= 3.5);
  // In the worktree to select, before the first removal, and after it.
  assert.equal(calls(bins.uvx, 'uvx').length, 3);
  assert.equal(fs.existsSync(path.join(home, 'runs', DATE, 'e-second.log')), false);
});

test('sweep gives each repo what is left of the sweep cap when that is less than the repo cap', async () => {
  const folder = sweepFolder();
  fs.renameSync(tempRepo(files()), path.join(folder, 'e-second'));
  onPath({ script: { cleaner: [removeOne, removeTwo, removeOne, removeTwo] } });
  const results = await sweep(folder, { date: DATE, repoBudgetUsd: 8, sweepBudgetUsd: 3.7 });
  assert.deepEqual(results.map((r) => [r.repo, r.status]), [['b-opted-in', 'branch'], ['e-second', 'abandoned']]);
  assert.ok(Math.abs(results[0].spentUsd - 0.7) < 1e-9, String(results[0].spentUsd));
  assert.equal(results[1].reason, 'the budget ran out before any removal');
  assert.equal(results[1].spentUsd, 0);
  const log = fs.readFileSync(path.join(home, 'runs', DATE, 'e-second.log'), 'utf8');
  assert.match(log, /Stopping: \$0\.00 spent of \$3\.00/);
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
  assert.match(second, /## b-opted-in[\s\S]*Status: branch/);
  const final = fs.readFileSync(summary, 'utf8');
  assert.match(final, /## e-second/);
  assert.doesNotMatch(final, /Still running/);
});
