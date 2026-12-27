import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROLES, REVIEWERS, REVIEW_RESERVE_USD, DENIED, renderPrompt, callAgent, agentEnv } from '../skills/autoclean/scripts/lib/agent.mjs';
import { git } from '../skills/autoclean/scripts/lib/git.mjs';
import { tempRepo } from './helpers/repo.mjs';
import { fakeClaude } from './helpers/fake-claude.mjs';
import { hungScript, untilStarted, goneSoon } from './helpers/hung.mjs';
import { calls } from './helpers/fake-bin.mjs';

const realPath = process.env.PATH;
let cwd;
beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-agent-'));
});
afterEach(() => {
  process.env.PATH = realPath;
});
const withFake = (script) => {
  const dir = fakeClaude(script);
  process.env.PATH = `${dir}${path.delimiter}${realPath}`;
  return dir;
};
const cleanerVars = { candidate: '{}', evidence: 'x' };

test('renderPrompt starts with the role line and fills placeholders', () => {
  const text = renderPrompt('cleaner', cleanerVars);
  assert.ok(text.startsWith('autoclean role: cleaner'));
  assert.match(text, /x/);
  assert.doesNotMatch(text, /\{\{/);
});

test('renderPrompt throws on a placeholder without a value', () => {
  assert.throws(() => renderPrompt('cleaner', { candidate: '{}' }), /evidence/);
});

test('every role has a prompt that starts with its role line', () => {
  const vars = { candidate: '{}', evidence: 'e', checkOutput: 'o', candidates: '[]', diffs: 'd' };
  for (const role of Object.keys(ROLES)) {
    assert.ok(renderPrompt(role, vars).startsWith(`autoclean role: ${role}`), role);
  }
});

test('prompts use no em or en dashes', () => {
  const vars = { candidate: '{}', evidence: 'e', checkOutput: 'o', candidates: '[]', diffs: 'd' };
  for (const role of Object.keys(ROLES)) {
    assert.doesNotMatch(renderPrompt(role, vars), /[–—]/, role);
  }
});

test('role table and reserve', () => {
  assert.equal(ROLES.cleaner.model, 'sonnet');
  assert.equal(ROLES['behaviour-unchanged'].model, 'opus');
  assert.equal(ROLES['behaviour-unchanged'].budgetUsd, 1.5);
  assert.deepEqual(REVIEWERS, ['only-deletes', 'behaviour-unchanged', 'stays-on-list', 'no-leftovers']);
  assert.equal(REVIEW_RESERVE_USD, 0.5 + 1.5 + 0.5 + 0.5);
});

test('callAgent returns the structured output and cost, with the required flags', async () => {
  const output = { action: 'skipped', reason: 'used by getattr' };
  const dir = withFake({ cleaner: [{ output, cost: 0.12 }] });
  const r = await callAgent('cleaner', cleanerVars, { cwd });
  assert.deepEqual(r, { ok: true, output, costUsd: 0.12 });
  const [call] = calls(dir, 'claude');
  assert.equal(call.role, 'cleaner');
  assert.equal(fs.realpathSync(call.cwd), fs.realpathSync(cwd));
  const has = (...seq) => call.argv.some((_, i) => seq.every((s, j) => call.argv[i + j] === s));
  assert.ok(has('--setting-sources', 'project'));
  assert.ok(call.argv.includes('--strict-mcp-config'));
  assert.ok(has('--max-budget-usd', '0.75'));
  assert.ok(has('--model', 'sonnet'));
  assert.ok(has('--output-format', 'json'));
  assert.ok(call.argv.includes('--no-session-persistence'));
  assert.ok(call.argv.includes('Bash(git commit:*)'));
  assert.ok(call.argv.includes('WebSearch'));
  const denied = call.argv.slice(call.argv.indexOf('--disallowedTools') + 1);
  assert.deepEqual(denied, DENIED);
});

test('the deny list keeps agents off every git command that writes refs, config, the index or remotes', () => {
  const git = [
    'commit', 'push', 'reset', 'checkout', 'switch', 'stash', 'rebase', 'add', 'branch', 'tag', 'update-ref', 'symbolic-ref',
    'config', 'worktree', 'remote', 'fetch', 'pull', 'merge', 'cherry-pick', 'revert', 'restore', 'clean', 'am', 'apply', 'gc',
    'prune', 'filter-branch', 'replace', 'notes',
  ];
  for (const cmd of git) assert.ok(DENIED.includes(`Bash(git ${cmd}:*)`), cmd);
  for (const other of ['Bash(gh:*)', 'WebFetch', 'WebSearch']) assert.ok(DENIED.includes(other), other);
  const globalOptions = ['Bash(git -C:*)', 'Bash(git -c:*)', 'Bash(git --git-dir:*)', 'Bash(git --git-dir=*)', 'Bash(git --work-tree:*)', 'Bash(git --work-tree=*)'];
  for (const rule of globalOptions) assert.ok(DENIED.includes(rule), rule);
  assert.equal(DENIED.length, git.length + globalOptions.length + 3);
});

test('a call that times out kills claude and everything it started, and counts at the role\'s cap', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hang-'));
  const pidFile = path.join(dir, 'grandchild.pid');
  fs.writeFileSync(path.join(dir, 'claude'), hungScript(pidFile), { mode: 0o755 });
  process.env.PATH = `${dir}${path.delimiter}${realPath}`;
  let r;
  const { limitMs, elapsedMs, pid } = await untilStarted(pidFile, async (limit) => {
    r = await callAgent('cleaner', cleanerVars, { cwd, timeoutMs: limit });
  });
  assert.ok(elapsedMs < limitMs + 7000, `took ${elapsedMs} ms`);
  assert.equal(r.ok, false);
  assert.match(r.error, new RegExp(`timed out after ${limitMs} ms`));
  assert.equal(r.brokeOff, true);
  assert.equal(r.costUsd, ROLES.cleaner.budgetUsd);
  assert.equal(await goneSoon(pid), true, 'the grandchild is still running');
});

test('a call that ran and reported no cost counts at the role\'s cap', async () => {
  withFake({ cleaner: [{ crash: true }, { output: { action: 'removed', reason: 'r' }, noCost: true }] });
  const crashed = await callAgent('cleaner', cleanerVars, { cwd });
  assert.equal(crashed.ok, false);
  assert.equal(crashed.brokeOff, true);
  assert.match(crashed.error, /exit 137/);
  assert.equal(crashed.costUsd, ROLES.cleaner.budgetUsd);
  const answered = await callAgent('cleaner', cleanerVars, { cwd });
  assert.equal(answered.ok, true);
  assert.equal(answered.costUsd, ROLES.cleaner.budgetUsd);
});

test('a budget error is a failed call whose cost still counts', async () => {
  withFake({ cleaner: [{ error: 'Reached maximum budget', cost: 0.75 }] });
  const r = await callAgent('cleaner', cleanerVars, { cwd });
  assert.equal(r.ok, false);
  assert.equal(r.costUsd, 0.75);
  assert.match(r.error, /budget/i);
});

test('only an API error counts as a call that broke off, not a failure the task itself leads to', async () => {
  withFake({
    cleaner: [
      { apiError: 'API Error: Overloaded' },
      { apiError: 'Prompt is too long', terminalReason: 'prompt_too_long' },
      { error: 'Reached maximum budget' },
      { cost: 0.1 },
    ],
  });
  const results = [];
  for (let i = 0; i < 4; i++) results.push(await callAgent('cleaner', cleanerVars, { cwd }));
  assert.deepEqual(results.map((r) => [r.ok, r.brokeOff]), [[false, true], [false, false], [false, false], [false, false]]);
  // claude gives an API error the subtype success, which has no place in the reason.
  assert.equal(results[0].error, 'API Error: Overloaded');
});

test('consecutive calls take consecutive responses, and running out fails', async () => {
  withFake({
    fixer: [
      { output: { changed: true, summary: 'a' }, cost: 0.1 },
      { output: { changed: false, summary: 'b' }, cost: 0.2 },
    ],
  });
  const vars = { candidate: '{}', checkOutput: 'o' };
  assert.equal((await callAgent('fixer', vars, { cwd })).output.summary, 'a');
  assert.equal((await callAgent('fixer', vars, { cwd })).output.summary, 'b');
  assert.equal((await callAgent('fixer', vars, { cwd })).ok, false);
});

test('the fake applies edits and run in the cwd', async () => {
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'one two');
  fs.writeFileSync(path.join(cwd, 'gone.txt'), 'x');
  withFake({
    cleaner: [{
      edits: [{ file: 'a.txt', from: 'one', to: '1' }, { file: 'gone.txt', delete: true }, { file: 'new.txt', to: 'n' }],
      run: 'echo hi > ran.txt',
      output: { action: 'removed', reason: 'r' },
    }],
  });
  await callAgent('cleaner', cleanerVars, { cwd });
  assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), '1 two');
  assert.ok(!fs.existsSync(path.join(cwd, 'gone.txt')));
  assert.equal(fs.readFileSync(path.join(cwd, 'new.txt'), 'utf8'), 'n');
  assert.ok(fs.existsSync(path.join(cwd, 'ran.txt')));
});

