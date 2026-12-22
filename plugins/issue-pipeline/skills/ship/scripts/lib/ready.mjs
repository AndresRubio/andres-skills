import { isPipelineBranch, keyFromBranch } from './naming.mjs';
import { fixRunBudget } from './fix-runs.mjs';

const FAILURE_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'CANCELLED']);
const FAILURE_STATES = new Set(['ERROR', 'FAILURE']);
export const REVIEW_CHECK = 'pipeline-review';

// When an entry happened: completedAt (else startedAt) for a check run, createdAt for a status
// context. gh prints the zero time (0001-01-01) for a run that hasn't completed, so only real
// dates count. No timestamp ranks oldest, except an unfinished run, which ranks newest.
function entryTime(e) {
  const fields = e.__typename === 'StatusContext' ? [e.createdAt, e.startedAt] : [e.completedAt, e.startedAt];
  for (const value of fields) {
    const ms = value ? new Date(value).getTime() : NaN;
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  // A check run that hasn't started yet (QUEUED, no real timestamps) is the newest attempt.
  if (e.__typename !== 'StatusContext' && e.status && e.status !== 'COMPLETED') return Infinity;
  return -Infinity;
}

// The rollup keeps every run of a check for the commit (re-runs, other suites), so only the
// newest entry for the name is judged; entries tied for newest (or all without a timestamp)
// fall back to: any failure wins, then any pending, then any that ended without a result (skipped).
export function checkState(rollup, name) {
  const all = (rollup ?? []).filter((e) => (e.__typename === 'StatusContext' ? e.context : e.name) === name);
  if (all.length === 0) return 'missing';
  const newest = Math.max(...all.map(entryTime));
  const entries = all.filter((e) => entryTime(e) === newest);
  const states = entries.map((e) => {
    if (e.__typename === 'StatusContext') return FAILURE_STATES.has(e.state) ? 'failure' : e.state === 'SUCCESS' ? 'success' : 'pending';
    if (e.status && e.status !== 'COMPLETED') return 'pending';
    if (e.conclusion === 'SUCCESS') return 'success';
    if (FAILURE_CONCLUSIONS.has(e.conclusion)) return 'failure';
    return e.conclusion ? 'skipped' : 'pending';
  });
  if (states.includes('failure')) return 'failure';
  if (states.includes('pending')) return 'pending';
  if (states.includes('skipped')) return 'skipped';
  return 'success';
}

export function issueNumberFromBody(body) {
  const m = String(body ?? '').match(/\b(?:fixes|closes|resolves)\s+#(\d+)/i);
  return m ? Number(m[1]) : null;
}

export function matchesProtected(file, patterns) {
  return patterns.some((p) => {
    const re = p.split('**').map((part) => part.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*');
    return new RegExp(`^${re}$`).test(file);
  });
}

// The findings that keep a head from being accepted.
const blockingFindings = (verdict) => (verdict?.findings ?? []).filter((f) => f.severity !== 'Minor');

// revisionRounds: how many heads of this PR have a revision-needed verdict, this one included
// (verdict.revisionRounds). A caller that passes none gets no cap.
export function decideReady({ pr, config, verdict, revisionRounds = 0 }) {
  if (pr.isDraft) return { action: 'skip', reason: 'draft' };
  if (pr.isCrossRepository) return { action: 'skip', reason: 'fork' };
  if (!isPipelineBranch(pr.headRefName)) return { action: 'skip', reason: 'not a pipeline branch' };
  const hasReady = pr.labels.includes('ready');
  // A stale label never survives a head that is no longer verified green (spec 6.3).
  const stale = hasReady ? { removeReady: true } : {};
  const review = checkState(pr.statusCheckRollup, REVIEW_CHECK);
  if (review === 'failure' || (review === 'success' && verdict?.verdict !== 'accepted')) {
    if (!verdict) return { action: 'needs-decision', reason: 'no verdict comment for this head SHA', findings: [], ...stale };
    if (verdict.verdict === 'human-decision-needed') return { action: 'needs-decision', reason: 'review: human decision needed', findings: verdict.findings.filter((f) => f.kind === 'judgment'), ...stale };
    // The reviewer and the fix run have had their rounds: the findings that still block go to the owner.
    // Only a head the review asked to revise is a capped round; a review job that failed after an
    // accepted verdict keeps the fix it got before.
    if (verdict.verdict === 'revision-needed' && revisionRounds > config.maxFixRounds) {
      const cap = { rounds: revisionRounds, max: config.maxFixRounds };
      return { action: 'needs-decision', reason: `review: fix round cap reached (maxFixRounds ${cap.max})`, cap, findings: blockingFindings(verdict), ...stale };
    }
    return { action: 'fix', reason: 'review', ...stale };
  }
  const failing = config.ciChecks.filter((name) => checkState(pr.statusCheckRollup, name) === 'failure');
  if (failing.length) return { action: 'fix', reason: 'ci', failing, ...stale };
  // A branch that is behind takes its base in before its checks are waited for: the review is the
  // costly check, and a review of a head that is about to change is paid for a second time on the
  // merge. Only a branch GitHub calls mergeable: update-branch refuses a conflict, and UNKNOWN
  // means GitHub has yet to say.
  if (pr.mergeable === 'MERGEABLE' && pr.mergeStateStatus === 'BEHIND') return { action: 'update', reason: 'behind base', ...stale };
  const notDone = [...config.ciChecks, REVIEW_CHECK].filter((name) => checkState(pr.statusCheckRollup, name) !== 'success');
  // GitHub starts no pull_request workflow while the branch conflicts, so a check that is missing or was
  // skipped never comes. One that is still running is waited for: its result goes to the same fix run.
  const running = notDone.some((name) => checkState(pr.statusCheckRollup, name) === 'pending');
  if (pr.mergeable === 'CONFLICTING' && !running) return { action: 'fix', reason: 'conflict', ...stale };
  if (notDone.length) return { action: 'wait', reason: `not success yet: ${notDone.join(', ')}`, ...stale };
  // GitHub computes mergeability lazily; UNKNOWN (common right after the base moves) is not "clean".
  if (pr.mergeable === 'UNKNOWN' || pr.mergeStateStatus === 'UNKNOWN') return { action: 'wait', reason: 'merge state not computed yet', ...stale };
  if (hasReady) return { action: 'already-ready' };
  return { action: 'ready' };
}

const stillOpen = ({ reason, failing }) => ({
  review: 'the failed review check',
  ci: `failed checks (${failing?.join(', ')})`,
  conflict: 'a conflict with the base',
})[reason];

// decideReady says from the pull request that it needs a fix. The linked issue says whether a run may
// start for it. Returns the decision to act on. Fix mode makes the same count once it has started, for
// the runs that a reply or a person started.
export function decideFixStart({ decision, pr, issue, verdict, config }) {
  // A fix run that stopped to ask the owner has taken its label off and released the lock, and what it
  // was started for is still there. The owner's reply starts the next one (lane.mjs), so none starts here.
  if (issue.labels.includes('needs-decision')) {
    return { ...decision, action: 'wait', reason: `the owner is asked on issue ${issue.number} (needs-decision)` };
  }
  // A run that was asked for keeps its label until its lock comment is on the issue. That comment
  // counts, so without this the last run allowed would be stopped by its own start.
  if (pr.labels.includes('pipeline-fix')) return decision;
  const { started, max, allowed } = fixRunBudget(issue, { max: config.maxFixRounds });
  if (allowed) return decision;
  const limit = `fix run limit reached (maxFixRounds ${max})`;
  // The owner gets one comment per head. Asked about red CI now, they would not get the findings of a
  // review that ends later on this head.
  if (checkState(pr.statusCheckRollup, REVIEW_CHECK) === 'pending') {
    return { ...decision, action: 'wait', reason: `${limit}, and ${REVIEW_CHECK} is still running` };
  }
  return {
    ...decision,
    action: 'needs-decision',
    reason: `${limit}, still open: ${stillOpen(decision)}`,
    cap: { runs: started, max },
    findings: decision.reason === 'review' ? blockingFindings(verdict) : [],
  };
}

export function readyReport({ pr, config, verdict, changedFiles, marker, runSummary }) {
  if (!verdict || typeof verdict.verdict !== 'string') throw new Error('readyReport needs a parsed verdict');
  const key = keyFromBranch(pr.headRefName);
  const repoUrl = pr.url.replace(/\/pull\/\d+.*$/, '');
  const blob = (file) => `${repoUrl}/blob/${pr.headRefOid}/docs/pipeline/${key}/${file}`;
  const checks = [...config.ciChecks, REVIEW_CHECK].map((name) => `- \`${name}\`: ${checkState(pr.statusCheckRollup, name)}`);
  const care = [];
  if (config.mergeDeploys) care.push('- Merging deploys (`mergeDeploys` is true).');
  for (const f of changedFiles) if (matchesProtected(f, config.protectedPathsEffective)) care.push(`- Protected path changed: \`${f}\``);
  for (const h of verdict?.diffRisk ?? []) care.push(`- Diff risk — ${h.rule}: \`${h.file}\` — ${h.detail}`);
  const lines = [
    marker, '',
    `**Ready to merge** at head \`${pr.headRefOid.slice(0, 7)}\`. Nothing in the pipeline merges; this PR is yours to merge.`, '',
    '## Verified', ...checks,
    `- Review: verdict \`${verdict.verdict}\`${verdict.run ? ` (${verdict.run})` : ''}`,
    '- Branch is up to date with the base and has no conflicts.', '',
    '## Review with care', ...(care.length ? care : ['Nothing flagged.']), '',
    '## Files on the branch',
    `- [spec.md](${blob('spec.md')}) · [evidence.md](${blob('evidence.md')}) · [screenshots](${repoUrl}/tree/${pr.headRefOid}/docs/pipeline/${key}/screenshots)`,
  ];
  if (runSummary) lines.push('', `Run: ${runSummary}`);
  lines.push('', 'If the base moves, this label is removed, the branch is updated and the checks run again.');
  return lines.join('\n');
}
