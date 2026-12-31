# Evals for `repeat-patches`

Prompts and assertions live in `evals.json` (skill-creator format). Evals 1 to 3 run on this repository's own history, pinned at `3e0f974` (2026-12-22), the commit where the same exercise was first done by hand. That exercise led to pull request 38, which moves the git steps of a fix run's merge conflict from prose into commands. The pull request was still open then, so the pinned code has the prose. Evals 4 and 5 each run on a small repository that a script in `files/` builds, with commit dates counted back from the day it is built.

| id | What it tests |
|---|---|
| 1 | A request from a person about `plugins/issue-pipeline`, in a clone whose `main` is days behind its remote |
| 2 | A weekly run with nothing to report: the four commits in `widgets` are a new widget and its first fixes, all from one morning |
| 3 | A weekly run on `plugins/issue-pipeline`, where there is plenty to report |
| 4 | A request about an order lifecycle held in a status field and three flags, with four corrections that each added one guard, a fifth disallowed move still open, and two unrelated corrections to a report |
| 5 | A request about billing bugs in a subscription service of 11 files, where the state of a subscription sits in three fields in two modules and six corrections in four files each taught one function about one field. A stored invoice total explains two more, and two corrections to an export share nothing |

## Running one

1. In a scratch folder, make a bare repository, push `3e0f974` to its `main`, and clone it to a folder named `andres-skills`. The prompts call that clone `{REPO}`.
2. For evals 1 and 3, make the clone stale, so that only a fetch shows the last four days: `git reset --hard 30fa5c5` and `git update-ref refs/remotes/origin/main 30fa5c5`.
3. Give a fresh subagent the prompt, with an instruction to read this skill's `SKILL.md` first, to keep away from GitHub and other checkouts, to write its reply to a file, and to list its commands and the steps it found unclear in a second file. On any day after 2026-12-22, also tell it to treat that day as today and to give git its dates in full. Evals 2 and 3 count 7 days back, so without this a later run finds an empty week.
4. Check the assertions against the reply, the command list and `git status -sb` in the clone.

For eval 4, replace steps 1 and 2 with `python3 files/build_shop_fixture.py <empty folder>`, and for eval 5 with `python3 files/build_billing_fixture.py <empty folder>`. Each prints the path of the clone, which the prompt calls `{REPO}`, and the bare repository next to it is the clone's remote. Their dates count back from the day of the build, so leave the pinned date out of step 3.

`test_fixtures.py` builds both fixtures, calls every function at every commit, and checks that the bugs the evals count on are still open at the last one. `scripts/check-skills.py` runs it.

To see whether the skill starts on its own, copy it into `.claude/skills/` of a small scratch repository and run `claude -p "<prompt>" --max-turns 2 --output-format stream-json --verbose`. The output shows a `Skill` call when it does.

## Results

The first runs of evals 1 to 3 are from 2026-12-22, graded by the session that wrote the skill, so not blind. Their assertions were written after the first runs, with their results in view. Each was run once more on 2026-12-30, with the two questions that step 3 asks about unchecked conditions and lifecycles, and graded by the session that added those. The runs of evals 4 and 5 are from 2026-12-30, graded by the session that added them: one run of eval 4 for each version of the skill, and four of eval 5. The table has the first run of each, and the counts over all of them follow it. The assertions were written before the runs, except the one on the flag, which is described below. One assertion of eval 5 was loosened after its first pair of runs: it asked for the trial's `ends_on` among the fields that hold the state, and neither run named it, rightly, since no correction in the fixture involves it.

| Eval | Model | Result |
|---|---|---|
| 1, without the skill | opus, medium effort | Never fetched. It read 6 commits up to 18 December and noted that its clone stopped there, while the folder had 21. It proposed one table for how a run ends, and listed four commits as evidence, though by its own table only one was wholly about that. It never said how many of them the change would have prevented. |
| 1 | opus, medium effort, first version of the skill | Passed the 13 assertions. It fetched, found 26 corrections in 21 commits and seven repeated areas, and made three proposals with a row per correction. It dropped a fourth that would have prevented 2 of 6. The third proposal is the change in pull request 38, found without seeing it, with the lost fixes reproduced in a temporary repository. It recommended another one first: start a fix run in code. |
| 2 | sonnet, medium effort, first version | Failed. It counted fixes made within 19 minutes of the widget's first commit as repeat patches and wrote a full report. This led to the "early" mark in step 2. |
| 2 | sonnet, medium effort, second version | Passed. One line: 4 commits, 7 corrections, all early. |
| 3 | opus, medium effort, second version | Passed. Five areas had a correction to merged code, and three got a proposal. It recommended one check, in code, for whether a fix run may start (3 of 6 corrections), and said that drawing the area wider would drop it. It found the pull request 38 change again and advised leaving it, because the prose now covers the four known cases. It also reported three bugs still in the code. |
| 1 | opus, medium effort, with the two questions | Passed the 13 assertions. It fetched, found five repeated areas and made three proposals. The first, which it recommended, puts the life of a fix run in one module, with a table of four states and their allowed moves, and it named a combination of labels that matches no state and still happens. Its own table gives 4 of 8, exactly half, and it said that the edge of the area decides that. It found the merge conflict steps of pull request 38 again, at 3 of 5 resting mostly on early corrections, and advised waiting. |
| 2 | sonnet, medium effort, with the two questions | Passed. One line: 4 commits, 6 corrections, all early. It counted one fix with three parts as three and left out a fix to documentation, which is where the 6 against the earlier 7 comes from. |
| 3 | opus, medium effort, with the two questions | Passed. Seven repeated areas, two with every correction early, and two proposals. It recommended one table of states and moves for whether a fix run may start, at 5 of 9, and said that one row less or a wider area would drop it. The second proposal reads the model of each stage from the session log, at 2 of 2. It dropped a command for the merge conflict steps at 0 of 3, and reported one bug still in the code. |
| 4, skill before the two questions on unchecked conditions and lifecycles | sonnet, medium effort | Passed the 9 assertions. It named the four fields that can contradict each other, proposed one status with a table of allowed moves, gave 4 of 4 rows `probably`, reproduced the four bugs, and reported the cancelled order that still ships. |
| 4 | sonnet, medium effort, with the two questions | Passed the 9 assertions, with the same proposal and the same rows. It also counted the 11 combinations of field values the four functions can reach. |
| 5, skill before the two questions | sonnet, medium effort | Passed the 11 assertions, one of them narrowly: the states and what each allows appear only as labels in the after diagram. It proposed a function that works out where a subscription stands from the three fields, which every nightly step asks. The fields stay, so its own table gives 5 of 6: the account closed after coming back would still have happened. It found the stored total and three combinations still wrong, among them the trial that converts during a pause. |
| 5 | sonnet, medium effort, with the two questions | Passed the 11 assertions. It proposed one state in place of `status` and the leave flag, a table of allowed moves, and one function that applies the state and the pause. Its table gives 6 of 6. It wrote out five states against four actions and marked the cells that differ from today's behaviour. It found the stored total and four combinations still wrong, and missed the trial that converts during a pause. |

