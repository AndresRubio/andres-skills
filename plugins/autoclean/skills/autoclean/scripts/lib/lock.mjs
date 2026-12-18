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

function read(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    // Every write is a whole file put in place at once, so a lock that can't be parsed was
    // damaged some other way. It counts as stale.
    return err.code === 'ENOENT' ? null : {};
  }
}

const isLive = (held) =>
  Number.isInteger(held.pid) && held.pid !== process.pid && alive(held.pid) && Date.now() - (held.startedAt ?? 0) < STALE_AFTER_MS;

const sameLock = (a, b) => a?.pid === b?.pid && a?.startedAt === b?.startedAt;

const scratch = (file) => `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;

// Writes record to a scratch file next to file. Returns the scratch path.
function writeScratch(file, record) {
  const tmp = scratch(file);
  fs.writeFileSync(tmp, JSON.stringify(record));
  return tmp;
}

// Takes the lock for the repo at repoDir. Returns { busy: pid } while a live run holds it.
// Otherwise returns { lock, leftover }, where leftover is the worktree a dead run recorded,
// { path, branch, delivered }, or null.
export function takeLock(repoDir) {
  const file = lockFile(repoDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const held = read(file);
  let leftover = null;
  if (held) {
    if (isLive(held)) return { busy: held.pid };
    // Move the stale lock aside, then check it is the one judged stale: another run may have
    // replaced it with its own in between. If so, put that one back and leave the repo to it.
    const aside = scratch(file);
    try {
      fs.renameSync(file, aside);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const moved = fs.existsSync(aside) ? read(aside) : null;
    if (moved && !sameLock(moved, held) && Object.keys(held).length > 0) {
      try {
        fs.linkSync(aside, file);
      } catch {}
      fs.rmSync(aside, { force: true });
      return { busy: moved.pid ?? null };
    }
    fs.rmSync(aside, { force: true });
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
