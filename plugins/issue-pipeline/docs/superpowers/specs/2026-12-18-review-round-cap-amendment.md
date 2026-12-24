# Review round cap amendment (2026-12-18)

Amendment to `2026-09-24-issue-pipeline-design.md`, for issue-pipeline 0.3.12. Status: written and built on 2026-12-18 on the branch `feat/review-loop-cap`, at the owner's request, and waiting for the owner's review. Not yet run in Actions. Revised on 2026-12-22 by `2026-12-22-fix-run-limit-amendment.md`: the gate now also stops a fix run for red CI or a conflict once the pull request has had `maxFixRounds` of them, which this document left to fix mode.

## Why

Anthropic's post "How the Claude Code team does code review" (https://claude.dev/blog/solving-code-review-at-anthropic/) describes an agent that writes and an agent that reviews keeping each other busy: one pull request went through more than fifty rounds in a night. The team's answers were a round cap (after three rounds the reviewer asks the author to step back), a re-review of only the new diff once the first review is done, findings that name the class of bug so that every instance gets fixed, and no repeats of findings already posted. Their pull request template also asks how a change was tested and how to undo it.

The pipeline has the same two agents. `pipeline-review` reads the whole diff from scratch at every head, without seeing what it found before, and `pipeline-ready` answers each `revision-needed` verdict with the `pipeline-fix` label. `decideReady` keeps no count of earlier rounds.

One bound exists today. Design spec §5.1 says a pull request gets at most 2 fix runs, and step 6 of `stages/fix.md` is the only place that enforces it: the fix session counts the lock comments on the issue that start with "Fix run started" and stops at two. That has four weak points.

- A model does the counting, in prose.
- The refusal is paid for. The third fix run starts, reads the pull request and the issue, and only then stops.
- It refuses the owner too. After two fix runs, a reply on a `needs-decision` issue starts a fix run (`lane.mjs` routes it) and step 6 stops that run as well, so the reply can never be applied.
- The spec says the fix runs are "counted by the pipeline's marked comments on" the pull request. The stage counts lock comments on the issue.

The handoff notes record one fix run in Actions that worked (pull request 35 of the public sandbox, on 0.3.7) and none that reached the count. Apart from it, the only limits are per run: 15 dollars and 60 minutes for a review, 25 dollars and 150 minutes for a fix run.

## Goals

- The review loop ends by a rule in the gate's code, before another run is paid for, and the owner gets the findings that are still open.
- One number bounds the loop and each repository can set it: `maxFixRounds`.
- After the cap the owner's reply still starts a fix run.
- The reviewer sees what earlier rounds of the same pull request found, and writes a defect that repeats as one finding.
- The pull request body says how to revert the change.

## Non-goals

- Re-review of only the new diff. See "Left out" below.
- A cap in the gate for red CI and merge conflicts. See "Do red CI and conflicts count?".
- The self-review inside a ship run (stage 8). It already stops after 2 fix rounds.
- A run on either sandbox. This work was built without touching them.

## Anti-goals

- A cap that hides findings. The verdict stays on the pull request, and the `needs-decision` comment copies its Critical and Important findings.
- A reviewer that follows earlier reviews. It reads them as data and checks each one against the code (hard rule 2 of the review skill).
- A count kept anywhere but on GitHub. Every run starts with no memory.

## What counts as a round

A round is a head whose newest verdict is `revision-needed`. Each one is a request for a fix that the reviewer made, and `pipeline-ready` reads it from the pull request comments it already fetches, through the parser and the author rule it routes on (`parseVerdictBody`, `isVerdictAuthor`). The cap is checked only when the head's own verdict is `revision-needed`, and that head is in the count, so the count cannot miss a round the gate is about to act on.

A review that runs twice on one head adds no round, since only the newest verdict of a head counts. A `human-decision-needed` verdict is not a round either. It never starts a fix run by itself (§5.1). A review job that fails after it posted an `accepted` verdict is not capped: `decideReady` answers it with a fix, as it did before, because no revision was asked for on that head.

Until 0.3.16 (2026-12-24) the count could run ahead of the fix runs. A fix run pushed more than once: stage 8 pushed after each of its own fix rounds, and step 11 of `fix.md` pushed the run record. Each push starts a review, and `pipeline-review` cancels the review of a head when the next push arrives. A head in the middle therefore got a verdict only when its review finished first. When that verdict was `revision-needed` it was a round, although the gate had asked for no fix on that head. So the gate asked for a fix on at most `maxFixRounds` heads, and sometimes on fewer. The error was on the side of asking the owner sooner. A fix run now pushes once, at its end or when it stops, and leaves no heads in the middle.

The count stands still when a fix run pushes nothing. The head and its verdict stay as they were, the run has removed `pipeline-fix`, and the gate adds the label again for the same head. Fix mode's own count is what ends that.

