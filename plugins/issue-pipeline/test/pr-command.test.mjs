import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIX_PR_FIELDS } from '../skills/ship/scripts/lib/github.mjs';
import { runCli } from './helpers/cli.mjs';
import { fakeGh, ghCalls, ghTokens } from './helpers/fake-gh.mjs';

const REPO = 'o/r';
const pr = { number: 35, headRefName: 'pipeline/15-archive', labels: [{ name: 'pipeline-fix' }], statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', conclusion: 'SUCCESS' }] };
const routes = () => ({ [`pr view 35 --repo ${REPO} --json ${FIX_PR_FIELDS}`]: pr });

test('FIX_PR_FIELDS holds every field fix mode reads, the checks among them', () => {
  for (const field of ['number', 'url', 'headRefName', 'headRefOid', 'baseRefName', 'labels', 'mergeable', 'statusCheckRollup', 'comments', 'reviews', 'body', 'isCrossRepository']) {
    assert.ok(FIX_PR_FIELDS.split(',').includes(field), field);
  }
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
