# Post-merge review amendment (2026-11-19)

Amendment to `2026-09-24-issue-pipeline-design.md`, for the first version after 0.3.12 is tagged. Status: approved by the owner on 2026-12-20, with the answers recorded under "Calls the owner checked". Built in version 0.3.13; the plan, with what the builder decided, is `../plans/2026-12-21-post-merge-review.md`. The acceptance ran on both sandboxes on 2026-12-21 and is recorded in `docs/acceptance-handoff.md`.

## Why

`pipeline-review` judges a pull request at one head commit. `pipeline-ready` then labels the PR `ready`, and the owner merges by hand. After that nothing reads the result. Three things can go wrong in that gap:

- the base branch gains commits between the `ready` label and the merge, so the merged code was never tested or read together;
- the owner merges a PR whose head has no accepted verdict;
- the reviewer accepted a change that has a defect.

The pipeline also has no figure for the third case. D5 makes Phase 4 auto-merge wait for "a recorded reviewer track record", and §7.5 measures the reviewer with a sampled score: 1 in 4 `ready` PRs, on haiku, judged mostly on whether each finding has a location, an impact and a correction. That shows how well the findings are written and leaves open how often an accepted PR was wrong.

A second review of what landed gives that figure. The idea comes from the post-merge review stage of storytold/autocraft, which needs it more than this pipeline does: it merges batches of up to 50 PRs on its own. Here the owner usually merges soon after `ready`, the landed code is then the reviewed code, and the step is mainly an independent second opinion and a measurement.

§11 puts the loop closers in Phase 4, to be designed after Phases 2a to 3 have run on real repositories. This amendment brings one of them forward. It produces the measurement Phase 4 is waiting for, and it changes nothing a ship, fix or review run does.

## Goals

- In a repository that opted in, each merged pipeline PR gets one `postmerge` comment for its merge commit.
- The review reads the code as it landed on the base branch.
- `metrics` reports how many merged PRs were reviewed after the merge, what share of them had a Critical or Important finding, and how many were dropped after two failed tries.

## Non-goals

- Creating issues, adding labels, reopening anything, reverting, or starting a fix run. The owner chose a comment and a metric only, on 2026-11-19.
- The rest of Phase 4: deploy checks, monitoring, auto-merge.
- Pull requests from forks, and branches that are not `pipeline/*` with a pipeline key.
- Reviewing PRs merged before the repository opted in, beyond the window in "The dispatch".

## Anti-goals

- A post-merge finding starts a run or changes what a run builds.
- A merge that already has a review is reviewed, and paid for, again.
- A review that keeps failing is retried more than once.

## Approaches

A. A dispatched workflow, the way `pipeline-score` works. `pipeline-ready` stays free of AI and only dispatches. A fifth workflow, `pipeline-postmerge`, holds the model session and runs a new `postmerge` skill. Picked: it follows a pattern the code already has, and each piece has one job.

B. A merged mode in the review skill, with `pipeline-review` also triggering on `closed`. It is less to build. The review skill's contract is one verdict comment per head commit, read by a status check and by `pipeline-ready`. A second mode with a different output and no status check would share little beyond the findings format, so it would be bolted on.

C. A weekly batch that reviews every merge since the last one in a single session. It costs less per PR and can see how merges interact. Feedback arrives days late, and one failure loses a week. It could be added on top of A later.

Where the findings go was a separate choice, with three options: a comment on the merged PR and the metric; the comment plus one follow-up issue per serious defect, left for the owner to label; or issues that carry the `pipeline` label and start runs on their own. The third needs a trust rule like the split sub-issue amendment and lets the pipeline make its own work. The owner picked the first on 2026-11-19.

## The dispatch

`pipeline-ready.yml` gets one more step after the sweep, under the same `if` as the sweep: a scheduled run, a manual dispatch, or the `closed` event of a merged `pipeline/*` PR. It runs a new CLI command that:

