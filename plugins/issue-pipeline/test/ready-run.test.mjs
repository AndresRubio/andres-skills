import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runReady, blockedBody } from '../skills/ship/scripts/lib/ready-run.mjs';
import { formatVerdictBody } from '../skills/ship/scripts/lib/verdict.mjs';
import { validateConfig } from '../skills/ship/scripts/lib/config.mjs';
import { normalizeComments, PR_CHECKS_FIELDS } from '../skills/ship/scripts/lib/github.mjs';
import { runCli } from './helpers/cli.mjs';
import { fakeGh, ghCalls, ghTokens } from './helpers/fake-gh.mjs';
import { makeRepoWithOrigin } from './helpers/git.mjs';

const REPO = 'o/r';
const HEAD = 'a'.repeat(40);
const NOW = new Date('2026-10-07T10:00:00Z');
// Every runReady call below names its run: the default reads GITHUB_RUN_ID, and inside GitHub
// Actions that would put the CI run's URL in the markers these tests compare.
const config = validateConfig({ tracker: { type: 'github' }, ciChecks: ['test'], mergeDeploys: false });
const run = (name, conclusion) => ({ __typename: 'CheckRun', name, conclusion, status: 'COMPLETED' });
const basePr = (over = {}) => ({
  number: 7, url: `https://github.com/${REPO}/pull/7`, title: 't', body: 'Fixes #5', headRefName: 'pipeline/5-x', headRefOid: HEAD, baseRefName: 'main',
  isDraft: false, isCrossRepository: false, labels: [], mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
  statusCheckRollup: [run('test', 'SUCCESS'), run('pipeline-review', 'SUCCESS')], ...over,
});
const verdictComment = (verdict, findings = []) => normalizeComments([{
  id: 1, user: { login: 'github-actions[bot]' }, author_association: 'NONE', created_at: '2026-10-07T09:00:00Z',
  body: formatVerdictBody({ verdict, head: HEAD, findings, diffRisk: [], marker: '**[issue-pipeline]** verdict · 2026-10-07T09:00:00Z · local' }),
}]);
const issue = (labels = ['pipeline', 'pipeline-working'], comments = []) => ({ number: 5, labels, comments });

function fakeDeps({ prs, comments = [], issue: iss = issue(), files = ['src/list.ts'], behindBy = 0 }) {
  const calls = [];
  const compares = [];
  return {
    calls,
    compares,
    deps: {
      listPrs: () => prs.map((p) => ({ number: p.number, headRefName: p.headRefName, isCrossRepository: p.isCrossRepository, isDraft: p.isDraft })),
      fetchPr: (repo, n) => prs.find((p) => p.number === n),
      fetchPrComments: () => comments,
      fetchIssue: () => iss,
      changedFiles: () => files,
      compare: (repo, base, head) => { compares.push([repo, base, head]); return { behind_by: behindBy }; },
      addLabel: (kind, n, label) => calls.push(['addLabel', kind, n, label]),
      removeLabel: (kind, n, label) => calls.push(['removeLabel', kind, n, label]),
      updateBranch: (n) => calls.push(['updateBranch', n]),
      dispatchFix: (n) => calls.push(['dispatchFix', n]),
      comment: (kind, n, body) => calls.push(['comment', kind, n, body.split('\n')[0]]),
    },
  };
}

test('a green, accepted, current PR gets the ready label and reports on PR and issue, then the loop stops', async () => {
  const second = basePr({ number: 8, headRefName: 'pipeline/6-y', body: 'Fixes #6' });
  const { deps, calls } = fakeDeps({ prs: [basePr(), second], comments: verdictComment('accepted') });
  const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
  assert.deepEqual(r.actions.map((a) => [a.pr, a.action]), [[7, 'ready']]);
  assert.deepEqual(calls, [
    ['comment', 'pr', 7, '**[issue-pipeline]** ready · 2026-10-07T10:00:00Z · local'],
    ['comment', 'issue', 5, '**[issue-pipeline]** ready · 2026-10-07T10:00:00Z · local'],
    ['addLabel', 'pr', 7, 'ready'],
  ]);
});

test('revision needed starts one fix run and labels the PR; a second pass does nothing', async () => {
  const pr = basePr({ statusCheckRollup: [run('test', 'SUCCESS'), run('pipeline-review', 'FAILURE')] });
  const first = fakeDeps({ prs: [pr], comments: verdictComment('revision-needed', [{ file: 'a', line: 1, severity: 'Important', kind: 'unambiguous', problem: 'p', impact: 'i', correction: 'c' }]) });
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, first.deps);
  assert.deepEqual(first.calls, [['addLabel', 'pr', 7, 'pipeline-fix'], ['dispatchFix', 7]]);
  const second = fakeDeps({ prs: [{ ...pr, labels: ['pipeline-fix'] }], comments: first.deps.fetchPrComments() });
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, second.deps);
  assert.deepEqual(second.calls, []);
});

test('human decision needed posts the judgment findings on the issue once per head and labels needs-decision', async () => {
  const judgment = { file: 'src/list.ts', line: 40, severity: 'Critical', kind: 'judgment', problem: 'archive deletes', impact: 'data loss', correction: 'decide', options: ['hide', 'delete'], recommendation: 'hide' };
  const pr = basePr({ statusCheckRollup: [run('test', 'SUCCESS'), run('pipeline-review', 'FAILURE')] });
  const first = fakeDeps({ prs: [pr], comments: verdictComment('human-decision-needed', [judgment]) });
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, first.deps);
  assert.deepEqual(first.calls.map((c) => c.slice(0, 3)), [['comment', 'issue', 5], ['addLabel', 'issue', 5, 'needs-decision'].slice(0, 3)]);
  assert.equal(first.calls[1][3], 'needs-decision');
  const posted = normalizeComments([{ id: 9, user: { login: 'github-actions[bot]' }, author_association: 'NONE', created_at: '2026-10-07T10:00:00Z', body: `**[issue-pipeline]** blocked · 2026-10-07T10:00:00Z · local\n\nReview verdict on PR #7: human decision needed at head \`${HEAD.slice(0, 7)}\`.` }]);
  const second = fakeDeps({ prs: [pr], comments: first.deps.fetchPrComments(), issue: issue(['pipeline', 'needs-decision'], posted) });
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, second.deps);
  assert.deepEqual(second.calls, []);
});

