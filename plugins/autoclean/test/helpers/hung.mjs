// For the tests of time limits: a program that hangs after starting a grandchild, and a way to
// run it until it has really started.
import fs from 'node:fs';

// A shell script that starts a grandchild, writes the grandchild's process id to pidFile, and
// then hangs. The grandchild is in the script's process group, so killing the group kills both.
export const hungScript = (pidFile) => `#!/bin/sh\nsleep 30 &\necho $! > ${JSON.stringify(pidFile)}\nsleep 30\n`;

// The time limits a test tries in turn.
export const LIMITS_MS = [3000, 6000, 12000];

// Runs attempt(limitMs) with each limit in turn, until the hung program got as far as writing
// pidFile. On a busy machine the limit can run out before the program reaches its first line;
// it is killed then too, but with no grandchild started there is nothing for the test to check,
// so the next, longer limit is tried. Returns the limit that worked, how long that attempt
// took, and the grandchild's process id. Throws when no limit was long enough.
export async function untilStarted(pidFile, attempt, { limits = LIMITS_MS } = {}) {
  for (const limitMs of limits) {
    fs.rmSync(pidFile, { force: true });
    const started = Date.now();
    await attempt(limitMs);
    const elapsedMs = Date.now() - started;
    const text = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8').trim() : '';
    if (text) return { limitMs, elapsedMs, pid: Number(text) };
  }
  throw new Error(`the hung program never wrote ${pidFile}, even with a limit of ${limits.at(-1)} ms`);
}

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Whether pid is gone within a second. A killed process can take a moment to be reaped.
export async function goneSoon(pid) {
  for (let i = 0; i < 50; i++) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return !isAlive(pid);
}
