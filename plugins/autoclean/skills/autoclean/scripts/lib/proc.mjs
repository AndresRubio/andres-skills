import { spawn, spawnSync } from 'node:child_process';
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

// The process groups of the long calls (agents, checks, finders) that are still running. Each
// one leads its own session, so a Ctrl-C in the terminal never reaches it: a stop has to kill it.
const live = new Set();
let stopSignal = null;

// Thrown by a long call that a stop cut short, or that was asked to start after one.
export class Stopped extends Error {
  constructor(signal) {
    super(`stopped by ${signal}`);
    this.name = 'Stopped';
    this.signal = signal;
  }
}

// The signal that stopped the run, or null.
export const stopRequested = () => stopSignal;

// Kills every long call that is running, and makes every later one throw Stopped at once.
export function requestStop(signal) {
  stopSignal ??= signal;
  for (const pid of live) killGroup(pid);
}

// Lets a signal that arrived during synchronous work reach its handler. A signal handler only
// runs when the event loop gets a turn, and a run of git calls never gives it one. libuv reads
// the signal in the loop's poll phase. Code that continues from an I/O callback is already past
// that phase in the current iteration, so one setImmediate can resolve before the next poll. A
// second setImmediate, queued while the first one's turn runs, waits for the next iteration, so a
// poll phase always comes between the two. Measured on Node 22 over 300 trials each, continuing
// from a file read, a child process closing, a timer, a setImmediate and a microtask: one turn
// saw the signal 0, 238, 300, 300 and 300 times; two turns saw it every time.
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
export async function letSignalsIn() {
  await nextTurn();
  await nextTurn();
}

// Starts a program as the leader of its own process group, with its output on the given file
// descriptors, and waits for it, for at most timeoutMs. On a timeout the whole group is killed.
// Resolves { status, timedOut, error }; a program that could not start gives `error`. Rejects only
// with Stopped.
export async function waitGroup(command, args, { cwd, env, input, stdout, stderr, timeoutMs }) {
  if (stopSignal) throw new Stopped(stopSignal);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: [input === undefined ? 'ignore' : 'pipe', stdout, stderr],
    });
    let timedOut = false;
    let settled = false;
    const timer = timeoutMs === undefined ? null : setTimeout(() => {
      timedOut = true;
      if (child.pid) killGroup(child.pid);
    }, timeoutMs);
    if (child.pid) live.add(child.pid);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.pid) live.delete(child.pid);
      if (stopSignal) reject(new Stopped(stopSignal));
      else resolve(result);
    };
    child.on('error', (error) => finish({ status: null, timedOut, error }));
    child.on('close', (status) => finish({ status, timedOut, error: null }));
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

// A scratch folder with stdout and stderr files, removed by the returned close().
function outputFiles() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-proc-'));
  const outFile = path.join(scratch, 'stdout');
  const errFile = path.join(scratch, 'stderr');
  const out = fs.openSync(outFile, 'w');
  const err = fs.openSync(errFile, 'w');
  return {
    out,
    err,
    read: () => ({ stdout: fs.readFileSync(outFile, 'utf8'), stderr: fs.readFileSync(errFile, 'utf8') }),
    close() {
      fs.closeSync(out);
      fs.closeSync(err);
      fs.rmSync(scratch, { recursive: true, force: true });
    },
  };
}

// A long call: waitGroup with stdout and stderr read back as text. Output goes to temp files
// rather than pipes, so a grandchild that keeps them open can't hold up the wait.
export async function runAsync(command, args, { cwd, timeoutMs, input, env } = {}) {
  const files = outputFiles();
  try {
    const res = await waitGroup(command, args, { cwd, env, input, stdout: files.out, stderr: files.err, timeoutMs });
    return { ...res, ...files.read() };
  } finally {
    files.close();
  }
}

// A short call (git, gh): runs a program and waits for it, for at most timeoutMs, without giving
// the event loop a turn. Output goes to temp files as in runAsync. The program leads its own process
// group, and on a timeout the whole group is killed. Never throws for the program's sake: a
// program that could not start gives `error`, and a timeout gives timedOut true.
export function runSync(command, args, { cwd, timeoutMs, input, env } = {}) {
  const files = outputFiles();
  try {
    const res = spawnSync(command, args, {
      cwd,
      env,
      input,
      detached: true,
      stdio: [input === undefined ? 'ignore' : 'pipe', files.out, files.err],
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    });
    const timedOut = res.error?.code === 'ETIMEDOUT';
    if (timedOut && res.pid) killGroup(res.pid);
    return { status: res.status, ...files.read(), timedOut, error: timedOut ? null : (res.error ?? null) };
  } finally {
    files.close();
  }
}
