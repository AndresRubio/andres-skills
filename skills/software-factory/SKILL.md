---
name: software-factory
description: "Practices for agent-built code that has to stay maintainable, plus an audit of how well a repository supports them. Use it when the user asks to audit a repo for slop or agent readiness ('software factory audit', 'is this repo ready for agents', 'where does slop get through here', 'anti-slop check', 'revisa este repo contra las reglas de la fábrica'), when setting up a new repository for agent work, when deciding how much to plan before building, when the user says the code quality is drifting or the agent keeps adding instead of cleaning, or when they mention Dex Horthy, the 12 factor factory, forward pressure, back pressure or the anti-slop manifesto."
---

# Software factory

Working rules for coding with agents on code that has to last, and an audit that checks what a repository has in place to hold that standard. The rules come from Dex Horthy's talk "12 Rules for a Software Factory That Doesn't Ship Slop" ([video](https://www.youtube.com/watch?v=-NFMsM2y0Vk)) and the anti-slop manifesto he reads in it ([slopmanifesto.com](https://slopmanifesto.com)). The talk was read from YouTube's automatic captions on 2026-12-19, so the grouping below is this file's and a name may be misspelled.

His definition of slop: work that took less effort to produce than it asks of the person who has to understand it. An agent can write a thousand-line pull request for almost nothing, while reading one costs a person what it always did. Slop also compounds, because the next agent reads what is in the repository and copies it.

His finding about agents: left alone, feature after feature, they make a codebase worse. They solve the task in front of them and add code to do it. They rarely notice that an abstraction has gone bad or that something should be removed. A person, or an agent told to, has to keep the whole system in view.

## Working rules

These apply to every coding task. The short form lives in the user's global instructions; this is the reasoning behind each line.

### Decide first whether the work has to last

A prototype, a spike or an experiment behind a feature flag exists to answer a question quickly, and rough code is the right tool for it. Code that will be maintained gets the rules below. When the request doesn't say which it is and the answer would change how you build, ask once. Say in your closing message which one you built, so rough code is never mistaken for finished work.

### Plan in proportion to expected pain

Expected pain is how likely a decision is to change, times how hard it will be to change later. A database schema, a stored format, a public API, auth and a new dependency are hard to change, so settle them with the user before building. A label, a colour or the layout of an internal function is cheap to change, so pick one and move on. A small, low-stakes change needs no plan at all. Hours of specification for something a two-sentence prompt would have settled is its own waste.

### Show design choices visually

When the user has to choose between designs, show them a mockup, a table, a diagram or a chart. A person compares two pictures much faster than two pages of prose. Keep prose for the reasoning the picture can't carry.

### Own the codebase

Treat the codebase as yours to keep clean. When a change shows that an abstraction no longer fits, fix it as part of the change, or stop and say so when the fix is larger than the task. Look for what the change lets you delete: code it makes dead, a helper that now duplicates another, a flag nobody reads. Reuse what exists before adding something new. Fix the cause of a problem. If a workaround is all the task allows, call it a workaround in the code and in your report.

Dex Horthy passes on an untested claim that recent Claude models keep code cleaner when told they own the codebase. It costs one sentence in a prompt to a subagent, so include it.

### Prove it by running it

Passing tests show that the tests pass. Build the thing, run it and use it the way a user would: open the page, call the endpoint, run the command. Keep the evidence (a screenshot, the response, the output). If the repository gives you no way to do that, say so plainly and suggest `/create-verification-skill`, which only the user can start.

### Turn a repeated mistake into a fixed check

When the same kind of mistake shows up twice, a lint rule, a test or a hook should catch the third one. A fixed check runs every time and costs nothing to obey. A sentence in an instruction file depends on a model reading and following it, so use one only when no check can express the rule.

### Keep decisions next to the code

A spec, a decision and the reason an option was rejected belong in the repository or on the pull request. Findings from a review go on the pull request. An answer that exists only in a chat is lost to the next person and the next agent.

### Keep the change reviewable and say what to read

Keep a change small enough that a person can read it. Agent reviewers, linters and tests catch a lot and still miss things, so a person reads some part of what ships, and how much depends on the stakes. In your closing message, name the parts the user should read themselves: usually the ones with the highest expected pain, such as a schema, an API, anything touching auth, money or deletion. Say which parts are mechanical, and say what you verified and how.

