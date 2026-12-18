import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { takeLock, lockFile } from '../skills/autoclean/scripts/lib/lock.mjs';

let repo;
beforeEach(() => {
  process.env.AUTOCLEAN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-home-'));
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-repo-'));
});

const lockDir = () => path.dirname(lockFile(repo));

test('a lock records the repo and its worktree, leaves no scratch files, and is gone once released', () => {
  const taken = takeLock(repo);
  assert.equal(taken.leftover, null);
  taken.lock.setWorktree({ path: '/w', branch: 'autoclean/x' });
  taken.lock.markDelivered();
  const held = JSON.parse(fs.readFileSync(lockFile(repo), 'utf8'));
  assert.equal(held.pid, process.pid);
  assert.equal(held.repo, path.resolve(repo));
  assert.deepEqual(held.worktree, { path: '/w', branch: 'autoclean/x' });
  assert.equal(held.delivered, true);
  assert.deepEqual(fs.readdirSync(lockDir()), [path.basename(lockFile(repo))]);
  taken.lock.release();
  assert.deepEqual(fs.readdirSync(lockDir()), []);
});

test('a lock that can\'t be parsed counts as stale and is taken over', () => {
  fs.mkdirSync(lockDir(), { recursive: true });
  fs.writeFileSync(lockFile(repo), '{"pid": 12');
  const taken = takeLock(repo);
  assert.ok(taken.lock);
  assert.equal(taken.leftover, null);
  assert.deepEqual(fs.readdirSync(lockDir()), [path.basename(lockFile(repo))]);
});

test('a dead run\'s lock hands over its worktree and whether it was delivered', () => {
  fs.mkdirSync(lockDir(), { recursive: true });
  const worktree = { path: '/w', branch: 'autoclean/x' };
  fs.writeFileSync(lockFile(repo), JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: Date.now(), worktree, delivered: true }));
  const taken = takeLock(repo);
  assert.deepEqual(taken.leftover, { ...worktree, delivered: true });
  assert.equal(JSON.parse(fs.readFileSync(lockFile(repo), 'utf8')).pid, process.pid);
});

test('a live lock more than a day old is stale', () => {
  fs.mkdirSync(lockDir(), { recursive: true });
  fs.writeFileSync(lockFile(repo), JSON.stringify({ pid: process.ppid, startedAt: Date.now() - 25 * 60 * 60_000, worktree: null }));
  assert.ok(takeLock(repo).lock);
});
