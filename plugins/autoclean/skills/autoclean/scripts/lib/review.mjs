import { callAgent, REVIEWERS } from './agent.mjs';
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

// Runs the four reviewers in parallel over every commit. A commit fails for each reviewer that
// fails it or gives no verdict; a missing verdict is marked noVerdict. Every call's cost is added to budget.spent. When a call fails,
// ok is false and errors holds "<reviewer>: <error>" for each failed call.
export async function reviewCommits({ dir, commits, budget }) {
  const shas = commits.map((c) => c.sha);
  const vars = {
    candidates: JSON.stringify(commits.map((c) => ({ commit: c.sha, key: c.candidate.key, evidence: c.candidate.evidence ?? '' }))),
    diffs: shas.map((sha) => showCommit(dir, sha)).join('\n\n'),
  };
  const results = await Promise.all(REVIEWERS.map((role) => callAgent(role, vars, { cwd: dir })));

  let ok = true;
  const failed = [];
  const errors = [];
  results.forEach((res, i) => {
    budget.spent += res.costUsd ?? 0;
    const reviewer = REVIEWERS[i];
    if (!res.ok) {
      ok = false;
      errors.push(`${reviewerName(reviewer)}: ${res.error}`);
    }
    // pass[sha] is false when any verdict for it fails; a sha with no entry has no verdict.
    const verdicts = new Map();
    const verdictList = res.ok && Array.isArray(res.output?.verdicts) ? res.output.verdicts : [];
    for (const v of verdictList) {
      const sha = matchCommit(shas, v?.commit);
      if (!sha) continue;
      const prior = verdicts.get(sha);
      if (v.pass === true && prior === undefined) verdicts.set(sha, { pass: true });
      else if (v.pass !== true && (prior === undefined || prior.pass)) verdicts.set(sha, { pass: false, reason: v.reason || 'failed review' });
    }
    if (!res.ok) return;
    for (const sha of shas) {
      const verdict = verdicts.get(sha);
      if (!verdict) failed.push({ sha, reviewer, reason: 'no verdict', noVerdict: true });
      else if (!verdict.pass) failed.push({ sha, reviewer, reason: verdict.reason });
    }
  });
  return { ok, failed, errors };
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
