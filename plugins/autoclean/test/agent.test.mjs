import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROLES, REVIEWERS, REVIEW_RESERVE_USD, renderPrompt, callAgent } from '../skills/autoclean/scripts/lib/agent.mjs';
import { fakeClaude } from './helpers/fake-claude.mjs';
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
});

test('a budget error is a failed call whose cost still counts', async () => {
  withFake({ cleaner: [{ error: 'Reached maximum budget', cost: 0.75 }] });
  const r = await callAgent('cleaner', cleanerVars, { cwd });
  assert.equal(r.ok, false);
  assert.equal(r.costUsd, 0.75);
  assert.match(r.error, /budget/i);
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

test('a missing claude binary is a failed call, not a rejection', async () => {
  process.env.PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-'));
  const r = await callAgent('cleaner', cleanerVars, { cwd });
  assert.equal(r.ok, false);
  assert.ok(r.error);
});

test('non-JSON stdout is a failed call', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'junk-'));
  fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\necho not json\n', { mode: 0o755 });
  process.env.PATH = `${dir}${path.delimiter}${realPath}`;
  const r = await callAgent('cleaner', cleanerVars, { cwd });
  assert.equal(r.ok, false);
  assert.match(r.error, /JSON/);
});
