import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runPostmergeDispatch, postmergeStatus, leftNoComment } from '../skills/ship/scripts/lib/postmerge-run.mjs';
import { formatPostmergeBody, parsePostmergeBody } from '../skills/ship/scripts/lib/postmerge.mjs';
import { formatVerdictBody } from '../skills/ship/scripts/lib/verdict.mjs';
import { formatMarker } from '../skills/ship/scripts/lib/marker.mjs';
import { validateConfig } from '../skills/ship/scripts/lib/config.mjs';
import { normalizeComments, MERGED_PR_FIELDS } from '../skills/ship/scripts/lib/github.mjs';
import { runCli } from './helpers/cli.mjs';
import { fakeGh, ghCalls } from './helpers/fake-gh.mjs';
import { makeRepoWithOrigin, tempDir } from './helpers/git.mjs';

const REPO = 'o/r';
const NOW = new Date('2026-12-21T10:00:00Z');
const MERGE = 'c'.repeat(40);
const HEAD = 'a'.repeat(40);
const config = validateConfig({ tracker: { type: 'github' }, postMergeReview: true });
const pr = (number, over = {}) => ({
  number, state: 'MERGED', mergedAt: '2026-12-21T09:00:00Z', mergeCommit: { oid: MERGE },
  headRefName: `pipeline/${number}-x`, headRefOid: HEAD, isCrossRepository: false, ...over,
});
const api = (id, body, at = '2026-12-21T09:30:00Z', login = 'claude[bot]') => ({ id, user: { login }, author_association: 'NONE', created_at: at, body });
const posted = (over = {}) => formatPostmergeBody({ marker: formatMarker('postmerge', { now: NOW, run: 'local' }), mergeCommit: MERGE, head: HEAD, verdict: 'accepted', ...over });
const reviewed = (id, over) => api(id, posted(over));
const failed = (id, at) => api(id, posted({ reason: 'the install failed' }), at);

function fakeDeps(prs, comments = {}, over = {}) {
  const dispatched = [];
  return { dispatched, deps: { listMerged: () => prs, comments: (n) => normalizeComments(comments[n] ?? []), dispatch: (n) => dispatched.push(n), ...over } };
}

test('the dispatch picks merged pipeline pull requests inside the window that are not settled', () => {
  const { deps, dispatched } = fakeDeps([
    pr(9),
    pr(7),
    pr(1, { isCrossRepository: true }),
    pr(2, { headRefName: 'pipeline/no-key' }),
    pr(3, { headRefName: 'feature/x' }),
    pr(4, { mergedAt: '2026-12-18T09:59:59Z' }),
    pr(5),
    pr(6),
    pr(8),
  ], {
    5: [reviewed(1)],
    6: [failed(1), failed(2)],
    7: [failed(1)],
    8: [reviewed(1, { mergeCommit: 'd'.repeat(40) })],
  });
  const r = runPostmergeDispatch({ config, now: NOW }, deps);
  assert.deepEqual(dispatched, [7, 8, 9]);
  assert.deepEqual(r, { dispatched: [7, 8, 9].map((n) => ({ pr: n, done: 'dispatched pipeline-postmerge' })), settled: [5, 6], errors: [] });
});

test('nothing is read or dispatched when the field is off, absent, or the pipeline is disabled', () => {
  const untouched = { listMerged: () => { throw new Error('must not list'); } };
  for (const raw of [{}, { postMergeReview: false }, { postMergeReview: true, enabled: false }]) {
    const r = runPostmergeDispatch({ config: validateConfig({ tracker: { type: 'github' }, ...raw }), now: NOW }, untouched);
    assert.deepEqual(r, { dispatched: [], settled: [], errors: [], disabled: true }, JSON.stringify(raw));
  }
});

test('a dry run dispatches nothing and says what it would do', () => {
  const { deps, dispatched } = fakeDeps([pr(7)]);
  assert.deepEqual(runPostmergeDispatch({ config, now: NOW, dryRun: true }, deps).dispatched, [{ pr: 7, done: 'would dispatch pipeline-postmerge' }]);
  assert.deepEqual(dispatched, []);
});