test('a missing verdict with a failed review check is a human decision', async () => {
  const pr = basePr({ statusCheckRollup: [run('test', 'SUCCESS'), run('pipeline-review', 'FAILURE')] });
  const { deps, calls } = fakeDeps({ prs: [pr], comments: [] });
  const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
  assert.equal(r.actions[0].action, 'needs-decision');
  assert.equal(calls[0][0], 'comment');
  assert.equal(calls[1][3], 'needs-decision');
});

test('behind base removes ready and updates the branch; conflict removes ready and asks for a fix', async () => {
  const behind = fakeDeps({ prs: [basePr({ mergeStateStatus: 'BEHIND', labels: ['ready'] })], comments: verdictComment('accepted') });
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, behind.deps);
  assert.deepEqual(behind.calls, [['removeLabel', 'pr', 7, 'ready'], ['updateBranch', 7]]);
  const conflict = fakeDeps({ prs: [basePr({ mergeable: 'CONFLICTING', labels: ['ready'] })], comments: verdictComment('accepted') });
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, conflict.deps);
  assert.deepEqual(conflict.calls, [['removeLabel', 'pr', 7, 'ready'], ['addLabel', 'pr', 7, 'pipeline-fix'], ['dispatchFix', 7]]);
});

test('a fix run is dispatched whatever GitHub says about the merge, since a label starts none on a conflict', async () => {
  for (const mergeable of ['MERGEABLE', 'CONFLICTING', 'UNKNOWN']) {
    const { deps, calls } = fakeDeps({ prs: [reviewRed({ labels: [], mergeable })], comments: revision });
    const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
    assert.deepEqual(calls, [['addLabel', 'pr', 7, 'pipeline-fix'], ['dispatchFix', 7]], mergeable);
    assert.deepEqual(r.actions[0].done, ['add label pipeline-fix', 'dispatch fix run']);
  }
});

test('a dispatch that fails takes the label off again, so that the next pass asks again', async () => {
  const { deps, calls } = fakeDeps({ prs: [basePr({ mergeable: 'CONFLICTING' })], comments: verdictComment('accepted') });
  deps.dispatchFix = () => { throw new Error('HTTP 503'); };
  const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
  assert.deepEqual([r.actions[0].action, r.actions[0].reason], ['error', 'HTTP 503']);
  assert.deepEqual(calls, [['addLabel', 'pr', 7, 'pipeline-fix'], ['removeLabel', 'pr', 7, 'pipeline-fix']]);
});

test('a PR that cannot be labelled gets no fix run, or every pass would pay for another one', async () => {
  const { deps, calls } = fakeDeps({ prs: [basePr({ mergeable: 'CONFLICTING' })], comments: verdictComment('accepted') });
  deps.addLabel = () => { throw new Error('Resource not accessible by personal access token'); };
  const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
  assert.deepEqual([r.actions[0].action, calls], ['error', []]);
});

test('no fix run starts while the owner is asked on the linked issue', async () => {
  // A fix run that stops to ask has taken pipeline-fix off and released its lock, and the conflict, the
  // red check or the verdict is still there. The owner's reply is what starts the next run.
  const asked = issue(['pipeline', 'needs-decision']);
  for (const [pr, comments] of [
    [basePr({ mergeable: 'CONFLICTING', labels: ['ready'] }), verdictComment('accepted')],
    [basePr({ labels: ['ready'], statusCheckRollup: [run('test', 'FAILURE'), run('pipeline-review', 'SUCCESS')] }), verdictComment('accepted')],
    [reviewRed(), revision],
  ]) {
    const { deps, calls } = fakeDeps({ prs: [pr], comments, issue: asked });
    const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
    assert.deepEqual([r.actions[0].action, r.actions[0].reason], ['wait', 'the owner is asked on issue 5 (needs-decision)']);
    assert.deepEqual(calls, [['removeLabel', 'pr', 7, 'ready']]);
  }
});

test('a needs-local PR gets the label for the local runner and no dispatch', async () => {
  const { deps, calls } = fakeDeps({ prs: [basePr({ mergeable: 'CONFLICTING', labels: ['needs-local'] })], comments: verdictComment('accepted') });
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
  assert.deepEqual(calls, [['addLabel', 'pr', 7, 'pipeline-fix']]);
});

test('red CI asks for a fix; pending waits; drafts, forks and other branches are skipped; disabled does nothing', async () => {
  const red = fakeDeps({ prs: [basePr({ statusCheckRollup: [run('test', 'FAILURE'), run('pipeline-review', 'SUCCESS')] })], comments: verdictComment('accepted') });
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, red.deps);
  assert.deepEqual(red.calls, [['addLabel', 'pr', 7, 'pipeline-fix'], ['dispatchFix', 7]]);
  const pending = fakeDeps({ prs: [basePr({ statusCheckRollup: [run('test', 'SUCCESS'), { __typename: 'CheckRun', name: 'pipeline-review', status: 'IN_PROGRESS', conclusion: null }] })], comments: [] });
  const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, pending.deps);
  assert.deepEqual([r.actions[0].action, pending.calls], ['wait', []]);
  const skipped = fakeDeps({ prs: [basePr({ isDraft: true }), basePr({ number: 8, isCrossRepository: true }), basePr({ number: 9, headRefName: 'feat/x' })] });
  const s = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, skipped.deps);
  assert.deepEqual([s.actions, skipped.calls], [[], []]);
  const off = await runReady({ repo: REPO, config: { ...config, enabled: false }, now: NOW, run: 'local' }, red.deps);
  assert.deepEqual(off, { actions: [], disabled: true });
});

test('dry run decides without acting', async () => {
  const { deps, calls } = fakeDeps({ prs: [basePr()], comments: verdictComment('accepted') });
  const r = await runReady({ repo: REPO, config, now: NOW, run: 'local', dryRun: true }, deps);
  assert.deepEqual([r.actions[0].action, r.actions[0].done, calls], ['ready', ['would comment on PR 7', 'would comment on issue 5', 'would add label ready'], []]);
});

const judgmentFinding = { file: 'src/list.ts', line: 40, severity: 'Critical', kind: 'judgment', problem: 'archive deletes', impact: 'data loss', correction: 'decide' };
const asComment = (id, body) => normalizeComments([{ id, user: { login: 'github-actions[bot]' }, author_association: 'NONE', created_at: '2026-10-07T10:00:00Z', body }]);

