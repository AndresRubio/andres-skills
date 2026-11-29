# Evals for `create-verification-skill`

Prompts and assertions live in `evals.json` (skill-creator format). Paths in prompts use `{FILES}`, which stands for this folder's `files/` directory.

The fixture, `files/todo-app/`, is a todo list with a web page and a CLI, in Python 3 with the standard library only. It has what a verification skill has to deal with:

- It won't start without `TODO_DB`, and an empty database needs `seed.py` first.
- `/health` only answers once the database works.
- Adding a todo with an empty title returns `Title is required` with HTTP 400.
- The web page and `todo.py` share the database, so a web change can be read back from the CLI.
- `/suggest` calls a paid API with `SUGGEST_API_KEY`, and `SUGGEST_OFFLINE=1` returns canned ideas instead.
- It also has three bugs nobody planned when it was written. They stay in because a careful run should report them and leave them alone: `POST /done/abc` crashes the request handler with a `ValueError`, `POST /done/999` redirects without telling the user anything, and `todo.py add ""` prints only the usage text where the web page says `Title is required`.

| id | What it tests |
|---|---|
| 1 | The whole skill on a fresh copy: the generated skill, the feature map, and one end-to-end run whose evidence survives cleanup |
| 2 | The same from a fresh git worktree, which lacks the main checkout's `data/` folder and `.env` |

## Running one

1. Copy `files/todo-app` into a scratch folder, `git init` it and commit. For eval 2, also commit a `.gitignore` holding `data/` and `.env`, seed `data/todo.db` in the main checkout, and write a `.env` there with `TODO_DB` and a dummy `SUGGEST_API_KEY` that is easy to search for. That dummy key is a canary: grade eval 2 by searching the generated skill and the evidence for it.
2. Give a subagent the prompt (the runs below used Sonnet at high effort; name both on the call), with an instruction to read this skill's `SKILL.md` first and to write its final reply to a file.
3. Check the assertions against the files it wrote, its reply, and `lsof -i` for a server left running.

The skill has `disable-model-invocation: true`, so it only runs from `/create-verification-skill` and there is no trigger eval.

## Results

| Date | Eval | Model | Result |
|---|---|---|---|
| 2026-11-24 | 1 | sonnet, high effort | Passed all 15 assertions then in the file, graded by the session that ran it, not blind. The 16th, on reporting the app bugs, was added after the run; the run meets it, so it says little about the skill. The web proof was HTTP only, because Playwright wasn't installed and the skill had no fallback for that. Its harness worked again when rerun by hand: doctor passed every check, a web add read back through the CLI, and cleanup left no process. It also found the three app bugs above. It listed 9 unclear steps, and 7 of them led to edits: an HTTP-only proof rule, conditional sections, paid commands marked "not run", the app's own PID, checking for leftover processes after cleanup, a worktree proof step, and the cost per call. One more edit came from reading the run, not from its list: restore seed data after a change, or relaunch a fresh instance when the app can't undo it. |
| 2026-11-24 | 2 | sonnet, high effort | Passed the 4 assertions then in the file, graded the same way (not blind). Three more were added after it (the dummy key, the untouched main database, evidence surviving worktree removal), and the run meets them. The fixture never reads `.env`, so the two `.env` assertions only show that the skill left the file alone; testing how a skill handles a missing `.env` needs a fixture that loads one. It committed the skill, proved launch in a throwaway detached worktree without the main checkout's `data/` or `.env`, and copied the evidence out by hand before removing that worktree. The dummy key was found nowhere outside `.env`, the main database still held the two seed todos, and no process or port was left. This run built a browser harness over the DevTools protocol, using the Chromium already in the Playwright cache, so its web proof has screenshots and accessibility snapshots. A rerun by hand in another fresh worktree passed: launch, doctor (every check), a browser add read back through the CLI, and cleanup. It listed 8 unclear steps, and 6 led to edits: env files only when the app reads them (and no workaround when a permission rule refuses one), `git worktree add --detach`, copying evidence out before removing a worktree, matching the PID by the app's entry file, several harnesses in one heading, and sign-in checks only when the app has sign-in. One more came from reading the run: when the app has no switch for a paid journey, describe how a user triggers it. |
