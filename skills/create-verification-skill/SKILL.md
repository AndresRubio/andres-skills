---
name: create-verification-skill
description: "Writes and proves a project-local verify skill (.claude/skills/verify-<app>/) that launches the app, drives it the way a user does and keeps evidence, plus a feature map of what the app does."
disable-model-invocation: true
---

# Create a verification skill

An agent can only check what it can run. Most repos have tests and a type check but no scripted way to launch the app, use a feature as a person would, and keep proof of what happened. This skill writes that as a project-local skill at `.claude/skills/verify-<app>/`, with a feature map beside it.

Write the generated skill for the next agent, which will read it cold, in the middle of a task, without having seen the app. Every command in it must be one you ran. The exception is a journey that spends money or needs a secret you don't have: write in its command (or, when the app has no switch for it, describe how a user triggers it), mark it "not run", and say why.

The sections below list what to cover. Leave out what the app doesn't have (no env file, no sign-in, no dependencies), and say so in one line so the reader knows it was checked.

## 1. Learn the repo

Answer these from the code, the README and the package scripts. Ask the user only what you can't observe.

- What does a user touch: a web UI, a CLI or TUI, an HTTP API, a desktop app, a mobile app, a library? Pick the main surface and list the others.
- How does it run locally? Find the repo's own dev command, its ports, the environment variables it needs (names only), seed data and sign-in.
- How can an agent drive it from a script? Use what the repo already has first: Playwright or Cypress specs, expect scripts, a debug port, endpoints curl can reach. Otherwise pick one: Playwright for web and Electron, tmux or `script` for a CLI or TUI, plain HTTP for a service, the iOS Simulator tool for an iOS app.
- What proof can be captured? Screenshots, accessibility snapshots, terminal transcripts, response bodies, logs, exit codes, rows in the database.
- Can two instances run side by side, with their own ports, data folders and profiles? Sessions here often run in git worktrees, and subagents get worktrees of their own. If isolation isn't possible, the generated skill says so and refuses to drive an instance it didn't start.
- Does any path call a paid API (a model provider, a scraping service, SMS, payments)? Find the fake, offline or test mode if there is one.

If the checkout doesn't build or start as it is, fix that first or report exactly what fails. A skill written against a broken base teaches wrong steps. When an asset the feature doesn't need blocks startup (a sample config, an empty static folder), the generated skill may create it, marked as verification scaffolding, and remove it in cleanup.

## 2. Write the skill

Write `.claude/skills/verify-<app>/SKILL.md`. Its frontmatter has `name: verify-<app>` and a `description` that names the app, the surface, and when to use it ("after changing anything a user can see in <app>, before saying it works"). Without frontmatter the skill never loads. Give it the sections below, and leave no placeholder in any of them: each holds what step 1 found.

### Launch

The exact command that starts the app for verification, and the signal that it is ready, such as a log line, a prompt or a 200 from a page that needs the database. A process that answers is not ready yet if migrations or seed scripts are still running. Launch works from an empty data folder and from a fresh worktree. It installs dependencies, and when the app reads an env file it links or copies the one the main checkout uses, without printing or copying secret values into the skill. Learn variable names from the code, the README and example files. If a permission rule refuses reading an env file, take the names from those other sources and don't work around the rule. For a short-lived CLI, launch means building it once, and each drive then runs in its own tmux session or pseudo-terminal.

### Doctor

One read-only command that answers "is this instance worth driving?" It checks that the process is up, that it is the build you just made, that the port belongs to this run, that required env variables are set (by name), that dependencies are installed and, if the app has sign-in, that it works. To confirm a PID is still the app, match the app's entry file in the process command line, because the interpreter's path differs by platform (macOS shows the full path to `Python`, Linux shows `python3`). An agent runs it first, and again whenever something looks wrong.

### Drive

The harness recipe with real selectors and commands from this repo. Prefer stable handles such as accessible roles and names, `data-testid` attributes, prompt strings and route paths. Avoid coordinates and tab order.

