import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkState, decideReady, readyReport, issueNumberFromBody, matchesProtected } from '../skills/ship/scripts/lib/ready.mjs';
import { validateConfig } from '../skills/ship/scripts/lib/config.mjs';

const HEAD = 'a'.repeat(40);
const config = validateConfig({ tracker: { type: 'github' }, ciChecks: ['test'], mergeDeploys: false, protectedPaths: ['src/storage.ts'] });
const run = (name, conclusion, status = 'COMPLETED') => ({ __typename: 'CheckRun', name, conclusion, status });
const ctx = (context, state) => ({ __typename: 'StatusContext', context, state });
const pr = (over = {}) => ({
  number: 7, headRefName: 'pipeline/5-fix', headRefOid: HEAD, isDraft: false, isCrossRepository: false, labels: [], mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
  statusCheckRollup: [run('test', 'SUCCESS'), run('pipeline-review', 'SUCCESS')], body: 'Fixes #5', ...over,
});
const accepted = { verdict: 'accepted', head: HEAD, findings: [], diffRisk: [] };
const judgment = { file: 'src/list.ts', line: 1, severity: 'Critical', kind: 'judgment', problem: 'p', impact: 'i', correction: 'c' };

test('checkState reads check runs and status contexts by name', () => {
  const rollup = [run('test', 'SUCCESS'), run('lint', 'FAILURE'), run('build', null, 'IN_PROGRESS'), run('e2e', 'SKIPPED'), ctx('ci/other', 'ERROR')];
  assert.equal(checkState(rollup, 'test'), 'success');
  assert.equal(checkState(rollup, 'lint'), 'failure');
  assert.equal(checkState(rollup, 'build'), 'pending');
  assert.equal(checkState(rollup, 'e2e'), 'skipped');
  assert.equal(checkState(rollup, 'ci/other'), 'failure');
  assert.equal(checkState([ctx('ci/github', 'SUCCESS')], 'ci/github'), 'success');
  assert.equal(checkState([ctx('ci/pending', 'PENDING')], 'ci/pending'), 'pending');
  assert.equal(checkState(rollup, 'nope'), 'missing');
  assert.equal(checkState([run('test', 'TIMED_OUT')], 'test'), 'failure');
  assert.equal(checkState([run('test', 'CANCELLED')], 'test'), 'failure');
  assert.equal(checkState([run('test', 'NEUTRAL')], 'test'), 'skipped');
  assert.equal(checkState([run('test', 'SKIPPED'), run('test', null, 'IN_PROGRESS')], 'test'), 'pending');
  assert.equal(checkState([run('test', 'SKIPPED'), run('test', 'SUCCESS')], 'test'), 'skipped');
});

test('decideReady skips drafts, forks and non-pipeline branches', () => {
  assert.equal(decideReady({ pr: pr({ isDraft: true }), config, verdict: accepted }).action, 'skip');
  assert.equal(decideReady({ pr: pr({ isCrossRepository: true }), config, verdict: accepted }).action, 'skip');
  assert.equal(decideReady({ pr: pr({ headRefName: 'feature/x' }), config, verdict: accepted }).action, 'skip');
});

test('decideReady skips non-key branch shapes like pipeline/experiment', () => {
  assert.equal(decideReady({ pr: pr({ headRefName: 'pipeline/experiment' }), config, verdict: accepted }).action, 'skip');
  assert.equal(decideReady({ pr: pr({ headRefName: 'pipeline/experiment' }), config, verdict: accepted }).reason, 'not a pipeline branch');
  assert.deepEqual(decideReady({ pr: pr({ headRefName: 'pipeline/5' }), config, verdict: accepted }), { action: 'ready' });
});

