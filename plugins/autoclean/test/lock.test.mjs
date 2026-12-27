import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { takeLock, lockFile, clearStale, putBack } from '../skills/autoclean/scripts/lib/lock.mjs';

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

test('a repo reached through a symlink has the same lock', () => {
  const link = `${repo}-link`;
  fs.symlinkSync(repo, link);
  assert.equal(lockFile(link), lockFile(repo));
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

const writeLock = (record) => {
  fs.mkdirSync(lockDir(), { recursive: true });
  const text = JSON.stringify(record);
  fs.writeFileSync(lockFile(repo), text);
  return text;
};

test('clearing the stale lock that was judged removes it and leaves no scratch file', () => {
  const judged = writeLock({ pid: 2 ** 22 + 12345, startedAt: 1 });
  assert.deepEqual(clearStale(lockFile(repo), judged), { cleared: true });
  assert.deepEqual(fs.readdirSync(lockDir()), []);
});

test('a lock another run put in place after the stale one was judged is put back, and the repo is busy', () => {
  const judged = JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: 1 });
  // Between the judging and the clearing, another run cleared the stale lock and took its own.
  const theirs = writeLock({ pid: process.ppid, startedAt: Date.now() });
  assert.deepEqual(clearStale(lockFile(repo), judged), { busy: process.ppid });
  assert.equal(fs.readFileSync(lockFile(repo), 'utf8'), theirs);
  assert.deepEqual(fs.readdirSync(lockDir()), [path.basename(lockFile(repo))]);
});

test('a damaged lock replaced in between is put back too, since the text is what gets compared', () => {
  const judged = '{"pid": 12';
  const theirs = writeLock({ pid: process.ppid, startedAt: Date.now() });
  assert.deepEqual(clearStale(lockFile(repo), judged), { busy: process.ppid });
  assert.equal(fs.readFileSync(lockFile(repo), 'utf8'), theirs);
});

test('putting a lock back keeps a lock a third run took in the meantime', () => {
  const third = writeLock({ pid: process.ppid, startedAt: Date.now() });
  const aside = `${lockFile(repo)}.aside`;
  fs.writeFileSync(aside, JSON.stringify({ pid: 99, startedAt: 2 }));
  putBack(aside, lockFile(repo));
  assert.equal(fs.readFileSync(lockFile(repo), 'utf8'), third);
  assert.equal(fs.existsSync(aside), false);
});

test('putting a lock back throws any error other than a lock already being there', () => {
  fs.mkdirSync(lockDir(), { recursive: true });
  assert.throws(() => putBack(path.join(lockDir(), 'missing'), lockFile(repo)), { code: 'ENOENT' });
});

test('a lock whose JSON is not an object counts as stale', () => {
  writeLock(null);
  assert.ok(takeLock(repo).lock);
});
