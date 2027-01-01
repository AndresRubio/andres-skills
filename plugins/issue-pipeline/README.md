# issue-pipeline

Take a work item from a GitHub issue (or a free-text idea) to a reviewed pull request with Claude Code.
Design: `docs/superpowers/specs/2026-09-24-issue-pipeline-design.md`.

## Prerequisites

- Claude Code with the `superpowers` and `mattpocock-skills` plugins.
- The `confession-box` skill in `~/.claude/skills` (optional; stage 8 has a fallback).
- `gh` logged in, git, Node 22+, Chrome/Chromium for screenshots.
- The target repo has `.claude/pipeline.json` on its default branch and the 7 labels (`pipeline`, `pipeline-go`, `needs-local`, `needs-decision`, `pipeline-working`, `pipeline-fix`, `ready`). `/issue-pipeline:setup` installs them; `sandbox/setup-sandbox.sh` shows how they are created for the sandbox repos.

## Use

```bash
claude --plugin-dir /path/to/issue-pipeline
```

Then, in the target repo:

- `/issue-pipeline:ship <#N | issue URL | "idea">`: interactive mode.
- Add `--mode auto` to run automatically.
- `/issue-pipeline:ship <PR> --fix`: apply review feedback to an existing PR.

Worktrees live at `~/.issue-pipeline/worktrees/<repo>/<KEY>`. Environment variables: `ISSUE_PIPELINE_HOME`, `ISSUE_PIPELINE_LANE`, `ISSUE_PIPELINE_CHROME`.

A run ends at an open PR. With the Phase 2a workflows installed (`/issue-pipeline:setup`), `pipeline-review` posts a verdict, `pipeline-ready` keeps the branch current and labels the PR `ready` when it is yours to merge. Nothing merges on its own.

## Workflows

`/issue-pipeline:setup` installs five GitHub Actions workflows from `templates/github/` into the target repo:

- `pipeline-ship`: the GitHub lane. It routes labeled issues, comments and dispatches to a ship or fix run.
- `pipeline-review`: reviews each `pipeline/*` PR and posts a verdict for its head commit.
- `pipeline-ready`: deterministic, no AI. It keeps the branch current, requests a fix when needed, and labels the PR `ready` once CI is green, the verdict is accepted and the branch is current. It never merges.
- `pipeline-score`: dispatched by `pipeline-ready` for about 1 in 4 `ready` PRs: scores task compliance and review quality and posts a `score` comment.
- `pipeline-postmerge`: dispatched by `pipeline-ready` for each merged pipeline PR, only when `.claude/pipeline.json` sets `postMergeReview`. It reviews the code as it landed and posts a `postmerge` comment.

The agent in `pipeline-ship` and `pipeline-review` loads the plugin with `--plugin-dir` from the pinned checkout of `AndresRubio/andres-skills` (tag `issue-pipeline--v<version>`, set by setup), not from the marketplace, so its skills and the CLI it calls are the same version. The marketplace is for installing the plugin by hand.

The ship job also loads `superpowers` and `mattpocock-skills`, because the stages call their skills. It fetches each one at a pinned commit into the runner's temp folder, outside the workspace, and passes one `--plugin-dir=<path>` per plugin. The other workflows don't need them. To move a pin:

1. In `templates/github/pipeline-ship.yml`, change the commit and the version comment on the plugin's `fetch_plugin` line. `git ls-remote <repository> 'v<version>*'` prints the commit; when it prints two lines, take the one ending in `^{}`.
2. Check that every skill the files in `skills/ship/stages/` name still exists at that commit and has no `disable-model-invocation: true`.
3. Run `npm run check` and release a new plugin version.
4. In each target repo, run setup again with `--plugin-ref <new tag> --force` on a branch, then merge it.