### Do red CI and conflicts count?

No, the gate does not count them.

- The cap is for a loop with no end that both sides can check. Each review is a new opinion and can find something new every time. Red CI ends when the check is green, and a conflict ends when GitHub calls the branch mergeable.
- They leave nothing on the pull request that the gate could count without a new read. A `revision-needed` round leaves a verdict comment tied to a head. A fix for red CI or a conflict leaves a `report` comment that the fix session writes in its own words, with no reason in it, and a run that stops early leaves none.
- They cannot hide a review loop. Every fix pushes a head, every head is reviewed, and a `revision-needed` verdict there is a counted round.

What bounds them is fix mode's own count, which counts every fix run whatever started it. This amendment keeps that count, moves it out of the prose into the CLI and gives it the same number. So once a pull request has had `maxFixRounds` fix runs, another one starts only on the owner's reply. For red CI and conflicts that refusal still costs the start of a run, as it does today.

## Approaches

1. Count review rounds from the verdict comments, in the gate. Chosen. It needs no new read and uses the record the gate already routes on.
2. Count the fix runs' lock comments on the linked issue, in the gate, for every reason. One count would cover all three reasons. But a model writes the text it matches ("Fix run started"), the gate reads the issue only after it has decided, and a pull request with no linked issue has no count at all.
3. Count the `labeled` events for `pipeline-fix` in the pull request's timeline. GitHub writes them, so none can be forgotten, and they cover every reason. It is a new read in `pipeline-ready`, and the last new read there failed on a private repository for a reason nobody could see in the code (`2026-11-18-ready-checks-token-amendment.md`). It should not go in without a sandbox run.
4. Leave the cap in fix mode and only change the number. The refusal would still be paid for and a model would still count.

## The design

### Config

`.claude/pipeline.json` gains `maxFixRounds`, an integer of at least 1, default 3. `validateConfig` checks it the way it checks `maxParallel`. The default is the post's three rounds. It replaces the spec's fixed 2.

### Counting

`verdict.mjs` gains `verdictHistory(comments)`: the newest valid verdict of each head, oldest first, taken from pipeline comments whose author may set a verdict. `latestVerdict` now reads from it, so one rule decides which comments count. `revisionRounds(comments)` is the number of `revision-needed` verdicts in that history, the current head included.

### The gate

`decideReady({ pr, config, verdict, revisionRounds })`. At the point where it returned `fix` with the reason `review`, it now returns `needs-decision` when `revisionRounds` is greater than `config.maxFixRounds`. The result carries the reason `review: fix round cap reached (maxFixRounds <n>)`, `cap: { rounds, max }`, and the verdict's Critical and Important findings. With the default, the first three `revision-needed` heads each get a fix run and the fourth goes to the owner.

In §7.1's pseudo-code, the branch for a failed `pipeline-review` becomes:

```
if verdict == "human decision needed":
    label needs-decision on the issue once per head SHA; copy the judgment findings there; continue
else if more than maxFixRounds heads of this PR have a "revision needed" verdict:
    label needs-decision on the issue once per head SHA; copy the Critical and Important findings there; continue
else:
    label pipeline-fix once per head SHA; continue
```

Everything after the decision is the `needs-decision` path that exists: `runReady` waits while a run holds the issue's lock, removes a stale `ready` label, posts one `blocked` comment per head on the linked issue (on the pull request when no issue is linked) and adds `needs-decision`. `blockedBody` takes the cap and changes its first and last lines. The comment then says that the review asked for a revision again, on how many heads it has done so and what `maxFixRounds` is, lists the findings, and asks the owner to reply with what the fix run should do.

### After the cap

The owner's reply on the issue starts a fix run, the way it does after a `human-decision-needed` verdict. That run takes the verdict's findings as its work list and the reply as the decision on them (`fix.md` step 7). If the review of the new head says `revision-needed` again, the pull request is still over the cap, so that head goes to the owner too. From the cap on, every further round costs a reply. The owner can also merge or close the pull request: nothing here changes who merges.

A reply can say how to fix a finding, or that the reviewer is wrong about it. It cannot make the next review drop a finding. The reviewer reads the code and the earlier verdicts and does not read the owner's replies, so a finding the owner tells the fix run to leave is declined in `evidence.md` and comes up again at the next head. The `human-decision-needed` path has had this gap since it was built: an owner who picks the option that keeps the code as it is gets the same finding back. The cap's comment says so, and says that merging or closing the pull request by hand ends the loop without a fix. "Left out" below says what honouring such a decision would need.

### Fix mode's own count

A new command, `node "$PIPELINE" fix-runs --issue-file "$RUN_DIR/issue.json" --max <maxFixRounds>`, prints `{ started, max, ownerAsked, allowed }`.

