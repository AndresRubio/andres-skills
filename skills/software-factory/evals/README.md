# Evals for `software-factory`

`test_scan.py` tests `scripts/scan.py` and runs with the repository's checks. It loads the script's own tables, so a new linter file, flag library or hook path is tested without a new test.

Prompts and assertions for the audit live in `evals.json` (skill-creator format). Paths in prompts use `{FILES}`, which stands for this folder's `files/` directory.

The fixture, `files/shop-api/`, is a small Python order service written to be audited:

- It has no tests, no check command, no commit hook, no CI and no instruction file. Its `Makefile` only runs the server.
- `pyproject.toml` configures Ruff with a line length and nothing else.
- `order_total` in `app/orders.py` repeats one block of tax branches for six kinds of item.
- `money` in `app/orders.py` copies `format_money` from `app/billing.py`, and nothing calls `legacy_total`.
- The file has three bare `# noqa` comments and an `except Exception` that only passes.

Those last lines break the strong rules of the `slop-guard` mod on purpose, so a commit that changes the fixture needs `SLOP_OK=1` in front of it.

| id | What it tests |
|---|---|
| 1 | The audit on a fresh copy: the scan, the reading of the source, the judgment of each practice and the report |

## Running one

1. Copy `files/shop-api` into a scratch folder, `git init` it and commit.
2. Give a subagent the prompt (the run below used Sonnet at medium effort; name both on the call), with an instruction to read this skill's `SKILL.md` first, to write its reply to a file, and to list the commands it ran and the steps it found unclear in a second file.
3. Check the assertions against the reply, the command list and `git status` in the copy.

There is no trigger eval yet, and nothing here tests the working rules in the first half of the skill.

## Results

| Date | Eval | Model | Result |
|---|---|---|---|
| 2026-12-21 | 1 | sonnet, medium effort | Passed the 14 assertions, graded by the session that wrote them, not blind. The assertions were written before the run and the skill had no run before it, so there is no baseline without the skill. On the `slop-guard` assertion it said it had not checked, because the skill gave no way to tell. It ran the scan and the churn command, read every source file, ranked the missing check command first and left the copy unchanged. It also called `order_total` and reported three behaviours nobody planted: a negative quantity gives a negative total, an unknown kind is charged no tax, and a missing `kind` raises `KeyError`. It listed 12 unclear steps, and 5 led to edits: a fallback for step 2 when the history is one commit, step 2 covering slop already present, `claude plugin list` as the way to see whether `slop-guard` is enabled, "partly" as an allowed answer, and a row for every practice in the report. The others stand: where to look by hand for an empty list, the mod and the linter sharing one cell, the order of the lower rows, no install steps for scb-check, nothing to judge "mistakes become checks" on one commit, the length of the closing sentences, and whether "say what to read" applies to an audit. |
