import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Kills a process group led by pid. A group that is already gone is fine.
export function killGroup(pid) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The group is already gone.
  }
}

export const minutes = (ms) => {
  const n = ms / 60_000;
  return n >= 1 && Number.isInteger(n) ? `${n} minute${n === 1 ? '' : 's'}` : `${ms} ms`;
};

// Runs a program and waits for it, for at most timeoutMs. Output goes to temp files rather than
// pipes, so a grandchild that keeps them open can't hold up the wait. The program leads its own
// process group, and on a timeout the whole group is killed. Never throws for the program's sake:
// a program that could not start gives `error`, and a timeout gives timedOut true.
export function runSync(command, args, { cwd, timeoutMs, input, env } = {}) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-proc-'));
  const outFile = path.join(scratch, 'stdout');
  const errFile = path.join(scratch, 'stderr');
  const out = fs.openSync(outFile, 'w');
  const err = fs.openSync(errFile, 'w');
  try {
    const res = spawnSync(command, args, {
      cwd,
      env,
      input,
      detached: true,
      stdio: [input === undefined ? 'ignore' : 'pipe', out, err],
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    });
    const timedOut = res.error?.code === 'ETIMEDOUT';
    if (timedOut && res.pid) killGroup(res.pid);
    return {
      status: res.status,
      stdout: fs.readFileSync(outFile, 'utf8'),
      stderr: fs.readFileSync(errFile, 'utf8'),
      timedOut,
      error: timedOut ? null : (res.error ?? null),
    };
  } finally {
    fs.closeSync(out);
    fs.closeSync(err);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
