import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { computeVerdict, formatVerdictBody, parseVerdictBody, latestVerdict, verdictHistory, revisionRounds } from '../skills/ship/scripts/lib/verdict.mjs';
import { runCli } from './helpers/cli.mjs';
import { fakeGh } from './helpers/fake-gh.mjs';
import { tempDir } from './helpers/git.mjs';
import { growsLinearly } from './helpers/growth.mjs';
import { PR_FIELDS } from '../skills/ship/scripts/lib/github.mjs';

const HEAD = 'a'.repeat(40);
const unambiguous = { file: 'src/list.ts', line: 12, severity: 'Important', kind: 'unambiguous', problem: 'off by one', impact: 'last item hidden', correction: 'use <= in the loop bound' };
const judgment = { file: 'src/list.ts', line: 40, severity: 'Critical', kind: 'judgment', problem: 'archived items are deleted, AC 2 says hidden', impact: 'data loss', correction: 'decide: hide or delete', options: ['hide', 'delete'], recommendation: 'hide' };
const minor = { file: 'src/list.ts', line: 1, severity: 'Minor', kind: 'unambiguous', problem: 'unused import', impact: 'none', correction: 'remove it' };

test('computeVerdict: judgment Critical/Important wins, then unambiguous, else accepted', () => {
  assert.equal(computeVerdict([]), 'accepted');
  assert.equal(computeVerdict([minor]), 'accepted');
  assert.equal(computeVerdict([unambiguous, minor]), 'revision-needed');
  assert.equal(computeVerdict([unambiguous, judgment]), 'human-decision-needed');
  assert.equal(computeVerdict([{ ...judgment, severity: 'Minor' }]), 'accepted');
});

test('computeVerdict rejects malformed findings', () => {
  assert.throws(() => computeVerdict([{ ...unambiguous, severity: 'Huge' }]), /severity/);
  assert.throws(() => computeVerdict([{ ...unambiguous, kind: 'maybe' }]), /kind/);
  assert.throws(() => computeVerdict([{ ...unambiguous, file: undefined }]), /file/);
  assert.throws(() => computeVerdict('nope'), /array/);
});

