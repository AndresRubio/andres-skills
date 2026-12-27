# autoclean: dead-code removal for every repo

Date: 2026-12-18. The owner approved the approach and the design as described in chat that day: dead code as the target, a local weekly run plus a by-hand command, up to about ten removals per repo, a fixer limited to test files with three tries, four single-property reviewers, at most one pull request per repo per run, never merging, and a trial on boe-agent and warhammer before the weekly run goes wide. After the builder check, the owner also chose to leave dependency removal out of this version. Everything under "Design" that the chat did not settle is marked as Claude's call and is open to change.

## Why

Uber's AutoClean post (<https://www.uber.com/us/en/blog/ai-code-cleanup/>, 2026-10-20) describes a system that turns stale feature flags into tested, reviewed diffs. It finds candidates from a system of record, lets an agent remove each one and follow it through callers and tests, fixes CI with narrowly scoped fixers, checks the green diff with one reviewer per correctness property, and only then asks a human.

None of the owner's repos uses feature flags, so the same pipeline here goes after dead code: functions, classes, methods, variables, imports and files that nothing uses. Most of these repos were built quickly with agents, and the post notes that dead code makes agent sessions longer and more expensive, since the agent reads it too. The goal is less code for the owner and the agents to read.

`automation-ideas.md` already lists three ideas from the post. Two are marked "Not done": one pass-or-fail reviewer per property, and a fixer that can only edit certain files. This builds both.

## Goals

- Remove code that nothing uses, in Python and JavaScript or TypeScript repos.
- Every candidate comes from a finder tool. The agent may drop a candidate, with a reason, and never adds one.
- A removal that fails the check or any reviewer never reaches the owner.
- At most one pull request per repo per run, small enough to review in a few minutes.
- Report the token cost of every run, per repo.

## Non-goals

- Feature flags, lint or style fixes, refactors, renames, dependency upgrades.
- Removing declared dependencies. In a dry run on 2026-12-18 every dependency report checked on the trial repos was wrong: deptry flagged ruff, mypy and pytest-xdist, which run from the command line, and the opentelemetry packages, imported under another name; knip flagged the Capacitor packages warhammer's Android build needs. A removal also rewrites the lockfile, which needs the network and can upgrade other packages. Revisit after the trial.
- Deleting docs, plans, specs or progress files.
- Merging. The owner merges.
- Repos the owner doesn't own and repos with no code.
- Languages other than Python and JavaScript or TypeScript in this version.

## Anti-goals

These would make it a failure even if every run technically succeeds:

- A pull request that changes what the program does.
- A fixer that makes a failing test pass by changing production code, or a deleted test that covered behaviour still in the code. The post reports both.
- Pull requests that cost more review time than they save, through false positives or large diffs.
- An unattended run that spends without a limit.

## Constraints

- It runs on the owner's Mac: macOS with zsh, system Python 3.9 (so Python tools run through `uv` and `uvx`), Node 22, Claude Code 2.1.317, and `gh` logged in as AndresRubio.
- A headless `claude -p` denies Bash and file writes unless `--allowedTools` names them (`plugins/issue-pipeline/docs/acceptance-handoff.md`, item 6).
- It never pushes to a default branch, never force-pushes and never merges.
- Commits use the target repo's configured git identity.
- Pull request text follows the humanizer rules. It comes from a fixed template. The only text a model wrote in it is the reasons it quotes: why the cleaner skipped a candidate, and what a reviewer said when it failed one.
- It lives in this repository as `plugins/autoclean/`. It is not a mod, so `plugins/AGENTS.md`, the root `AGENTS.md`, `README.md`, `.claude-plugin/marketplace.json` and `scripts/check.sh` all need to know about it. Today `scripts/check.sh` treats every folder under `plugins/` except issue-pipeline as a mod.

## Approaches

