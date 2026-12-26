import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCommand } from '../skills/autoclean/scripts/lib/check.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-check-'));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('a passing command is ok and its output is kept', async () => {
  const r = await runCommand(dir, 'echo hi');
  assert.equal(r.ok, true);
  assert.equal(r.code, 0);
  assert.equal(r.timedOut, false);
  assert.match(r.output, /hi/);
});

test('a failing command reports its exit code', async () => {
  const r = await runCommand(dir, 'exit 3');
  assert.equal(r.ok, false);
  assert.equal(r.code, 3);
  assert.equal(r.timedOut, false);
});

test('stdout and stderr come together, in order', async () => {
  const r = await runCommand(dir, 'echo one; echo two >&2; echo three');
  assert.deepEqual(r.output.trim().split('\n'), ['one', 'two', 'three']);
});

test('the command runs in the given directory', async () => {
  const r = await runCommand(dir, 'pwd');
  assert.equal(fs.realpathSync(r.output.trim()), fs.realpathSync(dir));
});

test('a hanging command times out and counts as failed', async () => {
  const started = Date.now();
  const r = await runCommand(dir, 'sleep 5', { timeoutMs: 200 });
  assert.equal(r.ok, false);
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - started < 3000);
});

test('a timeout kills the whole process group, not just the shell', async () => {
  const pidFile = path.join(dir, 'child.pid');
  fs.rmSync(pidFile, { force: true });
  const r = await runCommand(dir, `sh -c 'echo $$ > "${pidFile}"; sleep 30' & wait`, { timeoutMs: 500 });
  assert.equal(r.timedOut, true);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 0);
  // The kill is sent before runCommand returns; give the OS a moment to reap.
  const deadline = Date.now() + 2000;
  while (alive(pid) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  assert.equal(alive(pid), false);
});

test('a grandchild that keeps the output open does not hold up a timeout', async () => {
  const started = Date.now();
  const r = await runCommand(dir, '(sleep 30; echo late) & sleep 30', { timeoutMs: 300 });
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - started < 3000);
});

test('output is cut to the last 200 lines', async () => {
  const r = await runCommand(dir, 'seq 1 1000');
  const lines = r.output.trim().split('\n');
  assert.equal(lines.length, 200);
  assert.equal(lines[0], '801');
  assert.equal(lines[199], '1000');
});

test('output from a timed out command is still returned', async () => {
  const r = await runCommand(dir, 'echo started; sleep 5', { timeoutMs: 300 });
  assert.equal(r.timedOut, true);
  assert.match(r.output, /started/);
});

test('a command that cannot be found fails with 127', async () => {
  const r = await runCommand(dir, 'definitely-not-a-command-xyz');
  assert.equal(r.ok, false);
  assert.equal(r.code, 127);
});
