import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, isTestPath, DEFAULT_TEST_PATHS, DEFAULT_DECORATORS } from '../skills/autoclean/scripts/lib/config.mjs';

function repo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-config-'));
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

test('scripts/check.sh is the check when no config file exists', () => {
  const c = loadConfig(repo({ 'scripts/check.sh': '#!/bin/sh\n' }));
  assert.equal(c.check, 'scripts/check.sh');
  assert.equal(c.optedIn, false);
  assert.equal(c.maxRemovals, 10);
  assert.deepEqual(c.testPaths, DEFAULT_TEST_PATHS);
  assert.deepEqual(c.decorators, DEFAULT_DECORATORS);
});

test('package.json check script gives npm run check', () => {
  const c = loadConfig(repo({ 'package.json': JSON.stringify({ scripts: { check: 'x', test: 'y' } }) }));
  assert.equal(c.check, 'npm run check');
});

test('package.json with only test gives npm test', () => {
  const c = loadConfig(repo({ 'package.json': JSON.stringify({ scripts: { test: 'y' } }) }));
  assert.equal(c.check, 'npm test');
});

test('neither gives uv run pytest', () => {
  assert.equal(loadConfig(repo({})).check, 'uv run pytest');
});

test('setup detection', () => {
  assert.equal(loadConfig(repo({ 'package-lock.json': '{}' })).setup, 'npm ci');
  assert.equal(loadConfig(repo({ 'uv.lock': '' })).setup, 'uv sync');
  assert.equal(loadConfig(repo({})).setup, null);
});

test('repo file opts in, replaces fields and adds decorators', () => {
  const c = loadConfig(repo({ '.claude/autoclean.json': JSON.stringify({ maxRemovals: 3, decorators: ['@tool'] }) }));
  assert.equal(c.optedIn, true);
  assert.equal(c.maxRemovals, 3);
  assert.equal(c.decorators.at(-1), '@tool');
  for (const d of DEFAULT_DECORATORS) assert.ok(c.decorators.includes(d));
});

test('isTestPath', () => {
  assert.equal(isTestPath('src/a/test_x.py', DEFAULT_TEST_PATHS), true);
  assert.equal(isTestPath('src/a/x.py', DEFAULT_TEST_PATHS), false);
  assert.equal(isTestPath('src/list.test.ts', DEFAULT_TEST_PATHS), true);
});