A. A driver script with small agent calls. A Node script holds the whole flow: finders, git, check runs, retries, file limits, review aggregation and the pull request. Each agent step is a separate `claude -p` call with its own model, tool list and spending cap. It is more code to write and test. In return every rule is enforced by code, which is what the post argues ("keep as much determinism in the loop as possible") and what the owner's own notes say about advice in skill text that the model may skip.

B. One skill that runs the flow inside a Claude session with subagents. It is the quickest to write. The flow becomes advice, the fixer's file limit can't be enforced, and the post found that a long multi-step agent loses instructions as its context fills.

C. GitHub Actions in each repo. Runs don't need the Mac. It needs workflow files and a token secret in thirteen repos, it can't reach the three repos with no remote, and the issue-pipeline acceptance notes record several failed runs while setting up headless runs in Actions.

The owner approved a local run and a plugin, which rules out C. Picking A over B is Claude's call, for the reasons above.

## Design

### What the owner sees

- `/autoclean` in any repo runs it once on that repo and prints the summary. `autoclean find` lists the candidates without calling any model, at no cost.
- `autoclean sweep <projects-folder>` runs it on every repo in that folder that has `.claude/autoclean.json`, one repo at a time, and writes one summary for the whole sweep. It rewrites the summary before and after each repo, so a sweep that hangs or is killed still leaves one, and it names the repo the sweep stopped in. A weekly scheduled task will call it, created only after the trial and with the owner's yes.
- For each repo, at most one pull request on a branch named `autoclean/<date>`, titled like "Remove 6 unused functions and 2 unused imports". When the cleaner keeps an unused export's code and drops only its `export` keyword, the title counts those apart ("Remove 3 unused exports and stop exporting 6 names") and the body lists them under their own heading. The body lists each removal with the line the finder reported, the candidates the agent skipped and why (so the owner can add them to the ignore list), the commits to revert one removal, and the run's cost. A repo with no remote gets the local branch and a line in the summary instead.
- No pull request when there are no candidates, when nothing survives, or when an earlier autoclean pull request in that repo is still open. A repo with no remote is skipped the same way, with status `skipped-open-branch`, while a local `autoclean/*` branch from an earlier run is not merged into the default branch, since a new run would make the same removals again. Deleting that branch without merging lets those candidates come back; the `ignore` list stops them for good.

### Layout (Claude's call)

```
plugins/autoclean/
  .claude-plugin/plugin.json
  skills/autoclean/SKILL.md                the /autoclean command: runs the CLI on the current repo, relays the summary
  skills/autoclean/scripts/autoclean.mjs   CLI: run [repo], sweep <folder>, find [repo]
  skills/autoclean/scripts/lib/
    agent.mjs                              agent calls: prompts, flags, the deny list, the agents' environment
    candidates.mjs                         filtering and ordering the candidates
    check.mjs                              running the check and setup
    clean.mjs                              the removal loop: cleaner, check, fixer and commit per candidate
    config.mjs                             the repo config and its defaults
    finders.mjs                            running vulture and knip and reading their reports
    git.mjs                                the git commands the driver runs
    guard.mjs                              the guard on the owner's repo
    lock.mjs                               the repo's lock
    pr.mjs                                 the pull request: title, body, delivery, closed ones
    proc.mjs                               time-limited processes, and stopping them on a signal
    report.mjs                             the log and the summary
    review.mjs                             the four reviewers and the rebuild of the branch
    run.mjs                                one run on one repo, and find
    state.mjs                              the state file, autoclean's home folder and the name a repo's files get
    sweep.mjs                              the sweep over a projects folder
    words.mjs                              plain words for outcomes and statuses in the summary and pull request
  skills/autoclean/prompts/*.md            cleaner, fixer and the four reviewers
  test/                                    node --test, with fake `claude`, `gh`, `uvx` and `npx` binaries
  test/fixtures/                           a small Python repo with planted dead code and a planted false positive
  package.json                             npm run check
  docs/superpowers/                        this document and the plan
```

The CLI sits inside the skill folder because issue-pipeline does the same (`skills/ship/scripts/pipeline.mjs` with `scripts/lib/`). No dependencies beyond Node's standard library, like issue-pipeline's CLI.

