# Fix run limit amendment (2026-12-22)

Amendment to `2026-09-24-issue-pipeline-design.md` and `2026-12-18-review-round-cap-amendment.md`. For issue-pipeline 0.3.15. Status: built on 2026-12-22 on the branch `fix/fix-run-limit-before-dispatch`, at the owner's request. Not yet run in Actions.

## Why

`maxFixRounds` bounds the fix runs of a pull request in two places. `pipeline-ready` counted only the heads that the review asked to revise. Fix mode counts every fix run, but only once its session has started. So a pull request that had used up its fix runs and still had red CI or a conflict got one more run, and that session read the pull request and the issue, refused to work and asked the owner. The refusal was paid for. The same happened to a "revision needed" verdict when earlier runs for red CI had used up the count.

The round cap amendment knew this and left it out, because the gate would have had to read the linked issue before it decided. Since 0.3.14 the gate reads that issue before every fix run, to see whether the owner is being asked. The count is in the comments it already has.

## What changes

After `decideReady` answers `fix`, `decideFixStart` (`ready.mjs`) looks at the linked issue. In this order:

1. The issue has `needs-decision`: wait, as before.
2. The pull request has `pipeline-fix`: a run was already asked for, so nothing changes. The run takes that label off only after its lock comment is on the issue. The comment counts, so without this rule the last run allowed would be stopped by its own start.
3. `fixRunBudget`, the function fix mode uses, says no, and `pipeline-review` is still running on this head: wait for it. The owner gets one comment per head, so a comment about red CI alone would keep the review's findings from reaching the issue. The review job ends within 60 minutes, and its end starts the next pass.
4. `fixRunBudget` says no and no review is running: `needs-decision`. The issue gets one `blocked` comment per head with the number of runs, `maxFixRounds` and what is still open: the failed checks, the conflict, or the review's Critical and Important findings.
5. Otherwise the fix run starts.

The owner's reply still starts one run past the limit, by the rule fix mode has: a reply that no run has answered yet.

## What stays

- Fix mode keeps its count. A reply on the issue, `gh workflow run` and `/ship <PR> --fix` start a run without passing through `pipeline-ready`.
- The round cap keeps its own count and comment. It can be reached before the limit, for example when a head in the middle of a fix run gets a verdict.
- A pull request with no linked issue has no count, because the count is on the issue.
- `maxFixRounds` keeps its name, default and meaning, so no repository has to change its config.

## Tests

In `test/ready-run.test.mjs`, through `runReady` and once through the command with a fake `gh`: the limit for red CI, a conflict and a verdict; one run below the limit; the owner's reply before and after a run has answered it; a run already asked for; a review still running; one comment per head.

In a sandbox, the cheapest proof is `"maxFixRounds": 1` and a pull request whose CI stays red after its first fix run. The next pass has to end in `needs-decision` with no `pipeline-ship` run.
