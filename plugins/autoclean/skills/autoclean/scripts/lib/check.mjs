import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const KEEP_LINES = 200;
const READ_LIMIT_BYTES = 1024 * 1024;

function tail(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, READ_LIMIT_BYTES);
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, size - length);
    const lines = buf.toString('utf8').split('\n');
    if (lines.at(-1) === '') lines.pop();
    return lines.slice(-KEEP_LINES).join('\n');
  } finally {
    fs.closeSync(fd);
  }
}

// Runs `sh -c command` in dir and waits for it. Output goes to a temp file rather than a pipe,
// so a grandchild that keeps the output open can't hold up a timeout. The shell leads its own
// process group, and on a timeout the whole group is killed.
export function runCommand(dir, command, { timeoutMs = 20 * 60_000 } = {}) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-check-'));
  const logFile = path.join(scratch, 'output.log');
  const fd = fs.openSync(logFile, 'w');
  try {
    const res = spawnSync('sh', ['-c', command], {
      cwd: dir,
      detached: true,
      stdio: ['ignore', fd, fd],
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    });
    const timedOut = res.error?.code === 'ETIMEDOUT';
    if (timedOut && res.pid) {
      try {
        process.kill(-res.pid, 'SIGKILL');
      } catch {
        // The group is already gone.
      }
    }
    let output = tail(logFile);
    if (res.error && !timedOut) output = `${output}\n${res.error.message}`.trim();
    const code = res.status;
    return { ok: !timedOut && code === 0, code, timedOut, output };
  } finally {
    fs.closeSync(fd);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