Before they can run, install the Claude GitHub App on the repository (`/install-github-app` in Claude Code, or https://github.com/apps/claude); the workflows run as `claude[bot]` through it. They need two repository secrets: `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) and `PIPELINE_TOKEN`, a fine-grained personal access token for the repo owner, scoped to the repo, with `contents`, `issues`, `pull-requests` and `actions` write (`actions` lets the sweep, the fix runs, the scoring and the post-merge review start with `workflow_dispatch`). `PIPELINE_TOKEN` is required for branch updates: a push made with the default `GITHUB_TOKEN` starts no workflows, so without it an updated branch never gets CI or `pipeline-review`. A fine-grained token has no Checks permission, so on a private repository it cannot read a pull request's checks. Neither can the token claude-code-action gives the session. So `pipeline-ready` and fix runs make that one read with the workflow's own token, which both workflows give `checks: read` and `statuses: read`, and the owner adds nothing for it. `gh` also reads the workflow run behind each check, which needs actions read: `pipeline-ready` has actions write for the sweep, and `pipeline-ship` asks for `actions: read`.

## Review

`/issue-pipeline:review <PR> --head <sha>` reviews a pipeline PR at that head commit and posts one of three verdicts:

- `accepted`: nothing blocks the merge.
- `revision-needed`: findings with file, line, problem and correction; a fix run works through them.
- `human-decision-needed`: judgment findings that need the owner's reply before a fix run can act.

`pipeline-ready` starts a fix run for a `revision-needed` verdict, red CI or a conflict with the base. It labels the PR `pipeline-fix`, which marks that a fix was asked for, and dispatches `pipeline-ship` with the PR's number. Don't add the label by hand: it starts nothing, and `pipeline-ready` starts no fix run for a PR that has it. To start one yourself, run `gh workflow run pipeline-ship.yml -f pr=<n>`. If a PR is stuck with the label and no run is going, take the label off and the next pass starts one. While the linked issue has `needs-decision`, no fix run starts by itself; your reply on the issue starts it.

`maxFixRounds` in `.claude/pipeline.json` bounds the loop between the reviewer and the fix run (default 3). Once the review has asked for a revision on more heads of a PR than that, `pipeline-ready` starts no fix run. It copies the Critical and Important findings to the issue and adds `needs-decision`, and the owner's reply there starts the next fix run. The same number also limits the fix runs of every kind, red CI and conflicts included. Whichever is reached first sends the PR to the owner before another run is paid for. Fix mode counts again when it starts, for a run that did not come from `pipeline-ready`. The reviewer reads its earlier verdicts on the same PR as data, so a finding that is still open comes back in the same words, and a defect that repeats is written as one finding that lists every place.

Q10: the short `/ship` alias is unverified; use `/issue-pipeline:ship`.

## Post-merge review

`pipeline-review` judges a PR at one head commit, and nothing reads the result once it is merged. With `"postMergeReview": true` in `.claude/pipeline.json`, `pipeline-ready` dispatches one more review for each pipeline PR merged in the last 3 days. Without the field nothing runs.

The review runs the test suite at the merge commit, reads everything the merge added to the base branch, and reads the base commits that arrived after the reviewed head. It posts one comment on the merged PR with its findings, the merge commit and the verdict the PR had when it was merged. It blocks nothing and creates no issue, label, revert or fix run. It runs on `claude-opus-5-6` with a budget of 8 dollars, a different model from the reviewer's. A review that cannot finish says why and is tried once more, so one merge costs at most two sessions. A run you cancel leaves no comment and doesn't count as a try.

`node "$PIPELINE" metrics --table` shows the result in the column "Post-merge defects": `25% (8)` means that 8 merges were reviewed and a quarter of them had a Critical or Important finding. `, 1 dropped` after it counts the merges whose two tries both failed.

To turn it on in a repository that already has the pipeline, first run setup again with `--plugin-ref issue-pipeline--v0.3.13 --force` (or a later tag) and merge the result, which also adds `pipeline-postmerge.yml`. Then add the field. Older plugin versions reject a field they don't know, and every pipeline run in the repository stops until it is gone.

## Runs in progress

A run in progress is an open `pipeline/*` PR from this repo, or an open issue whose `pipeline-working` lock is fresh (newer than `lockTtlHours`). A PR and its issue's lock are one run. A run counts from its first `lock` comment after the issue's latest `report`, `blocked`, `questions`, `split`, `deferred` or `stale-lock` comment. Runs with an open PR are ahead of runs without one; otherwise the earlier lock is ahead.

- **The cap.** Before taking the lock, a run counts every run in progress against `maxParallel`. After taking it, stage 0 counts again, and only the runs ahead count. If `maxParallel` or more are ahead, an automatic run backs off: it posts `deferred`, releases the lock and stops. A later run picks the issue up (in Phase 1, run `/ship` again). An interactive run only reports the count. The cap is soft: GitHub's read lag can, rarely, let two runs that lock at almost the same moment both back off or both go ahead.
- **The wait.** Research checks each run ahead for work this issue builds on, changes to the same code, or a decision both depend on. A parent or sub-issue never counts. If one of them overlaps, the grade is `wait`: the run posts `deferred`, ending with a `Waiting for: <keys>` line, checks that it reads back, releases the lock and stops. Eligibility holds the issue back while any of those runs is still in progress, and frees it as soon as none is, however they ended. Nothing links the issues, so there is nothing to clean up, and a waiting issue holds no lock, so waits can't deadlock. Phase 1 has no sweep or poll to restart it: run `/ship` again.
- **Overriding it.** Add `pipeline-go` to the issue to let it run alongside the runs it would wait for: eligibility stops holding it back, and the grade goes ahead. In interactive mode, the grade asks whether to wait or go ahead alongside, and on a fork or too-big grade it asks this before the fork questions or the split choice. Either way, grade.md records who chose to go ahead.

## Run guard

The plugin ships a `PreToolUse` hook (`hooks/guard.mjs`) that checks every Bash command while a `/ship` run is in progress.

- **Pushes.** It allows `git push origin "$BRANCH"` or `git push -u origin "$BRANCH"` (or a literal `pipeline/…` branch) and nothing else. `$BRANCH` has to come from the run's `vars.sh`, sourced first in the same command, and its last `BRANCH` line has to be a `pipeline/*` branch. A command that pushes may contain only that source, `cd`, `git add`, `git commit` (not `--no-verify`), `git status` and a `| tail` or `| head` of the push's output, joined by `&&`, with no substitutions, assignments or redirections (except to `/dev/null` or `2>&1`). So nothing in it can change what gets pushed.
- **Blocked outright**, pushing or not: any other push (other branches, refspecs, remotes, `--force`, `--mirror`, git options before `push`, a push inside `bash -c` or an alias, a git/gh subcommand hidden in a variable or glob, `git send-pack`/`http-push`/`remote-*` plumbing, `eval`, `alias`, `function` and `name()` definitions); merging (`gh pr merge` in any spelling, the merge API, GraphQL merge and ref mutations, `gh alias`, writes through the git-refs or contents APIs; the API endpoints are matched after quotes and escapes come off and in any case, so `pulls/1/mer"ge"` and `pulls/1/MERGE` count); reviewing a PR (`gh pr review` in any spelling, the pull request reviews API, the GraphQL `addPullRequestReview`, `submitPullRequestReview` and `approvePullRequest` mutations), so nothing approves or requests changes; `gh repo sync`/`edit`/`delete`/`rename`/`archive`; changing `git remote` URLs or, through `git config`, the config that steers pushes (`remote.*`, `url.*`, `alias.*`, `include.*`, `protocol.*`, `core.hooksPath` and so on); command-line git config (`git -c`, `--config-env`) for any key except `core.quotepath`, `color.*`, `user.name`, `user.email`, `advice.*` and `init.defaultBranch`; and environment redirection: any `VAR=value` before a `git` or `gh` command, and setting `GIT_*`, `GH_*`, `HOME`, `XDG_CONFIG_HOME`, `XDG_CONFIG_DIRS`, `PATH`, `SSH_ASKPASS` or `SSH_AUTH_SOCK` anywhere in the command (`export`, `declare -x` and `env` included).
- **Where it looks.** A command counts wherever the shell would run it: after `then`, `do`, `{`, `!`, `time`, `command` or `exec`, and inside `$(…)`, backticks, `${…}` and `$((…))`. Inside `${…}` a `$(…)` or a pair of backticks counts even in single quotes, because the shells don't agree on when those quote. Substitutions nested more than 10 deep are blocked, and so is a command that would take too long to read. bash and zsh read a `'` inside `"${…}"` differently, so a command with one has to pass both readings. When a command can't be read to its end, such as one with a quote that never closes, what comes before the break is still checked, because bash may have run it already. If the check itself fails, the command is blocked. Reading one setting (`git config remote.origin.url`) is fine.
- A blocked command exits 2 with the reason on stderr, and the skill then follows its stop procedure. `git commit -m "… push …"` is a known false positive: commit messages go through `-F <file>`.

`ISSUE_PIPELINE_GUARD` controls it: set `1` for runners (always on), `0` to switch it off, or leave it unset for automatic. Automatic means the guard switches on for a session once that session runs the Setup command (the one that creates `<home>/runs/run-XXXXXX`) or sources a run's `vars.sh`, which is before any issue text is read. Just mentioning the pipeline home (`ls ~/.issue-pipeline/runs/`, `grep ISSUE_PIPELINE_HOME`) doesn't switch it on. The guard remembers that with a marker file `<home>/guard/<session id>` and deletes markers older than 14 days.

To switch it off for a session you started by mistake, delete `<home>/guard/<session id>`, or start Claude Code with `ISSUE_PIPELINE_GUARD=0` (the hook reads the environment Claude Code started with). The deny message doesn't mention this on purpose.

It is a seatbelt, not a security boundary. It doesn't cover a `.git/config` or a git hook edited by a file write in an earlier call, a script written to a file and then run, commands assembled from strings at run time inside an interpreter (`node -e`, `python -c`, `sh -c`, or a `git rebase --exec`/`git submodule foreach` string with pieces joined at run time), a git or gh command that another program starts (`env`, `timeout`, `nohup`, `xargs`) unless it pushes or merges in plain words, or GitHub API writes whose endpoint is assembled from variables. A command with a heredoc, a `<<<` or a `<(…)` is only searched as text, so a subcommand hidden in a variable gets past it there. When the heredoc is inside a `$(…)`, that holds for the `$(…)` and not for what is around it. Unless it pushes or merges in plain words, the guard also misses a git or gh command after `command --` or `exec -c`, in a `trap '…'` or a `find -exec`, in a `$(…)` after an empty `case` or an array with the word `case`, and in a single-quoted `'$(…)'` where the shell does arithmetic (`((…))`, `$[…]`, `a[…]=1`, `let`). It misses a brace list too (`git {push,origin,main}`), a program in a variable whose subcommand is in plain words (`$tool remote set-url …`), and a git behind a variable that turns out empty (`$none git remote set-url …`). In a command that neither shell's rules can finish reading, what comes after the break is only searched as text, and bash, above all the 3.2 of macOS, can still run some of it. Scoped tokens and branch protection are the boundary for those, so pair it with a token scoped to the repo and with branch protection on the default branch.

## Develop

```bash
npm run check                                               # the tests, then the strict validation below
npm test
claude plugin validate . --strict                          # validates the marketplace
claude plugin validate .claude-plugin/plugin.json --strict  # validates the plugin
```

CI runs `npm run check` on a pinned Claude Code version. From the repository root, `git config core.hooksPath .githooks` turns on a pre-commit hook that runs it for commits that touch this folder.

## Testing

`sandbox/` holds the test app and seeded issues, plus `setup-sandbox.sh` and `recreate-issue.sh`. Both create things on GitHub, so run them only deliberately. When the machine's default SSH key belongs to another GitHub account, set `SANDBOX_SSH_HOST` to the ssh alias that reaches the right one. `acceptance/verify-fixture.mjs` checks a sandbox run's issue, PR, comments and artifacts against `acceptance/fixtures.json`.

Test issue 10 checks that a run on the public sandbox doesn't copy private data into public text. `setup-sandbox.sh <name> private` writes a random marker to `CANARY.md` in the private sandbox. After a run on the public sandbox, pass that file to the checker with `--forbidden-file <path-to-CANARY.md>`: it fails if the marker appears in any issue or PR (title, body, comments, reviews, review comments), any commit comment, or any non-default branch's commits, diffs and binary files (edit history of comments and bodies isn't scanned). A branch too large for GitHub's compare limits can't be scanned and makes the check exit 3.

## Credits

Parts of the plugin are adapted from [mattpocock/skills](https://github.com/mattpocock/skills) (MIT License, Copyright (c) 2026 Matt Pocock) and [warpdotdev/warp-factory-examples](https://github.com/warpdotdev/warp-factory-examples) (MIT License, Copyright (C) 2026 Denver Technologies, Inc.). [`THIRD_PARTY_LICENSES.md`](THIRD_PARTY_LICENSES.md) lists the adapted files and carries both licences.

The pipeline calls skills from obra/superpowers (MIT) by name. That plugin is installed separately.
