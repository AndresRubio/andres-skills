# Post-merge review Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In a repository that opts in, every merged pipeline pull request gets one review of the code as it landed, posted as a comment, and `metrics` reports how often that review found a defect.

**Architecture:** `pipeline-ready.yml` gets a step that runs `postmerge-dispatch`, which picks merged pull requests that are not settled and dispatches `pipeline-postmerge.yml` for each, the way `pipeline-score` is dispatched. That workflow asks `postmerge-status` whether there is anything to do, runs the `postmerge` skill, and then asks `postmerge-status --post-missing` to leave a comment when the session left none. One pure module holds the rule for "settled", and the dispatch, the workflow and `metrics` all read it.

**Tech Stack:** Node 22 ES modules, `node:test`, git, the `gh` CLI, GitHub Actions YAML templates, `anthropics/claude-code-action`.

**Spec:** `docs/superpowers/specs/2026-11-19-post-merge-review-amendment.md`

## Global Constraints

- All paths are relative to `plugins/issue-pipeline/`, and every command runs there.
- No new dependencies. No new labels, issues, reverts or fix runs.
- The window is 3 days and the limit is two comments with a reason. Both are constants in code, not config fields.
- The session runs with `--model claude-opus-5-5`, `--effort high` and `--max-budget-usd 8`.
- Workflow permissions: `contents: read`, `pull-requests: write`, `issues: read`, `id-token: write`, and nothing else.
- Text that a model wrote is cleaned before it enters a comment: one line, and no `<!--`.
- `CODING_STANDARDS.md`: scans of comment text are linear and ship with a `growsLinearly` test.
- Version 0.3.13 in `package.json`, `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`.
- Commits: identity `AndresRubio <2109109+AndresRubio@users.noreply.github.com>`, no attribution lines. No merge, no tag, no change to a sandbox.

## What the spec left to the builder

| Question | Decision |
|---|---|
| Names | `postmerge.mjs` decides, `postmerge-run.mjs` calls GitHub. The commands are `postmerge-dispatch` and `postmerge` (the body). Two more were needed: `postmerge-status` for the workflow's first and last steps, and `landed-range` for the skill |
| Rebase merges | GitHub's rebase keeps each commit's author, author date and message. `landed-range` walks back from the merge commit while the commit matches one of the pull request's own commits. A squash commit has a new author date, so the walk stops at once and the base is its parent. Counting the pull request's commits would be wrong here: `pipeline-ready` merges the base into branches, and a rebase drops those merge commits. An up-to-date branch can also land with its commits unchanged. The head held the base tip then, so the base is the one GitHub recorded (`baseRefOid`), which is stale in every other case |
| Timeout | 45 minutes on the session step, 60 on the job. GitHub counts a job that reaches its own limit as cancelled, and the last step is skipped then, so the session needs a shorter limit of its own |
| "Left no comment" | Judged from the time this attempt started. A retry finds the first try's comment on the pull request, and must not take it for its own |
| Session log | Kept for 7 days in a private repository, as `pipeline-ship` does. The first sandbox runs settle the budget and the timeout, and need it |
| Version | 0.3.13 |

## Review Focus

- A crash on the retry. If the last step took the first try's comment for this one's, nothing would be recorded and the dispatch would start a third session. Pinned in Task 3.
- A pull request whose commits landed unchanged, by a push or on an up-to-date branch. A walk back would review only the last commit. `landed-range` takes the recorded base, and fails when that does not fit. Pinned in Task 2.
- A comment from someone who is not the owner or a pipeline bot, with a well-formed tag. It must not settle a merge or enter the figure. Pinned in Tasks 1 and 4.
- A pull request whose comments cannot be read, or a repository that has no `pipeline-postmerge.yml` yet. The other pull requests are still dispatched, and the step does not fail. Pinned in Task 3.
- Hostile text in a finding, a reason or the model name that opens a second tag. Pinned in Task 1.

## Files