test('a missing claude binary, or a git that will not start, is a failed call, not a rejection', async () => {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const onlyGit = fs.mkdtempSync(path.join(os.tmpdir(), 'only-git-'));
  fs.symlinkSync(realGit, path.join(onlyGit, 'git'));
  process.env.PATH = onlyGit;
  let r = await callAgent('cleaner', cleanerVars, { cwd });
  assert.equal(r.ok, false);
  assert.match(r.error, /^could not run claude: /);
  assert.equal(r.brokeOff, true);
  assert.equal(r.costUsd, 0, 'claude never ran');
  process.env.PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-'));
  r = await callAgent('cleaner', cleanerVars, { cwd });
  assert.equal(r.ok, false);
  assert.match(r.error, /^could not read the repo's remotes to keep the agent off them: /);
});

test('non-JSON stdout is a failed call', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'junk-'));
  fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\necho not json\n', { mode: 0o755 });
  process.env.PATH = `${dir}${path.delimiter}${realPath}`;
  const r = await callAgent('cleaner', cleanerVars, { cwd });
  assert.equal(r.ok, false);
  assert.match(r.error, /JSON/);
  assert.equal(r.costUsd, ROLES.cleaner.budgetUsd);
});

test('a push to the owner\'s remote fails however an agent runs it, while pushes elsewhere still work', async () => {
  const repo = tempRepo({ 'a.txt': 'a\n' }, { remote: true });
  const origin = git(repo, 'remote', 'get-url', 'origin');
  // The owner's own rewrite, shorter than the whole URL, sends pushes for origin to another repo.
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'elsewhere-'));
  const cut = origin.length - 4;
  git(elsewhere, 'init', '-q', '--bare', origin.slice(cut));
  git(repo, 'config', `url.${elsewhere}/.pushInsteadOf`, origin.slice(0, cut));
  git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/control');
  const redirected = path.join(elsewhere, origin.slice(cut));
  const heads = (dir) => git(dir, 'for-each-ref', '--format=%(refname)', 'refs/heads');
  assert.equal(heads(redirected), 'refs/heads/control');
  // A test suite's own scratch remote.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-remote-'));
  git(scratch, 'init', '-q', '--bare');
  const run = [
    'sh -c "git push -q origin HEAD:refs/heads/by-name" 2> push.err; echo $? > push.status',
    `git push -q --no-verify ${origin} HEAD:refs/heads/by-url 2>> push.err; echo $? >> push.status`,
    `git push -q ${scratch} HEAD:refs/heads/scratch; echo $? > scratch.status`,
  ].join('; ');
  withFake({ cleaner: [{ run, output: { action: 'removed', reason: 'r' } }] });
  await callAgent('cleaner', cleanerVars, { cwd: repo });
  const statuses = fs.readFileSync(path.join(repo, 'push.status'), 'utf8').trim().split('\n');
  assert.equal(statuses.length, 2);
  for (const status of statuses) assert.notEqual(status, '0');
  assert.match(fs.readFileSync(path.join(repo, 'push.err'), 'utf8'), /autoclean-agents-may-not-push/);
  assert.equal(heads(origin), 'refs/heads/main');
  assert.equal(heads(redirected), 'refs/heads/control');
  assert.equal(fs.readFileSync(path.join(repo, 'scratch.status'), 'utf8').trim(), '0');
  assert.equal(heads(scratch), 'refs/heads/scratch');
});

