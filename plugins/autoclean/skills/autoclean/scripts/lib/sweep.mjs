import fs from 'node:fs';
import path from 'node:path';
import { runRepo, repoName, REPO_BUDGET_USD } from './run.mjs';
import { writeSummary } from './report.mjs';

export const SWEEP_BUDGET_USD = 40;

// The direct children of projectsDir that are git repos and have opted in with
// .claude/autoclean.json, in name order.
export function optedInRepos(projectsDir) {
  const root = path.resolve(projectsDir);
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(root, entry.name))
    .filter((dir) => fs.existsSync(path.join(dir, '.git')) && fs.existsSync(path.join(dir, '.claude', 'autoclean.json')))
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
}

// Runs one repo at a time. No new repo starts once the sweep's total spent reaches its cap, and
// each repo gets its own cap or what is left of the sweep's, whichever is smaller. The summary is
// written before each repo, naming the one that is running, and again after it, so a sweep that
// hangs or is killed still leaves one.
export async function sweep(projectsDir, { date, repoBudgetUsd = REPO_BUDGET_USD, sweepBudgetUsd = SWEEP_BUDGET_USD } = {}) {
  const results = [];
  let spent = 0;
  for (const repoDir of optedInRepos(projectsDir)) {
    if (spent >= sweepBudgetUsd) break;
    writeSummary(date, results, { running: repoName(repoDir) });
    const result = await runRepo(repoDir, { date, budgetUsd: Math.min(repoBudgetUsd, sweepBudgetUsd - spent) });
    spent += result.spentUsd;
    results.push(result);
    writeSummary(date, results);
  }
  return results;
}
