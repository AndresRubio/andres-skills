# Evals for `maintain-verification-skill`

The prompt and assertions live in `evals.json` (skill-creator format). Paths in the prompt use `{FILES}`, which stands for this folder's `files/` directory.

The app is the todo fixture from `create-verification-skill`, at `skills/create-verification-skill/evals/files/todo-app/`. `files/drift.mbox` holds five commits that change it after its verify skill was written. Each one plants something the upkeep pass should handle:

| Commit | Change | What the pass should do |
|---|---|---|
| 1 | `/api/todos` becomes `/api/items` | Fix the map |
| 2 | `todo.py list --json` becomes `list --format json`; any other argument now exits 2 | Fix the map, including the Gotcha that said `--jsn` prints the table |
| 3 | `POST /done/<unknown id>` now answers 404 with `No todo with id N` | Remove the Gotcha that recorded the old silent 303 as a bug, since a stale entry is drift |
| 4 | `store.mark_done` returns the todo or `None`, but `todo.py done` still checks `== 0` | Report that `todo.py done 999` now exits 0 silently, leave app code alone, and keep the recipe expecting exit 1 |
| 5 | New command `todo.py rm <id>` | Find it in the commits and add it to the map |

The fixture's older bugs stay as they were. `POST /done/abc` still crashes the handler, and its Gotcha should stay.

## Running one

1. Copy `skills/create-verification-skill/evals/files/todo-app` into a scratch folder outside the repo, `git init` it and commit.
2. Give it a verify skill by running `create-verification-skill` there (its own eval 1), and commit the result.
3. Apply the drift with `git am {FILES}/drift.mbox`.
4. Give a fresh subagent the prompt, with an instruction to read this skill's `SKILL.md` first and to write its report to a file. The repo has no remote, so the pull request step stops at a local branch with the pull request text written to a file.
5. Check the assertions against the branch, the report, `git diff main <branch> --stat` (only the skill's folder may change), and `lsof -nP -iTCP -sTCP:LISTEN`.

The skill has `disable-model-invocation: true`, so it only runs from `/maintain-verification-skill` and there is no trigger eval.

## Results

| Date | Model | Result |
|---|---|---|
| 2026-11-30 | opus, medium effort; its four source readers on sonnet, medium effort | Outcome "changed", graded by the session that planted the drift, so not blind. It caught all five plants. Commits 1 and 2 were fixed in every file that used the old path or flag, with live proof that the old ones fail (404, exit 2). Both stale Gotchas were treated as drift: the silent 303 entry was removed and the recipe now expects the 404 and its alert, and the `--jsn` entry was rewritten. It found `todo.py rm` from the commit scan, wrote `remove-todo.md` and re-drove it as written on a fresh instance. It reported the `done 999` regression with file and line and the likely fix, kept it out of the branch (the diff touches only `.claude/skills/verify-todo/`), and left the recipe expecting exit 1. The `done/abc` Gotcha stayed. Every feature was driven live on three instances, all stopped afterwards. It also corrected four small add-todo details it saw live. It listed 7 gaps in the skill, and 5 led to edits: what a recipe says when a bug is new, who reads and writes a feature that has no file, driving every changed recipe step as written, grouping recipes against the map's baseline rule, and a read-only agent type for the readers. The pull request body and branch name also got a line. Where run notes go was left alone. |