test('without a linked issue the blocked comment goes on the PR once per head', async () => {
  const pr = basePr({ body: 'no link', statusCheckRollup: [run('test', 'SUCCESS'), run('pipeline-review', 'FAILURE')] });
  const verdicts = verdictComment('human-decision-needed', [judgmentFinding]);
  const first = fakeDeps({ prs: [pr], comments: verdicts });
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, first.deps);
  assert.deepEqual(first.calls, [['comment', 'pr', 7, '**[issue-pipeline]** blocked · 2026-10-07T10:00:00Z · local']]);
  const posted = asComment(9, `**[issue-pipeline]** blocked · 2026-10-07T10:00:00Z · local\n\nReview verdict on PR #7: human decision needed at head \`${HEAD.slice(0, 7)}\`.`);
  const second = fakeDeps({ prs: [pr], comments: [...verdicts, ...posted] });
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, second.deps);
  assert.deepEqual(second.calls, []);
});

test('a missed needs-decision label is repaired even when the blocked comment already exists', async () => {
  const pr = basePr({ statusCheckRollup: [run('test', 'SUCCESS'), run('pipeline-review', 'FAILURE')] });
  const posted = asComment(9, `**[issue-pipeline]** blocked · 2026-10-07T10:00:00Z · local\n\nReview verdict on PR #7: human decision needed at head \`${HEAD.slice(0, 7)}\`.`);
  const { deps, calls } = fakeDeps({ prs: [pr], comments: verdictComment('human-decision-needed', [judgmentFinding]), issue: issue(['pipeline'], posted) });
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
  assert.deepEqual(calls, [['addLabel', 'issue', 5, 'needs-decision']]);
});

test('a ready report already on the PR is not posted twice, and the label is still added', async () => {
  const report = asComment(9, `**[issue-pipeline]** ready · 2026-10-07T09:30:00Z · local\n\n**Ready to merge** at head \`${HEAD.slice(0, 7)}\`.`);
  const { deps, calls } = fakeDeps({ prs: [basePr()], comments: [...verdictComment('accepted'), ...report] });
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
  assert.deepEqual(calls, [
    ['comment', 'issue', 5, '**[issue-pipeline]** ready · 2026-10-07T10:00:00Z · local'],
    ['addLabel', 'pr', 7, 'ready'],
  ]);
});

test('an error on one PR is recorded and the queue continues', async () => {
  const bad = basePr({ body: 'Fixes #999', statusCheckRollup: [run('test', 'SUCCESS'), run('pipeline-review', 'FAILURE')] });
  const good = basePr({ number: 8, headRefName: 'pipeline/6-y', body: 'Fixes #6' });
  const { deps, calls } = fakeDeps({ prs: [bad, good], comments: verdictComment('human-decision-needed', [judgmentFinding]) });
  deps.fetchIssue = (r, n) => { if (n === 999) throw new Error('issue 999 not found'); return issue(); };
  deps.fetchPrComments = (r, n) => (n === 8 ? verdictComment('accepted') : verdictComment('human-decision-needed', [judgmentFinding]));
  const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
  assert.deepEqual(r.actions.map((a) => [a.pr, a.action]), [[7, 'error'], [8, 'ready']]);
  assert.equal(r.actions[0].reason, 'issue 999 not found');
  assert.deepEqual(calls.map((c) => c.slice(0, 3)), [['comment', 'pr', 8], ['comment', 'issue', 6], ['addLabel', 'pr', 8]]);
});

test('the CLI prints the result and exits 1 when any PR errored', () => {
  const dir = fakeGh({
    [`pr list --repo ${REPO} --state open --limit 500 --json number,headRefName,isCrossRepository,isDraft`]: [{ number: 7, headRefName: 'pipeline/5-x', isCrossRepository: false, isDraft: false }],
    [`pr view 7 --repo ${REPO} --json ${PR_CHECKS_FIELDS}`]: { __ghError: 'boom' },
  });
  const { root } = makeRepoWithOrigin({ '.claude/pipeline.json': JSON.stringify({ tracker: { type: 'github' } }) });
  const r = runCli(['ready', '--repo', REPO, '--repo-root', root, '--dry-run'], { env: { PATH: `${dir}:${process.env.PATH}`, ISSUE_PIPELINE_CHECKS_TOKEN: 'workflow-token' } });
  assert.equal(r.code, 1, r.stderr);
  const out = r.json();
  assert.deepEqual(out.actions.map((a) => [a.pr, a.action]), [[7, 'error']]);
});

test('the CLI loads pipeline.json from the default branch of --repo-root (the workflow\'s exact call)', () => {
  const dir = fakeGh({
    [`pr list --repo ${REPO} --state open --limit 500 --json number,headRefName,isCrossRepository,isDraft`]: [],
  });
  const { root } = makeRepoWithOrigin({ '.claude/pipeline.json': JSON.stringify({ tracker: { type: 'github' }, ciChecks: ['test'] }) });
  const r = runCli(['ready', '--repo-root', root, '--repo', REPO], { env: { PATH: `${dir}:${process.env.PATH}` } });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json(), { actions: [] });
});

test('the CLI no longer takes --config-file and requires --repo-root', () => {
  assert.equal(runCli(['ready', '--repo', REPO]).code, 2);
  assert.equal(runCli(['ready', '--repo', REPO, '--config-file', 'x.json']).code, 2);
});

test('a stale ready label is removed when the head is no longer green', async () => {
  const red = fakeDeps({ prs: [basePr({ labels: ['ready'], statusCheckRollup: [run('test', 'FAILURE'), run('pipeline-review', 'SUCCESS')] })], comments: verdictComment('accepted') });
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, red.deps);
  assert.deepEqual(red.calls, [['removeLabel', 'pr', 7, 'ready'], ['addLabel', 'pr', 7, 'pipeline-fix'], ['dispatchFix', 7]]);
  const pending = fakeDeps({ prs: [basePr({ labels: ['ready'], statusCheckRollup: [run('test', 'SUCCESS'), { __typename: 'CheckRun', name: 'pipeline-review', status: 'IN_PROGRESS', conclusion: null }] })], comments: [] });
  const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, pending.deps);
  assert.deepEqual([r.actions[0].action, pending.calls], ['wait', [['removeLabel', 'pr', 7, 'ready']]]);
});

