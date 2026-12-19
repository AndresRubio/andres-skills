import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fixRunsStarted, fixRunBudget } from '../skills/ship/scripts/lib/fix-runs.mjs';
import { runCli } from './helpers/cli.mjs';
import { growsLinearly } from './helpers/growth.mjs';
import { tempDir } from './helpers/git.mjs';

// Fix mode's own count (2026-12-18-review-round-cap-amendment.md): how many fix runs an issue's
// pull request has had, and whether one more may start.
let nextId = 1;
const at = (minute) => `2026-10-07T10:${String(minute).padStart(2, '0')}:00Z`;
const marked = (kind, minute, text = '', author = 'claude[bot]', authorAssociation = 'NONE') => {
  const createdAt = at(minute);
  const comment = { id: nextId++, author, authorAssociation, body: `**[issue-pipeline]** ${kind} · ${createdAt} · local\n\n${text}`, createdAt, marker: { kind, at: createdAt, run: 'local' } };
  return { ...comment, pipeline: true, trusted: authorAssociation !== 'NONE' };
};
const fixLock = (minute) => marked('lock', minute, 'Fix run started — lane github, mode auto, PR #9.');
const fixReport = (minute) => marked('report', minute, 'Fix run finished on PR #9.');
const reply = (minute, authorAssociation = 'OWNER') => ({ id: nextId++, author: 'someone', authorAssociation, body: 'fix 1, leave 2', createdAt: at(minute), marker: null, pipeline: false, trusted: authorAssociation !== 'NONE' });
const issue = (comments) => ({ number: 5, labels: ['pipeline'], comments });
const twoRuns = () => [marked('lock', 0, 'Run started — lane github, mode auto, branch `pipeline/5-x`.'), marked('report', 1, 'PR opened.'), fixLock(2), fixReport(3), fixLock(4), fixReport(5)];

test('fixRunsStarted counts the lock comments of fix runs, and only the pipeline\'s own', () => {
  assert.equal(fixRunsStarted(issue([])), 0);
  assert.equal(fixRunsStarted(issue(twoRuns())), 2);
  // The ship run's lock, a quote of the phrase lower in a comment, and a stranger's marked comment are not fix runs.
  const noise = [
    marked('blocked', 6, 'The owner wrote:\n\nFix run started — but it did not.'),
    { ...marked('lock', 7, 'Fix run started — lane github, mode auto, PR #9.', 'stranger'), pipeline: false },
    { ...reply(8), body: 'Fix run started?' },
  ];
  assert.equal(fixRunsStarted(issue([...twoRuns(), ...noise])), 2);
  // The owner's token posts the pipeline's comments too (the local lane, PIPELINE_TOKEN).
  assert.equal(fixRunsStarted(issue([marked('lock', 9, 'Fix run started for PR 9.', 'AndresRubio', 'OWNER')])), 1);
});

test('fixRunBudget lets a run start below the cap and refuses one at it', () => {
  assert.deepEqual(fixRunBudget(issue(twoRuns()), { max: 3 }), { started: 2, max: 3, ownerAsked: false, allowed: true });
  assert.deepEqual(fixRunBudget(issue(twoRuns()), { max: 2 }), { started: 2, max: 2, ownerAsked: false, allowed: false });
  assert.deepEqual(fixRunBudget(issue([]), { max: 1 }), { started: 0, max: 1, ownerAsked: false, allowed: true });
});

test('at the cap, the owner\'s reply lets one run through; once a run has answered it, the cap holds again', () => {
  const asked = [...twoRuns(), marked('blocked', 6, 'Review verdict on PR #9: revision needed again.', 'github-actions[bot]'), reply(7)];
  assert.deepEqual(fixRunBudget(issue(asked), { max: 2 }), { started: 2, max: 2, ownerAsked: true, allowed: true });
  // The run that reply started has taken its lock: a lock asks nothing, so the reply still counts for it.
  assert.equal(fixRunBudget(issue([...asked, fixLock(8)]), { max: 2 }).allowed, true);
  // It finished and reported. The next automatic run is refused.
  assert.deepEqual(fixRunBudget(issue([...asked, fixLock(8), fixReport(9)]), { max: 2 }), { started: 3, max: 2, ownerAsked: false, allowed: false });
  // A reply by someone the pipeline does not trust opens nothing.
  assert.equal(fixRunBudget(issue([...twoRuns(), marked('blocked', 6), reply(7, 'NONE')]), { max: 2 }).allowed, false);
});

test('fixRunBudget grows linearly with the comments on an issue (about 200 KB of lock comments padded with blank lines)', () => {
  // The worst case for the scan after the marker line: a long run of whitespace before the text.
  const padded = (minute) => marked('lock', minute % 60, `${'\n'.repeat(900)}Fix run started — lane github, mode auto, PR #9.`);
  const N = Math.ceil(200_000 / padded(0).body.length);
  const make = (n) => issue(Array.from({ length: n }, (_, i) => padded(i)));
  const inputs = new Map([[N, make(N)], [4 * N, make(4 * N)]]);
  assert.equal(fixRunBudget(inputs.get(N), { max: 3 }).started, N);
  const grew = growsLinearly((size) => fixRunBudget(inputs.get(size), { max: 3 }), N);
  assert.ok(grew.ok, `took ${grew.small} ms at ${N} comments and ${grew.big} ms at four times that`);
});

test('CLI fix-runs reads the issue file and the cap, and rejects a cap that is not a positive integer', () => {
  const file = path.join(tempDir('fix-runs-'), 'issue.json');
  writeFileSync(file, JSON.stringify(issue(twoRuns())));
  const ok = runCli(['fix-runs', '--issue-file', file, '--max', '3']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(ok.json(), { started: 2, max: 3, ownerAsked: false, allowed: true });
  assert.deepEqual(runCli(['fix-runs', '--issue-file', file, '--max', '2']).json().allowed, false);
  for (const max of ['0', '2.5', 'three', '']) assert.equal(runCli(['fix-runs', '--issue-file', file, '--max', max]).code, 2, max);
  assert.equal(runCli(['fix-runs', '--issue-file', file]).code, 2);
  assert.equal(runCli(['fix-runs', '--max', '3']).code, 2);
});