### Repo config (Claude's call)

`.claude/autoclean.json` in the target repo is optional. Its presence in the checkout opts the repo into the sweep, and a by-hand run works without it. A run reads it from the default branch, the same base its worktree starts from, so a change to it takes effect once it is committed there, and pushed when the repo has a remote. When the checkout's copy differs, the log says so. Fields, each with a default:

| Field | Default |
|---|---|
| `check` | `scripts/check.sh` if present, else `npm run check` if `package.json` has it, else `npm test` if it has that, else `uv run pytest` |
| `setup` | `npm ci` when `package-lock.json` exists, `uv sync` when `uv.lock` exists, else nothing |
| `testPaths` | `tests/**`, `test/**`, `**/__tests__/**`, `**/test_*.py`, `**/*_test.py`, `**/conftest.py`, `**/*.test.*`, `**/*.spec.*` |
| `ignore` | none. Entries are `file:name` pairs or globs the finders must never report |
| `decorators` | none. Added to the built-in list of registering decorators vulture ignores |
| `maxRemovals` | 10 |

### Finders (Claude's call)

Finders are the source of truth, the way Uber's flag system is. All run without a model:

- Python: `uvx vulture` for unused functions, classes, methods, variables and imports.
- JavaScript and TypeScript: `npx knip` with its JSON reporter, for unused files, exports and types. Its dependency reports are ignored.

Each report becomes a candidate with an id, kind, name, file, line, finder, confidence and the finder's own line as evidence. The driver drops candidates on the ignore list, candidates recorded in the state file (see below) whose file hasn't changed since, and anything outside files git tracks. It also drops any id the finders report at more than one place, such as two unreachable blocks after `return` in one file or two unused methods with the same name in different classes of one file, since the id can't tell them apart in the static check or the state file. It orders the rest by confidence, highest first, and takes `maxRemovals`.