const lockAt = (iso) => normalizeComments([{ id: 50, user: { login: 'claude[bot]' }, author_association: 'NONE', created_at: iso, body: `**[issue-pipeline]** lock · ${iso} · local` }]);
const revision = verdictComment('revision-needed', [{ file: 'a', line: 1, severity: 'Important', kind: 'unambiguous', problem: 'p', impact: 'i', correction: 'c' }]);
const reviewRed = (over = {}) => basePr({ labels: ['ready'], statusCheckRollup: [run('test', 'SUCCESS'), run('pipeline-review', 'FAILURE')], ...over });

test('a fix, update or needs-decision waits with no writes at all while the linked issue has a fresh pipeline-working lock', async () => {
  const working = issue(['pipeline', 'pipeline-working'], lockAt('2026-10-07T09:30:00Z'));
  for (const [pr, comments] of [
    [reviewRed(), revision],
    [basePr({ labels: ['ready'], mergeStateStatus: 'BEHIND' }), verdictComment('accepted')],
    [reviewRed(), verdictComment('human-decision-needed', [judgmentFinding])],
  ]) {
    const { deps, calls } = fakeDeps({ prs: [pr], comments, issue: working });
    const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
    assert.deepEqual(r.actions.map((a) => [a.action, a.reason]), [['wait', 'fix run in progress (pipeline-working on issue 5)']]);
    assert.deepEqual(calls, []);
  }
});

test('without pipeline-working, or with a lock older than lockTtlHours, the fix request goes ahead', async () => {
  for (const iss of [issue(['pipeline'], lockAt('2026-10-07T09:30:00Z')), issue(['pipeline', 'pipeline-working'], lockAt('2026-10-07T05:00:00Z'))]) {
    const { deps, calls } = fakeDeps({ prs: [reviewRed()], comments: revision, issue: iss });
    const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
    assert.equal(r.actions[0].action, 'fix');
    assert.deepEqual(calls, [['removeLabel', 'pr', 7, 'ready'], ['addLabel', 'pr', 7, 'pipeline-fix'], ['dispatchFix', 7]]);
  }
});

test('a PR without a linked issue is not gated by any lock', async () => {
  const { deps, calls } = fakeDeps({ prs: [basePr({ body: 'no link', statusCheckRollup: [run('test', 'SUCCESS'), run('pipeline-review', 'FAILURE')] })], comments: revision });
  deps.fetchIssue = () => { throw new Error('should not fetch'); };
  const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
  assert.equal(r.actions[0].action, 'fix');
  assert.deepEqual(calls, [['addLabel', 'pr', 7, 'pipeline-fix'], ['dispatchFix', 7]]);
});

test('a PR that would be ready but is behind its base (compare API) gets a branch update instead (final review I8)', async () => {
  const plain = fakeDeps({ prs: [basePr()], comments: verdictComment('accepted'), behindBy: 2 });
  const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, plain.deps);
  assert.deepEqual(r.actions.map((a) => [a.action, a.reason]), [['update', 'behind base']]);
  assert.deepEqual(plain.compares, [[REPO, 'main', HEAD]]);
  assert.deepEqual(plain.calls, [['updateBranch', 7]]);
  const labelled = fakeDeps({ prs: [basePr({ labels: ['ready'] })], comments: verdictComment('accepted'), behindBy: 1 });
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, labelled.deps);
  assert.deepEqual(labelled.calls, [['removeLabel', 'pr', 7, 'ready'], ['updateBranch', 7]]);
  const locked = fakeDeps({ prs: [basePr({ labels: ['ready'] })], comments: verdictComment('accepted'), behindBy: 1, issue: issue(['pipeline', 'pipeline-working'], lockAt('2026-10-07T09:30:00Z')) });
  const w = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, locked.deps);
  assert.equal(w.actions[0].action, 'wait');
  assert.deepEqual(locked.calls, []);
});

test('a ready PR that is not behind stays ready; already-ready is checked too', async () => {
  const current = fakeDeps({ prs: [basePr({ labels: ['ready'] })], comments: verdictComment('accepted') });
  const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, current.deps);
  assert.equal(r.actions[0].action, 'already-ready');
  assert.deepEqual([current.compares, current.calls], [[[REPO, 'main', HEAD]], []]);
});

test('a sampled PR gets pipeline-score dispatched after the ready label; others do not; a failed dispatch changes nothing', async () => {
  const sampled = basePr({ body: 'Fixes #8', headRefName: 'pipeline/8-x' });
  const a = fakeDeps({ prs: [sampled], comments: verdictComment('accepted'), issue: { number: 8, labels: ['pipeline'], comments: [] } });
  a.deps.dispatchScore = (n) => a.calls.push(['dispatchScore', n]);
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, a.deps);
  assert.deepEqual(a.calls.slice(-2), [['addLabel', 'pr', 7, 'ready'], ['dispatchScore', 7]]);

  const b = fakeDeps({ prs: [basePr()], comments: verdictComment('accepted') });
  b.deps.dispatchScore = (n) => b.calls.push(['dispatchScore', n]);
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, b.deps);
  assert.ok(!b.calls.some((c) => c[0] === 'dispatchScore'));

  const c = fakeDeps({ prs: [sampled], comments: verdictComment('accepted'), issue: { number: 8, labels: ['pipeline'], comments: [] } });
  c.deps.dispatchScore = () => { throw new Error('HTTP 403'); };
  const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, c.deps);
  assert.equal(r.actions[0].action, 'ready');
  assert.ok(r.actions[0].done.includes('score dispatch failed: HTTP 403'));
  assert.ok(!r.actions[0].done.includes('dispatch pipeline-score'), 'a failed dispatch is not recorded as done');
});

test('a successful score dispatch is recorded as done; a dry run says "would"', async () => {
  const sampled = basePr({ body: 'Fixes #8', headRefName: 'pipeline/8-x' });
  const issue = { number: 8, labels: ['pipeline'], comments: [] };
  const ok = fakeDeps({ prs: [sampled], comments: verdictComment('accepted'), issue });
  ok.deps.dispatchScore = (n) => ok.calls.push(['dispatchScore', n]);
  const okRun = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, ok.deps);
  assert.ok(okRun.actions[0].done.includes('dispatch pipeline-score'));
  const dry = fakeDeps({ prs: [sampled], comments: verdictComment('accepted'), issue });
  dry.deps.dispatchScore = () => { throw new Error('must not run'); };
  const dryRun = await runReady({ repo: REPO, config, now: NOW, run: 'local', dryRun: true }, dry.deps);
  assert.ok(dryRun.actions[0].done.includes('would dispatch pipeline-score'));
});

