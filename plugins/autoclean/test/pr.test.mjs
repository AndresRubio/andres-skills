import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { calls, fakeGh } from './helpers/fake-bin.mjs';
import { tempRepo } from './helpers/repo.mjs';
import {
  closedUnmergedAutocleanPrs,
  deliver,
  openAutocleanPr,
  parseCandidateKeys,
  ghLimits,
  prBody,
  prTitle,
} from '../skills/autoclean/scripts/lib/pr.mjs';

const realPath = process.env.PATH;
beforeEach(() => {
  process.env.AUTOCLEAN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-home-'));
});
afterEach(() => {
  process.env.PATH = realPath;
});
const useGh = (routes) => {
  const dir = fakeGh(routes);
  process.env.PATH = `${dir}${path.delimiter}${realPath}`;
  return dir;
};
const cand = (kind, name, file = 'a.py') => ({ key: `vulture:${kind}:${file}:${name}`, finder: 'vulture', kind, name, file, line: 1, confidence: 90, evidence: `${file}:1: unused ${kind} '${name}'` });
const many = (kind, n, change = 'removed') =>
  Array.from({ length: n }, (_, i) => ({ sha: `abcdef${i}`, candidate: cand(kind, `${kind}${i}`), change }));

test('prTitle groups by kind, biggest group first, ties by kind order', () => {
  assert.equal(prTitle([...many('import', 1), ...many('function', 3)]), 'Remove 3 unused functions and 1 unused import');
  assert.equal(prTitle([...many('file', 1), ...many('type', 1), ...many('export', 2)]), 'Remove 2 unused exports, 1 unused type and 1 unused file');
  assert.equal(prTitle([...many('property', 2), ...many('unreachable', 1)]), 'Remove 2 unused properties and 1 unreachable code block');
  assert.equal(prTitle(many('class', 2)), 'Remove 2 unused classes');
});

test('prTitle counts exports that only lost the export keyword apart from the ones deleted', () => {
  assert.equal(
    prTitle([...many('export', 3), ...many('export', 6, 'unexported')]),
    'Remove 3 unused exports and stop exporting 6 names',
  );
  assert.equal(prTitle(many('export', 1, 'unexported')), 'Stop exporting 1 name');
});

test('prBody lists removals and reasons in plain words and round-trips the keys', () => {
  const kept = [{ sha: 'abcdef1234567', candidate: cand('function', 'old_helper'), change: 'removed' }];
  const recorded = [{ candidate: cand('import', 'os', 'b.py'), outcome: 'failed-check', reason: 'tests broke' }];
  const body = prBody({ kept, recorded, spentUsd: 1.234 });
  assert.match(body, /Removed:\n- `old_helper` in `a\.py` line 1, commit abcdef1\. vulture reported it as an unused function at 90% confidence\./);
  assert.match(body, /Not in this pull request:\n- `os` in `b\.py`\. The repo's check failed: tests broke/);
  assert.doesNotMatch(body, /failed-check/);
  assert.doesNotMatch(body, /No longer exported/);
  assert.match(body, /revert its commit on this branch before merging/);
  assert.match(body, /\.claude\/autoclean\.json/);
  assert.match(body, /about \$1\.23 at list price/);
  assert.doesNotMatch(body, /[–—]/);
  assert.deepEqual(parseCandidateKeys(body), [kept[0].candidate.key]);
  assert.deepEqual(parseCandidateKeys('no comment here'), []);
});

test('prBody puts exports that only lost the export keyword under their own heading', () => {
  const kept = [
    { sha: 'aaaaaaa1', candidate: { ...cand('export', 'GONE', 'a.ts'), finder: 'knip' }, change: 'removed' },
    { sha: 'bbbbbbb2', candidate: { ...cand('export', 'LOCAL', 'a.ts'), finder: 'knip' }, change: 'unexported' },
  ];
  const body = prBody({ kept, recorded: [], spentUsd: 0 });
  assert.match(body, /Removed:\n- `GONE` in `a\.ts` line 1, commit aaaaaaa\. knip reported it as an unused export\.\n\n/);
  assert.match(body, /No longer exported \(the code stays in its file, and only the `export` keyword went\):\n- `LOCAL` in `a\.ts` line 1, commit bbbbbbb\./);
  assert.deepEqual(parseCandidateKeys(body), kept.map((k) => k.candidate.key));
});

test('prBody says the check ran again only when the branch was rebuilt', () => {
  const kept = [{ sha: 'abcdef1234567', candidate: cand('function', 'old_helper'), change: 'removed' }];
  assert.doesNotMatch(prBody({ kept, recorded: [], spentUsd: 0 }), /checked again|passed again/);
  assert.match(prBody({ kept, recorded: [], rebuilt: true, spentUsd: 0 }), /left out, and the check passed again on this branch without them/);
});

test('parseCandidateKeys survives odd characters in keys', () => {
  const c = cand('function', 'a-->b<c');
  const body = prBody({ kept: [{ sha: 'abcdef1', candidate: c }], recorded: [], spentUsd: 0 });
  assert.deepEqual(parseCandidateKeys(body), [c.key]);
});

const prJson = (n, head, mergedAt = null) => ({ number: n, url: `https://x/pull/${n}`, headRefName: head, body: `body ${n}`, mergedAt });

test('openAutocleanPr ignores other branches and finds an autoclean one', () => {
  const list = 'pr list --state open --json number,url,headRefName,body,mergedAt --limit 100';
  useGh({ [list]: [prJson(1, 'feature/x')] });
  assert.equal(openAutocleanPr(process.cwd()), null);
  useGh({ [list]: [prJson(1, 'feature/x'), prJson(2, 'autoclean/2026-12-11')] });
  assert.deepEqual(openAutocleanPr(process.cwd()), { number: 2, url: 'https://x/pull/2' });
});

test('closedUnmergedAutocleanPrs leaves out merged ones', () => {
  useGh({
    'pr list --state closed': [
      prJson(3, 'autoclean/2026-12-01'),
      prJson(4, 'autoclean/2026-12-02', '2026-12-03T00:00:00Z'),
      prJson(5, 'other'),
    ],
  });
  assert.deepEqual(closedUnmergedAutocleanPrs(process.cwd()), [{ number: 3, body: 'body 3' }]);
});

test('a gh failure throws with the command and stderr', () => {
  useGh({ 'pr list': { __ghError: 'auth required', __ghExit: 4 } });
  assert.throws(() => openAutocleanPr(process.cwd()), /gh pr list[\s\S]*auth required/);
});

test('deliver with a remote pushes the branch and runs gh pr create', () => {
  const repo = tempRepo({ 'a.txt': 'a\n' }, { remote: true });
  const wt = path.join(process.env.AUTOCLEAN_HOME, 'wt');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'autoclean/2026-12-18', wt, 'main'], { cwd: repo });
  const dir = useGh({ 'pr create': 'raw:https://x/pull/9\n' });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt, encoding: 'utf8' }).trim();
  const res = deliver({ repoDir: repo, wtPath: wt, remote: true, baseBranch: 'main', branch: 'autoclean/2026-12-18', sha, title: 'Remove 1 unused import', body: 'hello body' });
  assert.deepEqual(res, { kind: 'pr', url: 'https://x/pull/9' });
  const [args] = calls(dir, 'gh');
  assert.deepEqual(args.slice(0, 7), ['pr', 'create', '--base', 'main', '--head', 'autoclean/2026-12-18', '--title']);
  assert.equal(args[7], 'Remove 1 unused import');
  assert.equal(args[8], '--body-file');
  assert.equal(fs.existsSync(args[9]), false);
  const remote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: repo, encoding: 'utf8' }).trim();
  assert.match(execFileSync('git', ['branch', '--list', 'autoclean/2026-12-18'], { cwd: remote, encoding: 'utf8' }), /autoclean\/2026-12-18/);
});