Default exclusions (Claude's call, from a dry run on boe-agent on 2026-12-18, where vulture reported 307 items: 289 were in test files, which pytest fixtures and steps dominate, and most of the rest were route and error handlers registered by decorator; with both excluded, 6 remained):

- A file under the repo's top-level `docs/` folder is never a candidate, whatever the repo config says, since deleting docs is a non-goal. boe-agent keeps one-off Python scripts there as records of past work, and in a run of the finders on 2026-12-18 they took 6 of the first 10 slots.
- A file under `testPaths` is never a candidate. Uses inside tests still count as uses, so a function only tests call stays. That is the cautious choice for a first version.
- vulture ignores functions under common registering decorators: web routes and handlers, pytest fixtures, pytest-bdd steps and CLI commands. The list lives in the code and the repo config can add to it.
- Targets named in `[project.scripts]` in `pyproject.toml`, and `bin`, `main` and `exports` in `package.json`, count as used. evals, forja, local-jev and longtail declare console scripts.
- No repo imports code from another repo (checked across all of them on 2026-12-18), so nothing outside a repo needs to count as a use.

### One run on one repo

0. Take the repo's lock, a file under `~/.autoclean/locks/` named after the repo's folder and a hash of its full path, so two repos with the same folder name never share one. It holds the run's process id and, once it has one, its worktree, and every write puts the whole file in place at once. While a live run holds the lock, skip the repo with status `skipped-running`. A lock whose process is gone (or that is more than a day old) comes from a run that was killed before it could clean up. The run takes it over by moving it aside and checking that it is still the lock it judged stale. When another run has put its own lock there in the meantime, the run puts that one back and skips the repo with status `skipped-running`. Once it holds the lock, it removes the worktree the old lock names, and its branch unless that run had delivered it, then goes on. The cleanup only touches a folder inside `~/.autoclean/worktrees/` and a branch under `autoclean/`. The log says what it removed, and what it left alone and why.
1. Skip the repo when an autoclean pull request is open there. With no remote named `origin`, which is the only remote a run uses, skip it when a local `autoclean/*` branch is not merged into the default branch yet.
2. Make a worktree outside the repo from the tip of the default branch: `origin`'s when the repo has that remote, else `main`, else `master`, else the branch the checkout is on, on a new `autoclean/<date>` branch. The run resolves that tip to a commit first and uses the commit from then on, so a fetch in the background can't move the base under it. The worktree and branch go into the lock before `git worktree add` runs, so a timeout halfway through still gets cleaned up. Read the config from the worktree and run `setup` there.
3. Run the finders in the worktree and select the candidates there, so they come from the base the removals start from, not from whatever branch or uncommitted edits the owner's checkout holds. If nothing is selected, remove the worktree and its branch and stop, with no model call. `autoclean find` still reads the owner's checkout as it is.
4. Run the check before changing anything. If it fails, stop and report that the default branch is already failing.
5. For each candidate, call the cleaner. It removes the candidate and follows it through: callers, parameters that only fed it, tests that only tested it, and imports left unused. It returns `removed` or `skipped` with a reason. A skip goes into the state file. When the call breaks off (a timeout, an API error), the candidate is left out but not recorded, so the next run tries it again. That holds however often it happens, so a candidate whose call times out every run keeps its slot. A call the cleaner's own work ends is recorded as failed, since the same would probably happen next time: it reached its spending cap, its prompt grew too long, or it never gave an answer in the asked shape.
6. After a removal, run the check. If it fails, call the fixer, up to three times. After each fixer call the driver puts the index back to what it had staged, so an edit the fixer staged itself is treated like any other, then reverts any change outside `testPaths` and runs the check on what is left. If the check still fails after the third try, reset to the last commit and record the candidate as failed. When one of those fixer calls broke off, the candidate is left out but not recorded, since the fixer never had its three tries.
7. Static check, once the check passes: run the finders again. The candidate must be gone, and a new report in a file the removal changed means the cleaner stopped propagating early (a failure the post names). Either failure resets the tree to the last commit and records the candidate as failed, with no commit made. Otherwise commit with the subject `Remove <name>` and the finder's line in the body. When knip reported an unused export or type and its declaration is still in the file after the change, without the `export` keyword, the code stayed and only the export went, so the subject is `Stop exporting <name>` instead. The declaration is the line knip reported, as it read at the base, when that line exports the item. Otherwise, as for a name in an export list (`export { a, b }`), it is the first line at the base that declares the item at the top level of the file. The driver compares that one line across the two versions of the file rather than going by what the cleaner says it did, so a name that survives only in an inner scope, a string, a comment or a call such as `JSON.parse` doesn't make a deleted export look kept. One candidate, one commit. The commit runs the target repo's own git hooks (no `--no-verify`, Claude's call). A commit a hook refuses counts as a failed candidate, with the hook's output in the log.
8. The four reviewers run in parallel over the branch, each with the candidate list and the diff of every commit, and each returns a pass or a fail with a reason for every commit:
   - only deletes: the commit removes or simplifies code and adds nothing new;
   - behaviour unchanged: everything still reachable behaves the same;
   - stays on the list: it removes only its own candidate and what that candidate alone needed;
   - no agent leftovers: no comments, notes or files about the removal itself.

   The reviewers only read. The driver notes HEAD and the worktree's status before they run, and if HEAD moved or the worktree has any new change, tracked or untracked, the run ends as `abandoned` with the reason "a reviewer changed the branch or the worktree". New ignored files, such as a test cache, are deleted. A commit that a reviewer left out of its answer, with no verdict, stays out of the pull request but is not recorded in state, the same as a dropped commit in the next step, so a reviewer's formatting slip doesn't hide a good candidate. A commit that some reviewer did fail is recorded as failed. A reviewer call that breaks off (a timeout, a crash, a `claude` that never started, an error from the API) says nothing about the commits, so the driver makes it once more. It only does so when that can still save the run and stay in budget: every reviewer call that failed broke off, some commit has not failed review yet, and new calls at their own caps fit in what is left of the repo's budget. A reviewer call that fails for good ends the run as `abandoned` with the reason "a reviewer call failed", so no commit from that run goes on, though the failures the other reviewers reported are still recorded.