test('the ready report carries the run summary from run.json at the head SHA', async () => {
  const bodies = [];
  const runJsonCalls = [];
  const { deps } = fakeDeps({ prs: [basePr()], comments: verdictComment('accepted') });
  deps.comment = (kind, n, body) => bodies.push([kind, body]);
  deps.runJson = (repo, sha, key) => { runJsonCalls.push([repo, sha, key]); return { version: 1, runs: [{ kind: 'ship', seconds: 1800, tokens: { input: 1000, output: 1000, cacheRead: 8000, cacheWrite: 0 }, usd: 2.5 }] }; };
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
  assert.deepEqual(runJsonCalls, [[REPO, HEAD, '5']]);
  assert.match(bodies[0][1], /\nRun: 1 run \(1 ship, 0 fix\), 30 min, 10k tokens \(80% cache reads\), \$2\.50\n/);
});

test('a missing or broken run.json leaves the report without a run line and the PR still ready', async () => {
  for (const runJson of [() => null, () => { throw new Error('boom'); }, () => ({ version: 1, runs: 'nope' }), () => ({ runs: [null] })]) {
    const bodies = [];
    const { deps, calls } = fakeDeps({ prs: [basePr()], comments: verdictComment('accepted') });
    deps.comment = (kind, n, body) => { bodies.push(body); calls.push(['comment', kind, n]); };
    deps.runJson = runJson;
    const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
    assert.equal(r.actions[0].action, 'ready');
    assert.doesNotMatch(bodies[0], /\nRun: /);
    assert.ok(calls.some((c) => c[0] === 'addLabel' && c[3] === 'ready'));
  }
});

test('a branch whose key is not a plain id is skipped before run.json is looked up', async () => {
  const runJsonCalls = [];
  const { deps, calls } = fakeDeps({ prs: [basePr({ headRefName: 'pipeline/../../secrets' }), basePr({ number: 8, headRefName: 'pipeline/5%2f..-x' })], comments: verdictComment('accepted') });
  deps.runJson = (...args) => { runJsonCalls.push(args); return null; };
  const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
  assert.deepEqual(r.actions, []);
  assert.deepEqual(runJsonCalls, []);
  assert.deepEqual(calls, []);
});

const reviewing = (over = {}) => basePr({ statusCheckRollup: [run('test', 'SUCCESS'), { __typename: 'CheckRun', name: 'pipeline-review', status: 'IN_PROGRESS', conclusion: null }], ...over });

test('a PR behind its base (compare API) while its review still runs gets the base now, so the review is paid for once', async () => {
  const behind = fakeDeps({ prs: [reviewing()], behindBy: 2 });
  const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, behind.deps);
  assert.deepEqual(r.actions.map((a) => [a.action, a.reason, a.done]), [['update', 'behind base', ['update branch']]]);
  assert.deepEqual([behind.compares, behind.calls], [[[REPO, 'main', HEAD]], [['updateBranch', 7]]]);
  const current = fakeDeps({ prs: [reviewing()] });
  const c = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, current.deps);
  assert.deepEqual([c.actions[0].action, c.actions[0].reason, current.calls], ['wait', 'not success yet: pipeline-review', []]);
  // The lock of a run that is still pushing holds the update back, as it does for a green PR.
  const locked = fakeDeps({ prs: [reviewing()], behindBy: 2, issue: issue(['pipeline', 'pipeline-working'], lockAt('2026-10-07T09:30:00Z')) });
  const l = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, locked.deps);
  assert.deepEqual([l.actions[0].reason, locked.calls], ['fix run in progress (pipeline-working on issue 5)', []]);
  // A PR that needs a fix is not compared: the fix run brings the base in, and an update here
  // would pay for a review of a head the fix is about to replace.
  const fixing = fakeDeps({ prs: [basePr({ statusCheckRollup: [run('test', 'SUCCESS'), run('pipeline-review', 'FAILURE')] })], comments: revision, behindBy: 2 });
  const f = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, fixing.deps);
  assert.deepEqual([f.actions[0].action, fixing.compares, fixing.calls], ['fix', [], [['addLabel', 'pr', 7, 'pipeline-fix'], ['dispatchFix', 7]]]);
});

test('a waiting PR that GitHub cannot merge cleanly, or has not judged yet, is left to wait and is not compared', async () => {
  // update-branch answers 422 on a conflict, which would turn a wait into an error on every run.
  for (const mergeable of ['CONFLICTING', 'UNKNOWN']) {
    const { deps, calls, compares } = fakeDeps({ prs: [reviewing({ mergeable })], behindBy: 2 });
    const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
    assert.deepEqual([r.actions[0].action, compares, calls], ['wait', [], []], mergeable);
  }
});

test('a step that fails is not listed as done', async () => {
  const { deps } = fakeDeps({ prs: [basePr()], comments: verdictComment('accepted') });
  deps.addLabel = () => { throw new Error('Resource not accessible by personal access token'); };
  const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
  assert.deepEqual(r.actions, [{ pr: 7, action: 'error', reason: 'Resource not accessible by personal access token', done: ['comment on PR 7', 'comment on issue 5'] }]);
});

const waitingRoutes = () => ({
  [`pr list --repo ${REPO} --state open --limit 500 --json number,headRefName,isCrossRepository,isDraft`]: [{ number: 7, headRefName: 'pipeline/5-x', isCrossRepository: false, isDraft: false }],
  [`pr view 7 --repo ${REPO} --json ${PR_CHECKS_FIELDS}`]: basePr({ mergeable: 'UNKNOWN', statusCheckRollup: [run('test', 'SUCCESS'), { __typename: 'CheckRun', name: 'pipeline-review', status: 'IN_PROGRESS', conclusion: null }] }),
  [`api --paginate --slurp repos/${REPO}/issues/7/comments`]: [[]],
});