test('formatVerdictBody and parseVerdictBody round-trip, marker first, JSON hidden in an HTML comment', () => {
  const marker = '**[issue-pipeline]** verdict · 2026-10-07T10:00:00Z · local';
  const body = formatVerdictBody({ verdict: 'human-decision-needed', head: HEAD, findings: [unambiguous, judgment], diffRisk: [{ rule: 'skip-marker', file: 'src/list.test.ts', detail: '.only' }], model: 'claude-fable-5-1', marker });
  assert.equal(body.split('\n')[0], marker);
  assert.match(body, /\*\*Verdict:\*\* `human-decision-needed` · head `aaaaaaa`/);
  assert.match(body, /### 1\. \[Important · unambiguous\] src\/list\.ts:12/);
  assert.match(body, /### 2\. \[Critical · judgment\] src\/list\.ts:40/);
  assert.match(body, /\*\*Options:\*\* hide, delete/);
  assert.match(body, /\*\*Recommendation:\*\* hide/);
  assert.match(body, /## Diff risk\n- skip-marker: `src\/list\.test\.ts` — \.only/);
  assert.match(body, /<!-- issue-pipeline-verdict \{.*\} -->\s*$/s);
  const parsed = parseVerdictBody(body);
  assert.equal(parsed.verdict, 'human-decision-needed');
  assert.equal(parsed.head, HEAD);
  assert.equal(parsed.findings.length, 2);
  assert.deepEqual(parsed.findings[1].options, ['hide', 'delete']);
  assert.equal(parsed.diffRisk[0].rule, 'skip-marker');
  assert.equal(parsed.model, 'claude-fable-5-1');
});

test('an accepted verdict with no findings says so; a reason is kept', () => {
  const body = formatVerdictBody({ verdict: 'accepted', head: HEAD, findings: [], diffRisk: [], marker: '**[issue-pipeline]** verdict · 2026-10-07T10:00:00Z · local' });
  assert.match(body, /No Critical or Important findings\./);
  const incomplete = formatVerdictBody({ verdict: 'human-decision-needed', head: HEAD, findings: [], diffRisk: [], reason: 'review did not complete', marker: '**[issue-pipeline]** verdict · 2026-10-07T10:00:00Z · local' });
  assert.match(incomplete, /\*\*Reason:\*\* review did not complete/);
  assert.equal(parseVerdictBody(incomplete).reason, 'review did not complete');
});

test('parseVerdictBody returns null for non-verdict comments and tampered JSON', () => {
  assert.equal(parseVerdictBody('hello'), null);
  assert.equal(parseVerdictBody('**[issue-pipeline]** report · 2026-10-07T10:00:00Z · local\n\n<!-- issue-pipeline-verdict {"verdict":"accepted"} -->'), null);
  assert.equal(parseVerdictBody('**[issue-pipeline]** verdict · 2026-10-07T10:00:00Z · local\n\n<!-- issue-pipeline-verdict {not json} -->'), null);
  assert.equal(parseVerdictBody('**[issue-pipeline]** verdict · 2026-10-07T10:00:00Z · local\n\nno json'), null);
});

const marked = (id, createdAt, body, author = 'github-actions[bot]', assoc = 'NONE') => ({ id, author, authorAssociation: assoc, body, createdAt, marker: { kind: 'verdict', at: createdAt, run: 'local' }, pipeline: true, trusted: assoc !== 'NONE' });
const MK = (t) => `**[issue-pipeline]** verdict · ${t} · local`;

test('latestVerdict picks the newest pipeline verdict for the head SHA only', () => {
  const old = formatVerdictBody({ verdict: 'revision-needed', head: 'b'.repeat(40), findings: [unambiguous], diffRisk: [], marker: MK('2026-10-07T09:00:00Z') });
  const first = formatVerdictBody({ verdict: 'revision-needed', head: HEAD, findings: [unambiguous], diffRisk: [], marker: MK('2026-10-07T10:00:00Z') });
  const second = formatVerdictBody({ verdict: 'accepted', head: HEAD, findings: [], diffRisk: [], marker: MK('2026-10-07T11:00:00Z') });
  const forged = { ...marked(4, '2026-10-07T12:00:00Z', second, 'stranger'), pipeline: false, trusted: false };
  const comments = [marked(1, '2026-10-07T09:00:00Z', old), marked(2, '2026-10-07T10:00:00Z', first), marked(3, '2026-10-07T11:00:00Z', second), forged];
  assert.equal(latestVerdict(comments, HEAD).verdict, 'accepted');
  assert.equal(latestVerdict(comments, 'c'.repeat(40)), null);
  assert.equal(latestVerdict([forged], HEAD), null);
});

test('latestVerdict accepts verdicts only from the pipeline bots or the owner (final review I6)', () => {
  const accepted = formatVerdictBody({ verdict: 'accepted', head: HEAD, findings: [], diffRisk: [], marker: MK('2026-10-07T11:00:00Z') });
  const by = (author, assoc) => [marked(9, '2026-10-07T11:00:00Z', accepted, author, assoc)];
  assert.equal(latestVerdict(by('some-member', 'MEMBER'), HEAD), null);
  assert.equal(latestVerdict(by('some-collaborator', 'COLLABORATOR'), HEAD), null);
  assert.equal(latestVerdict(by('AndresRubio', 'OWNER'), HEAD).verdict, 'accepted');
  assert.equal(latestVerdict(by('claude[bot]', 'NONE'), HEAD).verdict, 'accepted');
  assert.equal(latestVerdict(by('github-actions[bot]', 'NONE'), HEAD).verdict, 'accepted');
  // A MEMBER's newer verdict does not hide the bot's older one.
  const revision = formatVerdictBody({ verdict: 'revision-needed', head: HEAD, findings: [unambiguous], diffRisk: [], marker: MK('2026-10-07T10:00:00Z') });
  assert.equal(latestVerdict([marked(1, '2026-10-07T10:00:00Z', revision, 'claude[bot]'), ...by('some-member', 'MEMBER')], HEAD).verdict, 'revision-needed');
});

test('parseVerdictBody rejects a stated verdict its findings contradict; a reason-only verdict still parses', () => {
  const lie = (verdict, findings) => {
    const body = formatVerdictBody({ verdict: 'accepted', head: HEAD, findings: [], diffRisk: [], marker: MK('2026-10-07T10:00:00Z') });
    return body.replace(/<!-- issue-pipeline-verdict \{.*\} -->/, `<!-- issue-pipeline-verdict ${JSON.stringify({ v: 1, verdict, head: HEAD, findings, diffRisk: [], model: null, reason: null })} -->`);
  };
  assert.equal(parseVerdictBody(lie('accepted', [unambiguous])), null);
  assert.equal(parseVerdictBody(lie('accepted', [judgment])), null);
  assert.equal(parseVerdictBody(lie('revision-needed', [judgment])), null);
  assert.equal(parseVerdictBody(lie('revision-needed', [unambiguous])).verdict, 'revision-needed');
  assert.equal(parseVerdictBody(lie('accepted', [minor])).verdict, 'accepted');
  const reasonOnly = formatVerdictBody({ verdict: 'human-decision-needed', head: HEAD, findings: [], diffRisk: [], reason: 'review did not complete', marker: MK('2026-10-07T10:00:00Z') });
  assert.equal(parseVerdictBody(reasonOnly).verdict, 'human-decision-needed');
});

test('CLI verdict computes the verdict from a findings file and prints the body', () => {
  const dir = tempDir();
  writeFileSync(path.join(dir, 'findings.json'), JSON.stringify([unambiguous]));
  writeFileSync(path.join(dir, 'risk.json'), JSON.stringify({ hits: [{ rule: 'dependency-changed', file: 'package.json', detail: 'manifest changed' }] }));
  const r = runCli(['verdict', '--head', HEAD, '--findings-file', path.join(dir, 'findings.json'), '--diff-risk-file', path.join(dir, 'risk.json'), '--model', 'claude-fable-5-1', '--now', '2026-10-07T10:00:00Z']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json().verdict, 'revision-needed');
  assert.equal(r.json().body.split('\n')[0], '**[issue-pipeline]** verdict · 2026-10-07T10:00:00Z · local');
  assert.equal(parseVerdictBody(r.json().body).diffRisk[0].rule, 'dependency-changed');
  const bad = runCli(['verdict', '--head', 'xyz', '--findings-file', path.join(dir, 'findings.json')]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /--head must be a 40-character SHA/);
});

const REPO = 'o/r';
const PR_COMMENTS = `api --paginate --slurp repos/${REPO}/issues/7/comments`;
const PR_VIEW = `pr view 7 --repo ${REPO} --json ${PR_FIELDS}`;
const apiComment = (id, created_at, body, login = 'github-actions[bot]', author_association = 'NONE') => ({ id, user: { login }, author_association, body, created_at });

test('CLI verdict-latest and verdict-status read the PR comments', () => {
  const body = formatVerdictBody({ verdict: 'accepted', head: HEAD, findings: [], diffRisk: [], marker: MK('2026-10-07T10:00:00Z') });
  const dir = fakeGh({ [PR_COMMENTS]: [[apiComment(1, '2026-10-07T10:00:00Z', body)]] });
  const env = { PATH: `${dir}:${process.env.PATH}` };
  const latest = runCli(['verdict-latest', '--repo', REPO, '--pr', '7', '--head', HEAD], { env });
  assert.equal(latest.code, 0, latest.stderr);
  assert.equal(latest.json().verdict, 'accepted');
  const status = runCli(['verdict-status', '--repo', REPO, '--pr', '7', '--head', HEAD], { env });
  assert.equal(status.code, 0, status.stderr);
  assert.deepEqual(status.json(), { verdict: 'accepted', source: 'comment' });
  const other = runCli(['verdict-status', '--repo', REPO, '--pr', '7', '--head', 'b'.repeat(40)], { env });
  assert.equal(other.code, 1);
  assert.deepEqual(other.json(), { verdict: 'human-decision-needed', source: 'missing' });
});

test('CLI verdict-status --post-missing posts a fallback verdict and still exits 1', () => {
  const dir = fakeGh({
    [PR_COMMENTS]: [[]],
    [PR_VIEW]: { number: 7, headRefOid: HEAD, labels: [] },
    [`pr comment 7 --repo ${REPO} --body-file BODY`]: 'https://github.com/o/r/pull/7#issuecomment-1',
  });
  const r = runCli(['verdict-status', '--repo', REPO, '--pr', '7', '--head', HEAD, '--post-missing'], { env: { PATH: `${dir}:${process.env.PATH}`, ISSUE_PIPELINE_BODY_FILE: 'BODY' }, cwd: dir });
  assert.equal(r.code, 1);
  assert.deepEqual(r.json(), { verdict: 'human-decision-needed', source: 'posted' });
});

test('CLI verdict-status --post-missing posts nothing for a head the PR has moved past (final review I9)', () => {
  const dir = fakeGh({
    [PR_COMMENTS]: [[]],
    [PR_VIEW]: { number: 7, headRefOid: 'b'.repeat(40), labels: [] },
    // No route for `pr comment`: posting would make the fake gh fail.
  });
  const r = runCli(['verdict-status', '--repo', REPO, '--pr', '7', '--head', HEAD, '--post-missing'], { env: { PATH: `${dir}:${process.env.PATH}`, ISSUE_PIPELINE_BODY_FILE: 'BODY' }, cwd: dir });
  assert.equal(r.code, 1, r.stderr);
  assert.deepEqual(r.json(), { verdict: 'human-decision-needed', source: 'stale' });
});

test('parseVerdictBody is linear: 200 KB of repeated tags and spaces ends in null in under a second', () => {
  const marker = '**[issue-pipeline]** verdict · 2026-10-07T10:00:00Z · local';
  const t0 = performance.now();
  assert.equal(parseVerdictBody(`${marker}\n\n${('<!-- issue-pipeline-verdict {} -->' + ' '.repeat(20)).repeat(5500)}x`), null);
  assert.equal(parseVerdictBody(`${marker}\n\n${'<!-- issue-pipeline-verdict '.repeat(7000)}`), null);
  assert.equal(parseVerdictBody(`${marker}\n\n${'<!-- issue-pipeline-verdict {'.repeat(7000)}} -->`), null);
  assert.ok(performance.now() - t0 < 1000, `took ${performance.now() - t0} ms`);
});

test('parseVerdictBody finds the same payload as the regex it replaced', () => {
  const OLD = /<!-- issue-pipeline-verdict (\{[\s\S]*?\}) -->\s*$/;
  const marker = '**[issue-pipeline]** verdict · 2026-10-07T10:00:00Z · local';
  const good = JSON.stringify({ v: 1, verdict: 'accepted', head: HEAD, findings: [], diffRisk: [], model: null, reason: null });
  const tag = (j) => `<!-- issue-pipeline-verdict ${j} -->`;
  const cases = [
    `${marker}\n\n${tag(good)}`, `${marker}\n\n${tag(good)}\n\n  \n`, `${marker}\n\n${tag(good)}\nmore`, `${marker}\n\n${tag(good).slice(0, -4)}`,
    `${marker}\n\n<!-- issue-pipeline-verdict nope --> ${tag(good)}`, `${marker}\n\n${tag('{}')} ${tag(good)}`,
    `${marker}\n\n<!-- issue-pipeline-verdict {} -->`, `${marker}\n\n<!-- issue-pipeline-verdict {} --> x`, `${marker}\n\n<!-- issue-pipeline-verdict {`,
    `${marker}\n\n<!-- issue-pipeline-verdict } -->`, `${marker}\n\n<!-- issue-pipeline-verdict {\n"a": "}"\n} -->`, `${marker}\n\n<!-- issue-pipeline-verdict  {} -->`,
    `${marker}\n\ntext <!-- issue-pipeline-verdict {} --> ${tag(good)}`, `${marker}`,
  ];
  for (const c of cases) {
    const expected = c.match(OLD)?.[1] ?? null;
    let viaOld = null;
    if (expected !== null) { try { viaOld = JSON.parse(expected); } catch { viaOld = null; } }
    const parsed = parseVerdictBody(c);
    // The parsed result is non-null exactly when the old regex's capture was a valid verdict payload.
    assert.equal(parsed !== null, viaOld !== null && viaOld.verdict === 'accepted' && viaOld.head === HEAD, JSON.stringify(c));
  }
});

// One verdict body per kind, for a head: the findings are the ones that verdict is computed from.
const HEADS = ['a', 'b', 'c', 'd', 'e'].map((ch) => ch.repeat(40));
const FINDINGS = { accepted: [], 'revision-needed': [unambiguous], 'human-decision-needed': [judgment] };
const verdictFor = (verdict, head, t = '2026-10-07T10:00:00Z') => formatVerdictBody({ verdict, head, findings: FINDINGS[verdict], diffRisk: [], marker: MK(t) });

test('verdictHistory keeps the newest verdict of each head, oldest first, and only from a verdict author', () => {
  const [A, B, C] = HEADS;
  const comments = [
    marked(5, '2026-10-07T13:00:00Z', verdictFor('accepted', C)),
    marked(1, '2026-10-07T09:00:00Z', verdictFor('revision-needed', A)),
    marked(2, '2026-10-07T10:00:00Z', verdictFor('revision-needed', B)),
    // The review ran again on B: the newer verdict is the one that counts for that head.
    marked(3, '2026-10-07T11:00:00Z', verdictFor('human-decision-needed', B)),
    // A member cannot set a verdict, and a comment that is not a verdict body is skipped.
    marked(4, '2026-10-07T12:00:00Z', verdictFor('revision-needed', C), 'some-member', 'MEMBER'),
    marked(6, '2026-10-07T14:00:00Z', `${MK('2026-10-07T14:00:00Z')}\n\nno payload`),
    { ...marked(7, '2026-10-07T15:00:00Z', verdictFor('revision-needed', HEADS[3]), 'stranger'), pipeline: false },
  ];
  assert.deepEqual(verdictHistory(comments).map((v) => [v.head, v.verdict]), [[A, 'revision-needed'], [B, 'human-decision-needed'], [C, 'accepted']]);
  assert.deepEqual(verdictHistory(comments)[0].findings, [unambiguous]);
  assert.deepEqual(verdictHistory([]), []);
  // latestVerdict reads the same history.
  assert.equal(latestVerdict(comments, B).verdict, 'human-decision-needed');
  assert.equal(latestVerdict(comments, HEADS[3]), null);
});

test('revisionRounds counts the heads whose newest verdict asked for a revision', () => {
  const [A, B, C, D] = HEADS;
  assert.equal(revisionRounds([]), 0);
  const three = [A, B, C].map((head, i) => marked(i + 1, `2026-10-07T1${i}:00:00Z`, verdictFor('revision-needed', head)));
  assert.equal(revisionRounds(three), 3);
  // A second review of the same head is the same round.
  assert.equal(revisionRounds([...three, marked(4, '2026-10-07T13:00:00Z', verdictFor('revision-needed', C))]), 3);
  // A head that ended accepted, or went to the owner, is not a round.
  assert.equal(revisionRounds([...three, marked(4, '2026-10-07T13:00:00Z', verdictFor('accepted', C))]), 2);
  assert.equal(revisionRounds([...three, marked(4, '2026-10-07T13:00:00Z', verdictFor('human-decision-needed', D))]), 3);
  // Verdicts nobody trusted to set one add nothing.
  assert.equal(revisionRounds([...three, marked(4, '2026-10-07T13:00:00Z', verdictFor('revision-needed', D), 'some-collaborator', 'COLLABORATOR')]), 3);
});

test('revisionRounds grows linearly with the comments on a pull request (about 200 KB of verdicts, each for its own head)', () => {
  const body = verdictFor('revision-needed', HEADS[0]);
  const N = Math.ceil(200_000 / body.length);
  const make = (n) => Array.from({ length: n }, (_, i) => marked(i + 1, '2026-10-07T10:00:00Z', body.replaceAll(HEADS[0], i.toString(16).padStart(40, '0'))));
  const inputs = new Map([[N, make(N)], [4 * N, make(4 * N)]]);
  assert.equal(revisionRounds(inputs.get(N)), N);
  const grew = growsLinearly((size) => revisionRounds(inputs.get(size)), N);
  assert.ok(grew.ok, `took ${grew.small} ms at ${N} comments and ${grew.big} ms at four times that`);
});

test('CLI verdict-history prints every head\'s newest verdict, oldest first, with the count of revision rounds', () => {
  const [A, B] = HEADS;
  const dir = fakeGh({ [PR_COMMENTS]: [[
    apiComment(1, '2026-10-07T09:00:00Z', verdictFor('revision-needed', A, '2026-10-07T09:00:00Z')),
    apiComment(2, '2026-10-07T10:00:00Z', verdictFor('accepted', B)),
    apiComment(3, '2026-10-07T11:00:00Z', verdictFor('revision-needed', B), 'stranger', 'NONE'),
  ]] });
  const r = runCli(['verdict-history', '--repo', REPO, '--pr', '7'], { env: { PATH: `${dir}:${process.env.PATH}` } });
  assert.equal(r.code, 0, r.stderr);
  const out = r.json();
  assert.equal(out.revisionRounds, 1);
  assert.deepEqual(out.verdicts.map((v) => [v.head, v.verdict, v.at]), [[A, 'revision-needed', '2026-10-07T09:00:00Z'], [B, 'accepted', '2026-10-07T10:00:00Z']]);
  assert.deepEqual(out.verdicts[0].findings, [unambiguous]);
  const empty = runCli(['verdict-history', '--repo', REPO, '--pr', '7'], { env: { PATH: `${fakeGh({ [PR_COMMENTS]: [[]] })}:${process.env.PATH}` } });
  assert.deepEqual(empty.json(), { revisionRounds: 0, verdicts: [] });
  assert.equal(runCli(['verdict-history', '--repo', REPO]).code, 2);
});
