import { test } from 'node:test';
import assert from 'node:assert/strict';
import { candidateKey, selectCandidates } from '../skills/autoclean/scripts/lib/candidates.mjs';
import { DEFAULT_TEST_PATHS } from '../skills/autoclean/scripts/lib/config.mjs';

const baseConfig = { testPaths: DEFAULT_TEST_PATHS, ignore: [], maxRemovals: 10 };

function cand(over) {
  const c = { finder: 'vulture', kind: 'function', name: 'foo', file: 'src/a.py', line: 1, confidence: 60, evidence: '', ...over };
  c.key = candidateKey(c);
  return c;
}

function run(all, { config = {}, tracked, isRecorded = () => false } = {}) {
  const files = tracked ?? new Set(all.map((c) => c.file));
  return selectCandidates(all, { config: { ...baseConfig, ...config }, tracked: files, isRecorded });
}

test('candidateKey format', () => {
  assert.equal(candidateKey({ finder: 'knip', kind: 'export', file: 'a.ts', name: 'x' }), 'knip:export:a.ts:x');
});

test('drops test paths', () => {
  assert.deepEqual(run([cand({ file: 'tests/t.py' })]), []);
});

test('drops ignore matches by file:name and by glob', () => {
  const all = [cand({ name: 'foo' }), cand({ file: 'src/gen/g.py', name: 'bar' }), cand({ name: 'keep', file: 'src/b.py' })];
  const out = run(all, { config: { ignore: ['src/a.py:foo', 'src/gen/**'] } });
  assert.deepEqual(out.map((c) => c.name), ['keep']);
});

test('drops untracked files', () => {
  assert.deepEqual(run([cand()], { tracked: new Set() }), []);
});

test('drops recorded candidates', () => {
  assert.deepEqual(run([cand()], { isRecorded: () => true }), []);
});

test('orders by confidence and caps at maxRemovals', () => {
  const all = [cand({ name: 'a', confidence: 60 }), cand({ name: 'b', confidence: 90 }), cand({ name: 'c', confidence: 100 })];
  const out = run(all, { config: { maxRemovals: 2 } });
  assert.deepEqual(out.map((c) => c.key), [all[2].key, all[1].key]);
});

test('at equal confidence an import precedes a function', () => {
  const all = [cand({ kind: 'function', name: 'f' }), cand({ kind: 'import', name: 'i' })];
  assert.deepEqual(run(all).map((c) => c.kind), ['import', 'function']);
});

test('never selects files under docs, whatever the config says', () => {
  const all = [cand({ file: 'docs/superpowers/x.py' }), cand({ file: 'src/b.py' })];
  const out = run(all, { config: { testPaths: [], ignore: [] } });
  assert.deepEqual(out.map((c) => c.file), ['src/b.py']);
});

test('keeps only the first candidate per key', () => {
  const all = [cand({ name: 'read_only', line: 5 }), cand({ name: 'read_only', line: 9 }), cand({ name: 'other' })];
  const out = run(all);
  assert.deepEqual(out.map((c) => [c.name, c.line]), [['other', 1], ['read_only', 5]]);
});
