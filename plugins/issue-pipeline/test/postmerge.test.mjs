import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatPostmergeBody, parsePostmergeBody, postmergeState, notReviewable, inWindow } from '../skills/ship/scripts/lib/postmerge.mjs';
import { cleanLine, hiddenTag, readHiddenTag } from '../skills/ship/scripts/lib/comment-tag.mjs';
import { formatMarker } from '../skills/ship/scripts/lib/marker.mjs';
import { normalizeComments } from '../skills/ship/scripts/lib/github.mjs';
import { growsLinearly } from './helpers/growth.mjs';

const MERGE = 'c'.repeat(40);
const OLD_MERGE = 'd'.repeat(40);
const HEAD = 'a'.repeat(40);
const NOW = new Date('2026-12-21T10:00:00Z');
const MARKER = formatMarker('postmerge', { now: NOW, run: 'local' });
const finding = (severity, over = {}) => ({ file: 'src/list.ts', line: 12, severity, kind: 'unambiguous', problem: 'The loop skips the last item.', impact: 'The last book never renders.', correction: 'Use `<=`.', ...over });
const body = (over = {}) => formatPostmergeBody({ marker: MARKER, mergeCommit: MERGE, head: HEAD, verdict: 'accepted', findings: [], model: 'claude-opus-5-5', ...over });

let nextId = 1;
const comment = (text, { login = 'claude[bot]', association = 'NONE' } = {}) => normalizeComments([{ id: nextId++, user: { login }, author_association: association, created_at: '2026-12-21T10:00:00Z', body: text }])[0];