If no browser harness is available for a web app, plain HTTP against the server's pages and JSON is acceptable. The skill must then say that its web proof is HTTP only, with no screenshots, and that it can't verify layout or anything a script can't see in the HTML.

### Evidence

What to capture and where. Evidence goes under `.verify/<run-id>/` in the repo root, and `.verify/` goes in `.gitignore`. Don't use `/tmp`, because the evidence has to outlive the session and the `guards` mod refuses `/tmp` paths outside the session scratchpad. The proof rules:

- Go through the path a user takes, never internal setters or test-only endpoints.
- Capture both the action and the state it produced.
- Check side effects as well as what's visible: files written, rows inserted, messages sent.
- Use mocks only where a production boundary already isolates the external system.
- Trust a dry run or test mode only after you've observed what it skips (files, network, git refs). Some dry runs still call the network.
- Never put secret values, tokens or personal data in evidence.

### Cost

Which journeys spend money, the price per call and how many calls each journey makes, and the fake or offline mode to use by default. A journey that spends money runs only when the task needs the real call.

### Cleanup

How to stop what the run started. Stop processes by the PID or session you recorded, never by name. Record the PID of the app itself, not of a wrapper shell or subshell that started it, or cleanup will stop the wrapper and leave the app running. Cleanup removes instances and scratch state and keeps the evidence.

### Helpers

Any script the skill ships lives in its folder, is executable, and its exact call appears in the skill body. A helper the reader has to reverse-engineer is no help.

## 3. Seed the feature map

Create `.claude/skills/verify-<app>/features/README.md` and one file per user-facing feature. Start with the 3 to 5 most important ones, found from routes, commands, menus and docs. Follow [references/feature-map.md](references/feature-map.md): an index with the shared preconditions and proof rules, then one file per feature with four sections, `Sub-features`, `How to get to it (user POV)`, `Driving it with <harness>` and `Gotchas`.

If the seed data lacks something a journey needs, the journey reports a failure and the reason goes in that feature's `Gotchas`. Never weaken a journey to make it pass. A proof that drives one convenient entry point is incomplete when the map lists others.

## 4. Prove the skill before handing it over

Follow the generated skill yourself, end to end, once: launch, doctor, drive one mapped feature, capture evidence, clean up. One feature is enough; the map is there so later runs cover the rest. After cleanup, check two things yourself instead of trusting the cleanup's own output: the evidence is still at its named location, and nothing the run started is still running or listening (`ps`, `lsof -iTCP -sTCP:LISTEN`). A cleanup that deletes the proof or leaves a process behind fails this step.

Fix what fails, and run the generated cleanup after every failed attempt so broken attempts don't leave processes and ports behind. If you proved it somewhere other than the real target (a container instead of a fresh machine, a local stack instead of a remote one), list each setup step the stand-in did that the target won't. Those steps stay unverified until a run on the target covers them.

To prove the fresh-worktree claim, commit the skill on a branch, run `git worktree add --detach <path> <branch>` (no new branch needed), and launch there. Otherwise list the worktree launch as unverified. Removing a worktree deletes its `.verify/` folder, so before you remove a throwaway worktree, copy the evidence you are handing over into the checkout you report from.

Bugs in the app that you find along the way go in your report and in the matching feature's `Gotchas`. Don't fix them in this task unless they stop the app from starting.

A generated skill that was never run is a draft. Hand over the skill's path, the feature proven, the evidence folder, the app bugs found, and what stays unverified.

## 5. Point at upkeep

The map goes stale as the app changes. Tell the user that `/maintain-verification-skill` audits it, and suggest a schedule only if they ask.

## Credit

Adapted from `create-verification-skill` in [pstack](https://github.com/cursor/plugins/tree/main/pstack) by Lauren Tan (MIT License, see [LICENSE](LICENSE)), changed for Claude Code: the skill lives in `.claude/skills/`, Launch covers fresh worktrees, and the generated skill keeps evidence out of `/tmp` and states what each journey costs.