test('the CLI reads each pull request with its checks through ISSUE_PIPELINE_CHECKS_TOKEN, and makes every other call with GH_TOKEN', () => {
  const dir = fakeGh(waitingRoutes());
  const { root } = makeRepoWithOrigin({ '.claude/pipeline.json': JSON.stringify({ tracker: { type: 'github' }, ciChecks: ['test'] }) });
  const r = runCli(['ready', '--repo', REPO, '--repo-root', root, '--dry-run'], { env: { PATH: `${dir}:${process.env.PATH}`, GH_TOKEN: 'pipeline-token', ISSUE_PIPELINE_CHECKS_TOKEN: 'workflow-token' } });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json().actions.map((a) => [a.pr, a.action]), [[7, 'wait']]);
  assert.deepEqual(ghTokens(dir), ['pipeline-token', 'workflow-token', 'pipeline-token']);
});

test('the CLI labels a conflicting PR and starts its fix run by dispatching pipeline-ship with its number', () => {
  const dir = fakeGh({
    ...waitingRoutes(),
    [`pr view 7 --repo ${REPO} --json ${PR_CHECKS_FIELDS}`]: basePr({ body: 'no link', mergeable: 'CONFLICTING', statusCheckRollup: [run('test', 'SUCCESS')] }),
    [`workflow run pipeline-ship.yml --repo ${REPO} -f pr=7`]: '',
    [`pr edit 7 --repo ${REPO} --add-label pipeline-fix`]: '',
  });
  const { root } = makeRepoWithOrigin({ '.claude/pipeline.json': JSON.stringify({ tracker: { type: 'github' }, ciChecks: ['test'] }) });
  const r = runCli(['ready', '--repo', REPO, '--repo-root', root], { env: { PATH: `${dir}:${process.env.PATH}` } });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json().actions, [{ pr: 7, action: 'fix', reason: 'conflict', done: ['add label pipeline-fix', 'dispatch fix run'] }]);
  assert.deepEqual(ghCalls(dir).slice(-2), [`pr edit 7 --repo ${REPO} --add-label pipeline-fix`, `workflow run pipeline-ship.yml --repo ${REPO} -f pr=7`]);
});

test('without ISSUE_PIPELINE_CHECKS_TOKEN, or with it empty, the pull request read uses GH_TOKEN like every other call', () => {
  for (const checks of [undefined, '']) {
    const dir = fakeGh(waitingRoutes());
    const { root } = makeRepoWithOrigin({ '.claude/pipeline.json': JSON.stringify({ tracker: { type: 'github' }, ciChecks: ['test'] }) });
    const r = runCli(['ready', '--repo', REPO, '--repo-root', root, '--dry-run'], { env: { PATH: `${dir}:${process.env.PATH}`, GH_TOKEN: 'pipeline-token', ISSUE_PIPELINE_CHECKS_TOKEN: checks } });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(ghTokens(dir), ['pipeline-token', 'pipeline-token', 'pipeline-token']);
  }
});

// The review loop's cap (2026-12-18-review-round-cap-amendment.md). A round is a head whose newest
// verdict is revision-needed; the last of these heads is the pull request's current one.
const blocking = { file: 'src/list.ts', line: 12, severity: 'Important', kind: 'unambiguous', problem: 'off by one', impact: 'last item hidden', correction: 'use <= in the loop bound' };
const nit = { ...blocking, line: 1, severity: 'Minor', problem: 'unused import', impact: 'none', correction: 'remove it' };
const verdictAt = (id, head, verdict, findings) => normalizeComments([{
  id, user: { login: 'github-actions[bot]' }, author_association: 'NONE', created_at: `2026-10-07T0${id}:00:00Z`,
  body: formatVerdictBody({ verdict, head, findings, diffRisk: [], marker: `**[issue-pipeline]** verdict · 2026-10-07T0${id}:00:00Z · local` }),
}])[0];
const revisionRoundsOn = (n) => Array.from({ length: n }, (_, i) => verdictAt(i + 1, i === n - 1 ? HEAD : 'bcdef'[i].repeat(40), 'revision-needed', [blocking, nit]));
const idle = () => issue(['pipeline']);
const CAP_LINE = `Review verdict on PR #7: revision needed again at head \`${HEAD.slice(0, 7)}\`. The review has asked for a revision on 4 heads of this pull request and \`maxFixRounds\` is 3, so no fix run starts until you say so.`;
const CAP_ASK = 'Reply here with what the fix run should do; a fix run on PR #7 then applies it. A finding left as it is comes up again in the next review, so to end the loop without a fix, merge or close the pull request yourself. Nothing is changed until you reply.';

test('the third revision-needed head still gets a fix run; the fourth goes to the owner and never gets pipeline-fix', async () => {
  const third = fakeDeps({ prs: [reviewRed()], comments: revisionRoundsOn(3), issue: idle() });
  const t = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, third.deps);
  assert.deepEqual([t.actions[0].action, t.actions[0].reason], ['fix', 'review']);
  assert.deepEqual(third.calls, [['removeLabel', 'pr', 7, 'ready'], ['addLabel', 'pr', 7, 'pipeline-fix'], ['dispatchFix', 7]]);

  const bodies = [];
  const fourth = fakeDeps({ prs: [reviewRed()], comments: revisionRoundsOn(4), issue: idle() });
  const post = fourth.deps.comment;
  fourth.deps.comment = (kind, n, body) => { bodies.push(body); post(kind, n, body); };
  const f = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, fourth.deps);
  assert.deepEqual(f.actions.map((a) => [a.pr, a.action, a.reason]), [[7, 'needs-decision', 'review: fix round cap reached (maxFixRounds 3)']]);
  assert.deepEqual(fourth.calls, [
    ['removeLabel', 'pr', 7, 'ready'],
    ['comment', 'issue', 5, '**[issue-pipeline]** blocked · 2026-10-07T10:00:00Z · local'],
    ['addLabel', 'issue', 5, 'needs-decision'],
  ]);
  assert.equal(bodies[0].split('\n')[2], CAP_LINE);
  assert.match(bodies[0], /### 1\. src\/list\.ts:12 — off by one\n\*\*Impact:\*\* last item hidden\n\*\*Correction:\*\* use <= in the loop bound/);
  assert.doesNotMatch(bodies[0], /unused import/, 'Minor findings stay on the pull request');
});

