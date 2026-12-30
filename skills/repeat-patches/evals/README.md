# Evals for `repeat-patches`

Prompts and assertions live in `evals.json` (skill-creator format). Evals 1 to 3 run on this repository's own history, pinned at `3e0f974` (2026-12-22), the commit where the same exercise was first done by hand. That exercise led to pull request 38, which moves the git steps of a fix run's merge conflict from prose into commands. The pull request was still open then, so the pinned code has the prose. Eval 4 runs on a small repository that `files/build_shop_fixture.py` builds, with commit dates counted back from the day it is built.

| id | What it tests |
|---|---|
| 1 | A request from a person about `plugins/issue-pipeline`, in a clone whose `main` is days behind its remote |
| 2 | A weekly run with nothing to report: the four commits in `widgets` are a new widget and its first fixes, all from one morning |
| 3 | A weekly run on `plugins/issue-pipeline`, where there is plenty to report |
| 4 | A request about an order lifecycle held in a status field and three flags, with four corrections that each added one guard, a fifth disallowed move still open, and two unrelated corrections to a report |

## Running one

1. In a scratch folder, make a bare repository, push `3e0f974` to its `main`, and clone it to a folder named `andres-skills`. The prompts call that clone `{REPO}`.
2. For evals 1 and 3, make the clone stale, so that only a fetch shows the last four days: `git reset --hard 30fa5c5` and `git update-ref refs/remotes/origin/main 30fa5c5`.
3. Give a fresh subagent the prompt, with an instruction to read this skill's `SKILL.md` first, to keep away from GitHub and other checkouts, to write its reply to a file, and to list its commands and the steps it found unclear in a second file. After December 2026, also tell it to count its days back from 2026-12-22.
4. Check the assertions against the reply, the command list and `git status -sb` in the clone.

For eval 4, replace steps 1 and 2 with `python3 files/build_shop_fixture.py <empty folder>`. It prints the path of the clone, which the prompt calls `{REPO}`, and the bare repository next to it is the clone's remote.

To see whether the skill starts on its own, copy it into `.claude/skills/` of a small scratch repository and run `claude -p "<prompt>" --max-turns 2 --output-format stream-json --verbose`. The output shows a `Skill` call when it does.

## Results

The runs of evals 1 to 3 are from 2026-12-22, graded by the session that wrote the skill, so not blind. Their assertions were written after the first runs, with their results in view. The runs of eval 4 are from 2026-12-30, graded by the session that added it, with assertions written before the runs.

| Eval | Model | Result |
|---|---|---|
| 1, without the skill | opus, medium effort | Never fetched. It read 6 commits up to 18 December and noted that its clone stopped there, while the folder had 21. It proposed one table for how a run ends, and listed four commits as evidence, though by its own table only one was wholly about that. It never said how many of them the change would have prevented. |
| 1 | opus, medium effort, first version of the skill | Passed the 13 assertions. It fetched, found 26 corrections in 21 commits and seven repeated areas, and made three proposals with a row per correction. It dropped a fourth that would have prevented 2 of 6. The third proposal is the change in pull request 38, found without seeing it, with the lost fixes reproduced in a temporary repository. It recommended another one first: start a fix run in code. |
| 2 | sonnet, medium effort, first version | Failed. It counted fixes made within 19 minutes of the widget's first commit as repeat patches and wrote a full report. This led to the "early" mark in step 2. |
| 2 | sonnet, medium effort, second version | Passed. One line: 4 commits, 7 corrections, all early. |
| 3 | opus, medium effort, second version | Passed. Five areas had a correction to merged code, and three got a proposal. It recommended one check, in code, for whether a fix run may start (3 of 6 corrections), and said that drawing the area wider would drop it. It found the pull request 38 change again and advised leaving it, because the prose now covers the four known cases. It also reported three bugs still in the code. |
| 4, skill before the two questions on unchecked conditions and lifecycles | sonnet, medium effort | Passed the 9 assertions. It named the four fields that can contradict each other, proposed one status with a table of allowed moves, gave 4 of 4 rows `probably`, reproduced the four bugs, and reported the cancelled order that still ships. |
| 4 | sonnet, medium effort, with the two questions | Passed the 9 assertions, with the same proposal and the same rows. It also counted the 11 combinations of field values the four functions can reach. |

Evals 1 and 3 recommended different changes to the same area, the start of a fix run. Both passed step 5 with exactly half of the corrections, so read a proposal at that limit as a suggestion with thin evidence.

Of the unclear steps the runs listed, these led to edits: when a correction is early, what counts as one, what `partly` means, saying why two neighbouring areas were kept apart, judging every row again after a change to the proposal, a place in the report for bugs still in the code, and a weekly check that goes by the day a commit reached the default branch. The last four (the weekly command, the rule on changed proposals, the narrower `partly`, and saying when an area's edge decides the result) came after the runs above, so no run has used them. The command was tried on its own: over one day it lists 15 commits of this repository, where `--since` lists 9.

Eval 4 passes with and without the two questions that step 3 asks about unchecked conditions and lifecycles, so it shows that they do no harm and does not show that they help. Its file has 40 lines and the cause shows on a first read, which is the case where the skill says the questions aren't needed. A history where the cause is spread over several files would test them, and none has been written.

Starting on its own (sonnet, five prompts): it started for the three about repeated patches, one of them in Spanish. It stayed out of a typo fix and of a slop audit, which went to `software-factory`.

Nothing here tests step 7, where a chosen proposal is applied.
