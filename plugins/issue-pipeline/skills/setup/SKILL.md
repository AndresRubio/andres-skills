---
name: setup
description: Install issue-pipeline into the current repository - the five GitHub workflows (pipeline-ship, pipeline-review, pipeline-ready, pipeline-score, pipeline-postmerge), the seven labels and a starter .claude/pipeline.json - and explain the Claude GitHub App and the two secrets the owner must add. Use when the user runs /issue-pipeline:setup or asks to set up, install or enable the pipeline in a repo.
---

# setup

Installs the GitHub lane and the readiness gate in the current repo. Interactive only: every step that changes GitHub asks first.

## Steps

1. `REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner)` and `ROOT=$(git rev-parse --show-toplevel)`. Show them and ask "Install issue-pipeline into <REPO>?". Stop on no.
2. Ask which CI workflow names must pass before a PR is ready (default `CI`). These are workflow `name:` values, and their job names must match `ciChecks` in `pipeline.json`.
3. `node "<this skill's base directory>/../ship/scripts/pipeline.mjs" setup --repo-root "$ROOT" --ci-workflows "<names>"`. Show `written` and `skipped`. Skipped files exist already; offer `--force` only if the user asks to replace them.
4. Open `.claude/pipeline.json` and ask the user to confirm `ciChecks` (job names), `mergeDeploys`, `protectedPaths`, `maxParallel` and `preview`. Then ask whether each merged pipeline PR should get one more review after the merge: it posts a comment, blocks nothing and costs up to 8 dollars a session. On yes, add `"postMergeReview": true`; on no, leave the field out. Edit on request.
5. Labels: ask "Create or update the seven labels on <REPO>?". On yes, for each entry in `LABELS` (`skills/ship/scripts/lib/setup.mjs`): `gh label create "<name>" --color "<color>" --description "<description>" --force`. If a `ship-it` label exists, say it is retired and leave it.
6. Install the Claude GitHub App on this repository: run `/install-github-app` in Claude Code, or open https://github.com/apps/claude and select the repo. Workflows run as `claude[bot]` through it.
7. Secrets (Settings → Secrets and variables → Actions). Never ask for a token value and never read it.
   - `CLAUDE_CODE_OAUTH_TOKEN`: tell the user to run `claude setup-token` on their machine and add the result.
   - `pipeline-score.yml` and `pipeline-postmerge.yml` hold `CLAUDE_CODE_OAUTH_TOKEN` like the other two Claude workflows. `pipeline-ready` dispatches the first for 1 in 4 `ready` PRs, and the second for merged PRs when `postMergeReview` is on.
   - `PIPELINE_TOKEN` (required for the fix lane and branch updates): a fine-grained personal access token for the repo owner, scoped to this repo, with permissions `contents: write`, `issues: write`, `pull-requests: write` and `actions: write`. The sweep starts runs with `workflow_dispatch`, which needs `actions: write`. Without it the sweep's dispatch runs as `github-actions[bot]`, which `pipeline-ship` accepts because its `allowed_bots` lists it. Events made with the default `GITHUB_TOKEN` start no workflows, so without it the `pipeline-fix` labels and branch updates that `pipeline-ready` makes would never trigger `pipeline-ship`, CI or `pipeline-review`. Without it `pipeline-ready` still labels and comments, and its log shows a warning. A fine-grained token has no Checks permission, and the token claude-code-action gives a fix run's session cannot read checks either, so `pipeline-ready` and fix runs read a pull request's checks with the workflow's own token instead, which `pipeline-ready` and `pipeline-ship` give `checks: read` and `statuses: read`. That read also covers the workflow run behind each check, so `pipeline-ship` asks for `actions: read` as well, and `pipeline-ready` already has `actions: write`.
8. Ask: "Commit the written files on branch `issue-pipeline-setup`, push it, and open a PR?" Stop on no. On yes: `git switch -c issue-pipeline-setup`, add the written files, commit with the trailer `Model Agent: <model running this session>`, `git push -u origin issue-pipeline-setup`, `gh pr create`. Workflows on a PR branch don't run until merged; say so.
9. After the user merges: "Label an issue `pipeline` to start a run. `pipeline-ready` will label its PR `ready` when it is yours to merge."

## Notes

- The workflows pin the plugin to `issue-pipeline--v<version>` of `AndresRubio/andres-skills`. To upgrade, re-run setup with `--plugin-ref <new tag> --force` on a branch and review the diff. `--force` replaces only the five workflows; an existing `.claude/pipeline.json` is never overwritten. Merge the new workflows before adding a config field that came with them, since an older version rejects a field it does not know.
- A public repo may also add branch protection on the default branch with `test` and `pipeline-review` as required checks. It changes nothing in the process: you still merge.
- `PIPELINE_TOKEN` is required for the fix lane and for branch updates: only events made with it (not with the default `GITHUB_TOKEN`) start `pipeline-ship`, CI and `pipeline-review`. Its comments come from the owner's account, which the pipeline reads as its own when they carry a marker. `pipeline-ready` falls back to the default token without it, so the gate still labels and comments, but fix requests and branch updates then stall.