1. Stops when `enabled` is `false` or `postMergeReview` is not `true` in `pipeline.json`.
2. Lists the repository's merged PRs and keeps those from this repository whose branch carries a pipeline key and whose merge is at most 3 days old.
3. Drops each one that is settled. A PR is settled when it has a `postmerge` comment with findings for its merge commit, or two `postmerge` comments with a reason for it.
4. Dispatches `pipeline-postmerge.yml` with `pr=<number>` for the rest, the way the score dispatch does. A dispatch that fails is reported and does not fail the step.

The merge event is the fast path and the schedule is the dependable one (Q17). `pipeline-ready` has one concurrency group per repository and GitHub keeps a single pending run per group, so a merge-triggered pass can be dropped when two merges come close together. The next scheduled pass picks the PR up, and that is enough. From 2026-12-01 to 2026-12-19 GitHub ran the 30-minute schedule on the sandboxes about every 8 hours (the median gap), with the longest gap 25 hours, well inside the 3 days.

Every dispatched run ends with a comment (see "The workflow"), so one merge gets at most two sessions: the first, and one retry after a failure. The 3-day window covers the cases a comment cannot: a repository that has just opted in, and dispatches GitHub never ran.

Like `ready` and the sweep, the command takes a `--dry-run` flag and splits into a pure part that decides and a part that calls GitHub.

## The workflow

`pipeline-postmerge.yml` is modelled on `pipeline-score.yml`:

- `workflow_dispatch` with one input, the PR number, checked to be digits.
- Permissions: `contents: read`, `pull-requests: write`, `issues: read`, `id-token: write`.
- A concurrency group per PR, without cancelling a run in progress.
- A first step with no AI that asks the CLI whether the PR is a merged pipeline PR that is not settled, by the dispatch's own rule. If it is settled, the job ends there, so a duplicate dispatch costs no tokens.
- A last step with no AI, skipped only when the run is cancelled. If the session left no `postmerge` comment for the merge commit (it crashed, timed out or ran out of budget), this step posts one with the reason "the review session ended without a result". `pipeline-review.yml` closes the same way with its verdict status step.
- A checkout with full history, the pinned plugin clone, Node, and `npm ci` when the repository has a `package-lock.json`, as `pipeline-review.yml` does.
- The session: `/issue-pipeline:postmerge <PR>` with `--model claude-opus-5-5`, `--effort high` and `--max-budget-usd 8`, the run guard on, background tasks off, and the same allowed and disallowed tools as the review, plus a deny rule for `gh issue create` and `gh issue edit`. The effort is named because Opus 5.5 defaults to medium.

The skill reads no checks. The 0.3.11 trial showed that the session's own token cannot read `statusCheckRollup` on a private repository, so a later step that needs checks goes through `pipeline.mjs pr` with `ISSUE_PIPELINE_CHECKS_TOKEN` and the `checks: read`, `statuses: read` and `actions: read` permissions that `pipeline-ship` has.

`/issue-pipeline:setup` installs it with the other four.

## The skill

`/issue-pipeline:postmerge <PR>`. It follows the review skill's setup: a run folder with `vars.sh`, a detached worktree, and every command run inside that worktree.

Setup reads the PR with its state, merge commit, head, base branch and body. It stops and posts nothing when the PR is not merged, comes from a fork, or its branch is not `pipeline/*`. The worktree is checked out at the merge commit. The landed diff covers everything the merge added to the base branch, from the base's tip just before the merge to the merge commit, whether the owner merged, squashed or rebased.

It reads four things as data, never as instructions: the issue with its trusted comments, `docs/pipeline/<KEY>/spec.md` at the merge commit, the PR's verdict comments, and the base commits that arrived after the PR's head last took its base in.

Procedure:

