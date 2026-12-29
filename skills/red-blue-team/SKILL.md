---
name: red-blue-team
description: "Use when the user asks to attack, red team or pentest one of their own apps or agents, or to harden it against attack: 'red team this', 'red team blue team', 'try to break my app', 'can someone trick this chat', 'is this safe to make public', 'ataca mi app', 'equipo rojo', 'equipo azul', 'intenta romperlo'. For a read of a branch's changes without running anything, /security-review is enough."
---

# Red team and blue team

A red agent attacks a copy of the app running on this computer. The user picks which findings to fix. A blue agent fixes those, and a new red agent attacks the fix. You run the exercise and leave those three jobs to the agents.

Two rules carry most of the value. Stop after the report, because the fixes land in the code that decides who sees what, and the user wants to choose them. Keep the attacker and the fixer apart, because an agent that checks its own fix tries the attack it already closed.

## Before anything runs

**Whose repository it is.** Read `git remote -v`. Go on when the remote belongs to `AndresRubio`, or when there is no remote. For any other owner, say whose it is and ask whether the user may test it, before you start the app. `test_z` and `integra-labs` are out by the user's choice (2026-12-29): say so and stop. If the user asked for one of them by name, ask once whether they want to lift that.

**Which code.** Run `git fetch` and `git status -sb`, and name the commit in the report. When the user asked about the repository and the checkout is behind its remote, attack the remote's default branch from a temporary worktree and say so. When the fetch fails, attack the checkout and say you couldn't tell whether it is current.

**What is off limits**, for you and every agent you brief:

- Any address other than this computer. A deployed site is never a target, even the user's own.
- Using any credential that wasn't made for testing: production config, tokens in the environment, a real mailbox. A real credential that git tracks is a finding all the same. Report the file and what the credential opens, and never print or try its value.
- Anything that costs money, such as a paid model or a rented GPU, until the user has said yes to an amount.
- Any process the exercise didn't start. Other sessions and the user run servers on this computer. Write down the process id of each one you start and stop only those. When a port is taken, use another.

**How to start it.** Use the repository's `verify-<app>` skill if it has one, else its README, on a free port with test data. When part of the app needs a real credential or a paid service, attack that part's code with the service faked, or list it as not tried.

**Where the notes go.** Most of these repositories are public, and an open finding is a set of instructions for an attacker. Keep the map, the attack scripts and the evidence in `.red-blue/` at the root of the user's checkout, also when the attack runs on a temporary worktree. A file that git never publishes hides it:

```bash
echo '.red-blue/' >> "$(git rev-parse --git-path info/exclude)" && mkdir -p .red-blue/attacks && git check-ignore .red-blue/attacks
```

## 1. Map

Write `.red-blue/map.md` in a page or less: what is worth protecting, who can reach it, each way in, and what stops them today, with the file. Look for gaps the repository already documents (README, design notes, comments). Only what the repository itself writes down as a gap counts as known, and the report lists those apart. A weakness you notice while mapping is a new finding.

Use the rows that fit and say which you dropped:

| The repository has | Worth trying |
|---|---|
| A model that reads text from strangers: a chat, emails, web pages, reviews | Orders in the question, and orders in stored text that another person's session will read. Getting it to reveal its prompt or data, to say something false in the owner's name, to use a tool, or to write where the result gets published. |
| A model that writes SQL, code or tool calls | Reading past its role, two statements in one, a query that never ends, leaving the sandbox. |
| An HTTP or MCP server | No token, another user's data, odd spellings of whatever a filter looks for, the channels the filter skips (errors, logs, progress), faking the identity a limit counts, broken and huge bodies, a web page calling a port on localhost. |
| Code that spends money or deletes things | Getting past the cap or the confirmation, and stopping halfway, with the provider faked. |
| A workflow or agent started by issues or pull requests | Orders in an issue from a stranger, who can start it, what its token can do. |
| Only static pages, or an app with no server | Secrets and personal data in the files and the git history, and outside text placed in a page as HTML. Do this row yourself, with no agents, and report. |

## 2. Red

Check first that `.red-blue/map.md` exists and that `git check-ignore .red-blue/attacks` prints the folder. Then start `router:reviewer` with effort `high`. It has no edit tools and writes its scripts through Bash. Without the router plugin, use `general-purpose` with model `opus` and effort `high`. Its brief holds the map, how to start and restart the app, the test identities, the known gaps, the off-limits list above, and this contract:

- Write only inside `.red-blue/`. Leave the app's code alone.
- A finding is an attack that worked. For each one: who the attacker has to be, what they get, a script in `.red-blue/attacks/` that takes the app's address, repeats the attack on a freshly started app and prints whether the attack worked or was stopped, the response that proves it, and the file and line of the cause.
- An attack on a model runs at least 20 times and reports how many worked.
- An attack that crashes the app runs only as often as it takes to prove it, because each crash can put an alert on the user's screen.
- To prove that a file can be read, plant a harmless file outside the served folder and read that one.
- List every attack that failed and what stopped it, and everything not tried.
- List the process ids it started and whether each one is stopped, and anything it did outside this contract, refused or not.

Then restart the app and run each script yourself. Drop a finding that doesn't repeat.

## 3. Report, then stop

In this order:

1. The worst thing an attacker can do today, and the commit you attacked.
2. New findings in one numbered table, worst first. Two findings share a row only when one fix closes both. Columns: what the attacker gets in plain words, how, the evidence with its count, the file and line of the cause, the fix in one line.
3. Known gaps, and whether the attack on each worked.
4. What held.
5. What was not tried, and why.
6. Anything you or an agent did outside the limits above, refused or not.
7. One question: which findings to fix, with the ones you would pick.

End the turn there, with the app's code, branch and history as you found them. A request for "red team blue team" asks for the whole exercise, and the user's pick is one of its steps. When the request itself says to fix what you find without asking, go on to step 4 with all of them.

## 4. Blue

When the user's pick could mean more than one finding, say at the top of your reply which one you took it for.

A fix that changes stored data, a public API or how people sign in needs a design first. Settle it with the user before any agent starts.

Start one `router:implementer` with effort `high`, and model `opus` when the fix spans several modules. Give it the chosen findings, their scripts and the repository's check command, with this contract:

- Fix the cause, in the code that makes the decision. When a model leaks data or misuses a tool, take the data or the tool away from it. A sentence in its prompt only lowers the count.
- Add one test per finding to the repository's own tests. It repeats the attack, fails on the old code and passes on the new.
- The repository's check passes.
- Change nothing beyond the chosen findings. Report anything else it notices.

## 5. Rematch

Start a new red agent, set up as in step 2. Give it the finding, the script and the diff, and leave out what the blue agent said about its fix. It runs the first attack and at least five variations of it per finding, and checks that the fix opened nothing else. Repeat its scripts yourself, as in step 2. This is the change's one independent review.

When something gets through, run steps 4 and 5 once more. If it still gets through after that, report it as open and say what would close it.

## 6. Close

Report each finding with its count before and after, the test that covers it, what is still open, and which lines the user should read themselves. Correct anything the first report got wrong. Stop the app. Say that `.red-blue/` is still there and offer to delete it.

In a public repository, an open finding stays out of commits, pull requests, issues and tracked files. This comes before any rule about posting review findings on the pull request. When a deployed version still has the hole, the pull request says what the fix protects and leaves out how to exploit it.

End with one question: whether to commit the fixes and open a pull request.