Measure the work by what shipped and whether it helps the people using it. Lines written, pull requests merged and agents running in parallel are costs.

## Audit a repository

Use this when the user asks how well a repository supports the rules above. The audit reads and reports. It changes nothing until the user picks a gap to fix.

### 1. Collect the facts

Run the script that sits next to this file, from the repository being audited:

```bash
python3 <this skill's folder>/scripts/scan.py .
```

It prints JSON listing the main languages, the agent instruction files, the commands that check the code, commit hooks, CI workflows, linter configs and whether each has a rule limiting complexity, verify skills, folders of specs or decisions, issue-pipeline files and feature-flag libraries. It reports what exists and leaves the judgment to you. An empty list means the script found nothing in the usual places, so look once by hand before reporting a gap. `unreadable` lists files it could not read or parse; open each one yourself, because the script treated it as empty. `fileSource` is `walk` when the folder is no git repository, and the list then includes files git would have ignored.

### 2. Read what the script can't see

Slop already in the code, and drift over time, don't show in a file listing. Look at where the code is changing most and how large those files have become:

```bash
git log --since='3 months ago' --name-only --format= | sort | uniq -c | sort -rn | head -20
```

Open the three or four files at the top that hold source code. When the history is too short to rank them, open the largest source files. Note functions that have grown long, helpers that duplicate each other and code nothing calls. Check also whether lint or type suppressions are piling up, since each one is a check that was switched off.

### 3. Judge each practice

| Practice | Evidence | What to offer when it's missing |
|---|---|---|
| Work can start without a person typing a prompt (forward pressure) | `pipeline` | `/issue-pipeline:setup`, if the user wants issues to become pull requests on their own. Many repositories don't need this. |
| Problems are caught before a person looks (back pressure) | `checkCommands`, `commitHooks`, `ci` | One command that runs tests, lint and types, named `scripts/check.sh` or a `check` script in `package.json` so the check-gate mod picks it up. Then CI that runs the same command. |
| Fixed rules stop slop in code | `linters`, and `complexityRule` on each | The `slop-guard` mod (`plugins/slop-guard/` in AndresRubio/andres-skills) checks the lines an edit adds in any repository, with or without a linter, and refuses a commit on its strong rules. `claude plugin list` shows whether it is enabled; say so when it isn't, and say you couldn't tell when the command isn't available. In the repository itself, a linter for each main language, with limits on complexity and function length. For TypeScript the talk points to [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop), a set of Oxlint rules, and to [Factory-AI/eslint-plugin](https://github.com/Factory-AI/eslint-plugin), whose rules mostly fit Factory's own layout and are better read for ideas. For Python it points to the rules of [SlopCodeBench](https://github.com/SprocketLab/slop-code-bench), packaged as a checker in [gabeorlanski/scb-check](https://github.com/gabeorlanski/scb-check). The four repositories existed on 2026-12-19. |
| The agent can run and see the app | `verifySkills` | `/create-verification-skill`, which the user starts. |
| Decisions live with the code | `decisionFolders`, `instructions` | An `AGENTS.md`, and a folder for specs or decision records. |
| The codebase isn't drifting | Step 2 | A named cleanup, one file or one abstraction at a time, each as its own small change. When the same place keeps being corrected, `/repeat-patches` looks for the cause. |
| Experiments can ship without being permanent | `featureFlagLibraries` | Report it only. A flag system pays off when the product has users to test on. |
| Mistakes become checks | Recent history of the lint config and the check script | `/confession-box` after a session, then a rule or hook for what it finds. |

Order the gaps by how much slop each lets through. A repository with no check command comes first, because every other check depends on it. Lint rules come next, then verification.

### 4. Report

Give the user one table with a row for every practice, gaps first in the order above: the practice, whether it is in place (yes, partly or no), the evidence (a path or a command's output) and the fix you would offer. A practice the repository doesn't need yet keeps its row and says so. Under it, write two or three sentences on what you saw in step 2. End with one question: which gap to fix first, with your recommendation.