test('the cap\'s comment is posted once per head, and a lower maxFixRounds moves the cap', async () => {
  const posted = asComment(9, `**[issue-pipeline]** blocked · 2026-10-07T10:00:00Z · local\n\n${CAP_LINE}`);
  const again = fakeDeps({ prs: [reviewRed({ labels: [] })], comments: revisionRoundsOn(4), issue: issue(['pipeline', 'needs-decision'], posted) });
  const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, again.deps);
  assert.deepEqual([r.actions[0].action, again.calls], ['needs-decision', []]);
  const strict = validateConfig({ tracker: { type: 'github' }, ciChecks: ['test'], mergeDeploys: false, maxFixRounds: 1 });
  const second = fakeDeps({ prs: [reviewRed({ labels: [] })], comments: revisionRoundsOn(2), issue: idle() });
  await runReady({ repo: REPO, config: strict, now: NOW, run: 'local' }, second.deps);
  assert.deepEqual(second.calls.map((c) => c.slice(0, 3)), [['comment', 'issue', 5], ['addLabel', 'issue', 5]]);
});

test('a capped pull request with no linked issue gets the comment itself, and a fresh lock holds the cap back like any decision', async () => {
  const unlinked = fakeDeps({ prs: [reviewRed({ labels: [], body: 'no link' })], comments: revisionRoundsOn(4) });
  unlinked.deps.fetchIssue = () => { throw new Error('should not fetch'); };
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, unlinked.deps);
  assert.deepEqual(unlinked.calls, [['comment', 'pr', 7, '**[issue-pipeline]** blocked · 2026-10-07T10:00:00Z · local']]);
  const working = fakeDeps({ prs: [reviewRed()], comments: revisionRoundsOn(4), issue: issue(['pipeline', 'pipeline-working'], lockAt('2026-10-07T09:30:00Z')) });
  const w = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, working.deps);
  assert.deepEqual([w.actions[0].action, working.calls], ['wait', []]);
});

test('heads that ended accepted or went to the owner are not rounds, so the cap is not reached by them', async () => {
  const mixed = [
    verdictAt(1, 'b'.repeat(40), 'revision-needed', [blocking]),
    verdictAt(2, 'c'.repeat(40), 'accepted', []),
    verdictAt(3, 'd'.repeat(40), 'human-decision-needed', [judgmentFinding]),
    verdictAt(4, 'e'.repeat(40), 'revision-needed', [blocking]),
    verdictAt(5, HEAD, 'revision-needed', [blocking]),
  ];
  const { deps, calls } = fakeDeps({ prs: [reviewRed({ labels: [] })], comments: mixed, issue: idle() });
  const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
  assert.deepEqual([r.actions[0].action, calls], ['fix', [['addLabel', 'pr', 7, 'pipeline-fix'], ['dispatchFix', 7]]]);
});

test('blockedBody keeps its text for a human decision and says what happened when the cap is reached', () => {
  const marker = '**[issue-pipeline]** blocked · 2026-10-07T10:00:00Z · local';
  const pr = basePr();
  const judged = blockedBody({ pr, findings: [{ ...judgmentFinding, options: ['hide', 'delete'], recommendation: 'hide' }], reason: 'review: human decision needed', marker });
  assert.equal(judged, [
    marker, '',
    `Review verdict on PR #7: human decision needed at head \`${HEAD.slice(0, 7)}\`.`, '',
    '### 1. src/list.ts:40 — archive deletes', '**Impact:** data loss', '**Correction:** decide', '**Options:** hide, delete', '**Recommendation:** hide', '',
    'Reply here with your decision; a fix run on PR #7 then applies it. Nothing is changed until you do.',
  ].join('\n'));
  assert.match(blockedBody({ pr, findings: [], reason: 'no verdict comment for this head SHA', marker }), /\n\nReason: no verdict comment for this head SHA\.\n\n/);
  const capped = blockedBody({ pr, findings: [blocking], reason: 'review: fix round cap reached (maxFixRounds 3)', cap: { rounds: 4, max: 3 }, marker });
  assert.equal(capped, [
    marker, '',
    CAP_LINE, '',
    '### 1. src/list.ts:12 — off by one', '**Impact:** last item hidden', '**Correction:** use <= in the loop bound', '',
    CAP_ASK,
  ].join('\n'));
  // After a reply has started more runs, the comment gives the number of rounds there have been.
  assert.match(blockedBody({ pr, findings: [blocking], reason: 'x', cap: { rounds: 6, max: 3 }, marker }), /on 6 heads of this pull request and `maxFixRounds` is 3,/);
});

// The limit on fix runs of every kind (2026-12-22-fix-run-limit-amendment.md). Each run leaves its lock
// comment on the linked issue and ends with a report.
const rawFixRuns = (n) => Array.from({ length: n }, (_, i) => [
  ['lock', `2026-10-07T0${i + 1}:00:00Z`, 'Fix run started — lane github, mode auto, PR #7.'],
  ['report', `2026-10-07T0${i + 1}:30:00Z`, 'Fix run finished on PR #7.'],
]).flat().map(([kind, at, text], i) => ({ id: 100 + i, user: { login: 'claude[bot]' }, author_association: 'NONE', created_at: at, body: `**[issue-pipeline]** ${kind} · ${at} · local\n\n${text}` }));
const fixRunsOn = (n) => normalizeComments(rawFixRuns(n));
const ownerReply = (at) => normalizeComments([{ id: 200, user: { login: 'someone' }, author_association: 'OWNER', created_at: at, body: 'update the snapshot' }]);
const redCi = (over = {}) => basePr({ statusCheckRollup: [run('test', 'FAILURE'), run('pipeline-review', 'SUCCESS')], ...over });
const conflicting = (over = {}) => basePr({ mergeable: 'CONFLICTING', ...over });
const LIMIT_LINE = `No fix run starts on PR #7 at head \`${HEAD.slice(0, 7)}\` until you say so: 3 have started and \`maxFixRounds\` is 3.`;
const LIMIT_ASK = 'Reply here with what the fix run should do; a fix run on PR #7 then applies it. To end this without a fix, merge or close the pull request yourself. Nothing is changed until you reply.';

