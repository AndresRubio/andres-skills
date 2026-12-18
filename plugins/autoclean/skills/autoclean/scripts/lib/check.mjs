import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { waitGroup } from './proc.mjs';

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
// process group, and on a timeout or a stop the whole group is killed. Rejects only with Stopped.
export async function runCommand(dir, command, { timeoutMs = 20 * 60_000 } = {}) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-check-'));
  const logFile = path.join(scratch, 'output.log');
  const fd = fs.openSync(logFile, 'w');
  try {
    const res = await waitGroup('sh', ['-c', command], { cwd: dir, stdout: fd, stderr: fd, timeoutMs });
    let output = tail(logFile);
    if (res.error) output = `${output}\n${res.error.message}`.trim();
    const code = res.status;
    return { ok: !res.timedOut && !res.error && code === 0, code, timedOut: res.timedOut, output };
  } finally {
    fs.closeSync(fd);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
