import fs from 'node:fs';
import path from 'node:path';
import { autocleanHome } from './state.mjs';

/**
 * @typedef {object} RepoResult
 * @property {string} repo
 * @property {'pr'|'branch'|'nothing'|'skipped-open-pr'|'skipped-open-branch'|'base-failing'|'abandoned'|'error'} status
 * @property {string} [url]
 * @property {string} [branch]
 * @property {Array<{ sha: string, candidate: object }>} kept
 * @property {Array<{ candidate: object, outcome: string, reason: string }>} recorded
 * @property {number} spentUsd
 * @property {string} [reason]
 */

function runDir(date) {
  return path.join(autocleanHome(), 'runs', date);
}

export function logLine(date, repo, line) {
  const dir = runDir(date);
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, `${repo}.log`), `${line}\n`);
}

// What a status means, for the ones the word alone doesn't explain.
const STATUS_NOTES = {
  'skipped-open-pr': 'An autoclean pull request is still open here, so this run made nothing new.',
  'skipped-open-branch': 'An autoclean branch from an earlier run is not merged yet, so this run made nothing new. Merge it or delete it to let the next run go ahead.',
};

function section(r) {
  const lines = [`## ${r.repo}`, '', `Status: ${r.status}`];
  if (STATUS_NOTES[r.status]) lines.push(STATUS_NOTES[r.status]);
  if (r.url) lines.push(`Pull request: ${r.url}`);
  if (r.branch) lines.push(`Branch: ${r.branch}`);
  if (r.reason) lines.push(`Reason: ${r.reason}`);
  const kept = r.kept ?? [];
  const recorded = r.recorded ?? [];
  if (kept.length > 0) {
    lines.push('', 'Removals kept:');
    for (const { sha, candidate } of kept) lines.push(`- \`${candidate.name}\` in \`${candidate.file}\` (${sha.slice(0, 7)})`);
  }
  if (recorded.length > 0) {
    lines.push('', 'Candidates left alone (a dropped one is tried again next run):');
    for (const { candidate, outcome, reason } of recorded) {
      lines.push(`- \`${candidate.name}\` in \`${candidate.file}\`, ${outcome}: ${reason}`);
    }
  }
  lines.push('', `Cost: about $${r.spentUsd.toFixed(2)} at list price`);
  return lines.join('\n');
}

// Writes runs/<date>/summary.md. With `running`, it also says which repo is still running.
export function writeSummary(date, results, { running = null } = {}) {
  const total = results.reduce((sum, r) => sum + r.spentUsd, 0);
  const text = [
    `# autoclean run ${date}`,
    ...results.map(section),
    ...(running ? [`Still running: ${running}. If this line stays, the sweep stopped while working on it; its log is in this folder.`] : []),
    `Total cost: about $${total.toFixed(2)} at list price (Claude Code runs on a subscription, so this is an estimate of usage).`,
  ].join('\n\n') + '\n';
  const dir = runDir(date);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'summary.md');
  fs.writeFileSync(file, text);
  return file;
}