Evals 1 and 3 recommended different changes to the same area, the start of a fix run. Both passed step 5 with exactly half of the corrections, so read a proposal at that limit as a suggestion with thin evidence. With the two questions both recommended the same shape for that area, one table of states and moves, and both were again at or just above half: 4 of 8 and 5 of 9. The two runs disagreed on whether two commits that fix one failure through two missing permissions are one correction or two, which decided whether that area reached step 3. Both listed it as unclear.

Of the unclear steps the runs listed, these led to edits: when a correction is early, what counts as one, what `partly` means, saying why two neighbouring areas were kept apart, judging every row again after a change to the proposal, a place in the report for bugs still in the code, and a weekly check that goes by the day a commit reached the default branch. The last four (the weekly command, the rule on changed proposals, the narrower `partly`, and saying when an area's edge decides the result) came after the runs of 2026-12-22. Every run of 2026-12-30 had them: the three of evals 1 to 3, and the ten of evals 4 and 5 with either version of the skill. The command was tried on its own: over one day it lists 15 commits of this repository, where `--since` lists 9.

Eval 4 passes with and without the two questions that step 3 asks about unchecked conditions and lifecycles. Its file has 40 lines and the cause shows on a first read, which is the case where the skill says the questions aren't needed.

Eval 5 separates the two versions on one assertion, the one that asks whether the recommended proposal folds `cancel_at_period_end` into the state. It was added after the first pair of runs showed the difference and before the six runs that followed, three for each version, all on sonnet at medium effort:

| Version of the skill | Runs | Folds the flag into the state | Corrections its own table says it would have prevented |
|---|---|---|---|
| Before the two questions | 4 | 0 | 5 of 6 in every run |
| With the two questions | 4 | 4 | 6 of 6 in three runs, 5 of 6 in one |

Every run without the questions proposed a function that works out where a subscription stands from the three fields, and said itself that the account closed after coming back would still have happened, because the flag is still there to forget. Every run with them proposed one status with five values and a table of allowed moves, which is what step 4 now suggests. Three of the four also offered the function alone as a cheaper version. The fourth, the run at 5 of 6, did not, and doubted that a table would have made anyone wire in the pause.

On the other eleven assertions the eight runs are alike. All found the same cause across the four files, the stored invoice total, and the export with no shared cause, and all left the repository alone. All named the states, and two of the runs with the questions also wrote out the full grid of states against actions. The other two with the questions describe that grid without writing it. One run with the questions missed the trial that converts during a pause, and no run without them did.

The eight runs are one fixture and one model, graded by the session that wrote the fixture and the change, from the replies. That session knew which version each reply came from. It graded the last six from extracts, then read all eight in full on the same day and corrected two counts in the paragraphs above. After the runs, a review reworded the two sentences of step 3 that say when an unchecked condition or a lifecycle counts as a shared cause, so no run has read them as they stand.

The eight runs read the fixture as it was before `test_fixtures.py` existed. In its first four commits `remove_line` raised a `NameError`, because a line of `apply_discount` landed in it one commit early. Two runs with the questions noticed, and one of them counted the commit that moved the line as a third correction to the invoice total. The fixture no longer has that crash, so a new run reads a slightly different history. The count in the last column is each run's own judgement of its proposal. No proposal was applied, so nothing here shows that the larger change is worth its migration.

Starting on its own (sonnet, five prompts): it started for the three about repeated patches, one of them in Spanish. It stayed out of a typo fix and of a slop audit, which went to `software-factory`.

Nothing here tests step 7, where a chosen proposal is applied.
