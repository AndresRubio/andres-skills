import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, test } from 'node:test';
import { logLine, writeSummary } from '../skills/autoclean/scripts/lib/report.mjs';

beforeEach(() => {
  process.env.AUTOCLEAN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-home-'));
});

const c = (name) => ({ key: `k:${name}`, name, file: 'a.py' });

test('logLine appends lines to the repo log for the day', () => {
  logLine('2026-12-18', 'app', 'one');
  logLine('2026-12-18', 'app', 'two');
  const file = path.join(process.env.AUTOCLEAN_HOME, 'runs', '2026-12-18', 'app.log');
  assert.equal(fs.readFileSync(file, 'utf8'), 'one\ntwo\n');
});

test('writeSummary lists each repo, the error reason and the total', () => {
  const file = writeSummary('2026-12-18', [
    { repo: 'alpha', status: 'pr', url: 'https://x/pull/1', kept: [{ sha: 'abcdef123', candidate: c('old_fn') }], recorded: [{ candidate: c('os'), outcome: 'failed-check', reason: 'tests broke' }], spentUsd: 1.5 },
    { repo: 'beta', status: 'error', reason: 'uvx vulture failed', kept: [], recorded: [], spentUsd: 0.25 },
  ]);
  assert.equal(file, path.join(process.env.AUTOCLEAN_HOME, 'runs', '2026-12-18', 'summary.md'));
  const text = fs.readFileSync(file, 'utf8');
  for (const s of ['alpha', 'https://x/pull/1', 'old_fn', 'abcdef1', 'tests broke', 'beta', 'error', 'uvx vulture failed', '$1.75', 'list price', 'subscription']) {
    assert.ok(text.includes(s), `missing ${s}`);
  }
  assert.doesNotMatch(text, /[–—]/);
});

test('writeSummary explains skipped-open-branch with the branch and reason', () => {
  const file = writeSummary('2026-12-18', [
    { repo: 'local', status: 'skipped-open-branch', branch: 'autoclean/2026-12-11', reason: 'the branch autoclean/2026-12-11 is not merged into main yet', kept: [], recorded: [], spentUsd: 0 },
  ]);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /Status: skipped-open-branch\nAn autoclean branch from an earlier run is not merged yet/);
  assert.match(text, /Branch: autoclean\/2026-12-11/);
  assert.match(text, /Reason: the branch autoclean\/2026-12-11 is not merged into main yet/);
  assert.doesNotMatch(text, /[–—]/);
});

test('writeSummary names the repo still running, when asked to', () => {
  const text = fs.readFileSync(writeSummary('2026-12-18', [], { running: 'beta' }), 'utf8');
  assert.match(text, /Still running: beta\./);
  assert.doesNotMatch(fs.readFileSync(writeSummary('2026-12-18', []), 'utf8'), /Still running/);
});