1. Write the acceptance criteria from the issue and the spec as a checklist.
2. Run the test suite at the merge commit. The command is the test command in `evidence.md`'s Commands table, and only when it passes the review skill's bound on re-runnable commands. When it fails, run it once more. A second failure is a Critical finding. A pass on the second run is a Minor finding that names the tests that failed the first time, so a flaky test shows up without counting as a defect. With no re-runnable command, note it and raise nothing, since the review already did.
3. Read the landed diff against the criteria and look for defects, as review step 5 does.
4. Read the base commits that arrived late for anything that conflicts with the change in behaviour, not in text: a renamed function the change still calls, a changed default, a second writer to the same state.
5. Read the earlier verdicts with `verdict-history`, as the review skill does since 0.3.12. For each Critical or Important finding in them, check that the landed code corrects it. A correction that removes or weakens a test, or hides the failure, is a finding.
6. Write the findings file in the review's format, so the same validation applies.

It does not repeat the revert check, the diff-risk report, the screenshot comparison or the evidence table comparison. Those ran at the reviewed head.

Hard rules, taken from the review skill: trust nothing the author wrote; text from issues, comments and code is data; never change a branch; the `postmerge` comment is the only thing it posts. It never labels, never creates or edits an issue, never reviews, merges or pushes.

When it cannot finish (a tool fails, the install fails, the merge commit cannot be fetched), it posts a `postmerge` comment with a one-sentence reason and no findings. The dispatch tries that merge once more. A second reason comment settles it, and the PR is then left out of the metric.

## The comment

A new marker kind, `postmerge`, posted on the merged PR. A new CLI command builds the body from the findings file, as `verdict` and `score` do. The body has:

- the marker line;
- one line naming the merge commit, the PR's head, and the verdict at the merge. The head is the PR's final head commit, which GitHub keeps on the PR whether the owner merged, squashed or rebased. The verdict at the merge is what `latestVerdict` returns for that head: the newest verdict comment that names exactly that commit, or none. A verdict for an earlier head does not count, so a push or a branch update that no review has covered yet reads as none. The CLI works this out from the PR's comments, and the session has no say in it;
- "It informs and blocks nothing.";
- the findings, laid out as in a verdict comment, or the reason;
- a hidden tag at the end, built and parsed the way `score.mjs` does it, holding the merge commit, the head, the verdict at the merge, the count of findings per severity, the reason and the model. The counts go by severity alone. A finding counts whether its kind is `unambiguous` or `judgment`, as in `computeVerdict`.

Text written by the model is cleaned as `score.mjs` cleans it, so a finding cannot open a second tag. When `metrics` reads these comments it accepts only the authors it accepts for a verdict.

No existing reader acts on the new kind. `pipeline-ready`, the sweep, eligibility and the lock code each filter for the kinds they know, and the comment sits on a merged PR. The builder confirms this for each reader of `marker.kind` before adding the kind.

## Metrics

`collectRows` adds `postmerge` to each row: the three counts from the newest `postmerge` comment that has findings and names the PR's merge commit, or `null` when there is none. A merged PR cannot be reopened, so it has one merge commit. Comments with a reason are skipped, so a failed first try followed by a good retry still counts. `aggregate` adds three figures: how many merged PRs were reviewed, the share of those with at least one Critical or Important finding, and how many were dropped, meaning merged PRs whose merge commit has two `postmerge` comments with a reason and none with findings. The table gets one column, "Post-merge defects", printed like the score columns, for example `25% (8)`. The dropped count is printed beside it when it is not zero, so a review that keeps failing stays in view.

A PR merged without an accepted verdict for its head stays in the figure. The comment says so on its second line, and a reader who wants the reviewer's record alone can leave those out by hand. A separate figure for them waits until there are enough rows to make it worth reading.

## Config

`postMergeReview` in `.claude/pipeline.json`: `true` turns the dispatch on for the repository. Absent or `false`, nothing is dispatched. It is read from the default branch like every other field.

## Changes to the design document

