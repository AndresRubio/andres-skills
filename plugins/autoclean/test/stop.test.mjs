import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAsync, requestStop, stopRequested, Stopped } from '../skills/autoclean/scripts/lib/proc.mjs';
import { runCommand } from '../skills/autoclean/scripts/lib/check.mjs';

// A stop is for the whole process, so this file runs its tests in order: the ones before the
// stop, the stop, then the ones after it.

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitFor(predicate, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('runAsync gives the output and exit code of a program', async () => {
  const res = await runAsync('sh', ['-c', 'echo out; echo err >&2; exit 4'], { timeoutMs: 10_000 });
  assert.deepEqual([res.status, res.stdout, res.stderr, res.timedOut, res.error], [4, 'out\n', 'err\n', false, null]);
});

test('a program that cannot start gives an error, not a throw', async () => {
  const res = await runAsync('definitely-not-a-program-xyz', [], { timeoutMs: 10_000 });
  assert.equal(res.error.code, 'ENOENT');
});

test('a stop kills the running calls with their whole process groups and makes them reject with Stopped', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-stop-'));
  const pidFile = path.join(dir, 'grandchild.pid');
  const agent = runAsync('sh', ['-c', `sh -c 'echo $$ > "${pidFile}"; sleep 30' & wait`], { timeoutMs: 60_000 });
  const check = runCommand(dir, 'sleep 30', { timeoutMs: 60_000 });
  await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '');
  const grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
  const started = Date.now();
  requestStop('SIGINT');
  // Both rejections are watched from the start, so neither goes unhandled while the other waits.
  await Promise.all([
    assert.rejects(agent, (err) => err instanceof Stopped && err.signal === 'SIGINT'),
    assert.rejects(check, Stopped),
  ]);
  assert.ok(Date.now() - started < 5000);
  await waitFor(() => !alive(grandchild), 5000);
  assert.equal(stopRequested(), 'SIGINT');
});

test('after a stop, a new call rejects at once without starting anything', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-stop-'));
  const marker = path.join(dir, 'ran');
  await assert.rejects(runAsync('sh', ['-c', `touch "${marker}"`], { timeoutMs: 10_000 }), Stopped);
  assert.equal(fs.existsSync(marker), false);
  requestStop('SIGTERM');
  assert.equal(stopRequested(), 'SIGINT');
});
