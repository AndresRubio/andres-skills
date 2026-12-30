---
name: repeat-patches
description: "Finds the design flaw, if there is one, behind code that keeps getting patched. Use it when the user says the same place keeps breaking or being fixed ('we keep patching this', 'why does this keep coming back', 'find the design flaw', 'what do our recent fixes have in common', 'siempre arreglamos lo mismo', 'otra vez el mismo sitio', 'qué hay detrás de tantos parches'), when they ask for a structural fix based on recent commits, when you are about to correct something that the git log shows was already corrected in the last few weeks, or when a scheduled task asks for the weekly check of a repository."
---

# Repeat patches

Read a repository's recent corrections, find the areas that were corrected more than once, and say whether the way the code is structured explains them. Where it does, propose one structural change and test it against the corrections that already happened. Nothing in the repository changes until the user picks a proposal.

The idea is Kun Chen's, found through [The Code Hacks](https://code-university.vercel.app/hacks/find-the-design-flaw-behind-repeat-patches). The steps and the wording here are this repository's own.

Two inputs, both optional: the period (30 days unless the user says otherwise) and a folder to stay inside. If you came here on your own because you were about to correct something again, use that code's folder, and finish the correction the user asked for as well.

## 1. Start from the current default branch

```bash
git fetch origin
git remote set-head origin --auto
git log -1 --date=iso --format='%h %ad %s' origin/HEAD
```

Read history and code from `origin/HEAD`, because the local branch may be days behind: `git log origin/HEAD`, `git show origin/HEAD:<path>`, `git grep <pattern> origin/HEAD`. Leave the user's checkout on its branch. If the fetch fails or there is no remote, use the local default branch and put that in the report, with the date of its last commit.

List the open pull requests too (`gh pr list` on GitHub), since one of them may already hold the fix for an area. If you can't, say so in the report.

## 2. List the corrections

```bash
git log origin/HEAD --since='30 days ago' --no-merges --date=short --format='%h %ad %s' -- <folder>
```

Read the message and the diff of each commit that may correct something, one commit at a time, code before tests and docs. Subjects and file counts mislead: docs, logs and version files top any count, a `feat` commit can carry a correction, and one commit can hold several.

A correction changes behaviour that was wrong. Count one for each distinct wrong behaviour, however many commits they came in. Mark as early the ones made while the code was still being finished: before it merged or, where commits go straight to the default branch, on the day it landed.

Group them by area. An area is one responsibility, such as "how a merge conflict is resolved". It can cross files, and one file can hold several. Write down each area's corrections, with commit and what went wrong, before you think about a fix, and keep that list as it is for step 5. How you draw an area decides the count in step 5, so when two neighbouring areas could have been one, say in the report why you kept them apart.

An area goes on to step 3 when it has two or more corrections and at least one of them is not early. If no area does, say so and stop. Older history can help you understand an area; when you cite it, say it falls outside the period, and leave it out of the counts.

## 3. Look for a shared cause

For each area, read the code as it is now and quote the lines that show the cause, with path and line number. Causes in the structure look like these:

- one rule written in two places that can disagree
- a sequence of steps that each caller, or an agent reading prose, has to repeat correctly
- a state that can be left half-written
- a module that depends on another's internals
- a condition the code relies on but never checks, so every new caller has to know it
- a lifecycle spread over several status fields and flags, with no single place that says which moves are allowed

When the cause doesn't show on a first read, ask two things of the code. Which conditions does it rely on without checking them: an order two calls must follow, a field that must be set before another is read, two values that must change together? And which status fields and flags describe one lifecycle between them? For the second, write out the states and the moves the code allows, and look for a combination of values that matches no state. Then hold each answer against the list from step 2. An unchecked condition behind two or more corrections is a shared cause. So is one lifecycle whose disallowed moves account for two or more, even when each was a different move. A condition or a lifecycle behind fewer than two is no shared cause, and no proposal rests on it. If it is a bug still in the code, it goes in the list of those in step 6. Otherwise it stays out of the report.

Other causes are outside the structure: a platform that behaves differently from its documentation, unrelated mistakes that share a file, a requirement that changed. Sometimes the last correction already removed the cause. "No shared cause" is a finding: report it in one line with the reason.

## 4. Propose one change for each area with a shared cause

Name the change and say what it adds, what it deletes, which files it touches and roughly how large it is. Then say what could go wrong and what would be hard to undo.

For an unchecked condition, the change usually checks it in one place that every caller goes through. For a scattered lifecycle, it usually makes the states one type and the allowed moves one table.

## 5. Test the proposal against the past

Take the list from step 2 and give every correction in the area a row:

| Correction | What went wrong | Prevented? | Why |
|---|---|---|---|
| `<commit>` | the bug, in a few words | probably, partly or no | what in the new structure would have stopped it, or why it would not |

Picture the proposal in place before the bug was written. If the same mistake could still be made, the answer is no, even when a test of the new code might have caught it. Use `partly` when the proposal removes one of several causes of the same failure. Write "early" next to the commits you marked in step 2, and say so when a proposal rests mostly on them.

Keep the proposal when it would have prevented two or more corrections and at least half of the area's, counting `partly`, with at least one `probably`. Otherwise drop it, and report it in one line with its count. If you change the proposal after filling in the table, judge every row again. If the proposal passes only because of where you drew the area's edge, say so next to its count.

For a proposal you keep, when a past bug can be reproduced with a few commands, do it in a folder made with `mktemp -d`, using the code from before the correction (`git show <commit>^:<path>`), and delete the folder afterwards. Say which rows you reproduced and which you judged by reading.

## 6. Show it and stop

Report in the user's language, in this order:

1. The answer to what they asked, then how many areas were corrected more than once and how many have a proposal.
2. The commit you read from, with its date, the period, and whether you could check the open pull requests.
3. For each proposal, the one you recommend first: a before diagram and an after diagram, the quoted lines, the table from step 5, the cost and the risks.
4. The areas with no shared cause and the proposals you dropped, one line each.
5. Bugs you came across that are still in the code, one line each. Report them and leave them alone.
6. One question: which proposals to apply, with your recommendation. Recommending none is fine. With no proposals, leave the question out.

Each diagram has six boxes at most and a few words in each. Draw it with the session's diagram tool if there is one and somebody is watching, and as text in a code block otherwise.

Then wait for the answer.

## 7. Apply what the user chose

Apply only the chosen proposals, one at a time, each as its own commit on a branch. Run the tests after each one, and fix or undo it before you start the next. Keep the tests that past corrections added: they show the new structure still covers those cases. Delete what the change replaces.

## Weekly run

Use this when a scheduled task starts the skill and nobody is there to answer.

After step 1, check that there is enough to look at. This lists what reached the default branch in the last 7 days, also when it was committed earlier:

```bash
WEEK_AGO=$(git rev-list -1 --first-parent --before='7 days ago' origin/HEAD)
git log ${WEEK_AGO:+$WEEK_AGO..}origin/HEAD --no-merges --date=short --format='%h %ad %s' -- <folder>
```

Do step 2 for the whole period, and go on only with areas that pass its rule and have a correction in this list that isn't early. If the command prints nothing, or no area qualifies, end with one line that says so and gives the number of commits and corrections you saw.

Otherwise do steps 3 to 6 for those areas alone, and write the report in the language of the task's prompt. The report is the run's final message, and step 7 waits until the user answers in that session.

Create the scheduled task only when the user asks for one. One task per repository, with a prompt like this:

> In `<path of the repository>`, use the `repeat-patches` skill on the last 30 days of `<folder, or the whole repository>`. Nobody is watching this run, so follow its "Weekly run" section. Change nothing in the repository.