test('comments that cannot be read and a dispatch that fails are reported, and the rest go on', () => {
  const { deps, dispatched } = fakeDeps([pr(1), pr(2), pr(3)]);
  const r = runPostmergeDispatch({ config, now: NOW }, {
    ...deps,
    comments: (n) => { if (n === 1) throw new Error('HTTP 502'); return []; },
    dispatch: (n) => { if (n === 2) throw Object.assign(new Error('Command failed'), { stderr: 'could not find any workflows named pipeline-postmerge.yml\n' }); deps.dispatch(n); },
  });
  assert.deepEqual(dispatched, [3]);
  assert.deepEqual(r.errors, [{ pr: 1, error: 'HTTP 502' }, { pr: 2, error: 'could not find any workflows named pipeline-postmerge.yml' }]);
});

test('postmergeStatus: a merged, unsettled pipeline pull request is reviewed; anything else ends the job, with the reason', () => {
  const status = (p, comments = []) => postmergeStatus({ pr: p, comments: normalizeComments(comments) });
  assert.deepEqual(status(pr(7)), { review: true, reason: null });
  assert.deepEqual(status(pr(7), [failed(1)]), { review: true, reason: null });
  assert.deepEqual(status(pr(7, { mergedAt: '2026-01-01T00:00:00Z' })), { review: true, reason: null }, 'the window belongs to the dispatch');
  assert.deepEqual(status(pr(7), [reviewed(1)]), { review: false, reason: 'already reviewed after the merge' });
  assert.deepEqual(status(pr(7), [failed(1), failed(2)]), { review: false, reason: 'dropped after 2 failed tries' });
  assert.deepEqual(status(pr(7, { state: 'OPEN', mergeCommit: null })), { review: false, reason: 'not merged' });
});

test("leftNoComment looks at this attempt's own time, so a retry that crashed is not covered by the first try's comment", () => {
  const since = '2026-12-21T09:30:00Z';
  const left = (...comments) => leftNoComment({ pr: pr(7), comments: normalizeComments(comments), since });
  assert.equal(left(), true);
  assert.equal(left(failed(1, '2026-12-21T09:29:59Z')), true, "the first try's comment");
  assert.equal(left(failed(1, '2026-12-21T09:30:00Z')), false, "this attempt's comment");
  assert.equal(left(reviewed(1)), false);
  assert.equal(left(api(1, posted().replace(/<!--.*$/, ''))), true, 'a comment without its tag counts as none');
  assert.equal(left(failed(1, '2026-12-21T08:00:00Z'), failed(2, '2026-12-21T08:10:00Z')), false, 'settled already');
  assert.equal(leftNoComment({ pr: pr(7, { state: 'CLOSED' }), comments: [], since }), false);
});

const LIST = `pr list --repo ${REPO} --state merged --limit 500 --json ${MERGED_PR_FIELDS}`;
const VIEW = `pr view 7 --repo ${REPO} --json ${MERGED_PR_FIELDS}`;
const COMMENTS = `api --paginate --slurp repos/${REPO}/issues/7/comments`;
const DISPATCH = `workflow run pipeline-postmerge.yml --repo ${REPO} -f pr=7`;
const gh = (routes, extra = {}) => { const dir = fakeGh(routes); return { dir, env: { PATH: `${dir}:${process.env.PATH}`, ...extra } }; };

test('CLI postmerge-dispatch reads the field from the default branch, dispatches, and exits 0 when a dispatch fails', () => {
  const root = (raw) => makeRepoWithOrigin({ '.claude/pipeline.json': JSON.stringify({ tracker: { type: 'github' }, ...raw }) }).root;
  const args = (dir, ...more) => ['postmerge-dispatch', '--repo', REPO, '--repo-root', dir, '--now', NOW.toISOString(), ...more];
  const on = root({ postMergeReview: true });
  const ok = gh({ [LIST]: [pr(7)], [COMMENTS]: [[]], [DISPATCH]: '' });
  const r = runCli(args(on), { env: ok.env });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json().dispatched, [{ pr: 7, done: 'dispatched pipeline-postmerge' }]);
  assert.ok(ghCalls(ok.dir).includes(DISPATCH));
  const dry = gh({ [LIST]: [pr(7)], [COMMENTS]: [[]] });
  assert.equal(runCli(args(on, '--dry-run'), { env: dry.env }).code, 0);
  assert.ok(!ghCalls(dry.dir).includes(DISPATCH));
  const bad = runCli(args(on), { env: gh({ [LIST]: [pr(7)], [COMMENTS]: [[]], [DISPATCH]: { __ghError: 'HTTP 403' } }).env });
  assert.equal(bad.code, 0, bad.stderr);
  assert.deepEqual(bad.json().errors, [{ pr: 7, error: 'HTTP 403' }]);
  const off = gh({});
  assert.equal(runCli(args(root({})), { env: off.env }).json().disabled, true);
  assert.deepEqual(ghCalls(off.dir), []);
});