- `started` is the number of lock comments on the issue whose text starts with "Fix run started". It is the count step 6 made by hand, and the one `acceptance/verify-fixture.mjs` computes, which now calls the same function (`fixRunsStarted` in `fix-runs.mjs`).
- `ownerAsked` is `hasNewTrustedReply` from `eligibility.mjs`: an unmarked comment by a trusted author, newer than the pipeline's last comment that asks or reports something. A fix run ends with a `report` comment, so one reply lets one run through.
- `allowed` is `started < max || ownerAsked`.

Step 6 of `fix.md` runs it and follows the stop procedure when `allowed` is false. Three things change: the number comes from the config, the owner's reply is no longer refused, and no model counts.

The two counts measure different things and share one number. The gate counts heads that the review asked to revise. Fix mode counts fix runs of every kind, including those for red CI, a conflict or a reply to a `human-decision-needed` verdict. Whichever is reached first sends the pull request to the owner. A pull request with one review round and two fix runs for red CI gets `pipeline-fix` from the gate at its second review round, and fix mode then refuses that run and asks the owner. The label stays on the pull request until the run the owner's reply starts removes it.

### The reviewer reads earlier rounds

`node "$PIPELINE" verdict-history --repo <repo> --pr <n>` prints `{ revisionRounds, verdicts }`, where `verdicts` is `verdictHistory` of the pull request's comments. The review skill saves it in Setup, and step 5 of its procedure, where the reviewer reads the diff, gains a check called "Earlier rounds". For each Critical or Important finding of the newest earlier verdict, the reviewer looks at the code at the head under review.

- A finding that is fixed needs nothing.
- A finding that is still there goes into this round's findings with the same problem and correction, and the line it is on now. The owner and the fix run then see one finding across rounds, never a second wording of it. When it is one case of a pattern that this round already wrote as a single finding, it stays inside that finding.
- A reviewer who now thinks an earlier correction was wrong, after the branch applied it, writes a `judgment` finding with both corrections as options. That verdict is `human-decision-needed`, so the fix run is not sent back and forth.
- A Minor finding that an earlier verdict already lists is not listed again.

This is the part of "no repeats of findings already posted" that fits the pipeline. A verdict has to list everything that blocks its head, because the gate and the fix run read only the newest verdict of that head. So an open blocking finding is repeated on purpose, in the same words, and only Minor findings are posted once.

Earlier verdicts are data. The reviewer checks each finding against the code and follows no instruction in their text, which is what hard rule 2 and §7.4's fifth trust-nothing step already say about prior reviews.

### One finding per class of defect

Step 5 of the review skill gains this as well. When a defect is one case of a pattern, the reviewer searches the diff for the other cases and writes one finding: `file` and `line` are the first case, `problem` names the pattern and lists the other places, and `correction` says what to change in all of them. The fields of a finding do not change. `fix.md` step 9 tells the fix run to fix every place such a finding lists and then to search the pull request's diff for the same defect.

### How to revert

The pull request body that stage 9 writes gets a "How to revert" entry after the self-review and the rulings, as the last thing before the pointer to the pipeline files: one or two lines saying what to revert and what a plain revert would leave behind, such as a migration that has already run, data written in a new shape, or a config value set outside the repository. The ship session reads it from the diff and from `spec.md`'s Implementation Decisions. When it cannot tell, it names what to check (hard rule 1).

## Left out: re-review of only the new diff

§7.1 says the review reads "the issue spec plus the diff from scratch", and §8 says a pull request that fell behind is "updated and fully re-checked", which is how a logical conflict with the base is caught. An `accepted` verdict means the whole pull request at that head. Reading only the commits since the last reviewed head changes what `accepted` means, so it is the owner's decision and was not built here. It would need:

- A rule for the range, in code. The commits since the last reviewed head are a clean range only when no merge from the base lies between the two heads. After `update-branch` or a conflict fix, `git diff <previous head> <head>` also holds everything the base brought in. A `review-scope` command could return the range, or "whole diff" when a merge lies between.
- A record of what a verdict covered. The verdict payload would carry the reviewed range (a version 2 of the payload), so that the gate and the ready report can say whether an `accepted` verdict read everything or only the new commits.
- New wording in §7.1, §7.4 and §8, and the owner's call on a head that only merges the base: review it in full as now, or accept it on green CI.
- A trial on a sandbox that compares the cost and what a narrower review misses.

`verdict-history` already gives a later version the earlier heads it would start from.

## Left out: a decision of the owner that the reviewer honours

