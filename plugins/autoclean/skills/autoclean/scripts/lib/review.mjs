import { callAgent, REVIEWERS, ROLES } from './agent.mjs';
import { runCommand } from './check.mjs';
import { git, rebuild, showCommit, trackedFiles, unstagedPaths, restoreFromIndex } from './git.mjs';
import { reviewerName } from './words.mjs';

const MIN_PREFIX = 7;
const DROPPED_REASON = 'no longer applies once the commits that failed review are dropped';

// A verdict may name the full sha or a short one of at least 7 characters.
function matchCommit(shas, named) {
  if (typeof named !== 'string') return null;
  const id = named.trim().toLowerCase();
  if (id.length < MIN_PREFIX) return null;
  return shas.find((sha) => sha.toLowerCase().startsWith(id)) ?? null;
}

// What one reviewer's answer says against the commits: { sha, reviewer, reason } for each commit
// it fails or gives no verdict on, the last marked noVerdict. A failed call says nothing.
function failuresFrom(reviewer, res, shas) {
  if (!res.ok) return [];
  // The verdict on each sha, a fail winning over a pass. A sha with no entry has no verdict.
  const verdicts = new Map();
  const verdictList = Array.isArray(res.output?.verdicts) ? res.output.verdicts : [];
  for (const v of verdictList) {
    const sha = matchCommit(shas, v?.commit);
    if (!sha) continue;
    const prior = verdicts.get(sha);
    if (v.pass === true && prior === undefined) verdicts.set(sha, { pass: true });
    else if (v.pass !== true && (prior === undefined || prior.pass)) verdicts.set(sha, { pass: false, reason: v.reason || 'failed review' });
  }
  const failures = [];
  for (const sha of shas) {
    const verdict = verdicts.get(sha);
    if (!verdict) failures.push({ sha, reviewer, reason: 'no verdict', noVerdict: true });
    else if (!verdict.pass) failures.push({ sha, reviewer, reason: verdict.reason });
  }
  return failures;
}

const allFailures = (results, shas) => [...results].flatMap(([reviewer, res]) => failuresFrom(reviewer, res, shas));

// Why making the failed calls again can't save the run or isn't affordable, or null when it is
// worth it.
function whyNotAgain(results, failedRoles, { shas, budget }) {
  if (!failedRoles.every((role) => results.get(role).brokeOff)) return "a reviewer's own work ended its call";
  const against = new Set(allFailures(results, shas).map((f) => f.sha));
  if (shas.every((sha) => against.has(sha))) return 'every commit already failed review';
  const caps = failedRoles.reduce((sum, role) => sum + ROLES[role].budgetUsd, 0);
  if (budget.spent + caps > budget.limit) return `$${budget.spent.toFixed(2)} of the $${budget.limit.toFixed(2)} budget is spent`;
  return null;
}

// Calls every reviewer in parallel and returns a map from reviewer to its result. A call that
// broke off (see callAgent: claude timed out, crashed or never ran, or the API failed) says nothing
// about the commits, so it is made once more, unless whyNotAgain says otherwise. Every call's cost
// is added to budget.spent.
async function callReviewers({ dir, vars, shas, budget, log }) {
  const results = new Map();
  const callAll = async (roles) => {
    const answers = await Promise.all(roles.map((role) => callAgent(role, vars, { cwd: dir })));
    for (const [i, res] of answers.entries()) {
      budget.spent += res.costUsd ?? 0;
      results.set(roles[i], res);
    }
  };
  await callAll(REVIEWERS);

  const failedRoles = REVIEWERS.filter((role) => !results.get(role).ok);
  if (failedRoles.length === 0) return results;
  const why = whyNotAgain(results, failedRoles, { shas, budget });
  for (const role of failedRoles) {
    log(`Review: the call to ${reviewerName(role)} failed (${results.get(role).error}), ${why ? `not tried again, since ${why}` : 'trying it again'}`);
  }
  if (!why) await callAll(failedRoles);
  return results;
}

// Runs the four reviewers over every commit. A commit fails for each reviewer that fails it or
// gives no verdict; a missing verdict is marked noVerdict. When a reviewer's call fails for good,
// ok is false and errors holds "<reviewer>: <error>" for each one.
export async function reviewCommits({ dir, commits, budget, log = () => {} }) {
  const shas = commits.map((c) => c.sha);
  const vars = {
    candidates: JSON.stringify(commits.map((c) => ({ commit: c.sha, key: c.candidate.key, evidence: c.candidate.evidence ?? '' }))),
    diffs: shas.map((sha) => showCommit(dir, sha)).join('\n\n'),
  };
  const results = await callReviewers({ dir, vars, shas, budget, log });
  const errors = [...results].filter(([, res]) => !res.ok).map(([reviewer, res]) => `${reviewerName(reviewer)}: ${res.error}`);
  return { ok: errors.length === 0, failed: allFailures(results, shas), errors };
}

const keyOf = (message) => /^autoclean-key: (.+)$/m.exec(message)?.[1].trim();

// Drops the commits that failed review by rebuilding the branch from baseRef with the rest, then
// re-runs the check. A commit that no longer applies is dropped too. With no failures nothing
// changes. `rebuilt` says whether the branch was rebuilt and checked again. Each kept entry is the
// commit entry it came from, with the sha it has now.
export async function keepPassing({ dir, baseRef, commits, failed, config }) {
  if (failed.length === 0) return { status: 'ready', kept: commits, dropped: [], rebuilt: false };
  const failing = new Set(failed.map((f) => f.sha));
  const passing = commits.filter((c) => !failing.has(c.sha));
  const { dropped: droppedShas } = rebuild(dir, baseRef, passing.map((c) => c.sha));
  const dropped = passing
    .filter((c) => droppedShas.includes(c.sha))
    .map((c) => ({ ...c, reason: DROPPED_REASON }));
  const survivors = passing.filter((c) => !droppedShas.includes(c.sha));
  if (survivors.length === 0) return { status: 'ready', kept: [], dropped, rebuilt: true };

  const result = await runCommand(dir, config.check);
  const tracked = trackedFiles(dir);
  const edited = unstagedPaths(dir).filter((p) => tracked.has(p));
  if (edited.length > 0) restoreFromIndex(dir, edited);
  if (!result.ok) return { status: 'abandoned', kept: [], dropped, rebuilt: true, reason: 'the check failed once the commits that failed review were dropped' };

  const byKey = new Map(survivors.map((c) => [c.candidate.key, c]));
  const log = git(dir, 'log', '--reverse', '--format=%H%x1f%B%x1e', `${baseRef}..HEAD`);
  const kept = [];
  for (const record of log.split('\x1e')) {
    const [sha, message] = record.trim().split('\x1f');
    const commit = message === undefined ? undefined : byKey.get(keyOf(message));
    if (sha && commit) kept.push({ ...commit, sha });
  }
  return { status: 'ready', kept, dropped, rebuilt: true };
}