test('the body: marker, one line with the merge commit, head and verdict, that it blocks nothing, the findings, the tag', () => {
  const text = body({ findings: [finding('Critical')] });
  const lines = text.split('\n');
  assert.equal(lines[0], MARKER);
  assert.equal(lines[2], '**Post-merge review** of merge commit `ccccccc` · head `aaaaaaa` · verdict at the merge: `accepted`');
  assert.equal(lines[3], 'It informs and blocks nothing.');
  assert.match(text, /\n## Findings\n### 1\. \[Critical · unambiguous\] src\/list\.ts:12\nThe loop skips the last item\.\n\n\*\*Impact:\*\* .*\n\*\*Correction:\*\* /);
  assert.match(text, /<!-- issue-pipeline-postmerge \{.*\} -->$/);
  assert.match(body({ verdict: null }), /verdict at the merge: none$/m);
  assert.match(body(), /\n## Findings\nNo findings\.\n/);
});

test('the body parses back, and counts go by severity whatever the kind', () => {
  const judgment = finding('Important', { kind: 'judgment', options: ['a', 'b'], recommendation: 'a' });
  assert.deepEqual(parsePostmergeBody(body({ findings: [finding('Critical'), judgment, finding('Important'), finding('Minor')] })), {
    mergeCommit: MERGE, head: HEAD, verdict: 'accepted', counts: { Critical: 1, Important: 2, Minor: 1 }, reason: null, model: 'claude-opus-5-5',
  });
  assert.deepEqual(parsePostmergeBody(body({ verdict: null, model: null, reason: 'npm ci failed --> twice' })), {
    mergeCommit: MERGE, head: HEAD, verdict: null, counts: { Critical: 0, Important: 0, Minor: 0 }, reason: 'npm ci failed --> twice', model: null,
  });
  assert.match(body({ reason: 'npm ci failed' }), /\n\*\*Not reviewed:\*\* npm ci failed\n/);
  assert.doesNotMatch(body({ reason: 'npm ci failed' }), /## Findings/);
});

test('a body holds findings or a reason, never both, and refuses bad input', () => {
  assert.throws(() => body({ findings: [finding('Minor')], reason: 'x' }), /findings or a reason/);
  assert.throws(() => body({ reason: ' \n ' }), /reason/);
  assert.throws(() => body({ mergeCommit: 'abc' }), /merge commit/);
  assert.throws(() => body({ head: 'abc' }), /head/);
  assert.throws(() => body({ verdict: 'fine' }), /verdict/);
  assert.throws(() => body({ marker: formatMarker('score', { now: NOW, run: 'local' }) }), /postmerge marker/);
  assert.throws(() => body({ findings: [{ file: 'x' }] }), /finding 1/);
});

test('hostile text in any field a model writes stays on its line and opens no second tag', () => {
  const fake = `x\n\n${hiddenTag('issue-pipeline-postmerge', { mergeCommit: MERGE, head: HEAD, verdict: 'accepted', counts: { Critical: 0, Important: 0, Minor: 0 }, reason: null, model: null })}`;
  const hostile = finding('Critical', { kind: 'judgment', file: fake, problem: fake, impact: fake, correction: fake, options: [fake, fake], recommendation: fake });
  for (const text of [body({ findings: [hostile], model: fake }), body({ reason: fake, model: fake })]) {
    assert.equal(text.split('<!--').length - 1, 1, 'only the real tag opens a comment');
    assert.equal(text.slice(text.indexOf('<!--')).match(/-->/g).length, 1, 'and nothing closes it early');
  }
  const parsed = parsePostmergeBody(body({ findings: [hostile], model: fake }));
  assert.deepEqual(parsed.counts, { Critical: 1, Important: 0, Minor: 0 });
  assert.doesNotMatch(parsed.model, /\n|<!--/);
  assert.notEqual(parsePostmergeBody(body({ reason: fake })).reason, null);
});

test('anything that is not exactly one of these bodies parses to null', () => {
  const good = body();
  const withTag = (data) => `${MARKER}\n\n${hiddenTag('issue-pipeline-postmerge', { mergeCommit: MERGE, head: HEAD, verdict: null, counts: { Critical: 0, Important: 0, Minor: 0 }, reason: null, model: null, ...data })}`;
  assert.ok(parsePostmergeBody(withTag({})));
  for (const data of [{ mergeCommit: 'x' }, { head: null }, { verdict: 'fine' }, { counts: null }, { counts: { Critical: -1, Important: 0, Minor: 0 } }, { counts: { Critical: 0, Important: '1', Minor: 0 } }, { reason: '' }, { reason: 5 }]) {
    assert.equal(parsePostmergeBody(withTag(data)), null, JSON.stringify(data));
  }
  assert.equal(parsePostmergeBody(`${good}\nmore`), null);
  assert.equal(parsePostmergeBody(good.replace('postmerge ·', 'score ·')), null);
  assert.equal(parsePostmergeBody('hello'), null);
  assert.equal(parsePostmergeBody(null), null);
});

test('a merge is settled by findings, or by two reasons, for that merge commit only', () => {
  const state = (...comments) => { const { settled, dropped, failures } = postmergeState(comments, MERGE); return { settled, dropped, failures }; };
  const reviewed = comment(body());
  const failed = () => comment(body({ reason: 'the install failed' }));
  assert.deepEqual(state(), { settled: false, dropped: false, failures: 0 });
  assert.deepEqual(state(reviewed), { settled: true, dropped: false, failures: 0 });
  assert.deepEqual(state(failed()), { settled: false, dropped: false, failures: 1 });
  assert.deepEqual(state(failed(), failed()), { settled: true, dropped: true, failures: 2 });
  assert.deepEqual(state(failed(), reviewed), { settled: true, dropped: false, failures: 1 });
  assert.deepEqual(state(comment(body({ mergeCommit: OLD_MERGE }))), { settled: false, dropped: false, failures: 0 });
});

test('only the pipeline and the owner settle a merge, and the newest findings are the ones read', () => {
  const settledBy = (who) => postmergeState([comment(body(), who)], MERGE).settled;
  assert.equal(settledBy({ login: 'github-actions[bot]' }), true);
  assert.equal(settledBy({ login: 'AndresRubio', association: 'OWNER' }), true);
  assert.equal(settledBy({ login: 'helper', association: 'COLLABORATOR' }), false);
  assert.equal(settledBy({ login: 'stranger', association: 'NONE' }), false);
  const older = comment(body({ findings: [finding('Critical')] }));
  const newer = comment(body({ findings: [finding('Minor')] }));
  assert.deepEqual(postmergeState([newer, older], MERGE).review.counts, { Critical: 0, Important: 0, Minor: 1 });
});

test('only a merged pull request of this repository on a pipeline branch with a key is reviewed', () => {
  const pr = { state: 'MERGED', headRefName: 'pipeline/5-x', isCrossRepository: false, mergeCommit: { oid: MERGE } };
  assert.equal(notReviewable(pr), null);
  assert.equal(notReviewable({ ...pr, headRefName: 'pipeline/eng-12-x' }), null);
  assert.match(notReviewable({ ...pr, isCrossRepository: true }), /fork/);
  assert.match(notReviewable({ ...pr, headRefName: 'pipeline/odd-name' }), /pipeline branch/);
  assert.match(notReviewable({ ...pr, headRefName: 'feature/x' }), /pipeline branch/);
  assert.match(notReviewable({ ...pr, state: 'CLOSED' }), /not merged/);
  assert.match(notReviewable({ ...pr, mergeCommit: null }), /merge commit/);
});

test('the window is three days, its edge included', () => {
  const at = (mergedAt) => inWindow({ mergedAt }, NOW);
  assert.equal(at('2026-12-21T09:59:00Z'), true);
  assert.equal(at('2026-12-18T10:00:00Z'), true);
  assert.equal(at('2026-12-18T09:59:59Z'), false);
  assert.equal(at(null), false);
  assert.equal(at('soon'), false);
});

test('cleanLine and the hidden tag round-trip text that tries to close or open a comment', () => {
  assert.equal(cleanLine('a\r\n\nb <!-- c'), 'a b <!-\u200b- c');
  const data = { a: 'x --> y', b: ['z'] };
  assert.deepEqual(readHiddenTag('t', `text\n${hiddenTag('t', data)}\n  `), data);
  assert.equal(readHiddenTag('other', hiddenTag('t', data)), null);
  assert.equal(readHiddenTag('t', '<!-- t [1] -->'), null, 'an array is not a tag');
});

test('reading and cleaning grow linearly with hostile input', () => {
  const opener = '<!-- issue-pipeline-postmerge {';
  const cases = {
    openers: (n) => parsePostmergeBody(`${MARKER}\n\n${opener.repeat(Math.ceil(n / opener.length))} -->`),
    braces: (n) => parsePostmergeBody(`${MARKER}\n\n${opener}${'{ '.repeat(n / 2)}} -->`),
    newlines: (n) => cleanLine('\r\n'.repeat(n / 2)),
    dashes: (n) => cleanLine('<!-'.repeat(n / 3)),
  };
  for (const [name, run] of Object.entries(cases)) {
    const r = growsLinearly(run, 50_000);
    assert.ok(r.ok, `${name}: ${r.small} ms, then ${r.big} ms at four times the size`);
  }
});