9. Rebuild the branch from its base with only the commits that passed every check. A commit that no longer applies once the failed ones are gone (the next removal in the same file, say) is dropped as well, is not recorded in state, and is tried again next run. If any commit was dropped, run the check again, and if it fails, abandon the run. If no commit is left, the run ends with no removal.
10. Push the last kept commit by its sha to `autoclean/<date>` on the remote and open the pull request, or keep the local branch when there is no remote. Pushing by sha rather than by branch name means the pull request holds exactly the commits the run checked and lists. Remove the worktree and keep the branch.

### Agent calls (Claude's call)

Every call is `claude -p` in the worktree with `--output-format json`, `--json-schema` for its answer, `--max-budget-usd`, `--no-session-persistence`, `--setting-sources project`, `--strict-mcp-config` and an explicit tool list.

The two settings flags come from a spike on 2026-12-18. Without them, a headless call in this machine's setup loaded 15 user-level plugins (guards, humanizer, check-gate and router among them), 5 MCP servers including Gmail and Linear, and 189 tools, and took 18 seconds to answer "ok". With them it loaded only Claude Code's 4 built-in plugins, no MCP server and 29 tools, took 2 seconds, and still read the repo's own `CLAUDE.md`. So the agents follow each repo's conventions and can't reach the owner's mail or tracker. The cleaner and fixer get Read, Edit, Write, Grep, Glob and Bash. The reviewers get Read, Grep, Glob and Bash. No call may run `gh`, a web tool, or a git command that writes to refs, config, the index, the working tree or a remote: `git commit`, `push`, `reset`, `checkout`, `switch`, `stash`, `rebase`, `add`, `branch`, `tag`, `update-ref`, `symbolic-ref`, `config`, `worktree`, `remote`, `fetch`, `pull`, `merge`, `cherry-pick`, `revert`, `restore`, `clean`, `am`, `apply`, `gc`, `prune`, `filter-branch`, `replace` and `notes` are all denied. The driver does all git work.

Real calls on 2026-12-19, each asked to run a list of push commands against a local remote, showed how far that list reaches. Claude Code checks each part of a compound command and sees through an absolute path to git and through `env git`, so it refused `cd . && git push`, `/usr/bin/git push` and `env git push`. A rule only covers commands that start with its words, though. Without rules of their own, `git -C . push` and `git --git-dir=.git push` reached the remote, so git's options that come before the command (`-C`, `-c`, `--git-dir` and `--work-tree`) are denied too, `--git-dir=` and `--work-tree=` included. `sh -c "git push"` and a script that runs `git push` get past every rule.

So each agent call also runs with git config in its environment that rewrites every URL the repo's remotes name, for fetch and push, to a path that doesn't exist. Config from the environment reaches every git command the agent starts, however it starts it, and git takes the longest matching rewrite, so a whole URL wins over any shorter rewrite in the owner's own config. With it, the same real calls found that a push to the owner's remote failed through `sh -c`, through a script and with `--no-verify`. A push to any other URL, such as a test suite's own scratch remote, still works. An agent that clears its environment, or spells a remote's URL another way, gets past the rewrite.