test('the agent environment rewrites each remote URL for fetch and push, after config the environment already holds', () => {
  const repo = tempRepo({ 'a.txt': 'a\n' }, { remote: true });
  const origin = git(repo, 'remote', 'get-url', 'origin');
  git(repo, 'remote', 'set-url', '--add', '--push', 'origin', 'git@example.invalid:x/y.git');
  const env = agentEnv(repo, { PATH: '/bin', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: '1' });
  const entries = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]);
  const to = 'url./autoclean-agents-may-not-push/';
  assert.deepEqual(entries, [
    ['a.b', '1'],
    [`${to}.insteadOf`, origin],
    [`${to}.pushInsteadOf`, origin],
    [`${to}.insteadOf`, 'git@example.invalid:x/y.git'],
    [`${to}.pushInsteadOf`, 'git@example.invalid:x/y.git'],
  ]);
  assert.equal(env.PATH, '/bin');
});

test('the agent environment adds nothing for a folder with no remotes', () => {
  const saved = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM };
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  try {
    assert.deepEqual(agentEnv(tempRepo({ 'a.txt': 'a\n' }), { PATH: '/bin' }), { PATH: '/bin' });
    assert.deepEqual(agentEnv(fs.mkdtempSync(path.join(os.tmpdir(), 'no-repo-')), { PATH: '/bin' }), { PATH: '/bin' });
  } finally {
    for (const [name, value] of [['GIT_CONFIG_GLOBAL', saved.global], ['GIT_CONFIG_NOSYSTEM', saved.nosystem]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