test('a failed pipeline-review routes by verdict; a missing verdict is a human decision', () => {
  const failed = pr({ statusCheckRollup: [run('test', 'SUCCESS'), run('pipeline-review', 'FAILURE')] });
  const hd = decideReady({ pr: failed, config, verdict: { ...accepted, verdict: 'human-decision-needed', findings: [judgment] } });
  assert.equal(hd.action, 'needs-decision');
  assert.deepEqual(hd.findings, [judgment]);
  assert.equal(decideReady({ pr: failed, config, verdict: { ...accepted, verdict: 'revision-needed' } }).action, 'fix');
  assert.equal(decideReady({ pr: failed, config, verdict: { ...accepted, verdict: 'revision-needed' } }).reason, 'review');
  const missing = decideReady({ pr: failed, config, verdict: null });
  assert.equal(missing.action, 'needs-decision');
  assert.match(missing.reason, /no verdict/);
});

test('red CI asks for a fix; pending checks wait; a missing required check waits', () => {
  assert.deepEqual(decideReady({ pr: pr({ statusCheckRollup: [run('test', 'FAILURE'), run('pipeline-review', 'SUCCESS')] }), config, verdict: accepted }), { action: 'fix', reason: 'ci', failing: ['test'] });
  assert.equal(decideReady({ pr: pr({ statusCheckRollup: [run('test', 'SUCCESS'), run('pipeline-review', null, 'QUEUED')] }), config, verdict: accepted }).action, 'wait');
  assert.equal(decideReady({ pr: pr({ statusCheckRollup: [run('pipeline-review', 'SUCCESS')] }), config, verdict: accepted }).action, 'wait');
});

test('review check failure + CI failure: routes by verdict first, never plain fix/ci', () => {
  const both = pr({ statusCheckRollup: [run('test', 'FAILURE'), run('pipeline-review', 'FAILURE')] });
  const hd = decideReady({ pr: both, config, verdict: { ...accepted, verdict: 'human-decision-needed', findings: [judgment] } });
  assert.equal(hd.action, 'needs-decision');
  const rev = decideReady({ pr: both, config, verdict: { ...accepted, verdict: 'revision-needed' } });
  assert.equal(rev.action, 'fix');
  assert.equal(rev.reason, 'review');
});

test('review check pending with revision-needed verdict waits', () => {
  const pending = pr({ statusCheckRollup: [run('test', 'SUCCESS'), run('pipeline-review', null, 'QUEUED')] });
  assert.equal(decideReady({ pr: pending, config, verdict: { ...accepted, verdict: 'revision-needed' } }).action, 'wait');
});

test('duplicate check names: only the newest entry counts (final review I7)', () => {
  const at = (entry, startedAt, completedAt) => ({ ...entry, startedAt, completedAt });
  // A re-run's newer success replaces the old failure, in either order in the rollup.
  assert.equal(checkState([at(run('test', 'FAILURE'), '2026-10-07T09:00:00Z', '2026-10-07T09:05:00Z'), at(run('test', 'SUCCESS'), '2026-10-07T10:00:00Z', '2026-10-07T10:05:00Z')], 'test'), 'success');
  assert.equal(checkState([at(run('test', 'SUCCESS'), '2026-10-07T10:00:00Z', '2026-10-07T10:05:00Z'), at(run('test', 'FAILURE'), '2026-10-07T09:00:00Z', '2026-10-07T09:05:00Z')], 'test'), 'success');
  // The reverse: a newer failure wins over an older success.
  assert.equal(checkState([at(run('test', 'SUCCESS'), '2026-10-07T09:00:00Z', '2026-10-07T09:05:00Z'), at(run('test', 'FAILURE'), '2026-10-07T10:00:00Z', '2026-10-07T10:05:00Z')], 'test'), 'failure');
  // A re-run still in progress (gh prints the zero time for completedAt) ranks by startedAt.
  assert.equal(checkState([at(run('test', 'FAILURE'), '2026-10-07T09:00:00Z', '2026-10-07T09:05:00Z'), at(run('test', null, 'IN_PROGRESS'), '2026-10-07T10:00:00Z', '0001-01-01T00:00:00Z')], 'test'), 'pending');
  // Status contexts rank by createdAt; an entry without a timestamp ranks oldest.
  const sc = (state, createdAt) => ({ ...ctx('ci/x', state), createdAt });
  assert.equal(checkState([sc('FAILURE', '2026-10-07T09:00:00Z'), sc('SUCCESS', '2026-10-07T10:00:00Z')], 'ci/x'), 'success');
  assert.equal(checkState([at(run('test', 'SUCCESS'), '2026-10-07T10:00:00Z', '2026-10-07T10:05:00Z'), run('test', 'FAILURE')], 'test'), 'success');
});

