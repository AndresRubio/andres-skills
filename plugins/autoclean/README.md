# autoclean

autoclean removes code that nothing uses from Python and JavaScript or TypeScript repos, and opens at most one pull request per repo per run. vulture and knip find the candidates. A headless Claude call removes each one in a worktree, the repo's check has to pass, the finders run again to confirm it is gone, and four reviewers each check one thing about every commit. Only the removals that pass all of that reach the pull request. When the cleaner keeps an unused export's code and drops only its `export` keyword, the commit and the pull request say so and list it apart from the items that were deleted. It never merges.

Design: `docs/superpowers/specs/2026-12-18-autoclean-design.md`.

## Use

Install it from the marketplace with `claude plugin marketplace add https://github.com/AndresRubio/andres-skills.git` and then `claude plugin install autoclean@andres-skills`.

In a repo, `/autoclean` runs it once on that repo and relays the summary. The same work runs from the command line:

```bash
node <plugin>/skills/autoclean/scripts/autoclean.mjs run [repo] [--budget <usd>]
node <plugin>/skills/autoclean/scripts/autoclean.mjs sweep <projects folder> [--repo-budget <usd>] [--sweep-budget <usd>]
node <plugin>/skills/autoclean/scripts/autoclean.mjs find [repo]
```

`run` works on one repo, the current one when none is given. `sweep` runs every direct child of the folder that is a git repo and has `.claude/autoclean.json`, one at a time. `find` lists candidates and calls no model. It reads your checkout as it is, while a run starts from the tip of the default branch, so the two lists can differ, and `find` ignores the open pull request or unmerged branch that would make a run skip the repo. `run` and `sweep` print the path of the summary and then the summary, and exit with 1 when any repo ended in an error.

Ctrl-C, SIGTERM or a closed terminal stops a run: the agent, check or finder that is running is killed with everything it started, the worktree and its branch are removed, and the summary says the run was stopped. The command then exits with 130 for Ctrl-C, 143 for SIGTERM or 129 for a closed terminal. A git or `gh` command that is running finishes first, which can take a while for a commit or push with slow hooks. A stop that comes once the push has started lets the push and the pull request finish, and the summary reports them. A second signal exits without cleaning up. Only one run works on a repo at a time; a second one skips it. A run killed with SIGKILL can't clean up, so the next run on that repo removes the worktree and branch it left.

It needs git, Node 22 or later, `uv` for vulture, `npx` for knip, Claude Code, and `gh` logged in for repos with a remote. A run only uses a remote named `origin`. A repo without one gets a local `autoclean/<date>` branch instead of a pull request, made from `main`, else `master`, else the branch its checkout is on. While that branch is not merged, later runs skip the repo, the way an open pull request skips a repo with a remote. Deleting such a branch without merging lets its candidates come back in the next run; add them to the `ignore` list to stop them for good.

The weekly sweep is meant to run as a scheduled task that calls `node <plugin>/skills/autoclean/scripts/autoclean.mjs sweep <projects folder>`. The sweep rewrites its summary before and after each repo, so one that hangs or is killed still leaves a summary that names the repo it stopped in. Every finder, check, git, `gh` and Claude call has a time limit, so a hang ends that repo's run rather than the sweep.

## Config

`.claude/autoclean.json` in the target repo is optional for `run` and opts the repo into `sweep`. A run reads it from the default branch, not from your checkout, so commit a change to it there, and push it when the repo has a remote, before it takes effect. The run's log says so when the two copies differ. Every field has a default:

| Field | Default |
|---|---|
| `check` | `scripts/check.sh` if present, else `npm run check` or `npm test` from `package.json`, else `uv run pytest` |
| `setup` | `npm ci` with a `package-lock.json`, `uv sync` with a `uv.lock`, else nothing |
| `testPaths` | `tests/**`, `test/**`, `**/__tests__/**`, `**/test_*.py`, `**/*_test.py`, `**/conftest.py`, `**/*.test.*`, `**/*.spec.*` |
| `ignore` | none. Entries are `file:name` pairs or globs that are never proposed |
| `decorators` | none. Added to the built-in list of registering decorators vulture ignores |
| `maxRemovals` | 10 |

Some things are never proposed, whatever the config says. Files under the repo's top-level `docs/` folder are records, not code. Files under `testPaths` stay, though a use inside a test still counts as a use. Functions under registering decorators (web routes and handlers, pytest fixtures, pytest-bdd steps, CLI commands) count as used, and so do the entry points named in `[project.scripts]` in `pyproject.toml`. knip treats the entry points in `package.json` as used on its own.

## State, reports and cost

Everything autoclean keeps lives in `~/.autoclean`, or in `$AUTOCLEAN_HOME` when that is set. A repo's files are named after its folder and a hash of its full path, so two repos with the same folder name never share one, and a repo you move or rename starts with no records. Records that version 0.1.0 wrote, in `state/<repo>.json`, are not read unless you rename the file. `state/<repo>-<hash>.json` records each candidate the cleaner skipped or that failed on the way, with the reason and the hash of its file, so it isn't tried again until that file changes. A candidate whose pull request you close without merging is recorded the same way. A candidate left out for a reason that says nothing against it, such as a reviewer that gave no verdict or a cleaner call that timed out or met an API error, isn't recorded and comes back next run. A cleaner that reaches its spending cap is recorded, since trying it again would probably spend the cap again. `runs/<date>/` holds a log per repo, which every run that day adds to, and `summary.md`, which each `run` or `sweep` rewrites with its own repos only. `locks/<repo>-<hash>.json` and the worktree in `worktrees/` exist only while a run lasts.

There are three spending caps. Each Claude call has its own, from $0.50 to $1.50 depending on the role. A repo gets $8, and no cleaner or fixer call starts unless its own cap fits without touching the $3 kept for the four reviewers. A call that times out or crashes reports no cost, so it counts at its cap. A reviewer call that times out, crashes or meets an API error is made once more, unless its cap no longer fits in the repo's budget or the retry could not lead to a pull request. If it fails again, the run ends without one. A sweep gets $40, starts no new repo once less than one cleaner call and the reviewers need is left, never gives a repo more than what is left of it, and names in its summary the repos it never started. Claude Code runs on a subscription here, so these amounts are estimates at list price, and the summary says so.
