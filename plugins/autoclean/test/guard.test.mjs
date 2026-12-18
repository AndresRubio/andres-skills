import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { snapshot, compare } from '../skills/autoclean/scripts/lib/guard.mjs';
import { git } from '../skills/autoclean/scripts/lib/git.mjs';
import { tempRepo } from './helpers/repo.mjs';

beforeEach(() => {
  process.env.AUTOCLEAN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-home-'));
});

const write = (dir, file, content) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
};

test('nothing changed gives null, even with a dirty checkout that stays as it was', () => {
  const repo = tempRepo({ 'a.txt': 'a\n' });
  write(repo, 'a.txt', 'dirty\n');
  write(repo, 'notes.txt', 'n\n');
  const before = snapshot(repo);
  assert.equal(compare(repo, before), null);
});

test('a ref that is created, moved or deleted is named', () => {
  const repo = tempRepo({ 'a.txt': 'a\n' });
  git(repo, 'branch', 'gone');
  git(repo, 'branch', 'moved');
  const before = snapshot(repo);
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'two');
  git(repo, 'branch', '-f', 'moved', 'HEAD');
  git(repo, 'branch', '-D', 'gone');
  git(repo, 'tag', 'v1');
  git(repo, 'checkout', '-q', 'moved');
  const said = compare(repo, before);
  assert.match(said, /refs\/heads\/moved moved from [0-9a-f]{7} to [0-9a-f]{7}/);
  assert.match(said, /refs\/heads\/main moved/);
  assert.match(said, /refs\/tags\/v1 was created at [0-9a-f]{7}/);
  assert.match(said, /refs\/heads\/gone was deleted/);
  assert.match(said, /the checkout went from refs\/heads\/main at [0-9a-f]{40} to refs\/heads\/moved at/);
  assert.doesNotMatch(said, /[–—]/);
});

test('a switch to another branch at the same commit, with a clean tree, is still caught', () => {
  const repo = tempRepo({ 'a.txt': 'a\n' });
  git(repo, 'branch', 'other');
  const before = snapshot(repo);
  git(repo, 'switch', '-q', 'other');
  assert.match(compare(repo, before), /^the checkout went from refs\/heads\/main at \S+ to refs\/heads\/other at \S+$/);
});

test('a skipped ref may move freely', () => {
  const repo = tempRepo({ 'a.txt': 'a\n' });
  git(repo, 'branch', 'autoclean/2026-12-18');
  const before = snapshot(repo, { skipRefs: ['refs/heads/autoclean/2026-12-18'] });
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'two');
  git(repo, 'branch', '-f', 'autoclean/2026-12-18', 'HEAD');
  git(repo, 'reset', '-q', '--soft', 'HEAD~1');
  assert.equal(compare(repo, before), null);
});

test('local config that is added or removed is named', () => {
  const repo = tempRepo({ 'a.txt': 'a\n' });
  const before = snapshot(repo);
  git(repo, 'config', 'core.hooksPath', '/no/such/hooks');
  git(repo, 'config', '--unset', 'commit.gpgsign');
  assert.equal(compare(repo, before), 'the local git config gained core.hookspath=/no/such/hooks and the local git config lost commit.gpgsign=false');
});

test('a change to the checkout is named with its status line, and a long list is cut short', () => {
  const repo = tempRepo({ 'a.txt': 'a\n' });
  const before = snapshot(repo);
  write(repo, 'a.txt', 'b\n');
  assert.equal(compare(repo, before), 'the checkout changed (M a.txt)');
  for (let i = 0; i < 12; i++) write(repo, `new/${String(i).padStart(2, '0')}.txt`, 'x\n');
  assert.match(compare(repo, before), /^the checkout changed \(M a\.txt, \?\? new\/00\.txt, .* and 3 more\)$/);
});
