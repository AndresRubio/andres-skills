# Fix checks token amendment (2026-12-18)

Amendment to `2026-09-24-issue-pipeline-design.md` and to `2026-11-18-ready-checks-token-amendment.md`, for issue-pipeline 0.3.11, which has no tag yet. Status: approved by the owner on 2026-12-18, in the session that found the cause.

## Why

On 2026-12-18 the first fix run on the private sandbox, `pipeline-ship` 50276260863 on pull request 35, stopped after 9 turns without taking the lock. The session log that the ship job now keeps shows why. Fix mode's step 2 runs `gh pr view <PR> --json ...,statusCheckRollup,...` with the token claude-code-action gives the session, and GitHub answers:

```
GraphQL: Resource not accessible by integration (repository.pullRequest.statusCheckRollup.nodes.0.commit.statusCheckRollup)
```

The session then stops under hard rule 7, as it should after a `gh` command fails. So no fix run can work on a private repository. The ready checks amendment named this risk in its non-goals and left it to the first private fix run. The Claude GitHub App's public listing has `checks: write` and `statuses: read`, but the token the action hands the session cannot make this read.

## Goals

- Fix mode reads a pull request with its checks on a private repository.
- The read stays one call, so the head, the labels and the checks come from the same answer.
- Interactive and local runs behave as now: with no separate token, `gh` keeps its own login.

## Non-goals

- Every other `gh` call of the session. They work with the action's token today.
- Asking the owner for a new secret or a wider `PIPELINE_TOKEN`.

## The design

It reuses what the ready checks amendment built: `ghJson(args, { token })` runs one call with its own `GH_TOKEN`, and `ISSUE_PIPELINE_CHECKS_TOKEN` names the token for reads that need checks.

A new CLI command, `pipeline.mjs pr <PR> --repo <owner/name>`, reads the pull request with the fields fix mode uses (`FIX_PR_FIELDS` in `github.mjs`: number, url, head and base branch, head SHA, labels, mergeable, statusCheckRollup, comments, reviews, body, isCrossRepository) in one `gh pr view`. When `ISSUE_PIPELINE_CHECKS_TOKEN` is set and not empty, that call runs with it; otherwise with the ambient login. Labels come back as names, the same as `fetchPr`.

Fix mode's step 2 calls `node "$PIPELINE" pr <PR> --repo "$REPO" > "$RUN_DIR/pr.json"` in place of its own `gh pr view`.

In `templates/github/pipeline-ship.yml`, `permissions` gains `actions: read`, `checks: read` and `statuses: read`, and the "Run the pipeline" step sets `ISSUE_PIPELINE_CHECKS_TOKEN: ${{ github.token }}`, with a comment saying why. The route and check steps get nothing new.

Putting `github.token` in the session's environment lets the session read checks on a private repository, which its own token cannot do. The job's token can also read statuses and, since the correction below, workflow runs with their logs. It can write contents, issues and pull requests, and so can the token the session already holds. Its pushes and labels start no workflows. The run guard already refuses the environment tricks that would point `git` or `gh` somewhere else.

### Correction after the first run

The first fix run with this change, `pipeline-ship` 50412431646 on 2026-12-18, got past the error above and failed one level deeper, once for each check context:

```
GraphQL: Resource not accessible by integration (repository.pullRequest.statusCheckRollup.nodes.0.commit.statusCheckRollup.contexts.nodes.0.checkSuite.workflowRun)
```

`gh pr view --json statusCheckRollup` asks for the workflow run behind each check, and reading it needs actions read. `pipeline-ready` never showed this because its workflow has `actions: write` for the sweep. So `pipeline-ship` also asks for `actions: read`. That lets the session read the repository's workflow runs and their logs with this token. Whether its own token can read them too has not been checked.

## Spec and doc changes

- The design spec's fix stage and the ready checks amendment's non-goal point here.
- `README.md` and `skills/setup/SKILL.md`: the sentence about the checks read names fix runs next to `pipeline-ready`.
- `docs/acceptance-handoff.md`: the cause found in run 50276260863, the refused label run 50276025931 and why, and this change.

## Tests

- `pr` reads the pull request in one call with `FIX_PR_FIELDS`, through `ISSUE_PIPELINE_CHECKS_TOKEN` when set and through `GH_TOKEN` when it is unset or empty. A number that is not a positive integer is a usage error.
- `pipeline-ship.yml`: the three new permissions, the variable on the "Run the pipeline" step only.
- `fix.md` step 2 calls the `pr` command and no longer runs `gh pr view` with `statusCheckRollup`.

## Rollout

1. Build on a branch, `npm run check` green, pull request, merge on the owner's word.
2. The private sandbox regenerates its workflows with `setup --plugin-ref main --force`, merged on the owner's word.
3. A fix run on pull request 35, started by an owner reply on issue 15. A run started by the `pipeline-fix` label would be refused until GitHub rebuilds the pull request's merge commit, because claude-code-action requires the workflow file in that commit to match the default branch.
4. Tag `issue-pipeline--v0.3.11` once a fix run has worked in Actions.

## Calls made in this design

- One command for the whole read, so the session never pairs one head with another head's checks.
- The variable keeps the name `pipeline-ready` uses, since it is the same token for the same reason.
- The version stays 0.3.11, because 0.3.11 was never tagged.
