import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { autocleanHome } from './state.mjs';

// One run per repo at a time. The lock file holds the run's process id and, once it has one, its
// worktree, so the next run can clean up after a run that was killed before it could.

// A lock older than this is stale even if its process id is in use: by then the id belongs to
// another program. No run comes near it, since every call in a run has a time limit.
const STALE_AFTER_MS = 24 * 60 * 60_000;

// Keyed by the repo's full path, so two repos with the same folder name never share a lock.
export function lockFile(repoDir) {
  const dir = path.resolve(repoDir);
  const id = crypto.createHash('sha1').update(dir).digest('hex').slice(0, 8);
  return path.join(autocleanHome(), 'locks', `${path.basename(dir)}-${id}.json`);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// The lock's text, or null when there is none.
function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

// Every write puts a whole file in place at once, so a lock that can't be parsed was damaged
// some other way. It counts as stale.
function parse(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return {};
  }
  return value !== null && typeof value === 'object' ? value : {};
}

const read = (file) => {
  const text = readText(file);
  return text === null ? null : parse(text);
};

const isLive = (held) =>
  Number.isInteger(held.pid) && held.pid !== process.pid && alive(held.pid) && Date.now() - (held.startedAt ?? 0) < STALE_AFTER_MS;

const scratch = (file) => `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;

// Writes record to a scratch file next to file. Returns the scratch path.
function writeScratch(file, record) {
  const tmp = scratch(file);
  fs.writeFileSync(tmp, JSON.stringify(record));
  return tmp;
}

// Puts the lock at aside back at file. If another run has taken the lock since, that run's lock
// stays: the repo is busy either way.
export function putBack(aside, file) {
  try {
    fs.linkSync(aside, file);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  fs.rmSync(aside, { force: true });
}

// Clears the stale lock at file, whose text was judged. It moves the lock aside first and checks
// it is the one judged, since another run may have replaced it in between; if so, it puts that
// one back. Returns { cleared: true }, or { busy: pid } when another run's lock was there.
export function clearStale(file, judged) {
  const aside = scratch(file);
  try {
    fs.renameSync(file, aside);
  } catch (err) {
    // Gone already: another run cleared it. Taking the lock then settles who has it.
    if (err.code === 'ENOENT') return { cleared: true };
    throw err;
  }
  const moved = readText(aside);
  if (moved !== judged) {
    putBack(aside, file);
    return { busy: parse(moved).pid ?? null };
  }
  fs.rmSync(aside, { force: true });
  return { cleared: true };
}

// Takes the lock for the repo at repoDir. Returns { busy: pid } while a live run holds it.
// Otherwise returns { lock, leftover }, where leftover is the worktree a dead run recorded,
// { path, branch, delivered }, or null.
export function takeLock(repoDir) {
  const file = lockFile(repoDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = readText(file);
  let leftover = null;
  if (text !== null) {
    const held = parse(text);
    if (isLive(held)) return { busy: held.pid };
    const cleared = clearStale(file, text);
    if (!cleared.cleared) return cleared;
    if (held.worktree) leftover = { ...held.worktree, delivered: held.delivered === true };
  }
  const record = { pid: process.pid, startedAt: Date.now(), repo: path.resolve(repoDir), worktree: null, delivered: false };
  // A hard link puts the whole file in place at once and fails if a lock is already there.
  const tmp = writeScratch(file, record);
  try {
    fs.linkSync(tmp, file);
  } catch (err) {
    if (err.code === 'EEXIST') return { busy: read(file)?.pid ?? null };
    throw err;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  const write = () => fs.renameSync(writeScratch(file, record), file);
  return {
    leftover,
    lock: {
      setWorktree(worktree) {
        record.worktree = worktree;
        write();
      },
      markDelivered() {
        record.delivered = true;
        write();
      },
      release() {
        fs.rmSync(file, { force: true });
      },
    },
  };
}
