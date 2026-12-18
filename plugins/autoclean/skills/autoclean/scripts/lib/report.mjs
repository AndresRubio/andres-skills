import fs from 'node:fs';
import path from 'node:path';
import { autocleanHome } from './state.mjs';

/**
 * @typedef {object} RepoResult
 * @property {string} repo
 * @property {'pr'|'branch'|'nothing'|'skipped-open-pr'|'base-failing'|'abandoned'|'error'} status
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

function section(r) {
  const lines = [`## ${r.repo}`, '', `Status: ${r.status}`];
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
    lines.push('', 'Candidates recorded:');
    for (const { candidate, outcome, reason } of recorded) {
      lines.push(`- \`${candidate.name}\` in \`${candidate.file}\`, ${outcome}: ${reason}`);
    }
  }
  lines.push('', `Cost: about $${r.spentUsd.toFixed(2)} at list price`);
  return lines.join('\n');
}

export function writeSummary(date, results) {
  const total = results.reduce((sum, r) => sum + r.spentUsd, 0);
  const text = [
    `# autoclean run ${date}`,
    ...results.map(section),
    `Total cost: about $${total.toFixed(2)} at list price (Claude Code runs on a subscription, so this is an estimate of usage).`,
  ].join('\n\n') + '\n';
  const dir = runDir(date);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'summary.md');
  fs.writeFileSync(file, text);
  return file;
}