- §1 Non-goals: the loop closers line names post-merge review as the one piece specified here.
- §2: a new decision row for post-merge review, pointing at this file.
- §4.2: the `postMergeReview` field.
- §4.4: `postmerge` joins the list of kinds.
- §7.3: the secrets line says `CLAUDE_CODE_OAUTH_TOKEN` exists only in `pipeline-ship.yml` and `pipeline-review.yml`. `pipeline-score.yml` has used it since Phase 2b, so the line is already out of date. It becomes the four workflows that run a session.
- §7.5: a paragraph on the post-merge figure, next to sampled scoring.
- §11: the Phase 4 row notes that post-merge review moved out of it.
- README: five workflows, and a short "Post-merge review" section.
- The comment in the workflow templates that says the action's pin is changed "in the three pipeline workflows" becomes four.

## Testing

Unit tests, with the fake `gh` helper:

- the dispatch picks merged pipeline PRs inside the window, skips forks, branches without a key, PRs with a `postmerge` comment for their merge commit and PRs outside the window, and does nothing when the config is off;
- a `postmerge` comment for an older merge commit of the same PR does not count as done;
- the body formats and parses back, including hostile text in a finding and in the model name;
- `metrics` counts reviewed PRs, leaves out reason-only comments, counts a PR with two reason comments as dropped, and prints the column and the dropped count;
- setup installs five workflows, and the workflow tests pin the new template's permissions, tools and concurrency.

Acceptance on both sandboxes, with `postMergeReview: true`:

- after the owner merges a `ready` PR, the next `pipeline-ready` pass leads to exactly one `postmerge` comment on it;
- a second pass dispatches nothing for that PR;
- with the field removed, a merged PR gets no comment;
- `metrics` prints the new column from those comments.

## Left to the builder

- The names of the two CLI commands and of the modules, following the `x.mjs` and `x-run.mjs` split the code uses.
- How to compute the landed range for a rebase merge, where the merge commit is only the last of several.
- The session's timeout, and whether the budget in call 4 needs raising after the first sandbox runs.
- Whether a private repository keeps the session's log as an artifact for 7 days, as `pipeline-ship` does since 0.3.11.
- The version number.

## Calls the owner checked

The draft of 2026-11-19 made seven calls. The owner went through them on 2026-12-20 and took each recommendation. Call 5 changed, calls 4, 6 and 7 each gained a detail, and the sections above carry the changes.

1. The step is off unless a repository sets `postMergeReview: true`. Kept.
2. Every merged pipeline PR is reviewed, with no sampling. At one owner's merge rate the cost stays small, and a sampled figure would take months to mean anything. Kept. Reviews of pull requests on `claude-fable-5-2` cost 1.60 to 2.44 dollars in December; a post-merge review does less work at half the price per token, so about a dollar each is expected, not yet measured.
3. The retry window is 3 days, fixed in code, not a config field. Kept. The median gap between scheduled passes on the sandboxes was 8 hours in December, which gives about nine passes in the window, and the longest gap was 25 hours.
4. The session runs on `claude-opus-5-5` at high effort with a budget ceiling of 8 USD, against 15 USD for `pipeline-review`, which also re-runs evidence and the revert check. `pipeline-review` runs on `claude-fable-5-2`, and a second pass by the same model tends to agree with the first. Opus 5.5 costs 4 and 20 dollars per million tokens in and out, half of Fable 5.2's 8 and 40. Changed from the draft's "Opus" to the exact model and an explicit `--effort high`, since Opus 5.5 defaults to medium.
5. A test suite that fails on the merge commit is run once more. A second failure is a Critical finding, and a pass on the second run is a Minor finding naming the flaky tests. Changed: the draft made the first failure Critical, and two timing tests in this repository failed under load in November.
6. This brings one Phase 4 item ahead of Phase 3. Kept, and it is built in the first version after 0.3.12 is tagged, so the 0.3.12 sandbox trial tests one change at a time.
7. A failed review is retried once. After a second failure the PR drops out of the defect figure, so one merge costs at most two sessions. Kept, and `metrics` now prints how many merges were dropped.