test('after maxFixRounds fix runs, no other is paid for: red CI, a conflict and a verdict go to the owner', async () => {
  for (const [pr, comments, open] of [
    [redCi({ labels: ['ready'] }), verdictComment('accepted'), 'Reason: fix run limit reached (maxFixRounds 3), still open: failed checks (test).'],
    [conflicting({ labels: ['ready'] }), verdictComment('accepted'), 'Reason: fix run limit reached (maxFixRounds 3), still open: a conflict with the base.'],
    [reviewRed(), [verdictAt(1, HEAD, 'revision-needed', [blocking, nit])], '### 1. src/list.ts:12 — off by one'],
  ]) {
    const bodies = [];
    const { deps, calls } = fakeDeps({ prs: [pr], comments, issue: issue(['pipeline'], fixRunsOn(3)) });
    const post = deps.comment;
    deps.comment = (kind, n, body) => { bodies.push(body); post(kind, n, body); };
    const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
    assert.deepEqual(calls, [
      ['removeLabel', 'pr', 7, 'ready'],
      ['comment', 'issue', 5, '**[issue-pipeline]** blocked · 2026-10-07T10:00:00Z · local'],
      ['addLabel', 'issue', 5, 'needs-decision'],
    ], open);
    assert.deepEqual([r.actions[0].action, r.actions[0].reason.startsWith('fix run limit reached (maxFixRounds 3)')], ['needs-decision', true]);
    const lines = bodies[0].split('\n');
    assert.deepEqual([lines[2], lines[4], lines.at(-1)], [LIMIT_LINE, open, LIMIT_ASK]);
    assert.doesNotMatch(bodies[0], /unused import/, 'Minor findings stay on the pull request');
  }
});

test('below the limit a fix run starts, and at the limit the owner\'s new reply starts one more', async () => {
  const start = [['addLabel', 'pr', 7, 'pipeline-fix'], ['dispatchFix', 7]];
  for (const comments of [fixRunsOn(2), [...fixRunsOn(3), ...ownerReply('2026-10-07T08:00:00Z')]]) {
    const { deps, calls } = fakeDeps({ prs: [redCi()], comments: verdictComment('accepted'), issue: issue(['pipeline'], comments) });
    await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
    assert.deepEqual(calls, start);
  }
  // A reply the third run has already answered starts nothing.
  const answered = fakeDeps({ prs: [redCi()], comments: verdictComment('accepted'), issue: issue(['pipeline'], [...fixRunsOn(3), ...ownerReply('2026-10-07T03:10:00Z')]) });
  const r = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, answered.deps);
  assert.equal(r.actions[0].action, 'needs-decision');
});

test('the limit does not question a run that was already asked for', async () => {
  // Its lock comment counts as soon as it is posted, and pipeline-fix comes off only after that.
  const { deps, calls } = fakeDeps({ prs: [redCi({ labels: ['pipeline-fix'] })], comments: verdictComment('accepted'), issue: issue(['pipeline'], fixRunsOn(3)) });
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
  assert.deepEqual(calls, []);
});

test('the limit\'s comment is posted once per head', async () => {
  const posted = asComment(9, `**[issue-pipeline]** blocked · 2026-10-07T10:00:00Z · local\n\n${LIMIT_LINE}`);
  const { deps, calls } = fakeDeps({ prs: [redCi()], comments: verdictComment('accepted'), issue: issue(['pipeline'], [...fixRunsOn(3), ...posted]) });
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, deps);
  assert.deepEqual(calls, [['addLabel', 'issue', 5, 'needs-decision']]);
});

test('the CLI counts the fix runs on the issue as GitHub returns it, and starts none at the limit', () => {
  const dir = fakeGh({
    ...waitingRoutes(),
    [`pr view 7 --repo ${REPO} --json ${PR_CHECKS_FIELDS}`]: conflicting({ statusCheckRollup: [run('test', 'SUCCESS')] }),
    [`api --paginate --slurp repos/${REPO}/issues/7/comments`]: [[]],
    [`api repos/${REPO}/issues/5`]: { number: 5, title: 't', body: '', state: 'open', user: { login: 'someone' }, author_association: 'OWNER', labels: [{ name: 'pipeline' }] },
    [`api --paginate --slurp repos/${REPO}/issues/5/comments`]: [rawFixRuns(3)],
    [`api repos/${REPO}/issues/5/dependencies/blocked_by`]: [],
    [`api repos/${REPO}/issues/5/sub_issues`]: [],
  });
  const { root } = makeRepoWithOrigin({ '.claude/pipeline.json': JSON.stringify({ tracker: { type: 'github' }, ciChecks: ['test'] }) });
  const r = runCli(['ready', '--repo', REPO, '--repo-root', root, '--dry-run'], { env: { PATH: `${dir}:${process.env.PATH}` } });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json().actions, [{
    pr: 7, action: 'needs-decision', reason: 'fix run limit reached (maxFixRounds 3), still open: a conflict with the base',
    done: ['would comment on issue 5', 'would add label needs-decision'],
  }]);
});

test('at the limit, a review that is still running is waited for, so the owner is asked once and with its findings', async () => {
  const reviewing = { __typename: 'CheckRun', name: 'pipeline-review', status: 'IN_PROGRESS', conclusion: null };
  const red = (review, labels = []) => basePr({ labels, statusCheckRollup: [run('test', 'FAILURE'), review] });
  const early = fakeDeps({ prs: [red(reviewing, ['ready'])], issue: issue(['pipeline'], fixRunsOn(3)) });
  const e = await runReady({ repo: REPO, config, now: NOW, run: 'local' }, early.deps);
  assert.deepEqual([e.actions[0].action, e.actions[0].reason], ['wait', 'fix run limit reached (maxFixRounds 3), and pipeline-review is still running']);
  assert.deepEqual(early.calls, [['removeLabel', 'pr', 7, 'ready']]);

  // The review ends on the same head. A comment about red CI alone would have kept this one from being posted.
  const bodies = [];
  const late = fakeDeps({ prs: [red(run('pipeline-review', 'FAILURE'))], comments: verdictComment('human-decision-needed', [judgmentFinding]), issue: issue(['pipeline'], fixRunsOn(3)) });
  late.deps.comment = (kind, n, body) => bodies.push(body);
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, late.deps);
  assert.equal(bodies.length, 1);
  assert.match(bodies[0], /archive deletes/);

  // Below the limit nothing changes: red CI gets its fix run while the review runs.
  const below = fakeDeps({ prs: [red(reviewing)], issue: issue(['pipeline'], fixRunsOn(2)) });
  await runReady({ repo: REPO, config, now: NOW, run: 'local' }, below.deps);
  assert.deepEqual(below.calls, [['addLabel', 'pr', 7, 'pipeline-fix'], ['dispatchFix', 7]]);
});