test('duplicate check names without any timestamps keep the old rule: any failure wins', () => {
  assert.equal(checkState([run('test', 'FAILURE'), run('test', 'SUCCESS')], 'test'), 'failure');
  assert.equal(checkState([run('test', 'SUCCESS'), run('test', null, 'IN_PROGRESS')], 'test'), 'pending');
});

test('a green verdict check with a non-accepted comment is never ready', () => {
  const r = decideReady({ pr: pr(), config, verdict: { ...accepted, verdict: 'revision-needed' } });
  assert.equal(r.action, 'fix');
  assert.equal(decideReady({ pr: pr(), config, verdict: null }).action, 'needs-decision');
});

test('behind base updates; conflict asks for a fix; both drop ready', () => {
  const behind = decideReady({ pr: pr({ mergeStateStatus: 'BEHIND', labels: ['ready'] }), config, verdict: accepted });
  assert.deepEqual(behind, { action: 'update', reason: 'behind base', removeReady: true });
  const conflict = decideReady({ pr: pr({ mergeable: 'CONFLICTING', labels: ['ready'] }), config, verdict: accepted });
  assert.deepEqual(conflict, { action: 'fix', reason: 'conflict', removeReady: true });
});

test('a merge state GitHub has not computed yet waits instead of reading as ready (final review I8)', () => {
  assert.deepEqual(decideReady({ pr: pr({ mergeable: 'UNKNOWN' }), config, verdict: accepted }), { action: 'wait', reason: 'merge state not computed yet' });
  assert.deepEqual(decideReady({ pr: pr({ mergeStateStatus: 'UNKNOWN', labels: ['ready'] }), config, verdict: accepted }), { action: 'wait', reason: 'merge state not computed yet', removeReady: true });
  assert.deepEqual(decideReady({ pr: pr({ mergeable: 'UNKNOWN', mergeStateStatus: 'BEHIND' }), config, verdict: accepted }).action, 'wait');
});

test('green, accepted, current and clean is ready; already labelled is already-ready', () => {
  assert.deepEqual(decideReady({ pr: pr(), config, verdict: accepted }), { action: 'ready' });
  assert.deepEqual(decideReady({ pr: pr({ labels: ['ready'] }), config, verdict: accepted }), { action: 'already-ready' });
});

test('matchesProtected handles ** and * and the always-protected paths', () => {
  assert.equal(matchesProtected('src/storage.ts', config.protectedPathsEffective), true);
  assert.equal(matchesProtected('.github/workflows/ci.yml', config.protectedPathsEffective), true);
  assert.equal(matchesProtected('.claude/pipeline.json', config.protectedPathsEffective), true);
  assert.equal(matchesProtected('src/list.ts', config.protectedPathsEffective), false);
  assert.equal(matchesProtected('src/auth/x/y.ts', ['src/auth/**']), true);
  assert.equal(matchesProtected('src/authz.ts', ['src/auth/**']), false);
  assert.equal(matchesProtected('a/b.ts', ['a/*.ts']), true);
  assert.equal(matchesProtected('a/c/b.ts', ['a/*.ts']), false);
});

test('issueNumberFromBody reads closing keywords', () => {
  assert.equal(issueNumberFromBody('**[issue-pipeline]** report · x · y\nFixes #12\n'), 12);
  assert.equal(issueNumberFromBody('Closes #3'), 3);
  assert.equal(issueNumberFromBody('resolves #44 and more'), 44);
  assert.equal(issueNumberFromBody('see #9'), null);
  assert.equal(issueNumberFromBody(null), null);
});

test('readyReport requires a valid parsed verdict', () => {
  assert.throws(() => readyReport({ pr: pr({ url: 'https://github.com/o/r/pull/7' }), config, verdict: null, changedFiles: [], marker: 'test', runSummary: null }), /readyReport needs a parsed verdict/);
  assert.throws(() => readyReport({ pr: pr({ url: 'https://github.com/o/r/pull/7' }), config, verdict: { verdict: null }, changedFiles: [], marker: 'test', runSummary: null }), /readyReport needs a parsed verdict/);
});

