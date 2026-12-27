import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const OUTCOMES = ['skipped', 'failed-agent', 'failed-check', 'failed-hook', 'failed-static', 'failed-review', 'rejected'];

export function autocleanHome() {
  return process.env.AUTOCLEAN_HOME ?? path.join(os.homedir(), '.autoclean');
}

// The repo's path with links followed and each folder spelled as it is on disk, so one repo has
// one path however it was typed. A path that can't be followed stays as it was given: the run
// needs a name for its log, and git then says what is wrong with the folder.
function truePath(repoDir) {
  const dir = path.resolve(repoDir);
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return dir;
  }
}

// What the repo's state, lock and log files are named after: its folder's name for people, and a
// hash of its full path, so two repos with the same folder name never share a file.
export function repoId(repoDir) {
  const dir = truePath(repoDir);
  return `${path.basename(dir)}-${crypto.createHash('sha1').update(dir).digest('hex').slice(0, 8)}`;
}

export const stateFile = (repoDir) => path.join(autocleanHome(), 'state', `${repoId(repoDir)}.json`);

export function loadState(repoDir) {
  const file = stateFile(repoDir);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { recorded: {}, seenPrs: [] };
    throw new Error(`Cannot read ${file}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Cannot parse ${file}: ${err.message}`);
  }
  return { recorded: parsed?.recorded ?? {}, seenPrs: parsed?.seenPrs ?? [] };
}

// Writes to a temp file and renames it, so an interrupted run never leaves half a state file.
export function saveState(repoDir, state) {
  const file = stateFile(repoDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

export function recordCandidate(state, candidate, { outcome, reason, fileHash, date }) {
  if (!OUTCOMES.includes(outcome)) throw new Error(`Unknown outcome ${JSON.stringify(outcome)}, expected one of ${OUTCOMES.join(', ')}`);
  state.recorded[candidate.key] = { outcome, reason, fileHash, date };
}

export function isRecorded(state, candidate, fileHash) {
  const entry = state.recorded[candidate.key];
  return entry !== undefined && entry.fileHash === fileHash;
}
