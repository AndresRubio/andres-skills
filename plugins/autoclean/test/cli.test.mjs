import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { calls, fakeBins } from './helpers/fake-bin.mjs';
import { tempRepo } from './helpers/repo.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../skills/autoclean/scripts/autoclean.mjs');

const VULTURE = "app.py:5: unused function 'old_one' (60% confidence)\n";

function cli(args, { cwd = process.cwd(), bins = null } = {}) {
  const env = {
    ...process.env,
    AUTOCLEAN_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-home-')),
    PATH: bins ? `${bins}${path.delimiter}${process.env.PATH}` : process.env.PATH,
  };
  return spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: 'utf8' });
}

test('find prints the selected candidates, one per line, and calls no model', () => {
  const repo = tempRepo({ 'app.py': 'def old_one():\n    pass\n' });
  const bins = fakeBins({ uvx: { stdout: VULTURE, exit: 3 }, claude: { exit: 1 } });
  const res = cli(['find', repo], { bins });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, `vulture:function:app.py:old_one  ${VULTURE}`);
  assert.equal(calls(bins, 'uvx').length, 1);
  assert.deepEqual(calls(bins, 'claude'), []);
});

test('find without a repo argument uses the repo of the current folder', () => {
  const repo = tempRepo({ 'src/app.py': 'def old_one():\n    pass\n' });
  const bins = fakeBins({ uvx: { stdout: "src/app.py:1: unused function 'old_one' (60% confidence)\n", exit: 3 } });
  const res = cli(['find'], { cwd: path.join(repo, 'src'), bins });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /^vulture:function:src\/app\.py:old_one {2}/);
});

test('find reports a finder failure and exits 1', () => {
  const repo = tempRepo({ 'app.py': 'x = 1\n' });
  const bins = fakeBins({ uvx: { stderr: 'no network', exit: 2 } });
  const res = cli(['find', repo], { bins });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /vulture failed/);
});

test('an unknown subcommand exits 2 with the usage text', () => {
  const res = cli(['tidy']);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /Usage:/);
  assert.match(res.stderr, /autoclean\.mjs sweep <folder>/);
});

test('a budget that is not a number exits 2 with the usage text', () => {
  const res = cli(['run', '--budget', 'lots']);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /Usage:/);
});

test('run prints the summary path, then the summary', () => {
  const repo = tempRepo({ 'app.py': 'x = 1\n' });
  const bins = fakeBins({ uvx: { stdout: '' } });
  const res = cli(['run', repo], { bins });
  assert.equal(res.status, 0, res.stderr);
  const [first, ...rest] = res.stdout.split('\n');
  assert.match(first, /runs\/\d{4}-\d{2}-\d{2}\/summary\.md$/);
  assert.equal(rest.join('\n').trimStart(), fs.readFileSync(first, 'utf8'));
  assert.match(res.stdout, /Status: nothing/);
});

test('a repo argument that is not a git repo exits 1 and says so', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'not-a-repo-'));
  const res = cli(['find', dir]);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /is not inside a git repo/);
});