test('readyReport lists checks, flags, diff-risk hits and links, and never a gate', () => {
  const marker = '**[issue-pipeline]** ready · 2026-10-07T10:00:00Z · local';
  const verdict = { ...accepted, diffRisk: [{ rule: 'dependency-changed', file: 'package.json', detail: 'manifest changed' }], at: '2026-10-07T09:00:00Z', run: 'https://x/runs/9' };
  const text = readyReport({ pr: pr({ url: 'https://github.com/o/r/pull/7' }), config: { ...config, mergeDeploys: true }, verdict, changedFiles: ['src/storage.ts', 'src/list.ts'], marker, runSummary: 'ship run: 41 min, $3.20' });
  assert.equal(text.split('\n')[0], marker);
  assert.match(text, /\*\*Ready to merge\*\* at head `aaaaaaa`/);
  assert.match(text, /- `test`: success\n- `pipeline-review`: success/);
  assert.match(text, /verdict `accepted` \(https:\/\/x\/runs\/9\)/);
  assert.match(text, /## Review with care\n/);
  assert.match(text, /- Merging deploys \(`mergeDeploys` is true\)\./);
  assert.match(text, /- Protected path changed: `src\/storage\.ts`/);
  assert.match(text, /- Diff risk — dependency-changed: `package\.json` — manifest changed/);
  assert.match(text, /\[evidence\.md\]\(https:\/\/github\.com\/o\/r\/blob\/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\/docs\/pipeline\/5\/evidence\.md\)/);
  assert.match(text, /ship run: 41 min, \$3\.20/);
  assert.doesNotMatch(text, /ship-it/);
  const quiet = readyReport({ pr: pr({ url: 'https://github.com/o/r/pull/7' }), config, verdict: accepted, changedFiles: ['src/list.ts'], marker, runSummary: null });
  assert.match(quiet, /## Review with care\nNothing flagged\./);
});

test('decideReady asks for the ready label to be removed on every non-green decision when the PR carries it', () => {
  const labelled = (over = {}) => pr({ labels: ['ready'], ...over });
  const failedReview = labelled({ statusCheckRollup: [run('test', 'SUCCESS'), run('pipeline-review', 'FAILURE')] });
  assert.equal(decideReady({ pr: failedReview, config, verdict: null }).removeReady, true);
  assert.equal(decideReady({ pr: failedReview, config, verdict: { ...accepted, verdict: 'human-decision-needed', findings: [judgment] } }).removeReady, true);
  assert.equal(decideReady({ pr: failedReview, config, verdict: { ...accepted, verdict: 'revision-needed' } }).removeReady, true);
  assert.equal(decideReady({ pr: labelled({ statusCheckRollup: [run('test', 'FAILURE'), run('pipeline-review', 'SUCCESS')] }), config, verdict: accepted }).removeReady, true);
  assert.equal(decideReady({ pr: labelled({ statusCheckRollup: [run('test', 'SUCCESS'), run('pipeline-review', null, 'QUEUED')] }), config, verdict: accepted }).removeReady, true);
  assert.equal(decideReady({ pr: labelled(), config, verdict: accepted }).removeReady, undefined);
  assert.equal(decideReady({ pr: pr({ statusCheckRollup: [run('test', 'FAILURE'), run('pipeline-review', 'SUCCESS')] }), config, verdict: accepted }).removeReady, undefined);
});

test('a queued re-run with no timestamps outranks an older failure (final review re-review)', () => {
  const failed = { __typename: 'CheckRun', name: 'pipeline-review', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-10-07T09:00:00Z', completedAt: '2026-10-07T09:05:00Z' };
  const queued = { __typename: 'CheckRun', name: 'pipeline-review', status: 'QUEUED', conclusion: null, startedAt: '0001-01-01T00:00:00Z', completedAt: '0001-01-01T00:00:00Z' };
  assert.equal(checkState([failed, queued], 'pipeline-review'), 'pending');
  assert.equal(checkState([queued, failed], 'pipeline-review'), 'pending');
});

test('a branch behind its base takes it in before its checks are waited for', () => {
  // The review is the costly check. Waiting for it on a head that is about to change pays for it
  // twice: pull request 35 of the sandbox got a second review of the same change that way.
  const reviewing = [run('test', 'SUCCESS'), run('pipeline-review', null, 'IN_PROGRESS')];
  assert.deepEqual(decideReady({ pr: pr({ mergeStateStatus: 'BEHIND', statusCheckRollup: reviewing }), config, verdict: null }), { action: 'update', reason: 'behind base' });
  const noChecksYet = pr({ mergeStateStatus: 'BEHIND', statusCheckRollup: [], labels: ['ready'] });
  assert.deepEqual(decideReady({ pr: noChecksYet, config, verdict: null }), { action: 'update', reason: 'behind base', removeReady: true });
  // A failed check still goes first: the fix run it asks for brings the branch up to date itself.
  const redCi = pr({ mergeStateStatus: 'BEHIND', statusCheckRollup: [run('test', 'FAILURE'), run('pipeline-review', null, 'IN_PROGRESS')] });
  assert.equal(decideReady({ pr: redCi, config, verdict: null }).reason, 'ci');
  const redReview = pr({ mergeStateStatus: 'BEHIND', statusCheckRollup: [run('test', 'SUCCESS'), run('pipeline-review', 'FAILURE')] });
  assert.equal(decideReady({ pr: redReview, config, verdict: { ...accepted, verdict: 'revision-needed' } }).reason, 'review');
  // A branch GitHub cannot merge is not updated, since update-branch refuses a conflict: once its
  // checks are done it goes to a fix run, as before.
  const conflicting = pr({ mergeable: 'CONFLICTING', mergeStateStatus: 'BEHIND' });
  assert.equal(decideReady({ pr: { ...conflicting, statusCheckRollup: reviewing }, config, verdict: null }).action, 'wait');
  assert.deepEqual(decideReady({ pr: conflicting, config, verdict: accepted }), { action: 'fix', reason: 'conflict' });
  // GitHub starts no pull_request workflow while the branch conflicts, so a check that is missing then
  // never comes: a PR opened with a conflict would wait for its review for ever.
  const neverReviewed = [run('test', 'SUCCESS')];
  assert.deepEqual(decideReady({ pr: { ...conflicting, statusCheckRollup: neverReviewed }, config, verdict: null }), { action: 'fix', reason: 'conflict' });
  assert.deepEqual(decideReady({ pr: { ...conflicting, statusCheckRollup: [], labels: ['ready'] }, config, verdict: null }), { action: 'fix', reason: 'conflict', removeReady: true });
  assert.equal(decideReady({ pr: { ...conflicting, statusCheckRollup: [run('test', null, 'IN_PROGRESS')] }, config, verdict: null }).action, 'wait');
  // So does one that was skipped, as the review of a draft is. Without a conflict it is still waited for.
  const skippedReview = [run('test', 'SUCCESS'), run('pipeline-review', 'SKIPPED')];
  assert.deepEqual(decideReady({ pr: { ...conflicting, statusCheckRollup: skippedReview }, config, verdict: null }), { action: 'fix', reason: 'conflict' });
  assert.equal(decideReady({ pr: pr({ statusCheckRollup: skippedReview }), config, verdict: null }).action, 'wait');
  // And a merge state GitHub has not computed yet is still not acted on.
  assert.equal(decideReady({ pr: pr({ mergeable: 'UNKNOWN', mergeStateStatus: 'BEHIND', statusCheckRollup: reviewing }), config, verdict: null }).action, 'wait');
});

const important = { file: 'src/list.ts', line: 12, severity: 'Important', kind: 'unambiguous', problem: 'off by one', impact: 'last item hidden', correction: 'use <=' };
const critical = { ...important, line: 30, severity: 'Critical', problem: 'criterion 2 is missing' };
const minor = { ...important, line: 1, severity: 'Minor', problem: 'unused import' };
const revision = { ...accepted, verdict: 'revision-needed', findings: [important, minor, critical] };
const reviewFailed = (over = {}) => pr({ statusCheckRollup: [run('test', 'SUCCESS'), run('pipeline-review', 'FAILURE')], ...over });

test('a revision-needed verdict gets a fix run for each of the first maxFixRounds heads that had one', () => {
  assert.equal(config.maxFixRounds, 3);
  for (const revisionRounds of [1, 2, 3]) {
    assert.deepEqual(decideReady({ pr: reviewFailed(), config, verdict: revision, revisionRounds }), { action: 'fix', reason: 'review' }, `round ${revisionRounds}`);
  }
  // A caller that passes no count gets the decision it got before the cap existed.
  assert.deepEqual(decideReady({ pr: reviewFailed(), config, verdict: revision }), { action: 'fix', reason: 'review' });
});

test('over maxFixRounds the review loop goes to the owner, with the reason, the cap and the findings that still block', () => {
  const capped = decideReady({ pr: reviewFailed(), config, verdict: revision, revisionRounds: 4 });
  assert.deepEqual(capped, { action: 'needs-decision', reason: 'review: fix round cap reached (maxFixRounds 3)', cap: { rounds: 4, max: 3 }, findings: [important, critical] });
  assert.equal(decideReady({ pr: reviewFailed(), config, verdict: revision, revisionRounds: 9 }).action, 'needs-decision');
  // A stale ready label goes, as on every other decision that is not green.
  assert.equal(decideReady({ pr: reviewFailed({ labels: ['ready'] }), config, verdict: revision, revisionRounds: 4 }).removeReady, true);
  // A green review check with a revision-needed comment takes the same path.
  assert.equal(decideReady({ pr: pr(), config, verdict: revision, revisionRounds: 4 }).action, 'needs-decision');
  // While the review of the head is still running, nothing is decided yet.
  const pending = pr({ statusCheckRollup: [run('test', 'SUCCESS'), run('pipeline-review', null, 'QUEUED')] });
  assert.equal(decideReady({ pr: pending, config, verdict: revision, revisionRounds: 4 }).action, 'wait');
});

test('the cap is the repository\'s maxFixRounds', () => {
  const one = validateConfig({ tracker: { type: 'github' }, ciChecks: ['test'], maxFixRounds: 1 });
  assert.equal(decideReady({ pr: reviewFailed(), config: one, verdict: revision, revisionRounds: 1 }).action, 'fix');
  const capped = decideReady({ pr: reviewFailed(), config: one, verdict: revision, revisionRounds: 2 });
  assert.deepEqual([capped.action, capped.reason, capped.cap], ['needs-decision', 'review: fix round cap reached (maxFixRounds 1)', { rounds: 2, max: 1 }]);
});

test('the round count changes nothing for a human decision, red CI or a conflict', () => {
  const hd = decideReady({ pr: reviewFailed(), config, verdict: { ...accepted, verdict: 'human-decision-needed', findings: [judgment] }, revisionRounds: 9 });
  assert.deepEqual(hd, { action: 'needs-decision', reason: 'review: human decision needed', findings: [judgment] });
  assert.deepEqual(decideReady({ pr: reviewFailed(), config, verdict: null, revisionRounds: 9 }).reason, 'no verdict comment for this head SHA');
  // The review job failed after it posted an accepted verdict: no revision was asked for on this head,
  // so earlier rounds do not turn it into a capped one.
  assert.deepEqual(decideReady({ pr: reviewFailed(), config, verdict: accepted, revisionRounds: 9 }), { action: 'fix', reason: 'review' });
  const redCi = pr({ statusCheckRollup: [run('test', 'FAILURE'), run('pipeline-review', 'SUCCESS')] });
  assert.deepEqual(decideReady({ pr: redCi, config, verdict: accepted, revisionRounds: 9 }), { action: 'fix', reason: 'ci', failing: ['test'] });
  assert.deepEqual(decideReady({ pr: pr({ mergeable: 'CONFLICTING' }), config, verdict: accepted, revisionRounds: 9 }), { action: 'fix', reason: 'conflict' });
  assert.deepEqual(decideReady({ pr: pr(), config, verdict: accepted, revisionRounds: 9 }), { action: 'ready' });
});
