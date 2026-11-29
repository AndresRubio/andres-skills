# Feature map format

The feature map is a folder, `.claude/skills/verify-<app>/features/`, with an index and one file per user-facing feature. It describes the app from the user's side: where a feature is, how to drive it, and what observable state proves it works. Keep implementation details out of it.

## The index: `features/README.md`

The index holds what every recipe shares, so the feature files stay short. It has four sections.

### Baseline preconditions

How the app is launched for verification, the disposable data folder, the seed data, and the doctor command that must pass first.

### Driving conventions

Start each recipe from the baseline unless it says otherwise. Use accessible roles and names over CSS selectors. Treat every command as literal, and keep quoted names and flags exactly as written. Restore seed data after a change, and when the app has no way to undo one, stop the instance and launch a fresh one to get the baseline back. Cleanup never removes proof artifacts. Never drive an instance this run didn't start.

### Proof rules

A UI proof is an accessibility snapshot plus a screenshot that shows the app. Without a browser harness it is the saved response status, headers and HTML, labeled as an HTTP-only proof. A CLI proof is the command, stdout, stderr and exit code. A change to stored data is proven by reading it back through a second, read-only view. Every artifact records the feature ID and the entry point used. An entry point you couldn't reach is reported with the command tried and the precondition that was missing, and never counted as verified through another path.

### Features

One line per feature file, saying what it covers.

## A feature file

Each file starts with an H1 title and one paragraph on what the user sees. Then come exactly four H2 sections, in this order.

1. `Sub-features`: short IDs, one line each.
2. `How to get to it (user POV)`: every way a user reaches the feature.
3. `Driving it with <harness>`: starts with `Preconditions:`, then one bullet per step pairing the user action with the exact command and the result to observe. When a recipe uses several harnesses (a browser driver, the CLI, a database dump), the heading names all of them, as in `Driving it with drive.sh and cli.sh`.
4. `Gotchas`: traps that waste a run or make its result wrong.

## Example

A made-up app, Pantry, which tracks food at home through a web page and a `pantry` CLI. Its harness is a script the verify skill ships, `drive.sh`.

```markdown
# Add an item

A user adds a food item with a name and a use-by date, and it appears in the list sorted by date.

## Sub-features

- `add-web` adds an item from the web form.
- `add-cli` adds an item from the terminal.
- `add-invalid` refuses an item with no name and keeps the form's input.

## How to get to it (user POV)

- Choose `Add item` on the list page.
- Run `pantry add <name> --use-by <date>`.

## Driving it with drive.sh

Preconditions:

- `./drive.sh doctor` passes and reports `http://127.0.0.1:5310` and the run's data folder.
- The seed data holds `Milk` (use by 2026-12-01) and nothing else.

- Add from the web (`add-web`). Choose `Add item`, fill `Name` with `Eggs` and `Use by` with `2026-11-28`, choose `Save`. Run `./drive.sh web add-item --name Eggs --use-by 2026-11-28`. The list shows `Eggs` above `Milk`.
- Read it back (`add-web`). Run `./drive.sh cli -- pantry list --format json`. Exit code 0, and the first object's name is `Eggs`.
- Add from the terminal (`add-cli`). Run `./drive.sh cli -- pantry add Bread --use-by 2026-11-26`. Exit code 0, and `pantry list --format json` now starts with `Bread`.
- Missing name (`add-invalid`). Choose `Add item`, leave `Name` empty, choose `Save`. Run `./drive.sh web add-item --use-by 2026-11-28`. An alert named `Name is required` appears and `Use by` still holds `2026-11-28`.
- Proof. Run `./drive.sh web snapshot --out .verify/$RUN_ID/add-item/`. The snapshot and screenshot show Pantry, the list, `Bread` and `Eggs`.

## Gotchas

- The list re-sorts after a short delay. Wait for the `Eggs` row, not a fixed sleep.
- `pantry list` prints a table unless you pass `--format json`.
- Dates in the past are accepted and shown in red. That is intended, not a failure.
```
