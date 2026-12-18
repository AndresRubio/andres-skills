import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const OUTCOMES = ['skipped', 'failed-agent', 'failed-check', 'failed-hook', 'failed-static', 'failed-review', 'rejected'];

export function autocleanHome() {
  return process.env.AUTOCLEAN_HOME ?? path.join(os.homedir(), '.autoclean');
}

function stateFile(repoName) {
  if (!repoName || repoName !== path.basename(repoName) || repoName === '.' || repoName === '..') {
    throw new Error(`Invalid repo name for the state file: ${JSON.stringify(repoName)}`);
  }
  return path.join(autocleanHome(), 'state', `${repoName}.json`);
}

export function loadState(repoName) {
  const file = stateFile(repoName);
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
export function saveState(repoName, state) {
  const file = stateFile(repoName);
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