Neither the deny list nor the rewrite is a sandbox, and the agents have Bash. A worktree shares refs, local config and hooks with the owner's repo, and an agent could also reach the owner's checkout through an absolute path. So before every agent call (the cleaner, each fixer try, and the four reviewers as one batch) the driver records the owner's refs, the branch and commit its checkout has checked out, its local git config, the hooks git runs for it (the folder and each file's content, leaving out the `.sample` files git never runs) and the status of the checkout, and compares them right after the call. The worktree's own branch is left out, since the driver checks HEAD itself. Remote-tracking refs are compared apart: a fetch in the background moves them, and the run no longer reads them once it has pinned its base commit, so a move alone means nothing. When a push moves one, though, git writes "update by push" in that ref's reflog, and the guard counts that as a change. A push that deletes a branch, a push to a URL spelled out instead of a remote's name, and a repo with `core.logAllRefUpdates` turned off leave nothing there for it to read. Any change the guard does see ends the run with status `error`. The reason says which call was running and what changed, without claiming the agent did it, since the owner may have been working in that checkout. The driver doesn't try to undo it. A further edit to a file that was already dirty in the owner's checkout doesn't show in its status, and the guard doesn't hash those files, because that would stop a run every time the owner saves a file they are working on. The guard is a check against mistakes, such as a git command run in the wrong folder or a hook installer, and not a sandbox: an agent with Bash can still write outside both repos.

Around each cleaner and fixer call the driver also records the index and puts it back afterwards, and deletes every untracked path the call created, ignored ones included, so nothing the agent left outside a tracked file can make the check pass. Paths that were there before the call stay, and so does anything inside an ignored folder that was there before, such as `.venv` or `node_modules`.

A call gets 20 minutes. `claude` runs in its own process group, and on a timeout the whole group is killed. A call that times out or crashes reports no cost, so it counts at its role's spending cap. One that never started costs nothing.

| Role | Model and effort | Why |
|---|---|---|
| Cleaner | sonnet, medium | Work against a clear spec: one named candidate |
| Fixer | sonnet, medium | A test failure whose cause is the removal just made |
| Reviewer: only deletes, stays on the list, no agent leftovers | sonnet, medium | Each answers one narrow question |
| Reviewer: behaviour unchanged | opus, medium | The one question that needs real judgment |

### Spending (Claude's call)

There are three caps: one per call (`--max-budget-usd`), one per repo and one per sweep. The driver sums `total_cost_usd` from every call. Before each cleaner call and each fixer try, the driver checks that the call's own cap fits between what the repo has spent and its cap minus the room the four reviewers need; when it doesn't, cleaning stops, and the commits made so far still go through review and can become a pull request. So cleaning never eats into the reviewers' share, and a repo's spending stays within its cap as long as each call stays within its own (`--max-budget-usd` can overshoot by a little). A candidate stopped before a fixer try is not recorded in state, so the next run tries it again. The sweep starts no new repo once what is left of its cap is less than one cleaner call and the reviewers need, and each repo gets its own cap or what is left of the sweep's, whichever is smaller. The summary names the repos the sweep never started, and why. The amounts are set in the plan and adjusted after the trial.

Claude Code on this machine runs on a subscription, with no API key. So `total_cost_usd` and `--max-budget-usd` are estimates at list price, and what they really spend is the subscription's usage allowance. The summary says so.

### Time limits (Claude's call)

Nothing a run starts may stall it, since the weekly sweep runs with no one watching. The check and `setup` get 20 minutes each time they run, an agent call 20 minutes, a finder run 10 minutes (`npx -y knip` may download first), each git command 10 minutes, which covers the repo's own hooks on commit and push, and each `gh` call 2 minutes. On a timeout the process and everything it started are killed. A check that times out fails like any failing check. A finder, git or `gh` call that times out ends the repo's run with status `error` and a reason that says it timed out, and the sweep goes on to the next repo.

### Stopping a run (Claude's call)

Agents, the check, `setup` and the finders each lead their own session, so a Ctrl-C in the terminal never reaches them. The CLI handles SIGINT, SIGTERM and SIGHUP itself: it kills every one of those that is running, with everything it started, and makes any later one stop before it starts. The repo's run then ends with status `stopped`, removes its worktree and its branch, and releases its lock. Each candidate's outcome goes into the state as soon as it is known, so the state saved on the way out keeps everything the run found before the stop. A sweep starts no further repo and lists the ones it never started. The CLI exits with 128 plus the signal's number (130 for Ctrl-C, 143 for SIGTERM, 129 for SIGHUP). It opens stdout and stderr when it starts and ignores errors writing to them, since after a closed terminal every write fails, and the stop itself comes before any message.

