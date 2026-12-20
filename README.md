# andres-skills

Personal [Claude Code skills](https://code.claude.com/docs/en/skills).

| Skill | What it does |
|---|---|
| [`cleanup`](skills/cleanup/SKILL.md) | End-of-session cleanup: scans the current repository and the session scratchpad for what the session left behind (worktrees under `.claude/worktrees`, `pipeline/*` branches and their remote copies, untracked files, scratch files), shows a plan, removes the merged and temporary items, and asks per item before anything that still holds work goes. |
| [`create-verification-skill`](skills/create-verification-skill/SKILL.md) | Writes a project-local `.claude/skills/verify-<app>/` skill that launches the app (also from a fresh worktree), checks the instance is healthy, drives features the way a user does, keeps evidence in a gitignored `.verify/` folder and cleans up, plus a feature map of what the app does. It proves the generated skill by running it once before handing it over. Runs only from `/create-verification-skill`. Adapted from [pstack](https://github.com/cursor/plugins/tree/main/pstack) (MIT). |
| [`maintain-verification-skill`](skills/maintain-verification-skill/SKILL.md) | Audits a verify skill and its feature map against the app as it is now: one read-only reader per feature in parallel, a live pass that drives every feature, and at most one pull request of proven corrections. Product bugs it finds are reported to you and kept out of its pull request. First run (2026-11-30, on the todo fixture with five planted changes): it caught a renamed route, a renamed CLI flag and a new command, removed a Gotchas entry for a bug the app had fixed, and reported a new regression without touching app code ([evals](skills/maintain-verification-skill/evals/README.md)). Runs only from `/maintain-verification-skill`. Adapted from pstack (MIT). |
| [`confession-box`](skills/confession-box/SKILL.md) | Honest report of the shortcuts Claude took in a coding session: reads the session log and git diff, walks tests, type and lint suppressions, logic shortcuts, verification and scope drift, lists each confession with its evidence, and suggests `/retro` when a lint rule, hook or CI job could have caught one. |
| [`software-factory`](skills/software-factory/SKILL.md) | Working rules for agent-built code that has to stay maintainable, taken from Dex Horthy's talk [12 Rules for a Software Factory That Doesn't Ship Slop](https://www.youtube.com/watch?v=-NFMsM2y0Vk): decide whether the work has to last, plan in proportion to how hard a decision is to change, show design choices visually, own the codebase and delete as you go, prove a change by running it, turn a repeated mistake into a fixed check, and say which parts of a change a person should read. Its audit runs a script that lists what a repository has in place (check command, commit hooks, CI, linters and their complexity rules, verify skills, decision folders) and reports the gaps in the order they let slop through. |
| [`five-dysfunctions`](skills/five-dysfunctions/SKILL.md) | Lencioni's *The Five Dysfunctions of a Team* applied to Claude Code sessions and agent teams: live working norms, session audits (with a transcript condenser and signal scan), and multi-agent team design. Bilingual (EN/ES). |

## Plugins

| Plugin | What it does |
|---|---|
| [`issue-pipeline`](plugins/issue-pipeline/README.md) (SDLC-Forward) | Issue-to-PR pipeline for Claude Code: `/issue-pipeline:ship` takes a GitHub issue or a free-text idea through research, grade, spec, plan, build, verify, self-review and pull request, with a run guard hook that blocks pushes to the base branch and PR merges. Design in [`docs/superpowers/specs/`](plugins/issue-pipeline/docs/superpowers/specs/2026-09-24-issue-pipeline-design.md), status in [`docs/phase1-build-report.md`](plugins/issue-pipeline/docs/phase1-build-report.md). |

Install from the marketplace: `claude plugin marketplace add https://github.com/AndresRubio/andres-skills.git` then `claude plugin install issue-pipeline@andres-skills`. For development, `claude --plugin-dir plugins/<name>` still works.

## Mods

Mods are plugins whose TypeScript hooks module runs inside the Claude Code session: it can refuse or rewrite tool calls, add a slash command, and draw a pane, a band above the prompt, a status line entry or a toast. The exceptions are `humanizer` and `guards`, which use Python command hooks. Most of these are tied to one of my repos and do nothing anywhere else. They need a Claude Code version with mod support (tested on 2.1.317).

| Mod | Where it acts | What it does |
|---|---|---|
| [`check-gate`](plugins/check-gate/) | any repo with `scripts/check.sh` or a `check` script in `package.json` | Reruns the check in the background after a turn that changed code, shows the result above the prompt, and refuses `git commit` while the check fails in the repo the commit lands in. A commit on a tree with no result starts the check in the background and waits four seconds for it. A check that ends in that time settles the commit in the same call, as long as no file changed meanwhile. A check script that remembers the trees it has passed ends that fast on one of them. A longer check gets the commit refused, and the session gets a message when the check ends, so the commit is run again then instead of waiting inside the tool call. It follows `git -C`, `cd`, `pushd`, `if cd`, subshells, `$(...)`, `bash -c` and variables the command sets. It also refuses a commit when `git rev-parse` can't find that repo, or when the command's text doesn't settle which repo it is: `GIT_DIR`, `--git-dir`, `--work-tree`, `CDPATH`, `eval`, `env -C`, `command cd`, `chdir`, `time -p cd`, `cd -`, `popd`, `pushd` with no folder, a `cd` to a variable the command doesn't set, a `cd` with `HOME` unset or set in front of it, a `cd` that may not run, a `cd` in a block that has closed, in a pipeline or in the background, a commit inside a function, an operator split by a line continuation, or commits in two folders. `/check-gate` runs it now, `/check-gate log` shows the last output. |
| [`citation-guard`](plugins/citation-guard/) | warhammer | When an edit changes a points or stat value in the army data, tells the model to add a CITATIONS.md entry, and shows a toast at the end of the turn if it didn't. `/citation-guard` lists the changes still missing a citation. |
| [`boe-guard`](plugins/boe-guard/) | boe-agent | Refuses reads of PROGRESS.md and the plans folder without a line limit, and asks the person before a command that loads a month from BDNS or BOE. |
| [`forja-cost-guard`](plugins/forja-cost-guard/) | forja | Asks the person before `forja run --yes`, showing the GPU, the hourly price and the maximum cost. Shows the running cost above the prompt during a run, and reminds to run `forja cleanup` after exit code 3 or an interrupted run. |
| [`digest-guard`](plugins/digest-guard/) | ai-digest | Refuses writes under `site/` that carry a Gmail address or a mailbox link, refuses any MCP tool, from any connected server, whose action is a Gmail write such as `send_message`, `create_draft` or `label_message`, and runs `digest-routine/check-structure.py` before `git push`. |
| [`mcp-inspector`](plugins/mcp-inspector/) | mcp-lab | A pane listing each MCP tool call with its duration, JSON-RPC error code and the start of its result, with a toast when an email or phone number got past redaction. Keeps a prompt-to-tool log; `/mcp-inspector export <path>` writes it as JSONL. |
| [`jev-status`](plugins/jev-status/) | every session | Shows `local-jev: up` or `down` in the status line, checked every minute, with a toast when the server goes down. `/jev-start` starts the server, or prints the `launchctl` command to start it when a login agent manages it. |
| [`pipeline-pane`](plugins/pipeline-pane/) | any repo running issue-pipeline | A pane showing the current `/issue-pipeline:ship` run: the stage running and its time, finished stages, subagents and the last events, with a toast when the run ends. |
| [`session-cost`](plugins/session-cost/) | every session | Shows above the prompt the tokens the session has used, how many of them went through the prompt cache, the estimated cost from `/cost` and the tokens of the latest model response, as in `Sesión: 39,8 k tokens (38,0 k de caché) · ~1,50 $ · última llamada +15,3 k`. It adds each response as it arrives, subagents included, and starts over on `/clear`. A row another mod draws in the band beneath it, such as check-gate's, stays on top with the count under it. The cost is the app's list-price estimate for the whole session, so it also covers requests the token count doesn't see, such as compaction or anything before the mod loaded. |
| [`humanizer`](plugins/humanizer/) | every session | Python command hooks, so it needs `python3`. Adds a reminder of the writing rules to each prompt and tells the model to rewrite tells it just wrote to a `.md`, `.markdown`, `.mdx`, `.txt` or `.rst` file. Refuses `git commit` and `gh pr create` or `edit` when the message, title or body has a strong tell. Refuses `git commit` when a line it would add to a prose file has any tell, counting the index, `-a`, paths named on the commit and an earlier `git add` in the same command, in the repo a `cd` or `git -C` leads to. It lets the commit through when git can't answer or the folder is a shell variable. Prefix the command with `HUMANIZER_OK=1` for a deliberate quotation. Shows the person any tells in the closing message of a turn. Checks English and Spanish, and skips files under `node_modules`, `.superpowers`, session scratchpads, `~/.claude/skills` and `~/.claude/hooks`, plus `~/.claude/CLAUDE.md` and this mod's own skill. Includes the `humanizer` rewriting skill, based on [blader/humanizer](https://github.com/blader/humanizer) (MIT). |
| [`guards`](plugins/guards/) | every session | Python command hooks, so it needs `python3`. One process checks each Bash command. It asks the person before a git command that throws away uncommitted work: `git checkout -- <path>`, `git checkout .`, `git checkout -f`, `git restore` unless only `--staged`, `git reset --hard`, `git clean -f` and `git switch -f` or `--discard-changes`. It refuses a test, lint, type-check or check run piped into a filter such as `tail`, `grep` or `tee`, unless the command reads `$pipestatus` or sets `pipefail`. It refuses a path under `/tmp`, `/private/tmp` or `/var/tmp` outside Claude Code's own `/tmp/claude-<uid>/` folder, in the command's words, in quoted code and in heredocs, and in the file a Write, Edit, MultiEdit or NotebookEdit writes. Prefix the command with `TMP_OK=1` when the path is wanted. It refuses a `git commit` whose message is the same as HEAD's, the sign of a message file that a refused command never rewrote. The message comes from `-m`, from `-F <file>`, or from a heredoc or here-string fed to `-F -`, and HEAD from the folder that `cd` or `git -C` names. It lets the commit through with `--amend`, `--fixup`, `--squash`, `-c`, `-C`, `-e`, `--dry-run` or `--allow-empty-message`, after an earlier part of the command that may move HEAD, and when it can't read the message or HEAD: a variable, a `$(...)`, no repository or no commit yet. It also lets the commit through when an earlier part of the command writes the `-F` file: a `>` or `>>` redirect to it, `tee` with it, or `cp`, `mv` or `install` onto it. Reading the file first, as `head -1 m.txt` does, still gets checked. Prefix it with `REPEAT_MESSAGE_OK=1` when the repeat is meant. It refuses `gh pr merge` when GitHub says the pull request's base is not the repository's default branch, when it can't read either, or when the text doesn't say which folder or repository the merge runs in. Prefix it with `MERGE_BASE_OK=1` to merge a stacked pull request into its parent. When several checks object, a refusal wins over a question and every reason is shown. |
| [`router`](plugins/router/) | every session | Ships four agents with a fixed model and effort: `router:scout` (haiku), `router:implementer` (sonnet), `router:reviewer` (opus) and `router:lead` (fable), each at medium effort. Refuses an `Agent` call when neither the call nor its agent type sets a model, or when neither sets an effort, and lists the four agents in the refusal. A call with `subagent_type: "fork"` is not checked. It reads agent types from `.claude/agents` between the session folder and the repository root, from `~/.claude/agents`, from installed plugins' `agents/` folders and from a list of the built-in types. A type it can't find there is refused until the call names both. [More below](#router). |

Install one with `claude plugin install <mod>@andres-skills` once the marketplace is added. `scripts/check-mods.sh` validates and tests every mod, and CI runs it on each pull request and push to main that touches `plugins/`. `scripts/check.sh` runs it for the mods changed on the current branch, plus the issue-pipeline check when that folder changed, which is what check-gate and the pre-commit hook run. [`docs/mods.md`](docs/mods.md) has the rules for changing or adding a mod and how to type-check one.

### router

A session that splits a task hands each piece to a subagent, and a subagent whose call names no model runs on the session's model. `router` makes each call say which model and effort its subagent gets, on the call itself or through the agent it names.

Each of the four agents is for one kind of piece. The session picks one by its description, and the agent's frontmatter fixes the model and the effort:

| Agent | Model | Effort | Tools | Pick it for |
|---|---|---|---|---|
| `router:scout` | haiku | medium | Read, Grep, Glob, Bash | Finding files, reading logs or test output, listing, extracting, running a known command and reporting. Only work whose mistakes are cheap to spot. |
| `router:implementer` | sonnet | medium | Read, Edit, Write, Grep, Glob, Bash, WebFetch | Well-scoped work: a bug fix whose cause is known, code or tests against a clear spec, a summary, single-source research. |
| `router:reviewer` | opus | medium | Read, Grep, Glob, Bash, WebFetch, WebSearch | Judgment without edits: an unclear cause, multi-source synthesis, security review, adversarial verification, the final review before a merge. |
| `router:lead` | fable | medium | Read, Edit, Write, Grep, Glob, Bash, WebFetch, WebSearch, Agent | The hardest work: major refactors and migrations, architecture, deep research, long unattended runs, and work it has to split across the other three. |

`model` and `effort` on the call win over the agent's own. A harder task keeps its agent and raises one of them: `effort: "high"` on `router:implementer` for a bug fix, `model: "opus"` for a change across several modules.

The check runs on every `Agent` call, from the main session or from a subagent. A call passes when it sets both `model` and `effort`, or when its agent type's definition fixes whichever one the call leaves out. `model: inherit` counts as no model, on the call or in a definition, and an effort has to be one of `low`, `medium`, `high`, `xhigh` and `max`. A project or user file that Claude Code skips, such as one with no `name` or no `description`, fixes nothing. When a plugin is installed in more than one folder, the check doesn't work out which one the session loaded, so the plugin's agent fixes only what it fixes in every folder that has it. Any other call is refused with a message that says what is missing and lists the four agents, so the caller repeats it with an agent or with both values. The check is a fixed rule and calls no model. It reads agent files and Claude Code's `installed_plugins.json`, and asks git where the session folder is in its repository.

It can't see agent types passed with `--agents`, set by managed settings, shipped by a plugin loaded with `--plugin-dir`, or kept in a folder added with `--add-dir`. It also doesn't read an agent file that is a symbolic link. A call to one of those has to name both values.

The check can be wrong in two cases. Claude Code skips a project or user file whose frontmatter is not valid YAML, but the check reads the frontmatter line by line and still counts the file when its `name`, `description`, `model` and `effort` lines are readable. And the built-in `web-fetch` type counts as fixing its model, Haiku, while Claude Code's documentation says it runs on the session's model when it can't use Haiku.

If the session folder, the environment, `installed_plugins.json` or an agent file can't be read, the call is refused with the reason, and a call that names both values still passes. The same goes for git when it can't run or exits with an error. Its "not a git repository" message is the one exception, and the check then looks in the session folder alone.

Agents a workflow script starts don't go through the `Agent` tool, so the check never sees them. That comes from the mod API's documentation and was not checked with a run.

To turn it off, run `claude plugin disable router@andres-skills`. That removes the check and the four agents together. To get one call past it, put `model` and `effort` on the call.

## Widgets

Home Screen widgets for the Claude app, kept with the scheduled task that refreshes them.

| Widget | What it shows |
|---|---|
| [`ai-digest`](widgets/ai-digest/README.md) | Android widget: what the last [ai-digest](https://github.com/AndresRubio/ai-digest) run took in (stories, updates, topics, the last 12 runs) and the AI newsletters from the last six days in Gmail, with a reading view on tap. |

Each widget's `widget.test.mjs` runs its `widget.js` against its sample data in [`widgets/runtime.mjs`](widgets/runtime.mjs), a stand-in for the app's widget runtime: `node --test 'widgets/**/*.test.mjs'`. `scripts/check.sh` and CI run them when `widgets/` changes.

## Install

```bash
git clone https://github.com/AndresRubio/andres-skills.git
mkdir -p ~/.claude/skills
ln -s "$PWD/andres-skills/skills/five-dysfunctions" ~/.claude/skills/five-dysfunctions
ln -s "$PWD/andres-skills/skills/cleanup" ~/.claude/skills/cleanup
ln -s "$PWD/andres-skills/skills/confession-box" ~/.claude/skills/confession-box
ln -s "$PWD/andres-skills/skills/create-verification-skill" ~/.claude/skills/create-verification-skill
ln -s "$PWD/andres-skills/skills/maintain-verification-skill" ~/.claude/skills/maintain-verification-skill
ln -s "$PWD/andres-skills/skills/software-factory" ~/.claude/skills/software-factory
```

Claude Code picks up skills in `~/.claude/skills/` automatically.

## Evals

Each skill keeps its eval prompts and fixtures in `evals/`. See [`skills/five-dysfunctions/evals/README.md`](skills/five-dysfunctions/evals/README.md).