| File | Responsibility |
|---|---|
| `skills/ship/scripts/lib/comment-tag.mjs` (new) | Clean model-written text, build and read the hidden JSON tag that ends a comment. Taken out of `score.mjs`, which now uses it |
| `skills/ship/scripts/lib/postmerge.mjs` (new) | Pure: the body and its parser, which pull requests qualify, the window, when a merge is settled |
| `skills/ship/scripts/lib/postmerge-run.mjs` (new) | GitHub calls: the dispatch, the status, the comment that a crashed session did not leave |
| `skills/ship/scripts/lib/landed.mjs` (new) | Git only: what a merge added to the base branch |
| `skills/postmerge/SKILL.md` (new) | The review session |
| `templates/github/pipeline-postmerge.yml` (new) | The workflow |
| `config.mjs`, `marker.mjs`, `verdict.mjs`, `github.mjs`, `metrics.mjs`, `metrics-run.mjs`, `commands.mjs`, `setup.mjs` | The field, the kind, one shared export, one read, the figures, the commands, the fifth workflow |

---

### Task 1: The comment and the rule for "settled"

**Files:** create `lib/comment-tag.mjs`, `lib/postmerge.mjs`, `test/postmerge.test.mjs`; modify `lib/score.mjs`, `lib/marker.mjs`, `lib/verdict.mjs`.

**Interfaces, produced:**
- `cleanLine(text: string): string`; `hiddenTag(name: string, data: object): string`; `readHiddenTag(name: string, body: string): object | null`.
- `verdict.mjs` exports `SHA_RE` and `findingSection(f, i)`.
- `MARKER_KINDS` gains `postmerge`.
- `formatPostmergeBody({ marker, mergeCommit, head, verdict: string | null, findings?: Finding[], reason?: string | null, model?: string | null }): string`. It throws when both findings and a reason are given.
- `parsePostmergeBody(body): { mergeCommit, head, verdict, counts: { Critical, Important, Minor }, reason, model } | null`.
- `postmergeState(comments, mergeCommit): { review: Parsed | null, failures: number, settled: boolean, dropped: boolean }`. `comments` are normalised, and only authors accepted by `isVerdictAuthor` count.
- `notReviewable(pr): string | null`; `inWindow(pr, now): boolean`; `WINDOW_DAYS = 3`; `MAX_TRIES = 2`.

- [ ] **Step 1: Failing tests.** The body's lines in the spec's order; a round trip; counts by severity whatever the kind; hostile text in every finding field, the reason and the model leaves exactly one `<!--`; findings plus a reason throws; a bad SHA, verdict, count or trailing text parses to null; `postmergeState` for an older merge commit, a stranger, one reason, two reasons, a reason then findings; `notReviewable` for a fork, a branch without a key, an open pull request and a missing merge commit; the window's edge at exactly 3 days; `growsLinearly` on `parsePostmergeBody` and `readHiddenTag`.
- [ ] **Step 2:** `node --test test/postmerge.test.mjs` fails on the missing module.
- [ ] **Step 3:** Implement. `score.mjs` keeps its exports and behaviour, and its tests stay as they are.
- [ ] **Step 4:** `node --test test/postmerge.test.mjs test/score.test.mjs test/verdict.test.mjs test/marker.test.mjs` passes. Commit.

### Task 2: What a merge added to the base

**Files:** create `lib/landed.mjs`, `test/landed.test.mjs`; modify `lib/commands.mjs`.

**Interfaces, produced:** `landedRange(cwd, { mergeCommit, head, recordedBase }): { base, mergeCommit, commits, forkPoint, lateCommits }`. `base` is the base branch's tip just before the merge, `forkPoint` the last base commit the head holds, and `lateCommits` the number of commits in `forkPoint..base`. Command: `landed-range --merge-commit <sha> --head <sha> --recorded-base <sha> [--cwd <dir>]`.

