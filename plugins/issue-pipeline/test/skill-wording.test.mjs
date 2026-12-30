import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { read } from './helpers/skill.mjs';
import { after, find, section, step } from './helpers/text.mjs';
import { PIPELINE_BOTS } from '../skills/ship/scripts/lib/lock.mjs';

// Wording pins for the ship and review skills. Each test here checks that a particular sentence,
// phrase or command spelling is present in a skill file: the instruction a review or a fix wave
// asked for. They catch a rewording that drops an instruction, and that is all they catch. Whether
// the agent follows the instruction is only shown by a sandbox run. skill-structure.test.mjs and
// review-skill.test.mjs hold the tests that check the skill text against the code and against itself.

test('SKILL.md keeps variables in vars.sh', () => {
  const text = read('SKILL.md');
  assert.match(text, /\. '<RUN_DIR>\/vars\.sh' &&/);
  assert.match(text, /printf "set -u\\n/);
  assert.match(text, /'\\''/);
  const wt = text.match(/`[^`]*worktree-remove-if-empty[^`]*`/);
  assert.ok(wt, 'worktree-remove-if-empty command not found');
  assert.match(wt[0], /^`\. '<RUN_DIR>\/vars\.sh' && node "\$PIPELINE" worktree-remove-if-empty/);
});

test('interactive mode posts grade and assumptions comments (B1)', () => {
  const grade = read('stages/03-grade.md');
  const gradeInteractive = after(grade, '## Interactive mode');
  assert.match(gradeInteractive, /kind `grade`/, '03-grade.md Interactive mode must post kind `grade`');

  const spec = read('stages/04-spec.md');
  const specSteps = section(spec, 'Steps');
  assert.match(specSteps, /kind `assumptions`/, '04-spec.md Steps must post kind `assumptions`');
  const specAutomatic = section(spec, 'Automatic mode');
  assert.doesNotMatch(specAutomatic, /kind `assumptions`/, '04-spec.md must not post kind `assumptions` only under Automatic mode');
});

test('a stopped run consumes pipeline-go instead of looping (B2)', () => {
  const skill = read('SKILL.md');
  const stop = section(skill, 'Stop procedure');
  assert.match(stop, /remove-labels.*pipeline-go|pipeline-go.*remove-labels/s, 'stop procedure must remove pipeline-go');
  assert.match(stop, /accepts one set of recommendations/, 'stop procedure must explain that pipeline-go is single-use');

  const grade = read('stages/03-grade.md');
  assert.match(grade, /Reply with the values to resume/, '03-grade.md must offer a values-only reply when nothing but values is missing');
});

test('resolve and finish guard against a PR that already exists (B3)', () => {
  const resolve = read('stages/00-resolve.md');
  assert.match(resolve, /existing-prs\.json/);
  assert.match(resolve, /startswith\("pipeline\/<KEY>-"\)/);

  const finish = read('stages/09-finish.md');
  assert.match(finish, /gh pr list --repo "\$REPO" --head "\$BRANCH" --state open/);
  assert.match(finish, /reuse it as PR_URL|don't create another/);
});

test('set -u safe defaults for CI and ISSUE_PIPELINE_LANE (B6)', () => {
  assert.match(read('stages/00-resolve.md'), /\$\{ISSUE_PIPELINE_LANE:-github\}/);
  assert.match(read('stages/fix.md'), /\$\{ISSUE_PIPELINE_LANE:-github\}/);
  assert.match(read('stages/01-isolate.md'), /\$\{CI:-\}/);
});

test('RUN_DIR is created under the pipeline home (B7)', () => {
  const skill = read('SKILL.md');
  assert.match(skill, /ISSUE_PIPELINE_HOME:-\$HOME\/\.issue-pipeline/);
  assert.match(skill, /runs\/run-XXXXXX/);
  assert.match(skill, /rebuild RUN_DIR's inputs/);
});

test('stage 2 research runs as a foreground subagent (B8)', () => {
  const research = read('stages/02-research.md');
  assert.match(research, /foreground subagent/);
});

test('fix mode checks config, forked PRs and the fix-run cap with the trust flags (B9)', () => {
  const fix = read('stages/fix.md');
  assert.match(fix, /`enabled` false: stop before the lock \(`disabled`\)/);
  assert.match(fix, /Linear adapter arrives in Phase 3/);
  assert.match(fix, /isCrossRepository/);
  assert.match(fix, /PRs from forks aren't worked by the pipeline/);
  assert.match(fix, /--slurp/);
  // The count of earlier fix runs is the CLI's, with the repository's cap: no model counts comments.
  const step6 = step(section(fix, 'Steps'), 6);
  assert.match(step6, /node "\$PIPELINE" fix-runs --issue-file "\$RUN_DIR\/issue\.json" --max <the config's `maxFixRounds`>/);
  assert.match(step6, /`allowed` is false: stop procedure on the issue/);
  assert.doesNotMatch(fix, /two or more means stop/);
});

test('the trust flags gate automatic-mode actions (B10)', () => {
  const skill = read('SKILL.md');
  const rules = section(skill, 'Hard rules');
  assert.match(rules, /trusted: true/);
  assert.match(rules, /pipeline: true/);

  const isolate = read('stages/01-isolate.md');
  assert.match(isolate, /pipeline: true/);
  assert.match(isolate, /trusted: true/);

  const grade = read('stages/03-grade.md');
  assert.match(grade, /pipeline: true/);
  assert.match(grade, /trusted: true/);
});

test('smaller prose fixes are in place (B11)', () => {
  assert.match(read('stages/06-build.md'), /commit-msg\.txt/);
  assert.match(read('stages/06-build.md'), /git commit -F "\$RUN_DIR\/commit-msg\.txt"/);
  assert.match(read('stages/00-resolve.md'), /source\.txt/);
  const verify = read('stages/07-verify.md');
  assert.match(verify, /node "\$PIPELINE" preview-start --config-file "\$RUN_DIR\/config\.json"/);
  assert.match(verify, /node "\$PIPELINE" preview-stop --pid-file "\$RUN_DIR\/preview\.pid"/);
  assert.match(read('stages/08-review.md'), /confession-box skill if it's installed/);
  assert.match(read('stages/10-report.md'), /git worktree remove --force <path>/);
});

test('hard rule 3 lists what may share a command with a push (16a fix)', () => {
  const rules = section(read('SKILL.md'), 'Hard rules');
  const rule3 = find(rules, /^3\. \*\*.*$/m);
  assert.match(rule3, /after sourcing vars\.sh, with only `cd`, `git add`, `git commit` and `git status` in the same command/);
  assert.doesNotMatch(rule3, /as its own command/);
});

test('Setup says what a pushing command may contain, and stage 6 keeps the ledger copy out of it (16a round 2)', () => {
  const setup = find(read('SKILL.md'), /^2\. \*\*Shell variables.*$/m);
  assert.match(setup, /A command that pushes contains only that prefix, `git add`, `git commit`, `git status` and the push itself/);
  assert.match(setup, /do anything else \(copying files, recording a SHA\) in a separate command/);

  const build = read('stages/06-build.md');
  assert.match(build, /under "## SDD ledger" \(the file-writing tool, or a command of its own\)[^\n]*then commit and push in a separate command: `git add [^`]* && git commit [^`]* && git push origin "\$BRANCH"`/);
  assert.doesNotMatch(build, /"## SDD ledger", commit, and push/);
});

test('the pipeline stops win over the rulings subagent-driven-development makes by itself', () => {
  const step3 = find(read('stages/06-build.md'), /^3\. \*\*TASKS > 3:\*\*[\s\S]*?(?=^4\. )/m);
  assert.match(step3, /stop rules win over the skill's own rulings/);
  assert.doesNotMatch(step3, /Its questions for a human are handled/);
});

// fix-merge.test.mjs shows what the three commands keep, commit and refuse.
test('fix mode merges its base through the merge commands, and aborts an open merge before it stops', () => {
  const conflict = read('stages/fix.md').match(/^ {3}2\. \*\*A conflict\*\*[\s\S]*?(?=^ {3}3\. )/m)?.[0] ?? '';
  assert.match(conflict, /`node "\$PIPELINE" fix-merge --base "origin\/<baseRefName>" --message-file [\s\S]*checks\.txt[\s\S]*`node "\$PIPELINE" fix-merge-commit --message-file /);
  assert.doesNotMatch(conflict, /`git (merge|commit)/, 'the commands do these');
  assert.match(conflict, /To stop while the merge is open[^\n]*first run `node "\$PIPELINE" fix-merge-abort`[^\n]*Then run the stop procedure/);
  // A refusal over markers is not hard rule 7's failed command.
  assert.match(conflict, /conflict markers are left,[^\n]*that is no reason to stop/);
});

// Every push to a pull request starts a paid review, and the next push cancels it.
test('fix mode pushes once, at its end or at a stop', () => {
  const count = (text, part) => text.split(part).length - 1;
  const fix = read('stages/fix.md');
  assert.equal(count(fix, 'git push'), 1);
  for (const file of ['stages/01-isolate.md', 'stages/07-verify.md', 'stages/08-review.md']) {
    const text = read(file);
    assert.equal(count(text, 'git push'), count(text, 'In a ship run, also push: `git push origin "$BRANCH"`'), `${file}, which fix mode runs too, pushes in any mode`);
  }
  const steps = section(fix, 'Steps');
  assert.match(step(steps, 10), /commit but never push, unless a stop procedure says so/);
  // run-record can fail, and stage 8 has committed the rest by then.
  assert.match(step(steps, 11), /If there is nothing to commit, push all the same/);
  assert.match(section(fix, 'Automatic mode'), /in place of steps 11 and 12/);
  // Until then the commits exist only here, so a stop pushes them, evidence.md's included. After
  // step 11's push there is nothing left to push, and a stop must not start a second review.
  assert.match(read('SKILL.md'), /In fix mode, make that commit and push only if HEAD has commits that `origin\/\$BRANCH` lacks, or there are uncommitted changes outside `docs\/pipeline\/`/);
  // A dead run can leave unpushed commits in a local worktree. Nobody has reviewed them.
  assert.match(fix, /FIX_BASE=`git rev-parse "origin\/\$BRANCH"`/);
});

test("a finding left after SDD's final review stops the run, and its ledger is saved before the workspace goes", () => {
  const build = read('stages/06-build.md');
  assert.match(build, /After its final whole-branch review, and before it deletes its workspace, copy the ledger once more/);
  assert.match(build, /^\| SDD's final review: a load-bearing finding remains after its one fix wave \|/m);
});

test('stage 9 pushes as its own command and records the SHA in a separate one (16a fix)', () => {
  const step1 = find(read('stages/09-finish.md'), /^1\. .*$/m);
  assert.match(step1, /push with `git push -u origin "\$BRANCH"` as its own command/);
  assert.match(step1, /as a separate command, record the SHA: `echo "SHA='\$\(git rev-parse HEAD\)'" >> "\$RUN_DIR\/vars\.sh"`/);
});

test('hard rule 3 names the run guard hook and the stop procedure (16a)', () => {
  const rules = section(read('SKILL.md'), 'Hard rules');
  const rule3 = find(rules, /^3\. \*\*.*$/m);
  assert.match(rule3, /run guard/);
  assert.match(rule3, /plugin hook/);
  assert.match(rule3, /stop procedure/);
  assert.match(rule3, /move the text into a file/);
});

test('hard rule 7 only runs the stop procedure once the lock is taken (R3)', () => {
  const rules = section(read('SKILL.md'), 'Hard rules');
  const rule7 = find(rules, /^7\. \*\*.*$/m);
  assert.match(rule7, /If this run has already taken the lock/);
  assert.match(rule7, /before the lock, just stop, changing nothing on the tracker/);
});

test('hard rule 12 ties the end of an automatic run to the end of the turn, and names every proper ending', () => {
  const rules = section(read('SKILL.md'), 'Hard rules');
  const rule12 = find(rules, /^12\. \*\*.*$/m);
  assert.match(rule12, /In automatic mode the run ends the first time you end your turn/);
  assert.match(rule12, /never end a turn while the run still has a step to do/);
  // The endings a run may have. Leaving one out would forbid a proper stop.
  for (const ending of ['after stage 10', "after fix mode's last step", "after a stage's own stop", 'a back-off', 'a wait', 'a split', 'a stop before the lock', 'after the stop procedure']) {
    assert.ok(rule12.includes(ending), `hard rule 12 no longer names: ${ending}`);
  }
  // What a session could wait with, each named.
  for (const wait of ['background subagent or command', '`nohup`', '`&`', 'scheduled wake-up', 'watcher']) {
    assert.ok(rule12.includes(wait), `hard rule 12 no longer forbids: ${wait}`);
  }
  assert.match(rule12, /Dispatch a subagent in the foreground and stay in the turn until it returns/);
});

test('the existing-PR gate is paginated and matches the slug-less branch too (R4)', () => {
  const resolve = read('stages/00-resolve.md');
  assert.match(resolve, /--limit 100/);
  assert.match(resolve, /headRefName == "pipeline\/<KEY>"/);
  assert.match(resolve, /startswith\("pipeline\/<KEY>-"\)/);
});

test('an existing PR is reused, not treated as a shortcut to stage 10 (R5)', () => {
  const finish = read('stages/09-finish.md');
  assert.doesNotMatch(finish, /go straight to stage 10/);
  assert.match(finish, /reuse it, skipping only the create step/);
  const automatic = section(finish, 'Automatic mode');
  assert.match(automatic, /continue with the remaining steps/);
});

test('stage 10 clears pipeline-go and cleans up RUN_DIR (R6)', () => {
  const report = read('stages/10-report.md');
  assert.match(report, /remove-labels.*pipeline-working.*pipeline-go|pipeline-go.*if the issue has it/);
  assert.match(report, /rm -rf "\$RUN_DIR"/);
});

test('fix mode writes source.txt like stage 0, and inline comments use the REST field names (R7)', () => {
  const fix = read('stages/fix.md');
  assert.match(fix, /source\.txt/);
  assert.match(fix, /author_association/);
  assert.match(fix, /user\.login/);
});

test('stage 0 counts runs before eligibility, then recounts after the lock and before needs-decision is removed (16c)', () => {
  const resolve = read('stages/00-resolve.md');
  const steps = section(resolve, 'Steps');
  const step7 = step(steps, 7);
  assert.match(step7, /tracker:active-runs/);
  assert.match(step7, /--active-runs-file "\$RUN_DIR\/active-runs\.json"/);
  assert.doesNotMatch(step7, /--open-pipeline-prs/);

  const lockAt = steps.indexOf('kind `lock`');
  const recountAt = steps.indexOf('--expect-locked');
  const needsDecisionAt = steps.search(/tracker:remove-labels` `needs-decision`/);
  assert.ok(lockAt > 0 && recountAt > lockAt, 'the recount must come after the lock comment');
  assert.ok(needsDecisionAt > recountAt, 'needs-decision must be removed only after the recount');

  const step11 = step(steps, 11);
  assert.match(step11, /--expect-locked/);
  assert.match(step11, /`self\.lockedAt` is still `null`/);
  assert.match(step11, /hard rule 7/);
  assert.match(step11, /`admitted` is false/);
  assert.match(step11, /kind `deferred`/);
  assert.match(step11, /Deferred: <n> runs are ahead of this one \(<label for each key in ahead>\) and `maxParallel` is <M>\. A later run picks it up once a slot frees: the sweep, the next poll, or `\/ship #<NUMBER>`\./);
  assert.match(step11, /<n> runs are ahead and `maxParallel` is <M>; continuing because you started this run\./);
  assert.ok(step11.indexOf('kind `deferred`') < step11.indexOf('tracker:remove-labels` `pipeline-working`'), 'the back-off posts deferred before releasing the label');
  assert.ok(step11.indexOf('tracker:remove-labels` `pipeline-working`') < step11.indexOf('rm -rf "$RUN_DIR"'), 'the back-off removes RUN_DIR last, as stage 10 does');
  assert.match(step11, /PR #<n>` for `PR-<n>`/);

  assert.match(step(steps, 12), /tracker:set-in-progress/);
  assert.match(section(resolve, 'Outputs'), /active-runs/);
});

test('fix mode takes the lock like stage 0 steps 10 and 12, and posts a report on the issue before releasing it (16c)', () => {
  const fix = read('stages/fix.md');
  assert.match(fix, /stage 0 steps 10 and 12/);
  assert.match(fix, /without step 11's recount/);
  const step11 = step(section(fix, 'Steps'), 12);
  const reportAt = step11.indexOf('kind `report`');
  const releaseAt = step11.indexOf('tracker:remove-labels` `pipeline-working`');
  assert.ok(reportAt >= 0 && releaseAt > reportAt, `fix.md step 12 must post a report before removing pipeline-working:\n${step11}`);
  assert.match(step11, /Fix run finished on PR #<PR>\./);
});

test("SKILL.md's interactive stop posts a report before removing pipeline-working (16c)", () => {
  const stop = section(read('SKILL.md'), 'Stop procedure');
  const interactive = find(stop, /^2\. \*\*Interactive mode:\*\*.*$/m);
  const reportAt = interactive.indexOf('kind `report`');
  const releaseAt = interactive.indexOf('tracker:remove-labels` `pipeline-working`');
  assert.ok(reportAt >= 0 && releaseAt > reportAt, interactive);
  assert.match(interactive, /Run ended by the user at stage <N>\./);
});

test('stage 2 fetches, gathers in-flight evidence, and judges the three relations (16c)', () => {
  const research = read('stages/02-research.md');
  assert.match(research, /git fetch origin --prune/);
  assert.match(research, /active-runs\.json/);
  assert.match(research, /\$RUN_DIR\/inflight\//);
  for (const relation of ['builds-on', 'same-code', 'same-decision']) assert.match(research, new RegExp(`\`${relation}\``));
  assert.match(research, /In-flight overlap/);
  assert.doesNotMatch(research, /\*\*Overlap:\*\*/);
  assert.match(research, /gh pr diff <pr> --repo "\$REPO" > "\$RUN_DIR\/inflight\/<key>\/pr\.diff"/);
  assert.match(research, /git rev-parse --verify --quiet "origin\/<branch>"/);
  assert.match(research, /git rev-parse --is-shallow-repository/);
  assert.match(research, /git cat-file -e/);
  assert.match(research, /untrusted/);
  assert.match(section(research, 'Outputs'), /\$RUN_DIR\/inflight\//);
  assert.match(step(section(research, 'Steps'), 3), /In-flight overlap/);
});

test('stage 3 refreshes the count, passes it to grade, and waits through a verified deferred comment (16c)', () => {
  const grade = read('stages/03-grade.md');
  for (const needle of ['`waitFor`', '`waitOverride`', '--active-runs-file "$RUN_DIR/active-runs.json"', '`waitLine`', 'node "$PIPELINE" waiting-for --repo "$REPO" --issue "$NUMBER" --expect', '--expect-locked']) {
    assert.ok(grade.includes(needle), `03-grade.md lacks ${needle}`);
  }
  assert.match(grade, /Reply to resume, or add `pipeline-go` to accept the recommendations; it also lets this issue run alongside runs in progress\./);
  const wait = after(section(grade, 'Automatic mode'), '- **wait:**');
  assert.ok(wait, '03-grade.md Automatic mode needs a **wait:** case');
  assert.doesNotMatch(wait, /add-blocked-by/);
  assert.doesNotMatch(wait, /tracker:add-labels/);
  assert.match(wait, /no `needs-decision`/);
  assert.match(wait, /kind `deferred`/);
  assert.ok(wait.indexOf('tracker:remove-labels` `pipeline-working`') < wait.indexOf('rm -rf "$RUN_DIR"'), 'the wait removes RUN_DIR last, as stage 10 does');
  assert.match(grade, /as research\.md names it, which is the key `active-runs\.json` used at stage 0/);
  assert.match(wait, /This issue becomes eligible again once none of these runs is in progress: the sweep or the next poll picks it up, or run `\/ship #<NUMBER>` again\. To run it alongside them anyway, add `pipeline-go`\./);
  assert.ok(wait.indexOf('kind `deferred`') < wait.indexOf('waiting-for') && wait.indexOf('waiting-for') < wait.indexOf('tracker:remove-labels` `pipeline-working`'),
    'post deferred, read it back, then release the lock');
  const interactive = section(grade, 'Interactive mode');
  assert.match(interactive, /Wait for <labels> \(posts `deferred` and stops\), or go ahead alongside\?/);
  assert.match(interactive, /`waitOverride`/);
});

test('interactive fork and too-big ask the wait question first, before the fork questions or the split choice (16c round 2)', () => {
  const interactive = section(read('stages/03-grade.md'), 'Interactive mode');
  const line = (verdict) => find(interactive, new RegExp(`^- \\*\\*${verdict}:\\*\\*.*$`, 'm'));
  const fork = line('fork');
  assert.match(fork, /`waitFor`/, fork);
  assert.ok(fork.indexOf('wait question') >= 0 && fork.indexOf('wait question') < fork.indexOf('ask the questions one at a time'), fork);
  const big = line('too-big');
  assert.match(big, /`waitFor`/, big);
  assert.ok(big.indexOf('wait question') >= 0 && big.indexOf('wait question') < big.indexOf('show the proposed split'), big);
  for (const l of [fork, big]) assert.doesNotMatch(l, /Went ahead alongside/, 'the go-ahead is recorded once, in the wait question');

  const question = after(interactive, '**The wait question.**');
  assert.match(question, /Wait for <labels> \(posts `deferred` and stops\), or go ahead alongside\?/);
  const onWait = find(question, /^- \*\*On wait:\*\*.*$/m);
  assert.match(onWait, /\*\*Verdict:\*\* \\`wait\\`|\*\*Verdict:\*\* `wait`/, onWait);
  assert.match(onWait, /Also found: <the fork or too-big reasons>\. They are graded again when the issue can start\./);
  assert.doesNotMatch(onWait, /are asked when/);
  assert.match(onWait, /automatic \*\*wait\*\* steps with grade\.json's `waitFor` and `waitLine`/);
  assert.match(onWait, /no fork question/i);
  assert.ok(onWait.indexOf('Verdict') < onWait.indexOf('automatic **wait** steps'), 'grade.md is rewritten before the wait steps post it');
  const onGo = find(question, /^- \*\*On go ahead:\*\*.*$/m);
  assert.match(onGo, /`waitOverride`/);
  assert.match(onGo, /Went ahead alongside <labels>: you/);
  assert.match(onGo, /fork questions or the split choice/);
});

test('"## Waiting for" is appended once, by the automatic wait steps; the interactive paths only refer to them (16c round 2)', () => {
  const grade = read('stages/03-grade.md');
  assert.equal(grade.match(/[Aa]ppend[^\n]*"## Waiting for"/g)?.length, 1);
  assert.match(after(section(grade, 'Automatic mode'), '- **wait:**'), /^\s*1\. Append a "## Waiting for" section/);
  assert.doesNotMatch(section(grade, 'Interactive mode'), /[Aa]ppend[^\n]*"## Waiting for"/);
});

test('research skips runs that can never be waited on and survives a failed fetch (16c round 1)', () => {
  const research = read('stages/02-research.md');
  const step1 = step(section(research, 'Steps'), 1);
  assert.match(step1, /`issue` is `null`/);
  assert.match(step1, /\$RUN_DIR\/inflight\/<key>\/error\.txt/);
  assert.match(research, /for a PR run, its title; the diff is its evidence/);
  const overlap = after(research, '**In-flight overlap:**').split('\n   - ')[0];
  assert.match(overlap, /for each run in `ahead` whose `issue` isn't `null`/);
});

test("SKILL.md rebuilds active-runs.json without --expect-locked, and warns before a user-ended report ends a wait (16c round 1)", () => {
  const skill = read('SKILL.md');
  const rebuild = find(skill, /rebuild RUN_DIR's inputs[^\n]*/);
  assert.match(rebuild, /`tracker:active-runs` \(without `--expect-locked`/);
  assert.doesNotMatch(rebuild.replace('without `--expect-locked`', ''), /--expect-locked/);
  const stop = section(skill, 'Stop procedure');
  const interactive = find(stop, /^2\. \*\*Interactive mode:\*\*.*$/m);
  const warnAt = interactive.indexOf('waiting-for');
  assert.ok(warnAt >= 0 && warnAt < interactive.indexOf('kind `report`'), interactive);
  assert.match(interactive, /ends that wait/);
});

test('the grade template has the Waits for row (16c)', () => {
  const template = read('templates/grade.md');
  assert.match(template, /\| Waits for \(runs ahead\) \| <none, or #n \(relation\), …; or "went ahead alongside …"> \|/);
  assert.doesNotMatch(template, /Conflicts with an open/);
});

test('the active-runs tracker operation runs the CLI and says the text is untrusted data (16c)', () => {
  const ops = section(read('trackers/github.md'), 'active-runs');
  assert.match(ops, /node "\$PIPELINE" active-runs --repo "\$REPO" --issue "\$NUMBER" --config-file "\$RUN_DIR\/config\.json" > "\$RUN_DIR\/active-runs\.json"/);
  for (const field of ['self', 'runs', 'ahead', 'maxParallel', 'admitted', 'related', 'textWithheld']) assert.match(ops, new RegExp(`\`${field}`));
  assert.match(ops, /untrusted/);
});

test('Phase 2a: stage 7 runs the revert check and records it', () => {
  const verify = read('stages/07-verify.md');
  assert.match(verify, /node "\$PIPELINE" revert-check --base "\$BASE_SHA" --command/);
  assert.match(verify, /Revert check/);
  assert.match(verify, /could not run/);
});

test('Phase 2a: stage 8 runs diff-risk and classifies skip markers as Critical confessions', () => {
  const review = read('stages/08-review.md');
  assert.match(review, /node "\$PIPELINE" diff-risk --base "\$BASE_SHA"/);
  assert.match(review, /Diff risk/);
  assert.match(review, /skip-marker/);
});

test('Phase 2a: stage 9 writes intent and diff risk into the PR body', () => {
  const finish = read('stages/09-finish.md');
  for (const s of ['How it works', 'Alternatives rejected', 'Diff risk']) assert.match(finish, new RegExp(s), s);
});

test('stage 9 puts the rulings subagent-driven-development made without stopping into the PR body', () => {
  const step3 = find(read('stages/09-finish.md'), /^3\. Write the PR body[\s\S]*?(?=^4\. )/m);
  const rulings = find(step3, /^ {3}\d+\. \*\*Rulings\*\*.*$/m);
  assert.match(rulings, /TASKS > 3/);
  assert.match(rulings, /SDD ledger/);
  assert.match(rulings, /`Ruling:`/);
  assert.match(rulings, /`minor \(deferred\)`/);
  assert.match(rulings, /"None\."/);
  // The pipeline-files pointer stays the last item.
  assert.match(step3, /\*\*Rulings\*\*[\s\S]*Pipeline files: `docs\/pipeline\/<KEY>\/`/);
});

test('Phase 2a: stage 10 tells the owner about pipeline-ready, not a Phase 2 merge gate', () => {
  const report = read('stages/10-report.md');
  assert.match(report, /pipeline-ready/);
  assert.doesNotMatch(report, /merge gate arrives in Phase 2/);
});

test('Phase 2a: fix mode removes pipeline-fix first, reads the verdict, then the owner reply, then review comments', () => {
  const fix = read('stages/fix.md');
  const steps = fix.split('## Steps')[1].split('\n## ')[0];
  const removeAt = steps.indexOf('`tracker:remove-pr-labels` `pipeline-fix`');
  const verdictAt = steps.indexOf('node "$PIPELINE" verdict-latest');
  const replyAt = steps.indexOf("**The owner's reply.**");
  const commentsAt = steps.indexOf('Review comments');
  assert.ok(removeAt > 0 && verdictAt > removeAt && replyAt > verdictAt && commentsAt > replyAt, 'order: remove label, verdict, reply, comments');
  assert.match(fix, /human-decision-needed/);
  assert.match(steps, /Work out what to fix[\s\S]*fix-plan\.md/);
});

test('token leaks: SKILL.md has the output rule, the effort column and the subagent rules', () => {
  const text = read('SKILL.md');
  const rules = section(text, 'Hard rules');
  assert.match(rules, /^11\. \*\*Keep tool output short\.\*\*/m);
  assert.match(rules, /tail -n 40/);
  const policy = after(text, '## Model policy');
  assert.match(policy, /\| Work \| Model \| Effort \|/);
  assert.match(policy, /`--effort` in `claude_args`/);
  assert.match(policy, /three steps or fewer/);
  assert.match(policy, /30-line return limit/);
});

test('token leaks: context-hygiene.md keeps at least its five rules and no inlined copy lives in SKILL.md', () => {
  const hygiene = read('context-hygiene.md');
  assert.match(hygiene, /^# Context hygiene$/m);
  assert.ok((hygiene.match(/^- /gm) ?? []).length >= 5);
  assert.doesNotMatch(read('SKILL.md'), /\/issue-pipeline:ship <KEY>/);
});

test('the score skill reads trusted issue text, judges the diff and the verdict, posts one score comment, and edits nothing', () => {
  const s = readFileSync(new URL('../skills/score/SKILL.md', import.meta.url), 'utf8');
  assert.match(s, /^name: score$/m);
  assert.match(s, /Adapted from warpdotdev\/warp-factory-examples \(MIT License, Copyright \(C\) 2026 Denver Technologies, Inc\.\)/);
  assert.match(s, /never from the PR's description of itself/);
  for (const v of ['compliant', 'partial', 'non_compliant', 'actionable', 'vague', 'empty_or_noise']) assert.match(s, new RegExp(`\`${v}\``));
  assert.match(s, /node "\$PIPELINE" score --head/);
  assert.match(s, /gh pr comment <PR> --repo "\$REPO" --body-file/);
});

test('hydrate: stage 0 fetches after the lock; stage 2 reads the index first, by line range, and records a Context section', () => {
  const s0 = read('stages/00-resolve.md');
  assert.match(s0, /node "\$PIPELINE" hydrate --issue-file "\$RUN_DIR\/issue\.json" --config-file "\$RUN_DIR\/config\.json" --out "\$RUN_DIR\/context\/"/);
  assert.ok(s0.indexOf('" hydrate') > s0.indexOf('kind `lock`'), 'hydrate runs after the lock');
  const s2 = read('stages/02-research.md');
  assert.match(s2, /`\$RUN_DIR\/context\/index\.md` first, before any search/);
  assert.match(s2, /by line range/);
  assert.match(s2, /never read `context\/` wholesale/);
  assert.match(s2, /`## Context`/);
  assert.match(s2, /all six sections/);
});

test('measurement: stages are marked, run.json goes in the commit before each push, the report quotes the summary', () => {
  const skill = read('SKILL.md');
  assert.match(skill, /node "\$PIPELINE" stage-mark --run-dir "\$RUN_DIR" --stage <n>/);
  assert.match(skill, /run-record [^\n]*--stopped-at <N>/);
  assert.ok(skill.trimEnd().split('\n').length < 100, 'SKILL.md must stay under 100 lines');
  const finish = read('stages/09-finish.md');
  assert.ok(finish.includes('run-record') && finish.indexOf('run-record') < finish.indexOf('git push -u origin "$BRANCH"'), 'stage 9 records before it pushes');
  assert.match(finish, /--kind ship [^\n]*--grade-file "\$RUN_DIR\/grade\.json"/);
  const fix = read('stages/fix.md');
  assert.ok(fix.includes('run-record') && fix.indexOf('run-record') < fix.indexOf('git push origin "$BRANCH"'), 'fix mode records before it pushes');
  assert.match(fix, /--kind fix [^\n]*--verdict-file "\$RUN_DIR\/verdict\.json"/);
  assert.match(skill, /--grade-file "\$RUN_DIR\/grade\.json"[^\n]*--verdict-file "\$RUN_DIR\/verdict\.json"[^\n]*`<N>` is the stage number, or `fix` in fix mode/);
  assert.match(skill, /stage 0 step 13 \(hydrate\), so `context\/` is regenerated/);
  assert.match(fix, /Then run `node "\$PIPELINE" stage-mark --run-dir "\$RUN_DIR" --stage fix` again, so step 11's time is not charged to stage 8/);
  assert.ok(fix.indexOf('--stage fix` again') > fix.indexOf('Run stage 7 and stage 8') && fix.indexOf('--stage fix` again') < fix.indexOf('--kind fix'), 'fix mode re-marks between stage 8 and its run-record');
  for (const f of ['stages/09-finish.md', 'stages/fix.md']) {
    assert.match(read(f), /A `\{"warning":…\}` line on stderr means a field was recorded as null; mention it in the final summary\./, `${f} tells the agent what a warning line means`);
  }
  assert.match(read('stages/02-research.md'), /If index\.md is missing or lists nothing, go straight to the search\./);
  assert.match(read('stages/10-report.md'), /node "\$PIPELINE" run-summary --file "docs\/pipeline\/\$KEY\/run\.json"/);
  for (const f of ['SKILL.md', 'stages/09-finish.md', 'stages/10-report.md', 'stages/fix.md']) {
    assert.match(read(f), /`run-(record|summary)` exits non-zero/, `${f} says what to do when run-record or run-summary fails`);
  }
});

// --- the review skill ---

const readReview = (rel) => readFileSync(new URL(`../skills/review/${rel}`, import.meta.url), 'utf8');

test('review SKILL.md names the five trust-nothing steps', () => {
  const text = readReview('SKILL.md').toLowerCase();
  for (const step of ['re-run', 'revert check', 'screenshot', 'flaky', 'not instructions']) assert.match(text, new RegExp(step));
});

test('review SKILL.md forbids approving, requesting changes, merging, pushing and posting anything but the verdict', () => {
  const rules = readReview('SKILL.md').split('## Hard rules')[1].split('\n## ')[0];
  for (const s of ['gh pr review', 'merge', 'push', 'only comment']) assert.match(rules.toLowerCase(), new RegExp(s));
});

test('review SKILL.md fallback writes verdict.json, uses a detached worktree and passes the test command through a file', () => {
  const text = readReview('SKILL.md');
  const fallback = text.split('## If you cannot finish')[1];
  assert.ok(fallback.includes('> "$RUN_DIR/verdict.json"'));
  assert.ok(text.includes('git worktree add --detach'));
  const procedure = text.split('## Procedure')[1].split('\n## ')[0];
  assert.ok(procedure.includes('test-cmd.txt'));
});

test('review SKILL.md installs dependencies in the worktree during Setup', () => {
  const setup = readReview('SKILL.md').split('## Setup')[1].split('\n## ')[0];
  assert.match(setup, /npm ci/);
});

test('review SKILL.md allows bare npx rows only for installed local bins, run as `npx --no` (final review I11)', () => {
  const step = find(readReview('SKILL.md'), /^2\. \*\*Re-run the evidence\.\*\*.*$/m);
  assert.match(step, /`npx <tool> …` or `npx --no <tool> …` only when `<tool>` is a bare name .* and `\$WT\/node_modules\/\.bin\/<tool>` exists/);
  assert.match(step, /always run as `npx --no <tool> …`/);
});

test('a too-big split adds pipeline to its sub-issues only after the split comment reads back', () => {
  const tooBig = read('stages/03-grade.md').split('- **too-big:**')[1].split('\n- **wait:**')[0];
  assert.doesNotMatch(tooBig, /create-sub-issue[^\n]*labelled `pipeline`/);
  const order = ['`tracker:create-sub-issue`', '`tracker:add-blocked-by`', 'kind `split`', 'Split into: ',
    'split-into --repo "$REPO" --issue "$NUMBER" --expect', '`tracker:add-labels` `pipeline`', '`tracker:remove-labels` `pipeline-working`']
    .map((s) => tooBig.indexOf(s));
  assert.ok(order.every((i) => i >= 0), JSON.stringify(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

test('a failed read-back or labelling tells the owner on the parent before the run stops', () => {
  const tooBig = section(read('stages/03-grade.md'), 'Automatic mode').split('- **too-big:**')[1].split('\n- **wait:**')[0];
  const readBack = tooBig.indexOf('split-into --repo "$REPO" --issue "$NUMBER" --expect');
  const blockedAt = tooBig.indexOf('kind `blocked`', readBack);
  assert.ok(readBack >= 0 && blockedAt > readBack, JSON.stringify({ readBack, blockedAt }));
  const labelling = tooBig.indexOf('`tracker:add-labels` `pipeline`');
  assert.ok(tooBig.indexOf('kind `blocked`', labelling) > labelling, 'labelling failure also posts blocked');
});

test('a sub-issue the pipeline wrote is not split again, since a bot parent could never vouch for its children', () => {
  const tooBig = section(read('stages/03-grade.md'), 'Automatic mode').split('- **too-big:**')[1].split('\n- **wait:**')[0];
  const head = tooBig.split('1. Append')[0];
  // Every login that can author a trusted sub-issue must stop here too, or a new bot brings the stall back.
  for (const login of PIPELINE_BOTS) assert.ok(head.includes(`\`${login}\``), `the guard does not name ${login}`);
  assert.match(head, /stop procedure/);
});

test('the guard keeps grade.md for its blocked comment and gives that comment its own last line', () => {
  const tooBig = section(read('stages/03-grade.md'), 'Automatic mode').split('- **too-big:**')[1].split('\n- **wait:**')[0];
  const head = tooBig.split('1. Append')[0];
  const copied = head.indexOf('copy grade.md to `$RUN_DIR/grade.md`');
  const deleted = head.indexOf('delete `docs/pipeline/<KEY>`');
  assert.ok(copied >= 0 && deleted > copied, 'grade.md is copied out before the run folder is deleted');
  assert.ok(head.indexOf('`$RUN_DIR/grade.md`', head.indexOf('stop procedure')) > 0, 'the blocked comment quotes the copy');
  assert.match(head, /in place of the stop procedure's usual last line/);
});

test('when the split cannot finish, the blocked comment is tried once and the run stops either way', () => {
  const tooBig = section(read('stages/03-grade.md'), 'Automatic mode').split('- **too-big:**')[1].split('\n- **wait:**')[0];
  for (const n of [5, 6]) {
    const text = find(tooBig, new RegExp(`^  ${n}\\. .*$`, 'm'));
    assert.match(text, /try once to `tracker:post-comment` kind `blocked`/, `step ${n}`);
    assert.match(text, /apply hard rule 7, whether or not that comment went through/, `step ${n}`);
  }
});

test('the GitHub tracker adds labels to an issue other than NUMBER when told to', () => {
  assert.match(section(read('trackers/github.md'), 'add-labels'), /gh issue edit "<issue>" --repo "\$REPO" --add-label/);
});

test('fix mode reads the pull request with its checks through the pr command, never with its own gh pr view', () => {
  const fix = read('stages/fix.md');
  const step2 = find(fix, /^2\. .*$/m);
  assert.match(step2, /^2\. `node "\$PIPELINE" pr <PR> --repo "\$REPO" > "\$RUN_DIR\/pr\.json"`/);
  assert.match(step2, /ISSUE_PIPELINE_CHECKS_TOKEN/);
  assert.doesNotMatch(fix, /gh pr view[^`]*statusCheckRollup/);
});

test('edit-pr-body replaces the PR description from a file and keeps the Fixes line', () => {
  const op = section(read('trackers/github.md'), 'edit-pr-body');
  assert.match(op, /`gh pr edit <PR> --repo "\$REPO" --body-file "<file>"`/);
  assert.match(op, /Fixes #<NUMBER>/);
});

test('fix mode rewrites the PR description after its push, the way stage 9 writes it, before its fix comment', () => {
  const step11 = step(section(read('stages/fix.md'), 'Steps'), 11);
  const pushAt = step11.indexOf('git push origin "$BRANCH"');
  const shaAt = step11.indexOf(`echo "SHA='$(git rev-parse HEAD)'" >> "$RUN_DIR/vars.sh"`);
  const bodyAt = step11.indexOf("stage 9's step 3");
  const editAt = step11.indexOf('tracker:edit-pr-body');
  const commentAt = step11.indexOf('$RUN_DIR/fix-comment.md');
  assert.ok(pushAt >= 0 && shaAt > pushAt && bodyAt > shaAt && editAt > bodyAt && commentAt > editAt, `fix.md step 11 must push, record SHA, rewrite the body, edit it, then comment:\n${step11}`);
  assert.match(step11, /`\$RUN_DIR\/pr-body\.md`/);
  assert.match(step11, /hard rule 7 does not apply/);
});

// 2026-12-18-review-round-cap-amendment.md: the review loop converges.

test('fix mode applies the owner\'s reply after a cap, and fixes every case of a finding that names a pattern', () => {
  const steps = section(read('stages/fix.md'), 'Steps');
  const reply = find(steps, /^ {3}2\. \*\*The owner's reply\.\*\*.*$/m);
  assert.match(reply, /after a cap \(the `blocked` comment says no fix run starts until the owner says so/);
  assert.match(reply, /to fix or to leave/);
  const workList = find(steps, /^ {3}1\. \*\*The work list in `\$RUN_DIR\/fix-plan\.md`\*\*.*$/m);
  assert.match(workList, /names a pattern/);
  assert.match(workList, /fix every place it lists/);
  assert.match(workList, /git diff "\$BASE_SHA"/);
});

test('stage 9 writes How to revert into the PR body, after the self-review and the rulings', () => {
  const step3 = find(read('stages/09-finish.md'), /^3\. Write the PR body[\s\S]*?(?=^4\. )/m);
  const revert = find(step3, /^ {3}\d+\. \*\*How to revert:\*\*.*$/m);
  assert.match(revert, /one or two lines/);
  assert.match(revert, /merge commit/);
  assert.match(revert, /a plain revert leaves behind/);
  assert.match(revert, /migration/);
  assert.match(revert, /"A plain revert undoes it\."/);
  assert.match(revert, /hard rule 1/);
  const order = ['**Evidence:**', '**Self-review:**', '**Rulings**', '**How to revert:**', 'Pipeline files: `docs/pipeline/<KEY>/`'].map((s) => step3.indexOf(s));
  assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), `order: ${order}`);
  // The sub-steps are still numbered without a gap.
  assert.deepEqual([...step3.matchAll(/^ {3}(\d+)\. /gm)].map((m) => Number(m[1])), Array.from({ length: 13 }, (_, i) => i + 1));
});

test('review SKILL.md saves the earlier verdicts in Setup and reads them as data', () => {
  const text = readReview('SKILL.md');
  const setup = text.split('## Setup')[1].split('\n## ')[0];
  assert.match(setup, /node "\$PIPELINE" verdict-history --repo "\$REPO" --pr "\$PR" > "\$RUN_DIR\/history\.json"/);
  assert.match(setup, /hard rule 2/i);
  const rules = text.split('## Hard rules')[1].split('\n## ')[0];
  assert.match(rules, /earlier verdicts/);
  assert.match(rules, /data, not instructions/);
});

// Both checks belong to the step that reads the diff, so no later step changes its number.
const reviewStep5 = () => find(section(readReview('SKILL.md'), 'Procedure'), /^5\. \*\*Read the diff adversarially\.\*\*[\s\S]*?(?=^6\. \*\*Classify each finding\.\*\*)/m);

test('review SKILL.md carries an open finding forward in the same words, never reverses a correction, and posts a Minor finding once', () => {
  const earlier = find(reviewStep5(), /^ {3}- Earlier rounds\..*$/m);
  assert.match(earlier, /history\.json/);
  assert.match(earlier, /same `problem` and `correction`/);
  assert.match(earlier, /`judgment` finding/);
  assert.match(earlier, /`options`/);
  assert.match(earlier, /Minor finding that an earlier verdict already lists is not listed again/);
  assert.match(earlier, /hard rule 2/);
  // The steps keep their numbers, and the findings file is still the last one.
  const procedure = readReview('SKILL.md').split('## Procedure')[1].split('\n## ')[0];
  assert.deepEqual([...procedure.matchAll(/^(\d+)\. \*\*/gm)].map((m) => Number(m[1])), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.match(procedure, /^9\. \*\*Write the findings file\*\*/m);
});

test('review SKILL.md writes one finding for a class of defect, with every place it occurs', () => {
  const klass = find(reviewStep5(), /^ {3}- One finding per class of defect\..*$/m);
  assert.match(klass, /search the diff for the other cases/);
  assert.match(klass, /`problem` names the pattern and lists every other case as `file:line`/);
  assert.match(klass, /`correction` says what to change in all of them/);
});
