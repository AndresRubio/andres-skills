import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIX_PR_FIELDS } from '../skills/ship/scripts/lib/github.mjs';
import { runCli } from './helpers/cli.mjs';
import { fakeGh, ghCalls, ghTokens } from './helpers/fake-gh.mjs';
import { read } from './helpers/skill.mjs';

const REPO = 'o/r';
const pr = { number: 35, headRefName: 'pipeline/15-archive', labels: [{ name: 'pipeline-fix' }], statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', conclusion: 'SUCCESS' }] };
const routes = () => ({ [`pr view 35 --repo ${REPO} --json ${FIX_PR_FIELDS}`]: pr });

// The fields `gh pr view --json` offers, from its own error message (gh 2.x).
const GH_PR_FIELDS = 'additions assignees author autoMergeRequest baseRefName baseRefOid body changedFiles closed closedAt closingIssuesReferences comments commits createdAt deletions files fullDatabaseId headRefName headRefOid headRepository headRepositoryOwner id isCrossRepository isDraft labels latestReviews maintainerCanModify mergeCommit mergeStateStatus mergeable mergedAt mergedBy milestone number potentialMergeCommit projectCards projectItems reactionGroups reviewDecision reviewRequests reviews state statusCheckRollup title updatedAt url'.split(' ');

test('the pr command asks gh for every pull request field that fix.md names', () => {
  const fix = read('stages/fix.md');
  const named = GH_PR_FIELDS.filter((field) => fix.includes(`\`${field}\``) || fix.includes(`<${field}>`));
  // fix.md names this one in prose, as the place where NUMBER comes from.
  assert.match(fix, /the issue number in the body's `Fixes #N`/);
  named.push('body');
  assert.ok(named.includes('statusCheckRollup') && named.includes('mergeable'), `found only ${named}`);
  const asked = FIX_PR_FIELDS.split(',');
  assert.deepEqual(named.filter((field) => !asked.includes(field)), []);
});

test('pr reads the pull request with its checks in one call, through ISSUE_PIPELINE_CHECKS_TOKEN', () => {
  const dir = fakeGh(routes());
  const r = runCli(['pr', '35', '--repo', REPO], { env: { PATH: `${dir}:${process.env.PATH}`, GH_TOKEN: 'app-token', ISSUE_PIPELINE_CHECKS_TOKEN: 'workflow-token' } });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json(), { ...pr, labels: ['pipeline-fix'] });
  assert.deepEqual(ghCalls(dir), [`pr view 35 --repo ${REPO} --json ${FIX_PR_FIELDS}`]);
  assert.deepEqual(ghTokens(dir), ['workflow-token']);
});

test('pr without ISSUE_PIPELINE_CHECKS_TOKEN, or with it empty, reads with the login gh has', () => {
  for (const checks of [undefined, '']) {
    const dir = fakeGh(routes());
    const r = runCli(['pr', '35', '--repo', REPO], { env: { PATH: `${dir}:${process.env.PATH}`, GH_TOKEN: 'app-token', ISSUE_PIPELINE_CHECKS_TOKEN: checks } });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(ghTokens(dir), ['app-token']);
  }
});

test('pr refuses a number that is not a positive integer, and a repo that is not owner/name', () => {
  const dir = fakeGh(routes());
  for (const args of [['pr', 'x', '--repo', REPO], ['pr', '0', '--repo', REPO], ['pr', '35', '--repo', 'not a repo']]) {
    const r = runCli(args, { env: { PATH: `${dir}:${process.env.PATH}` } });
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
  }
  assert.deepEqual(ghCalls(dir), []);
});

test('pr passes on a failed read as an error, without trying another token', () => {
  const dir = fakeGh({ [`pr view 35 --repo ${REPO} --json ${FIX_PR_FIELDS}`]: { __ghError: 'GraphQL: Resource not accessible by integration' } });
  const r = runCli(['pr', '35', '--repo', REPO], { env: { PATH: `${dir}:${process.env.PATH}`, GH_TOKEN: 'app-token', ISSUE_PIPELINE_CHECKS_TOKEN: 'workflow-token' } });
  assert.notEqual(r.code, 0);
  assert.match(r.stdout + r.stderr, /Resource not accessible by integration/);
  assert.deepEqual(ghTokens(dir), ['workflow-token']);
});
