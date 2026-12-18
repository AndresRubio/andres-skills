# autoclean Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A plugin whose CLI finds unused code in a repo with deterministic finders, removes it one candidate at a time through small `claude -p` calls, keeps only removals that pass the repo's check, a static check and four single-property reviewers, and opens at most one pull request per repo per run.

**Architecture:** A Node driver holds the whole flow and every rule (Approach A in the spec). Each agent step is a separate headless `claude -p` call with its own model, tools, spending cap and JSON schema. All git and GitHub work happens in the driver, never in an agent.

**Tech Stack:** Node 22 standard library only (`node:child_process`, `node:fs`, `node:path` with `path.matchesGlob`, `node:test`), git, `gh`, `uvx vulture`, `npx knip`, Claude Code 2.1.317.

**Spec:** `plugins/autoclean/docs/superpowers/specs/2026-12-18-autoclean-design.md`

## Global Constraints

- Node `>=22`, no npm dependencies. ES modules (`"type": "module"`).
- Every `claude -p` call passes `--output-format json`, `--json-schema`, `--max-budget-usd`, `--no-session-persistence`, `--setting-sources project`, `--strict-mcp-config`, `--model`, `--effort`, and both `--tools` and `--allowedTools` with the role's tool list. It denies `Bash(git commit:*)`, `Bash(git push:*)`, `Bash(git reset:*)`, `Bash(git checkout:*)`, `Bash(git switch:*)`, `Bash(git stash:*)`, `Bash(git rebase:*)`, `Bash(gh:*)`, `WebFetch` and `WebSearch` through `--disallowedTools`.
- The answer is read from the result's `structured_output`. A result with `is_error: true` (for example subtype `error_max_budget_usd`, exit code 1) is a failed call, and its `total_cost_usd` still counts.
- Never push to a default branch, never force-push, never merge, never `--no-verify`.
- Commits use the target repo's configured git identity. Test repos set `user.name` and `user.email` locally.
- Candidates come only from finders. Dependency reports are ignored (knip's `dependencies`, `devDependencies`, `optionalPeerDependencies`, `unlisted`, `binaries`, `unresolved`).
- Prose the plugin writes (README, SKILL.md, prompts, pull request text) follows the humanizer rules: plain sentences, no em or en dashes, no bold-label lists.
- `plugin.json` and `package.json` carry the same version, starting at `0.1.0`.
- Commit by path: `git add -- <paths> && git commit -m "<msg>" -- <paths>`.

## Review Focus

1. Running twice on the same day, or after an interrupted run left a worktree behind: the second run should pick a fresh branch and worktree path (`autoclean/<date>-2`), never fail or reuse the old one. Test in Task 4.
2. An agent that runs a git command that moves HEAD despite the deny list: the driver should notice HEAD moved, reset, and record the candidate as `failed-agent`. Test in Task 6.
3. A check command that hangs: it should time out and count as a failed check. Test in Task 4.
4. `uvx` or `npx` failing (no network, tool crash): that repo ends with status `error` and the reason, and a sweep goes on to the next repo. Test in Task 9.
5. A repo where the finders report nothing, or every candidate is recorded in state: no worktree, no model call, status `nothing`. Test in Task 9.

---

### Task 1: Make the repo's checks treat autoclean as a self-checked plugin, and scaffold it

Today `scripts/check.sh`, `scripts/check-mods.sh` and CI name issue-pipeline as the one plugin that is not a mod. Generalize the rule to "a plugin folder with its own `package.json` runs its own `npm run check`", so autoclean fits without a second hard-coded name.

**Files:**
- Modify: `scripts/check.sh` (replace the `pipeline` flag with a `selfchecked` list: a changed path under `plugins/<name>/` goes to that list when `plugins/<name>/package.json` exists, otherwise to `mods`; `--all` adds every `plugins/*/package.json` folder; one step per entry: `npm run check (plugins/<name>)` running `cd plugins/<name> && npm run --silent check`; update the header comment)
- Modify: `scripts/check-mods.sh` (the `issue-pipeline` test on line 38 becomes `[ -f "$dir/package.json" ]`, message `<name>: not a mod (it has its own package.json)`; update the line 2 comment)
- Modify: `.github/workflows/ci.yml` (add an `autoclean` job: same shape as `issue-pipeline` without the poppler step, `working-directory: plugins/autoclean`)
- Modify: `AGENTS.md`, `plugins/AGENTS.md` (say which folders are self-checked: those with a `package.json`, today issue-pipeline and autoclean; add one line on where autoclean's work runs and where its design and plan live)
- Modify: `README.md` (a row for autoclean in the Plugins table), `.claude-plugin/marketplace.json` (an entry with source `./plugins/autoclean`)
- Create: `plugins/autoclean/.claude-plugin/plugin.json`, `plugins/autoclean/package.json` (scripts copied from issue-pipeline's: `test` with the clean-env preload over `test/**/*.test.mjs`, `check` = `npm test && claude plugin validate . --strict`)
- Create: `plugins/autoclean/test/helpers/clean-env.mjs` (copy of issue-pipeline's)
- Test: `plugins/autoclean/test/version.test.mjs`

- [ ] **Step 1: Write the version test**

```js
test('plugin.json and package.json declare the same version', () => {
  assert.match(plugin.version, /^\d+\.\d+\.\d+$/);
  assert.equal(pkg.version, plugin.version);
});
```

- [ ] **Step 2: Create plugin.json and package.json at `0.1.0`, then run `cd plugins/autoclean && npm run check`**

Expected: the test passes and `claude plugin validate . --strict` passes.

- [ ] **Step 3: Change the two check scripts, CI and the docs as listed above**

- [ ] **Step 4: Verify the routing**

Run from the worktree root: `scripts/check.sh`
Expected: a step `==> npm run check (plugins/autoclean)`, no `check-mods.sh autoclean` step, `==> all checks passed`.
Run: `scripts/check-mods.sh autoclean; echo "exit: $?"`
Expected: `autoclean: not a mod (it has its own package.json)`, exit 1.
Run: `git grep -n 'issue-pipeline' -- scripts .github/workflows`
Expected: only the `issue-pipeline` CI job and comments; no routing on that name is left.

- [ ] **Step 5: Commit, with the spec and this plan**

```bash
git add -- scripts/check.sh scripts/check-mods.sh .github/workflows/ci.yml AGENTS.md plugins/AGENTS.md README.md .claude-plugin/marketplace.json plugins/autoclean
git commit -m "feat(autoclean): scaffold the plugin; plugins with a package.json check themselves" -- scripts/check.sh scripts/check-mods.sh .github/workflows/ci.yml AGENTS.md plugins/AGENTS.md README.md .claude-plugin/marketplace.json plugins/autoclean
```

### Task 2: Config and candidate selection

**Files:**
- Create: `plugins/autoclean/skills/autoclean/scripts/lib/config.mjs`, `.../lib/candidates.mjs`
- Test: `plugins/autoclean/test/config.test.mjs`, `plugins/autoclean/test/candidates.test.mjs`

**Interfaces:**
- Produces, `config.mjs`:
  - `DEFAULT_TEST_PATHS: string[]` = `['tests/**', 'test/**', '**/__tests__/**', '**/test_*.py', '**/*_test.py', '**/conftest.py', '**/*.test.*', '**/*.spec.*']`
  - `DEFAULT_DECORATORS: string[]` = `['@app.*', '@router.*', '@*.get', '@*.post', '@*.put', '@*.patch', '@*.delete', '@*.route', '@*.exception_handler', '@*.middleware', '@*.on_event', '@pytest.*', '@given', '@when', '@then', '@parsers.*', '@*.command', '@*.group', '@*.callback']`
  - `loadConfig(repoDir: string): Config`, where `Config = { check: string, setup: string|null, testPaths: string[], ignore: string[], decorators: string[], maxRemovals: number, optedIn: boolean }`. `decorators` in the repo file add to the defaults; every other field replaces its default.
  - `isTestPath(file: string, testPaths: string[]): boolean` (uses `path.matchesGlob`)
- Produces, `candidates.mjs`:
  - `Candidate = { key, finder: 'vulture'|'knip', kind, name, file, line, confidence, evidence }`
  - `candidateKey({ finder, kind, file, name }): string` = `` `${finder}:${kind}:${file}:${name}` ``
  - `selectCandidates(all: Candidate[], { config, tracked: Set<string>, isRecorded: (c) => boolean }): Candidate[]` drops test paths, `ignore` matches (`file:name` exact, or a glob on `file`), untracked files and recorded ones; orders by confidence descending, then by `KIND_ORDER` (`import, variable, attribute, property, unreachable, method, function, class, export, type, file`), then file and line; returns the first `maxRemovals`.

- [ ] **Step 1: Write the failing tests**

`config.test.mjs`: `loadConfig` with no file and a `scripts/check.sh` gives `check: 'scripts/check.sh'`, `optedIn: false`; with only `package.json` having `check` gives `npm run check`, having only `test` gives `npm test`; with neither gives `uv run pytest`; `package-lock.json` gives `setup: 'npm ci'`, `uv.lock` gives `setup: 'uv sync'`, neither gives `null`; a `.claude/autoclean.json` with `{"maxRemovals": 3, "decorators": ["@tool"]}` gives `optedIn: true`, `maxRemovals: 3` and `decorators` ending in `'@tool'` with the defaults kept. `isTestPath('src/a/test_x.py', DEFAULT_TEST_PATHS) === true`, `isTestPath('src/a/x.py', ...) === false`, `isTestPath('src/list.test.ts', ...) === true`.

`candidates.test.mjs`: a candidate in `tests/` is dropped; one matching `ignore: ['src/a.py:foo']` and one matching `ignore: ['src/gen/**']` are dropped; an untracked file is dropped; `isRecorded` returning true drops it; with `maxRemovals: 2` and three candidates at confidence 60, 90, 100 the result keys are the 100 and 90 ones in that order; at equal confidence an `import` comes before a `function`.

- [ ] **Step 2: Run `cd plugins/autoclean && npm test` and see both files fail on the missing modules**

- [ ] **Step 3: Implement both modules with the signatures above**

- [ ] **Step 4: Run `npm test`; expected PASS**

- [ ] **Step 5: Commit** `feat(autoclean): config defaults and candidate selection`

### Task 3: Finders

**Files:**
- Create: `.../lib/finders.mjs`, `plugins/autoclean/test/helpers/fake-bin.mjs`
- Create: `plugins/autoclean/test/data/vulture.txt` (copy 12 representative lines of the real boe-agent output from the spec's dry run: functions, a method, a variable, the 90% import, two 100% items in `tests/`), `plugins/autoclean/test/data/knip.json` (the real warhammer knip output, which has exports, a type and dependencies)
- Test: `plugins/autoclean/test/finders.test.mjs`

**Interfaces:**
- Consumes: `Config`, `candidateKey`, `isTestPath` (Task 2)
- Produces:
  - `parseVulture(text: string): Candidate[]` for lines like `src/x.py:12: unused function 'foo' (60% confidence)` and `src/x.py:30: unreachable code after 'return' (100% confidence, 2 lines)`; other lines are ignored
  - `parseKnip(report: object): Candidate[]` from each `issues[]` entry's `exports`, `types` and `files`, with confidence 100; dependency categories ignored
  - `scriptTargets(pyprojectText: string): string[]`: the function names after `:` in `[project.scripts]` values
  - `runFinders(dir: string, config: Config): Promise<Candidate[]>`. vulture runs when git tracks a `.py` file outside the test paths: `uvx vulture . --min-confidence 60 --exclude .venv,venv,node_modules,build,dist --ignore-decorators <config.decorators joined by ,> [--ignore-names <scriptTargets>]`. knip runs when `package.json` exists: `npx -y knip --reporter json --no-progress`. knip already treats `main`, `bin` and `exports` in `package.json` as entry points, so they need no flag. Exit code 3 from vulture and 1 from knip mean "found something"; any other non-zero exit, or unparsable knip output, throws `FinderError` with the tool name and stderr.
  - `class FinderError extends Error`
- Produces, `test/helpers/fake-bin.mjs`: `fakeBins(map: Record<name, {stdout?: string, stderr?: string, exit?: number}>): string` writes executables into a temp dir that log their argv to `<dir>/<name>.calls` and returns the dir, to prepend to `PATH`; `calls(dir, name): string[][]`.

- [ ] **Step 1: Write the failing tests**

`parseVulture` on `test/data/vulture.txt` returns one candidate per line with `kind` `function`, `method`, `variable`, `import` or `unreachable`, the right `line` and `confidence`, and `evidence` equal to the whole line. `parseKnip` on `test/data/knip.json` returns the 13 exports and 1 type with `finder: 'knip'` and no candidate for any `@capacitor` package. `scriptTargets('[project.scripts]\nforja = "forja.cli:main"\n')` deep-equals `['main']`. `runFinders` in a temp repo with a tracked `src/app.py` and fake `uvx` (exit 3, stdout from `vulture.txt`) returns the parsed candidates and `calls(dir, 'uvx')[0]` includes `--ignore-decorators`; with fake `uvx` exiting 2 it rejects with `FinderError`; a repo with only `package.json` calls `npx` and never `uvx`.

- [ ] **Step 2: Run `npm test`; expected FAIL on the missing module**

- [ ] **Step 3: Implement `finders.mjs` and `fake-bin.mjs`**

- [ ] **Step 4: Run `npm test`; expected PASS**

- [ ] **Step 5: Commit** `feat(autoclean): vulture and knip finders`

### Task 4: State, check runner and git operations

**Files:**
- Create: `.../lib/state.mjs`, `.../lib/check.mjs`, `.../lib/git.mjs`, `plugins/autoclean/test/helpers/repo.mjs`
- Test: `plugins/autoclean/test/state.test.mjs`, `plugins/autoclean/test/check.test.mjs`, `plugins/autoclean/test/git.test.mjs`

**Interfaces:**
- Produces, `state.mjs`:
  - `autocleanHome(): string` = `process.env.AUTOCLEAN_HOME ?? ~/.autoclean`
  - `loadState(repoName): State`, `saveState(repoName, state)`, with `State = { recorded: Record<key, { outcome, reason, fileHash, date }>, seenPrs: number[] }`
  - `recordCandidate(state, candidate, { outcome, reason, fileHash, date })`, where `outcome` is one of `skipped`, `failed-agent`, `failed-check`, `failed-hook`, `failed-static`, `failed-review`, `rejected`
  - `isRecorded(state, candidate, fileHash): boolean`: true when recorded with the same `fileHash`
- Produces, `check.mjs`: `runCommand(dir, command, { timeoutMs = 20 * 60_000 } = {}): { ok, code, timedOut, output }`, running `sh -c`, with `output` the last 200 lines of stdout and stderr together
- Produces, `git.mjs` (synchronous; throws `GitError` with the command and stderr unless noted):
  - `git(cwd, ...args): string`
  - `defaultBase(repoDir): { remote: boolean, branch: string, ref: string }`. With an `origin` remote it fetches, and the branch comes from `refs/remotes/origin/HEAD` (or `git remote set-head origin --auto` first when that is missing) and `ref` is `origin/<branch>`. Without a remote it is `main`, else `master`, else the current branch, and `ref` equals the branch.
  - `createWorktree(repoDir, baseRef, date): { path, branch }` under `autocleanHome()/worktrees/<repo>-<date>`, on a new branch `autoclean/<date>`; when the branch or path exists it tries `-2`, `-3` and so on
  - `removeWorktree(repoDir, wtPath, { deleteBranch: string|null })` (`git worktree remove --force`, then `git worktree prune`)
  - `trackedFiles(dir): Set<string>`, `blobHash(dir, file): string|null` (hash of the file in HEAD)
  - `head(dir): string`, `stageAll(dir)`, `resetHard(dir, ref)`, `stagedFiles(dir): string[]`
  - `unstagedPaths(dir): string[]` (working tree against the index, untracked included) and `restoreFromIndex(dir, paths)` (tracked paths back to the index version, untracked ones deleted)
  - `commit(dir, subject, body): { ok: boolean, sha?: string, output: string }`, letting hooks run; a refused commit returns `ok: false` and never throws
  - `rebuild(dir, baseRef, shas): boolean`: `reset --hard baseRef`, then cherry-pick each sha in order; on a conflict it aborts and returns false
  - `showCommit(dir, sha): string`
- Produces, `test/helpers/repo.mjs`: `tempRepo(files: Record<path, content>, { remote = false } = {}): string`, which commits the files on `main` with a local identity and, with `remote`, adds a bare `origin` with `main` pushed and `origin/HEAD` set

- [ ] **Step 1: Write the failing tests**

`state.test.mjs` (with `AUTOCLEAN_HOME` set to a temp dir): a recorded candidate with hash `h1` is recorded for `h1` and not for `h2`; state survives `saveState` and `loadState`.

`check.test.mjs`: `runCommand(dir, 'echo hi')` is ok with `output` containing `hi`; `exit 3` gives `ok: false, code: 3`; `sleep 5` with `timeoutMs: 200` gives `ok: false, timedOut: true` (Review Focus 3).

`git.test.mjs`: `defaultBase` on a repo with a remote gives `{ remote: true, branch: 'main', ref: 'origin/main' }`, without one `{ remote: false, branch: 'main', ref: 'main' }`. Two `createWorktree` calls with the same date give branches `autoclean/2026-12-18` and `autoclean/2026-12-18-2` and different paths, and a leftover directory at the first path is skipped too (Review Focus 1). After `stageAll`, an edit to `src/a.py` and a new `tests/test_new.py`, `unstagedPaths` lists both and `restoreFromIndex(dir, ['src/a.py'])` brings back the staged content. `commit` in a repo whose `.git/hooks/pre-commit` exits 1 returns `ok: false` with the hook's output. `rebuild` with the first and third of three commits keeps their changes and not the second's; with a commit that conflicts after dropping its parent it returns false and the worktree is clean.

- [ ] **Step 2: Run `npm test`; expected FAIL**

- [ ] **Step 3: Implement the three modules and the helper**

- [ ] **Step 4: Run `npm test`; expected PASS**

- [ ] **Step 5: Commit** `feat(autoclean): state, check runner and git operations`

### Task 5: Agent calls and prompts

**Files:**
- Create: `.../lib/agent.mjs`, `plugins/autoclean/skills/autoclean/prompts/{cleaner,fixer,only-deletes,behaviour-unchanged,stays-on-list,no-leftovers}.md`, `plugins/autoclean/test/helpers/fake-claude.mjs`
- Test: `plugins/autoclean/test/agent.test.mjs`

**Interfaces:**
- Produces, `agent.mjs`:
  - `ROLES: Record<role, { model, effort, tools, budgetUsd, schema }>`: `cleaner` and `fixer` are sonnet, medium, tools `Read, Edit, Write, Grep, Glob, Bash`, $0.75; `only-deletes`, `stays-on-list` and `no-leftovers` are sonnet, medium, tools `Read, Grep, Glob, Bash`, $0.50; `behaviour-unchanged` is opus, medium, same tools, $1.50
  - Schemas: cleaner `{ action: 'removed'|'skipped', reason: string }`; fixer `{ changed: boolean, summary: string }`; reviewers `{ verdicts: [{ commit: string, pass: boolean, reason: string }] }`
  - `REVIEWERS = ['only-deletes', 'behaviour-unchanged', 'stays-on-list', 'no-leftovers']`; `REVIEW_RESERVE_USD` = the sum of the four reviewers' budgets
  - `renderPrompt(role, vars): string`: reads `prompts/<role>.md` and replaces `{{name}}`; a placeholder without a value throws
  - `callAgent(role, vars, { cwd }): Promise<{ ok, output, costUsd, error? }>`, spawning `claude` from `PATH` with the flags in Global Constraints and never rejecting: a spawn failure, a non-JSON stdout or `is_error` gives `ok: false` with `error`
- Prompts: each starts with the line `autoclean role: <role>`, which the fake matches on. The cleaner gets `{{candidate}}` (JSON) and `{{evidence}}` and is told to remove exactly that item and what only it needed (callers, parameters that only fed it, tests that only test it, imports left unused), to remove an `export` keyword instead of the code when the code is used in its own file, to skip with a reason when the code is used after all (by name in a string, by a framework, from outside the package), to add nothing, leave no comment about the removal, and run no git command. The fixer gets `{{candidate}}` and `{{checkOutput}}`, may edit only test files, and is told that deleting a test is right only when the test covers only the removed code. Each reviewer gets `{{candidates}}` (a JSON list of `{ commit, key, evidence }`) and `{{diffs}}`, answers its single question for every commit, and fails a commit when unsure.
- Produces, `test/helpers/fake-claude.mjs`: `fakeClaude(script: Record<role, Array<{ edits?: Array<{ file, from?, to?, delete?: true }>, run?: string, output?: object, cost?: number, error?: string }>>): string` writes a fake `claude` that takes the next response for the role named on the prompt's first line, applies `edits` in its cwd, runs `run` with `sh -c` if given, and prints a result JSON (`is_error: true` and `subtype: 'error_max_budget_usd'` when `error` is set). It logs argv to `claude.calls`.

- [ ] **Step 1: Write the failing tests**

`renderPrompt('cleaner', { candidate: '{}', evidence: 'x' })` starts with `autoclean role: cleaner` and contains `x`; a missing value throws. `callAgent('cleaner', ..., { cwd })` with a fake answering `{ action: 'skipped', reason: 'used by getattr' }` at cost 0.12 resolves `{ ok: true, output: { action: 'skipped', reason: 'used by getattr' }, costUsd: 0.12 }`, and the logged argv contains `--setting-sources project`, `--strict-mcp-config`, `--max-budget-usd 0.75`, `--model sonnet` and `Bash(git commit:*)`. A fake answering with `error: 'Reached maximum budget'` and cost 0.75 resolves `{ ok: false, costUsd: 0.75 }`. A missing `claude` on `PATH` resolves `ok: false`.

- [ ] **Step 2: Run `npm test`; expected FAIL**

- [ ] **Step 3: Implement `agent.mjs`, the six prompts and the fake**

- [ ] **Step 4: Run `npm test`; expected PASS**

- [ ] **Step 5: Commit** `feat(autoclean): agent calls and prompts`

### Task 6: The removal loop

**Files:**
- Create: `.../lib/clean.mjs`
- Test: `plugins/autoclean/test/clean.test.mjs`

**Interfaces:**
- Consumes: `callAgent` (Task 5), `runCommand`, git functions (Task 4), `isTestPath` (Task 2)
- Produces: `removeCandidates({ dir, config, candidates, findCandidates: (dir) => Promise<Candidate[]>, budget: { spent: number, limit: number }, log: (line) => void }): Promise<{ commits: Array<{ sha, candidate }>, recorded: Array<{ candidate, outcome, reason }>, stoppedForBudget: boolean }>`. It adds every call's cost to `budget.spent`, and calls `findCandidates(dir)` once before the first candidate to get the starting finder result.

For each candidate, in order:
1. If `budget.spent >= budget.limit - REVIEW_RESERVE_USD`, set `stoppedForBudget` and stop.
2. Note `head(dir)` and call the cleaner. A failed call is `failed-agent`; `skipped` is `skipped` with the cleaner's reason; HEAD moving or no change in the tree is `failed-agent` (Review Focus 2).
3. `stageAll`, then run `config.check`. While it fails and fewer than 3 fixer tries are used: call the fixer with the last 200 lines of output, then `restoreFromIndex` every `unstagedPaths` entry outside `config.testPaths` (each restored path is logged and makes that try count as failed), `stageAll`, and run the check again. Still failing is `failed-check`.
4. Static check, before committing (the spec's step 6, moved here so a failure points at one candidate): run `findCandidates(dir)`. The candidate's key still present, or a key that was not in the previous finder result and sits in a file from `stagedFiles(dir)`, is `failed-static`.
5. `commit(dir, 'Remove <name>', '<evidence>\n\nautoclean-key: <key>')`. A refused commit is `failed-hook`.

Any failed outcome resets the tree with `resetHard(dir, <noted head>)` and is pushed to `recorded`. A success is pushed to `commits` and its finder result becomes the "previous" for the next candidate.

- [ ] **Step 1: Write the failing tests**

All against a `tempRepo` with a fake `claude`, `check` set to a small shell script and `findCandidates` a stub. A clean removal gives one commit with subject `Remove foo`, a body holding the key, and `budget.spent` equal to the fake's cost. The cleaner answering `skipped` records `skipped` with its reason and makes no commit. A cleaner whose `run` is `git commit -qam x` records `failed-agent`, and HEAD is back at the noted sha. A check failing until a fixer edit to `tests/test_a.py` gives one commit that includes that test change. A fixer that edits `src/a.py` gets that edit reverted, and after three such tries the candidate is `failed-check`. The key still present in `findCandidates` gives `failed-static`. A new key in a staged file gives `failed-static`. A pre-commit hook exiting 1 gives `failed-hook`. With `budget: { spent: 5.1, limit: 8 }` and `REVIEW_RESERVE_USD` at 3.0 it returns `stoppedForBudget: true` without calling the cleaner.

- [ ] **Step 2: Run `npm test`; expected FAIL**

- [ ] **Step 3: Implement `clean.mjs`**

- [ ] **Step 4: Run `npm test`; expected PASS**

- [ ] **Step 5: Commit** `feat(autoclean): removal loop with check, fixer limit and static check`

### Task 7: Review and rebuild

**Files:**
- Create: `.../lib/review.mjs`
- Test: `plugins/autoclean/test/review.test.mjs`

**Interfaces:**
- Consumes: `callAgent`, `REVIEWERS` (Task 5), `rebuild`, `showCommit`, `runCommand` (Task 4)
- Produces:
  - `reviewCommits({ dir, commits, budget }): Promise<{ ok, failed: Array<{ sha, reviewer, reason }> }>`: the four reviewers run in parallel with `Promise.all`. A commit with no verdict from some reviewer fails with reason `no verdict`. Any reviewer call with `ok: false` makes `ok: false`.
  - `keepPassing({ dir, baseRef, commits, failed, config }): { status: 'ready'|'abandoned', kept: Array<{ sha, candidate }>, reason? }`. When nothing failed it changes nothing. Otherwise it runs `rebuild` with the passing shas in order: a conflict abandons with reason `cherry-pick conflict`, and a failing check afterwards abandons with reason `check failed after dropping commits`. The `kept` shas are the new ones after the rebuild, matched by the `autoclean-key:` line.

- [ ] **Step 1: Write the failing tests**

Three commits, with the fake failing commit 2 on `stays-on-list`: `failed` has one entry naming commit 2 and that reviewer, and `keepPassing` keeps the other two with the second's content gone. A reviewer omitting commit 3 fails it with `no verdict`. One reviewer erroring gives `ok: false`. A check failing after the rebuild abandons. No failures leaves HEAD unchanged. The four reviewer calls are all logged, with `--model opus` only for `behaviour-unchanged`.

- [ ] **Step 2: Run `npm test`; expected FAIL**

- [ ] **Step 3: Implement `review.mjs`**

- [ ] **Step 4: Run `npm test`; expected PASS**

- [ ] **Step 5: Commit** `feat(autoclean): four reviewers and branch rebuild`

### Task 8: Pull request text, GitHub calls and the report

**Files:**
- Create: `.../lib/pr.mjs`, `.../lib/report.mjs`
- Test: `plugins/autoclean/test/pr.test.mjs`, `plugins/autoclean/test/report.test.mjs`

**Interfaces:**
- Produces, `pr.mjs`:
  - `prTitle(candidates): string`. Group by kind, using the plural with a count above one and the vulture or knip kind word: `Remove 3 unused functions and 1 unused import`, `Remove 2 unused exports, 1 unused type and 1 unused file`.
  - `prBody({ kept, recorded, spentUsd }): string`. In order: one line on what autoclean is; a list of removals (`` `name` in `file` ``, the finder's evidence, the short sha); the skipped and failed candidates with their reasons, and how to make one permanent (`.claude/autoclean.json` `ignore`); how to undo one removal (`git revert <sha>`); the estimated cost, noting it is a list-price estimate on a subscription; and last, `<!-- autoclean-candidates: <JSON array of keys> -->`.
  - `parseCandidateKeys(body): string[]`
  - `openAutocleanPr(repoDir): { number, url } | null` and `closedUnmergedAutocleanPrs(repoDir): Array<{ number, body }>`, through `gh pr list --state <open|closed> --json number,url,headRefName,body,mergedAt --limit 100`, filtered on `headRefName` starting with `autoclean/` (and `mergedAt` null for closed)
  - `deliver({ repoDir, wtPath, remote, baseBranch, branch, title, body }): { kind: 'pr', url } | { kind: 'branch', branch }`. With a remote it runs `git push -u origin <branch>` and `gh pr create --base <baseBranch> --head <branch> --title <title> --body-file <tmp>`. Without one it returns the branch.
- Produces, `report.mjs`:
  - `RepoResult = { repo, status: 'pr'|'branch'|'nothing'|'skipped-open-pr'|'base-failing'|'abandoned'|'error', url?, branch?, kept: [], recorded: [], spentUsd, reason? }`
  - `logLine(date, repo, line)` appends to `autocleanHome()/runs/<date>/<repo>.log`
  - `writeSummary(date, results): string` writes `runs/<date>/summary.md` (one section per repo: status, link or branch, removals kept, candidates recorded with reasons, cost; then the total cost, marked as a list-price estimate since Claude Code runs on a subscription) and returns its path

- [ ] **Step 1: Write the failing tests**

The two title examples above, exactly. `prBody` contains each kept name, each recorded reason, `git revert` and a hidden comment that `parseCandidateKeys` turns back into the same keys. With fake `gh` routes, `openAutocleanPr` returns `null` when only a `feature/x` PR is open and the PR when `autoclean/2026-12-11` is; `closedUnmergedAutocleanPrs` leaves out a merged one. `deliver` with a remote calls `gh pr create` with `--base main`, and the branch exists on the bare remote. Without a remote it makes no `gh` call. `writeSummary` with one `pr` and one `error` result lists both, with the error's reason, and the total.

- [ ] **Step 2: Run `npm test`; expected FAIL**

- [ ] **Step 3: Implement both modules**

- [ ] **Step 4: Run `npm test`; expected PASS**

- [ ] **Step 5: Commit** `feat(autoclean): pull request text, gh calls and the run report`

### Task 9: One run, the sweep, the CLI and the skill

**Files:**
- Create: `.../lib/run.mjs`, `.../lib/sweep.mjs`, `plugins/autoclean/skills/autoclean/scripts/autoclean.mjs`, `plugins/autoclean/skills/autoclean/SKILL.md`, `plugins/autoclean/README.md`
- Test: `plugins/autoclean/test/run.test.mjs`, `plugins/autoclean/test/cli.test.mjs`

**Interfaces:**
- Consumes: everything above
- Produces:
  - `REPO_BUDGET_USD = 8`, `SWEEP_BUDGET_USD = 40`
  - `runRepo(repoDir, { date, budgetUsd = REPO_BUDGET_USD }): Promise<RepoResult>`. The order follows the spec's "One run on one repo". (1) Read closed, unmerged autoclean PRs not yet in `seenPrs` and record their keys as `rejected`. (2) Return `skipped-open-pr` when one is open. (3) Run the finders in the repo itself and select; return `nothing` when none are left, with no worktree and no model call (Review Focus 5). (4) Create the worktree from `defaultBase`, run `setup`, run the check, and return `base-failing` if it fails. (5) `removeCandidates`, then `reviewCommits` and `keepPassing`. (6) `deliver` when something is kept. (7) Record every outcome in state with `blobHash` from the base. (8) Remove the worktree, deleting the branch when nothing was kept. A `FinderError`, a `GitError` or a crash returns `error` with the message and still removes the worktree (Review Focus 4).
  - `sweep(projectsDir, { date, repoBudgetUsd, sweepBudgetUsd }): Promise<RepoResult[]>`: the direct children with `.git` and `.claude/autoclean.json`, in name order, one at a time. It stops starting repos once the total spent reaches `sweepBudgetUsd`.
  - CLI: `autoclean.mjs run [repo] [--budget <usd>]`, `sweep <folder> [--repo-budget <usd>] [--sweep-budget <usd>]` and `find [repo]`. `find` prints the selected candidates, one per line as `key  evidence`, and calls no model. `run` and `sweep` print the summary path and the summary. Exit code 0, or 1 when any repo ended in `error`.
- SKILL.md: frontmatter `name: autoclean` and a description saying when to use it (the user runs `/autoclean`, or asks to remove dead code from the current repo with a pull request). The body says to run `node <this skill's base directory>/scripts/autoclean.mjs run "$(git rev-parse --show-toplevel)"` in the background, since a run can take longer than ten minutes, and then relay the summary. `find` runs first when the user only wants to see the candidates.

- [ ] **Step 1: Write the failing tests**

`run.test.mjs`, with `tempRepo({ remote: true })`, fake `uvx`, `claude` and `gh`, and `AUTOCLEAN_HOME` in a temp dir. The happy path removes two candidates, all reviewers pass and the result is `{ status: 'pr', kept: [2 entries] }`; `gh pr create` was called; no worktree is left under `AUTOCLEAN_HOME/worktrees`; and state records nothing. An open autoclean PR gives `skipped-open-pr` and no `uvx` call. An empty finder result gives `nothing` and no `claude` call. A failing base check gives `base-failing`. Fake `uvx` exiting 2 gives `error` with `vulture` in the reason. A closed, unmerged PR whose keys include the only candidate records it `rejected`, and the next run gives `nothing`. Without a remote, the result is `branch` and the branch exists in the repo. `sweep` over a folder with an opted-in repo, a plain repo and a non-repo runs only the opted-in one, and with `sweepBudgetUsd: 0` it runs none.

`cli.test.mjs`: `find` on a temp repo with fake `uvx` prints the candidate keys; an unknown subcommand exits 2 with the usage text.

- [ ] **Step 2: Run `npm test`; expected FAIL**

- [ ] **Step 3: Implement `run.mjs`, `sweep.mjs`, the CLI, SKILL.md and the plugin README** (the README covers what it does, the config fields and their defaults, where state and reports live, the cost caps, and how the weekly sweep is meant to be scheduled)

- [ ] **Step 4: Run `npm run check`; expected PASS, including `claude plugin validate . --strict`**

- [ ] **Step 5: Commit** `feat(autoclean): run, sweep, CLI and the /autoclean skill`

### Task 10: Acceptance on a planted fixture, with real models

**Files:**
- Create: `plugins/autoclean/test/fixtures/py-app/` (`pyproject.toml` with pytest as a dev dependency and `uv.lock`; `src/py_app/{__init__,core,plugins}.py`; `tests/test_core.py`; `scripts/check.sh` running `uv run pytest -q`)
- Create: `plugins/autoclean/test/acceptance.md`, the procedure and the result

The fixture plants three dead functions in `core.py`, `legacy_total`, `_old_format` and `unused_helper`. Only `tests/test_core.py::test_legacy_total` calls `legacy_total`. It also plants `plugins.handle_export`, which nothing names directly; `core.dispatch` calls it through `getattr(plugins, f"handle_{kind}")`. The rest of `core.py` is used and tested.

- [ ] **Step 1: Build the fixture and confirm `scripts/check.sh` passes in it**
- [ ] **Step 2: Copy it to a temp folder, `git init` and commit, then run `node plugins/autoclean/skills/autoclean/scripts/autoclean.mjs find <tmp>`**

Expected: the three dead functions and `handle_export` are listed.

- [ ] **Step 3: Run `autoclean.mjs run <tmp>` (no remote, so a branch)**

Expected: status `branch`. The branch removes the three functions and `test_legacy_total`, and still has `handle_export`. The summary shows `handle_export` as `skipped` with a reason about `getattr`.

- [ ] **Step 4: Write the result into `test/acceptance.md`: date, the commands, the outcome per candidate, run time and cost. If it fails, fix the prompt or the code, add a unit test for the cause where one fits, and run again.**
- [ ] **Step 5: Commit** `test(autoclean): fixture acceptance with real models`

### Task 11: The trial on boe-agent and warhammer

No code. This runs the real thing on two of the owner's repos and opens a pull request on each if anything survives. The owner approved the trial on 2026-12-18.

- [ ] **Step 1: `autoclean.mjs find` on each repo; compare with the dry run in the spec (6 candidates on boe-agent)**
- [ ] **Step 2: `autoclean.mjs run` on boe-agent, then on warhammer, each in the background**
- [ ] **Step 3: Read each pull request diff against its candidates, and confirm both pushed only `autoclean/*` branches**
- [ ] **Step 4: Write `plugins/autoclean/docs/trial-2026-12.md`: per repo the run time, cost, candidates found, skipped, removed and dropped with reasons, the pull request link, and anything that looks wrong in the diff**
- [ ] **Step 5: Commit** `docs(autoclean): trial results on boe-agent and warhammer`
