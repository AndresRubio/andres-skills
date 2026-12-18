import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { autocleanHome, loadState, saveState, recordCandidate, isRecorded } from '../skills/autoclean/scripts/lib/state.mjs';

const candidate = { key: 'vulture:function:src/a.py:old', finder: 'vulture', kind: 'function', name: 'old', file: 'src/a.py', line: 3, confidence: 90, evidence: 'x' };

let home;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-home-'));
  process.env.AUTOCLEAN_HOME = home;
});

test('autocleanHome follows AUTOCLEAN_HOME and falls back to ~/.autoclean', () => {
  assert.equal(autocleanHome(), home);
  delete process.env.AUTOCLEAN_HOME;
  assert.equal(autocleanHome(), path.join(os.homedir(), '.autoclean'));
});

test('a recorded candidate is recorded for the same file hash and not for another', () => {
  const state = loadState('repo');
  assert.deepEqual(state, { recorded: {}, seenPrs: [] });
  recordCandidate(state, candidate, { outcome: 'skipped', reason: 'called by name', fileHash: 'h1', date: '2026-12-18' });
  assert.equal(isRecorded(state, candidate, 'h1'), true);
  assert.equal(isRecorded(state, candidate, 'h2'), false);
  assert.equal(isRecorded(state, { ...candidate, key: 'other' }, 'h1'), false);
});

test('state survives saveState and loadState, under state/<repo>.json', () => {
  const state = loadState('repo');
  recordCandidate(state, candidate, { outcome: 'failed-check', reason: 'red', fileHash: 'h1', date: '2026-12-18' });
  state.seenPrs.push(7);
  saveState('repo', state);
  assert.ok(fs.existsSync(path.join(home, 'state', 'repo.json')));
  assert.deepEqual(loadState('repo'), state);
  assert.deepEqual(loadState('repo').recorded[candidate.key], { outcome: 'failed-check', reason: 'red', fileHash: 'h1', date: '2026-12-18' });
  assert.deepEqual(fs.readdirSync(path.join(home, 'state')), ['repo.json']);
});

test('recording again replaces the earlier entry', () => {
  const state = loadState('repo');
  recordCandidate(state, candidate, { outcome: 'skipped', reason: 'a', fileHash: 'h1', date: '2026-12-11' });
  recordCandidate(state, candidate, { outcome: 'rejected', reason: 'b', fileHash: 'h2', date: '2026-12-18' });
  assert.equal(state.recorded[candidate.key].outcome, 'rejected');
  assert.equal(isRecorded(state, candidate, 'h1'), false);
  assert.equal(isRecorded(state, candidate, 'h2'), true);
});

test('an unknown outcome is refused', () => {
  const state = loadState('repo');
  assert.throws(() => recordCandidate(state, candidate, { outcome: 'removed', reason: '', fileHash: 'h1', date: 'd' }), /outcome/);
});

test('every documented outcome is accepted', () => {
  const state = loadState('repo');
  for (const outcome of ['skipped', 'failed-agent', 'failed-check', 'failed-hook', 'failed-static', 'failed-review', 'rejected']) {
    recordCandidate(state, candidate, { outcome, reason: '', fileHash: 'h', date: 'd' });
  }
});

test('a state file with missing fields loads with defaults, and a corrupt one names the file', () => {
  fs.mkdirSync(path.join(home, 'state'));
  fs.writeFileSync(path.join(home, 'state', 'a.json'), '{}');
  assert.deepEqual(loadState('a'), { recorded: {}, seenPrs: [] });
  fs.writeFileSync(path.join(home, 'state', 'b.json'), '{nope');
  assert.throws(() => loadState('b'), /b\.json/);
});

test('a repo name that is a path is refused', () => {
  assert.throws(() => loadState('../x'), /repo name/);
  assert.throws(() => saveState('a/b', { recorded: {}, seenPrs: [] }), /repo name/);
});