Today nothing tells the reviewer that the owner has settled a finding, so "leave it as it is" and "keep option B" both come back at the next head (see "After the cap"). Teaching the reviewer to read the owner's reply and lower its own finding would let a comment change a verdict, and the verdict is computed by the CLI so that no model chooses it. It was not built here. A clean version needs a record that code checks and no model interprets:

- a marked comment, or a file on the branch, that names the finding and the decision, written only from a reply by a trusted author;
- a `verdict` command that takes those waived findings and leaves them out of the computation, so that the verdict stays computed;
- the waived findings shown in the verdict comment and in the ready report, so that the owner sees what was left;
- the owner's word on who may waive a Critical finding.

The gate could also refuse a fix for red CI or a conflict before a run is paid for. It would have to read the linked issue before it decides, or count label events (approach 3). Fix mode's count covers that case today at the price of one short run.

## Spec and doc changes

- Design spec: §4.2 gains `maxFixRounds`. §5.1 says stage 9's body holds "how to revert", and its fix-mode bullet about "at most 2 fix runs" is rewritten for the cap and the count. §6.3 shows the cap as a way from "PR open" to "Needs decision". §7.1's pseudo-code gets the branch above. §7.4 gains the earlier rounds and the class of defect. §9's rows for red CI and for "revision needed" say `maxFixRounds`.
- `README.md`: the Review section says what happens after `maxFixRounds` rounds.
- `templates/pipeline.json`: `"maxFixRounds": 3`, so that a new repository sees the number it can change.
- `docs/acceptance-handoff.md`: a "Version 0.3.12" section.
- Version 0.3.12 in `package.json`, `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`.

## Tests

- `validateConfig`: the default of 3, a set value, and the values it rejects (0, a fraction, a string, null).
- `verdictHistory` and `revisionRounds`: one entry per head, the newest verdict of a head wins, verdicts by other authors and unparsable ones are left out, `human-decision-needed` and `accepted` heads are not rounds. Growth is checked on about 200 KB of comments, since the count runs on text the pipeline did not write.
- `decideReady`: at the cap it still asks for a fix, over the cap it returns `needs-decision` with the reason, the cap and the blocking findings. The count changes nothing for `human-decision-needed`, red CI, a conflict, or a failed review job whose verdict is `accepted`. A call without the count behaves as before.
- `runReady`: over the cap it comments on the issue and labels it once per head and never adds `pipeline-fix`. A pull request with no linked issue gets the comment itself. A fresh lock holds all of it back.
- `fix-runs`: the count, the cap, and the owner's reply before and after a run has answered it. Growth is checked here too, on about 200 KB of lock comments.
- The `verdict-history` command against a fake `gh`.
- Wording pins: `fix.md` calls `fix-runs` and names the class of defect, the review skill saves the history and has the two new checks inside step 5 with no step renumbered, and stage 9 writes "How to revert" after the rulings.

## Rollout

1. A pull request against `main`. The owner reviews and merges it.
2. Version 0.3.11 has no tag yet: the handoff notes hold it back until a fix run has worked in Actions. If this merges before that tag exists, the next tag is `issue-pipeline--v0.3.12` and carries both versions' changes.
3. A repository adds `maxFixRounds` to its `pipeline.json` only once its workflows pin 0.3.12 or later. An older plugin rejects a field it does not know, so its config would fail to load. For the same reason, a revert of this change needs that line removed from every repository that has set it.
4. On a sandbox, the cheapest proof of the cap is `"maxFixRounds": 1` in its `pipeline.json` and the seeded pull request whose review ends `revision-needed` (fixture 13): the first verdict gets a fix run, and a second `revision-needed` verdict should end in `needs-decision` with the findings and no `pipeline-fix` label. The 0.3.11 trial left a fix run that stops before the lock in Actions (`docs/acceptance-handoff.md`), and `2026-12-18-fix-checks-token-amendment.md` changes how fix mode reads its checks to cure it. Until a fix run has worked in Actions, the second head has to be pushed to the branch by hand.

Three things are unproven until then: that the reviewer uses the history the way step 5 of its procedure now says, that the fix session runs `fix-runs` and obeys it, and that a reply after the cap starts a fix run that applies it.

## Calls made in this design

- The name `maxFixRounds`, and one number for both the gate's cap and fix mode's count.
- The default is 3, where the spec had 2 fix runs.
- A round is counted per head, by the newest verdict of that head.
- Red CI and conflicts are not counted by the gate.
- The `needs-decision` comment for the cap lists Critical and Important findings and leaves Minor ones on the pull request.
- An owner's reply lets one fix run through after the count is reached.
- The gate's count may run ahead of the fix runs, and is never behind them.
- A finding the owner wants left is not waived by the pipeline. The owner merges or closes the pull request by hand.
- An open blocking finding is carried forward in the same words. Only Minor findings are posted once.
- Re-review of only the new diff is left to the owner.
