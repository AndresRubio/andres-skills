import fs from 'node:fs';
import path from 'node:path';
import { runRepo, repoName, REPO_BUDGET_USD } from './run.mjs';
import { writeSummary } from './report.mjs';
import { MIN_REPO_BUDGET_USD } from './clean.mjs';
import { letSignalsIn, stopRequested } from './proc.mjs';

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

// Runs one repo at a time. No new repo starts once the run was stopped, or once what is left of
// the sweep's cap is less than a repo needs for one cleaner call and the reviewers. Each repo gets
// its own cap or what is left of the sweep's, whichever is smaller. The summary is written before
// each repo, naming the one that is running, and again after it, so a sweep that hangs or is
// killed still leaves one. Returns the results and, when the sweep ended early, which repos it
// never started and why.
export async function sweep(projectsDir, { date, repoBudgetUsd = REPO_BUDGET_USD, sweepBudgetUsd = SWEEP_BUDGET_USD } = {}) {
  const repos = optedInRepos(projectsDir);
  const results = [];
  let notStarted = null;
  let spent = 0;
  for (const [i, repoDir] of repos.entries()) {
    await letSignalsIn();
    const why = stopRequested() ? 'the sweep was stopped' : sweepBudgetUsd - spent < MIN_REPO_BUDGET_USD ? "the sweep's budget was used up" : null;
    if (why) {
      notStarted = { why, repos: repos.slice(i).map(repoName) };
      break;
    }
    writeSummary(date, results, { running: repoName(repoDir) });
    const result = await runRepo(repoDir, { date, budgetUsd: Math.min(repoBudgetUsd, sweepBudgetUsd - spent) });
    spent += result.spentUsd;
    results.push(result);
    writeSummary(date, results);
  }
  return { results, notStarted };
}
