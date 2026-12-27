import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { autocleanHome, stateFile, loadState, saveState, recordCandidate, isRecorded } from '../skills/autoclean/scripts/lib/state.mjs';

const candidate = { key: 'vulture:function:src/a.py:old', finder: 'vulture', kind: 'function', name: 'old', file: 'src/a.py', line: 3, confidence: 90, evidence: 'x' };

let home;
let repo;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-home-'));
  repo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'state-repo-')), 'app');
  fs.mkdirSync(repo);
  process.env.AUTOCLEAN_HOME = home;
});

test('autocleanHome follows AUTOCLEAN_HOME and falls back to ~/.autoclean', () => {
  assert.equal(autocleanHome(), home);
  delete process.env.AUTOCLEAN_HOME;
  assert.equal(autocleanHome(), path.join(os.homedir(), '.autoclean'));
});

test('a recorded candidate is recorded for the same file hash and not for another', () => {
  const state = loadState(repo);
  assert.deepEqual(state, { recorded: {}, seenPrs: [] });
  recordCandidate(state, candidate, { outcome: 'skipped', reason: 'called by name', fileHash: 'h1', date: '2026-12-18' });
  assert.equal(isRecorded(state, candidate, 'h1'), true);
  assert.equal(isRecorded(state, candidate, 'h2'), false);
  assert.equal(isRecorded(state, { ...candidate, key: 'other' }, 'h1'), false);
});

test('state survives saveState and loadState, under state/<folder>-<hash>.json', () => {
  const state = loadState(repo);
  recordCandidate(state, candidate, { outcome: 'failed-check', reason: 'red', fileHash: 'h1', date: '2026-12-18' });
  state.seenPrs.push(7);
  saveState(repo, state);
  assert.equal(path.dirname(stateFile(repo)), path.join(home, 'state'));
  assert.match(path.basename(stateFile(repo)), /^app-[0-9a-f]{8}\.json$/);
  assert.deepEqual(loadState(repo), state);
  assert.deepEqual(loadState(repo).recorded[candidate.key], { outcome: 'failed-check', reason: 'red', fileHash: 'h1', date: '2026-12-18' });
  assert.deepEqual(fs.readdirSync(path.join(home, 'state')), [path.basename(stateFile(repo))]);
});

test('recording again replaces the earlier entry', () => {
  const state = loadState(repo);
  recordCandidate(state, candidate, { outcome: 'skipped', reason: 'a', fileHash: 'h1', date: '2026-12-11' });
  recordCandidate(state, candidate, { outcome: 'rejected', reason: 'b', fileHash: 'h2', date: '2026-12-18' });
  assert.equal(state.recorded[candidate.key].outcome, 'rejected');
  assert.equal(isRecorded(state, candidate, 'h1'), false);
  assert.equal(isRecorded(state, candidate, 'h2'), true);
});

test('an unknown outcome is refused', () => {
  const state = loadState(repo);
  assert.throws(() => recordCandidate(state, candidate, { outcome: 'removed', reason: '', fileHash: 'h1', date: 'd' }), /outcome/);
});

test('every documented outcome is accepted', () => {
  const state = loadState(repo);
  for (const outcome of ['skipped', 'failed-agent', 'failed-check', 'failed-hook', 'failed-static', 'failed-review', 'rejected']) {
    recordCandidate(state, candidate, { outcome, reason: '', fileHash: 'h', date: 'd' });
  }
});

test('a state file with missing fields loads with defaults, and a corrupt one names the file', () => {
  fs.mkdirSync(path.join(home, 'state'));
  fs.writeFileSync(stateFile(repo), '{}');
  assert.deepEqual(loadState(repo), { recorded: {}, seenPrs: [] });
  fs.writeFileSync(stateFile(repo), '{nope');
  assert.throws(() => loadState(repo), (err) => err.message.includes(stateFile(repo)));
});

test('repos with the same folder name have their own state file, and one repo has one however its path is spelled', () => {
  const other = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'state-repo-')), 'app');
  fs.mkdirSync(other);
  assert.notEqual(stateFile(other), stateFile(repo));
  const link = `${repo}-link`;
  fs.symlinkSync(repo, link);
  assert.equal(stateFile(link), stateFile(repo));
  assert.equal(stateFile(`${repo}${path.sep}`), stateFile(repo));
  assert.equal(stateFile(path.relative(process.cwd(), repo)), stateFile(repo));
});

// macOS and Windows disks usually take /Projects/App and /projects/app for the same folder.
const ignoresCase = fs.existsSync(import.meta.filename.toUpperCase());
test('a repo path typed in another letter case has the same state file', { skip: !ignoresCase && 'this disk tells letter cases apart' }, () => {
  assert.equal(stateFile(path.join(path.dirname(repo), 'APP')), stateFile(repo));
});

test('a repo folder that does not exist still has a state file name', () => {
  assert.match(path.basename(stateFile('/no/such/app')), /^app-[0-9a-f]{8}\.json$/);
});