test('CLI postmerge builds the body, and works out the merge commit, the head and the verdict by itself', () => {
  const verdictFor = (head, verdict, id) => api(id, formatVerdictBody({ verdict, head, reason: verdict === 'accepted' ? null : 'x', marker: formatMarker('verdict', { now: NOW, run: 'local' }) }));
  const file = path.join(tempDir('postmerge-'), 'findings.json');
  writeFileSync(file, JSON.stringify([{ file: 'a.ts', line: 1, severity: 'Important', kind: 'unambiguous', problem: 'p', impact: 'i', correction: 'c' }]));
  const run = (comments, ...args) => runCli(['postmerge', '--repo', REPO, '--pr', '7', ...args], { env: gh({ [VIEW]: pr(7), [COMMENTS]: [comments] }).env });
  const parsed = (r) => { assert.equal(r.code, 0, r.stderr); return parsePostmergeBody(r.json().body); };
  assert.deepEqual(parsed(run([verdictFor(HEAD, 'accepted', 1)], '--findings-file', file, '--model', 'claude-opus-5-5')), {
    mergeCommit: MERGE, head: HEAD, verdict: 'accepted', counts: { Critical: 0, Important: 1, Minor: 0 }, reason: null, model: 'claude-opus-5-5',
  });
  // An accepted verdict for an earlier head says nothing about the head that was merged.
  assert.equal(parsed(run([verdictFor('b'.repeat(40), 'accepted', 1)], '--findings-file', file)).verdict, null);
  assert.equal(parsed(run([], '--reason', 'npm ci failed')).reason, 'npm ci failed');
  assert.equal(run([]).code, 2, 'neither findings nor a reason');
  assert.equal(run([], '--reason', 'x', '--findings-file', file).code, 2, 'both');
  const open = runCli(['postmerge', '--repo', REPO, '--pr', '7', '--reason', 'x'], { env: gh({ [VIEW]: pr(7, { state: 'OPEN', mergeCommit: null }) }).env });
  assert.equal(open.code, 1);
  assert.match(open.stderr, /not merged/);
});

test('CLI postmerge-status answers the first step, and with --post-missing leaves the comment a session did not', () => {
  const since = '2026-12-21T09:30:00Z';
  const bodyFile = path.join(tempDir('postmerge-'), 'body.md');
  const run = (routes, ...args) => {
    const { dir, env } = gh(routes, { ISSUE_PIPELINE_BODY_FILE: bodyFile });
    return { ...runCli(['postmerge-status', '--repo', REPO, '--pr', '7', ...args], { env }), calls: ghCalls(dir) };
  };
  const post = `pr comment 7 --repo ${REPO} --body-file ${bodyFile}`;
  assert.deepEqual(run({ [VIEW]: pr(7), [COMMENTS]: [[]] }).json(), { review: true, reason: null });
  assert.equal(run({ [VIEW]: pr(7), [COMMENTS]: [[reviewed(1)]] }).json().review, false);

  const missing = run({ [VIEW]: pr(7), [COMMENTS]: [[failed(1, '2026-12-21T08:00:00Z')]], [post]: '' }, '--post-missing', '--since', since);
  assert.equal(missing.code, 1, 'the job shows red');
  assert.deepEqual(missing.json(), { posted: true });
  assert.ok(missing.calls.includes(post));
  const left = parsePostmergeBody(readFileSync(bodyFile, 'utf8'));
  assert.deepEqual([left.mergeCommit, left.reason], [MERGE, 'the review session ended without a result']);

  const fine = run({ [VIEW]: pr(7), [COMMENTS]: [[reviewed(1)]] }, '--post-missing', '--since', since);
  assert.equal(fine.code, 0, fine.stderr);
  assert.deepEqual(fine.json(), { posted: false });
  for (const args of [['--post-missing'], ['--post-missing', '--since', 'today'], ['--since', since]]) assert.equal(run({}, ...args).code, 2, args.join(' '));
});
