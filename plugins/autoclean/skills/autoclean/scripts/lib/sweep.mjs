import fs from 'node:fs';
import path from 'node:path';
import { runRepo, REPO_BUDGET_USD } from './run.mjs';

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

// Runs one repo at a time. No new repo starts once the sweep's total spent reaches its cap.
export async function sweep(projectsDir, { date, repoBudgetUsd = REPO_BUDGET_USD, sweepBudgetUsd = SWEEP_BUDGET_USD } = {}) {
  const results = [];
  let spent = 0;
  for (const repoDir of optedInRepos(projectsDir)) {
    if (spent >= sweepBudgetUsd) break;
    const result = await runRepo(repoDir, { date, budgetUsd: repoBudgetUsd });
    spent += result.spentUsd;
    results.push(result);
  }
  return results;
}