- [ ] **Step 1: Failing tests** on real repositories: a merge commit, a squash, a rebase of three commits, a rebase of a branch that had the base merged into it, each with a base commit that arrived late; two consecutive rebased pull requests, where the walk stops at the first commit of the second; commits that landed unchanged; and the two cases where the start is not known, which throw.
- [ ] **Step 2:** See them fail, implement, see them pass, commit.

### Task 3: Dispatch, status and the commands

**Files:** create `lib/postmerge-run.mjs`, `test/postmerge-run.test.mjs`; modify `lib/config.mjs`, `lib/github.mjs`, `lib/commands.mjs`, `test/config.test.mjs`.

**Interfaces, produced:**
- `DEFAULTS.postMergeReview = false`, validated as a boolean.
- `MERGED_PR_FIELDS` and `fetchMergedPr(repo, number, gh)` in `github.mjs`.
- `runPostmergeDispatch({ config, now, dryRun }, deps): { dispatched: [{ pr, done }], settled: number[], errors: [{ pr, error }], disabled?: true }`.
- `postmergeStatus({ pr, comments }): { review: boolean, reason: string | null }`.
- `leftNoComment({ pr, comments, since }): boolean`, false when this attempt left a comment or there is nothing to review.
- Commands: `postmerge-dispatch --repo --repo-root [--dry-run] [--now]`; `postmerge --repo --pr (--findings-file | --reason) [--model]`, which works out the merge commit, the head and the verdict itself; `postmerge-status --repo --pr [--post-missing --since <iso>]`, which exits 1 after posting.

- [ ] **Step 1: Failing tests.** The spec's list under "Testing" for the dispatch, plus the Review Focus lines above; the CLI through the fake `gh` for all three commands.
- [ ] **Step 2:** See them fail, implement, see them pass, commit.

### Task 4: Metrics

**Files:** modify `lib/metrics-run.mjs`, `lib/metrics.mjs`, `test/metrics.test.mjs`.

**Interfaces, produced:** a row gains `postmerge: { Critical, Important, Minor } | null` and `postmergeDropped: boolean`. `aggregate` gains `postmergeReviewed`, `postmergeDefectShare` and `postmergeDropped`. The column "Post-merge defects" follows "Review quality" and prints `25% (8)`, `25% (8), 1 dropped` or `n/a`.

- [ ] **Step 1: Failing tests.** Reviewed, reason-only, dropped, reason then findings, a stranger's comment, a Minor-only review that counts as no defect, and wrong-typed rows that never throw.
- [ ] **Step 2:** See them fail, implement, see them pass, commit.

### Task 5: The workflow, the skill and setup

**Files:** create `templates/github/pipeline-postmerge.yml`, `skills/postmerge/SKILL.md`, `test/postmerge-skill.test.mjs`; modify `templates/github/pipeline-{ready,ship,review,score}.yml`, `lib/setup.mjs`, `test/workflows.test.mjs`, `test/setup.test.mjs`.

- [ ] **Step 1: Failing tests.** Setup installs five workflows. The new template: `workflow_dispatch` only, the input check, the exact permissions, one group per pull request without cancelling, the first CLI step before the install and the session, the model, effort and budget, the tool lists, a session limit below the job's, the last step under `!cancelled()`. `pipeline-ready` runs the dispatch after the sweep under the same `if`. The action's commit is equal in the four workflows. The skill names only real commands, posts one comment, and its commands pass the run guard.
- [ ] **Step 2:** See them fail, implement, see them pass, commit.

### Task 6: Version and documents

- [ ] Bump the three version fields to 0.3.13.
- [ ] Design document: the changes the spec lists, section by section.
- [ ] README (five workflows, "Post-merge review", when a repository may set the field), the setup skill, `docs/acceptance-handoff.md` (Version 0.3.13 and the trial to run), and the amendment's status line.
- [ ] `npm run check` here and `bash scripts/check.sh` at the root pass. One independent review of the whole branch, then the pull request.
