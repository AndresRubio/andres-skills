---
name: autoclean
description: Remove unused code from the current repo and open one pull request with the removals. Use when the user runs /autoclean, or asks to remove dead code from this repo with a pull request, or only wants to see which unused functions, imports or files autoclean would remove.
---

# autoclean

autoclean finds unused code with vulture and knip, removes it one item at a time through small headless Claude calls, and keeps only the removals that pass the repo's own check, a second finder run and four reviewers. It opens at most one pull request per run and never merges. All of that happens inside the script; your job is to start it and relay what it reports.

If the user only wants to see the candidates, run the `find` command and show its output. It calls no model and costs nothing:

```bash
node "<this skill's base directory>/scripts/autoclean.mjs" find "$(git rev-parse --show-toplevel)"
```

Each line is a candidate key, two spaces, and the finder's own line about it.

For a real run, start this command with the Bash tool's `run_in_background` set, since a run can take longer than ten minutes:

```bash
node "<this skill's base directory>/scripts/autoclean.mjs" run "$(git rev-parse --show-toplevel)"
```

Add `--budget <usd>` only when the user names a spending cap for the repo. The default is $8.

When the command finishes, it prints the path of the summary file and then the summary. Relay the summary to the user: the status, the pull request link or the local branch, the removals kept, the candidates recorded with their reasons, and the cost. If the status is `error`, `base-failing` or `abandoned`, give the reason it printed. The full log for the repo is in the same folder as the summary, in `<repo>.log`.

Don't edit the repo, commit, push or open a pull request yourself, during or after the run. The script does all of that.