A signal handler only runs when Node's event loop gets a turn, and git and `gh` run synchronously. So a stop, or a second signal, takes effect once the git or `gh` command that is running returns. The run checks for a stop once more after its last long call and right before it pushes. A stop that comes after that check lets the push and `gh pr create` finish, and the run ends as `pr` or `branch`. So status `stopped` always means nothing was pushed. A second signal exits without cleaning up.

SIGKILL can't be caught. A run killed that way leaves its agent running until the agent finishes or its own spending cap ends it, and leaves its worktree and branch, which the next run on that repo removes through the lock (step 0 above).

### State and reports (Claude's call)

Outside every repo, under `~/.autoclean/`: `state/<repo>-<hash>.json`, `locks/<repo>-<hash>.json` while a run lasts, and `runs/<date>/`, which keeps one log per repo, `<repo>-<hash>.log`, plus `summary.md`. The hash is of the repo's full path with links followed, so two repos with the same folder name never share a file and one repo has the same files however its path is typed. A repo that is moved or renamed starts with no state. Worktrees live in `~/.autoclean/worktrees/` while a run lasts. The summary is written for a person: each repo opens with a sentence saying what happened, and each candidate that didn't make it says why in words, never with a status or outcome code.

The state file records each candidate that failed or was turned down, with the reason and the hash of its file, so a candidate that keeps failing doesn't take a slot every week. That covers five outcomes:

- the cleaner skipped it;
- the check stayed red after the fixer's three tries, or a hook refused the commit;
- it failed the static check or a reviewer;
- the cleaner's own work ended its call (step 5), the cleaner or the fixer moved HEAD, or the cleaner said it removed the candidate and changed nothing;
- the owner closed its pull request without merging.

For that last one, the pull request body carries the candidate ids in an HTML comment, and the next run reads closed, unmerged `autoclean/*` pull requests with `gh` and records their candidates. A recorded candidate comes back only when its file changes. The summary lists the recorded ones so the owner can move any of them to the repo's ignore list for good.

## Testing

- Unit tests with `node --test` for everything the driver decides: config defaults, finder parsing, candidate filtering and ordering, the fixer's file limit, review aggregation, branch rebuild, the pull request text. Agent and `gh` calls go through fake binaries, the way issue-pipeline's tests use `test/helpers/fake-gh.mjs`. Every test file starts with its own scratch `AUTOCLEAN_HOME` and without the git variables a calling shell may set (`test/helpers/clean-env.mjs`), so no test writes to the real `~/.autoclean`.
- A closed terminal is tested for real: `test/helpers/hangup.py` runs the CLI on a pseudo-terminal and closes it while an agent is running, and the test checks for exit 129, the agent killed, the worktree, branch and lock gone, and the summary written. It needs python3 and is skipped without it, except on CI.
- One acceptance run on the fixtures with real models before the trial. The Python fixture plants two dead functions, one of them patched by name in a test that also checks code that stays; a function only a test calls, which counts as used; and a function that looks unused but is called by name through `getattr`. A pass removes the two dead ones and the stale patch, keeps that test's other check, and leaves the other two functions. `test/acceptance.md` records the runs.

## Trial

By hand on boe-agent (Python, with ruff, mypy and pytest) and warhammer (TypeScript, with tsc and vitest). Each opens a real pull request if anything survives. The trial records, per repo: run time, cost, candidates found, skipped, removed and dropped with the reasons, and what the owner had to correct. With that in hand the owner decides whether the weekly sweep goes ahead, changes, or stops.

## Left to the builder

- The spending caps, to be adjusted after the trial.
- vulture's confidence threshold, the exact decorator list, and how to find knip's config in a repo.
- Whether a safe automatic fix, such as ruff's fix for unused imports, runs before the cleaner so those candidates need no model.
- The exact pull request template, within the rules above.