test('deliver passes the body through the body file', () => {
  const repo = tempRepo({ 'a.txt': 'a\n' }, { remote: true });
  const wt = path.join(process.env.AUTOCLEAN_HOME, 'wt');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'autoclean/b', wt, 'main'], { cwd: repo });
  const dir = useGh({});
  // A gh that copies the body file somewhere we can read after deliver deletes it.
  fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/sh\nwhile [ "$1" != "--body-file" ]; do shift; done\ncp "$2" "${dir}/body.copy"\necho https://x/pull/1\n`, { mode: 0o755 });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt, encoding: 'utf8' }).trim();
  deliver({ repoDir: repo, wtPath: wt, remote: true, baseBranch: 'main', branch: 'autoclean/b', sha, title: 't', body: 'hello body' });
  assert.equal(fs.readFileSync(path.join(dir, 'body.copy'), 'utf8'), 'hello body');
});

test('deliver without a remote makes no gh call', () => {
  const dir = useGh({});
  const res = deliver({ repoDir: process.cwd(), wtPath: process.cwd(), remote: false, baseBranch: 'main', branch: 'autoclean/x', title: 't', body: 'b' });
  assert.deepEqual(res, { kind: 'branch', branch: 'autoclean/x' });
  assert.deepEqual(calls(dir, 'gh'), []);
});

test('deliver pushes the sha it is given, not whatever the branch has moved on to', () => {
  const repo = tempRepo({ 'a.txt': 'a\n' }, { remote: true });
  const wt = path.join(process.env.AUTOCLEAN_HOME, 'wt');
  const g = (...args) => execFileSync('git', args, { cwd: wt, encoding: 'utf8' }).trim();
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'autoclean/2026-12-18', wt, 'main'], { cwd: repo });
  fs.writeFileSync(path.join(wt, 'a.txt'), 'checked\n');
  g('commit', '-qam', 'checked');
  const checked = g('rev-parse', 'HEAD');
  g('commit', '-q', '--allow-empty', '-m', 'unreviewed');
  useGh({ 'pr create': 'raw:https://x/pull/9\n' });
  deliver({ repoDir: repo, wtPath: wt, remote: true, baseBranch: 'main', branch: 'autoclean/2026-12-18', sha: checked, title: 't', body: 'b' });
  const remote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: repo, encoding: 'utf8' }).trim();
  assert.equal(execFileSync('git', ['rev-parse', 'autoclean/2026-12-18'], { cwd: remote, encoding: 'utf8' }).trim(), checked);
});

test('deliver refuses to push without a full sha', () => {
  const repo = tempRepo({ 'a.txt': 'a\n' }, { remote: true });
  const dir = useGh({});
  assert.throws(
    () => deliver({ repoDir: repo, wtPath: repo, remote: true, baseBranch: 'main', branch: 'autoclean/x', title: 't', body: 'b' }),
    /full sha/,
  );
  assert.deepEqual(calls(dir, 'gh'), []);
});

test('a gh call past the time limit is killed and throws saying it timed out', () => {
  const dir = useGh({});
  fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
  const saved = ghLimits.timeoutMs;
  ghLimits.timeoutMs = 500;
  const started = Date.now();
  try {
    assert.throws(() => openAutocleanPr(process.cwd()), /gh pr list .* timed out after 500 ms/);
  } finally {
    ghLimits.timeoutMs = saved;
  }
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
});
