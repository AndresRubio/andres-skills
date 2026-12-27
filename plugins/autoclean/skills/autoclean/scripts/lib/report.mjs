import fs from 'node:fs';
import path from 'node:path';
import { autocleanHome, repoId } from './state.mjs';
import { joinList, outcomeLine, statusLine } from './words.mjs';

/**
 * @typedef {object} RepoResult
 * @property {string} repo
 * @property {'pr'|'branch'|'nothing'|'skipped-open-pr'|'skipped-open-branch'|'skipped-running'|'base-failing'|'abandoned'|'stopped'|'error'} status
 * @property {string} [url]
 * @property {string} [branch]
 * @property {Array<{ sha: string, candidate: object, change: 'removed'|'unexported' }>} kept
 * @property {Array<{ candidate: object, outcome: string, reason: string }>} recorded
 * @property {number} spentUsd
 * @property {string} [reason]
 */

function runDir(date) {
  return path.join(autocleanHome(), 'runs', date);
}

export const logFile = (date, repoDir) => path.join(runDir(date), `${repoId(repoDir)}.log`);

export function logLine(date, repoDir, line) {
  const file = logFile(date, repoDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${line}\n`);
}

function keptLine({ sha, candidate, change }) {
  const what = change === 'unexported' ? 'kept in its file, no longer exported, ' : '';
  return `- \`${candidate.name}\` in \`${candidate.file}\` (${what}commit ${sha.slice(0, 7)})`;
}

function section(r) {
  const lines = [`## ${r.repo}`, '', statusLine(r.status)];
  if (r.url) lines.push(`Pull request: ${r.url}`);
  if (r.branch) lines.push(`Branch: ${r.branch}`);
  if (r.reason) lines.push(`Reason: ${r.reason}`);
  const kept = r.kept ?? [];
  const recorded = r.recorded ?? [];
  if (kept.length > 0) {
    lines.push('', 'Kept:');
    for (const k of kept) lines.push(keptLine(k));
  }
  if (recorded.length > 0) {
    lines.push('', 'Left alone:');
    for (const entry of recorded) lines.push(`- ${outcomeLine(entry)}`);
  }
  lines.push('', `Cost: about $${r.spentUsd.toFixed(2)} at list price`);
  return lines.join('\n');
}

// Writes runs/<date>/summary.md. With `running`, it also says which repo is still running, and
// with `notStarted` ({ why, repos }), which repos a sweep that ended early never started.
export function writeSummary(date, results, { running = null, notStarted = null } = {}) {
  const total = results.reduce((sum, r) => sum + r.spentUsd, 0);
  const text = [
    `# autoclean run ${date}`,
    ...results.map(section),
    ...(running ? [`Still running: ${running}. If this line stays, the sweep stopped while working on it; its log is in this folder.`] : []),
    ...(notStarted?.repos.length ? [`Not started, because ${notStarted.why}: ${joinList(notStarted.repos)}.`] : []),
    `Total cost: about $${total.toFixed(2)} at list price (Claude Code runs on a subscription, so this is an estimate of usage).`,
  ].join('\n\n') + '\n';
  const dir = runDir(date);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'summary.md');
  fs.writeFileSync(file, text);
  return file;
}
