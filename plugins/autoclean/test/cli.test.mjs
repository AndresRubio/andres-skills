import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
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
  assert.match(res.stdout, /Found nothing new to remove\./);
});

test('a repo argument that is not a git repo exits 1 and says so', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'not-a-repo-'));
  const res = cli(['find', dir]);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /is not inside a git repo/);
});

// A repo that is opted in with a check that passes, a uvx that reports one unused function, and a
// claude that writes its pid and then hangs, so the run is stuck in the cleaner call.
function stuckRun() {
  const repo = tempRepo({ 'app.py': 'def old_one():\n    pass\n', '.claude/autoclean.json': JSON.stringify({ check: 'true' }) });
  const bins = fakeBins({ uvx: { stdout: VULTURE.replace('app.py:5', 'app.py:1'), exit: 3 } });
  const pidFile = path.join(bins, 'claude.pid');
  fs.writeFileSync(path.join(bins, 'claude'), `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 60\n`, { mode: 0o755 });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-home-'));
  const env = { ...process.env, AUTOCLEAN_HOME: home, PATH: `${bins}${path.delimiter}${process.env.PATH}` };
  return { repo, pidFile, home, env };
}

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  test(`${signal} during an agent call kills the agent, removes the worktree and branch, and says the run stopped`, async () => {
    const { repo, pidFile, home, env } = stuckRun();
    const child = spawn(process.execPath, [CLI, 'run', repo], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const exited = new Promise((resolve) => child.on('exit', (status) => resolve(status)));
    const deadline = Date.now() + 20_000;
    while (!(fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim())) {
      assert.ok(Date.now() < deadline, `claude never started: ${stderr}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    const claudePid = Number(fs.readFileSync(pidFile, 'utf8'));
    child.kill(signal);
    const status = await exited;
    assert.equal(status, code, stderr);
    assert.equal(isAlive(claudePid), false);
    assert.deepEqual(fs.readdirSync(path.join(home, 'worktrees')), []);
    assert.equal(execFileSync('git', ['branch', '--list', 'autoclean/*'], { cwd: repo, encoding: 'utf8' }), '');
    assert.deepEqual(fs.existsSync(path.join(home, 'locks')) ? fs.readdirSync(path.join(home, 'locks')) : [], []);
    assert.match(stdout, /Stopped by a signal before it finished\. Nothing was pushed\.\nReason: stopped by /);
  });
}

// A closed terminal sends SIGHUP and takes the output with it, so every write fails. A closed pipe
// fails writes the same way (EPIPE where a terminal gives EIO).
test('SIGHUP with the output already closed still stops the run cleanly and writes the summary', async () => {
  const { repo, pidFile, home, env } = stuckRun();
  const child = spawn(process.execPath, [CLI, 'run', repo], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => child.on('exit', (status) => resolve(status)));
  const deadline = Date.now() + 20_000;
  while (!(fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim())) {
    assert.ok(Date.now() < deadline, 'claude never started');
    await new Promise((r) => setTimeout(r, 50));
  }
  const claudePid = Number(fs.readFileSync(pidFile, 'utf8'));
  child.stdout.destroy();
  child.stderr.destroy();
  child.kill('SIGHUP');
  assert.equal(await exited, 129);
  assert.equal(isAlive(claudePid), false);
  assert.deepEqual(fs.readdirSync(path.join(home, 'worktrees')), []);
  assert.equal(execFileSync('git', ['branch', '--list', 'autoclean/*'], { cwd: repo, encoding: 'utf8' }), '');
  assert.deepEqual(fs.readdirSync(path.join(home, 'locks')), []);
  const [day] = fs.readdirSync(path.join(home, 'runs'));
  assert.match(fs.readFileSync(path.join(home, 'runs', day, 'summary.md'), 'utf8'), /Stopped by a signal before it finished/);
});

// A real terminal, through a pseudo-terminal that the helper closes once the agent is running.
// Without python3 the test is skipped, except in CI, where it must run.
const HANGUP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'helpers/hangup.py');
const hasPython = spawnSync('python3', ['--version']).status === 0;

test(
  'closing the terminal stops the run cleanly: exit 129, agent killed, worktree, branch and lock gone, summary written',
  { skip: hasPython || process.env.CI ? false : 'needs python3 for a pseudo-terminal' },
  () => {
    const { repo, pidFile, home, env } = stuckRun();
    const res = spawnSync('python3', [HANGUP, pidFile, '30', process.execPath, CLI, 'run', repo], { env, encoding: 'utf8' });
    const claudePid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : null;
    try {
      assert.ok(claudePid, `claude never started: ${res.stderr}`);
      assert.deepEqual(JSON.parse(res.stdout), { exit: 129 }, res.stderr);
      assert.equal(isAlive(claudePid), false);
      assert.deepEqual(fs.readdirSync(path.join(home, 'worktrees')), []);
      assert.equal(execFileSync('git', ['branch', '--list', 'autoclean/*'], { cwd: repo, encoding: 'utf8' }), '');
      assert.deepEqual(fs.readdirSync(path.join(home, 'locks')), []);
      const [day] = fs.readdirSync(path.join(home, 'runs'));
      assert.match(fs.readFileSync(path.join(home, 'runs', day, 'summary.md'), 'utf8'), /Stopped by a signal before it finished/);
    } finally {
      // Only on a failure is the agent still there. It is killed by its process id.
      if (claudePid && isAlive(claudePid)) process.kill(claudePid, 'SIGKILL');
    }
  },
);
