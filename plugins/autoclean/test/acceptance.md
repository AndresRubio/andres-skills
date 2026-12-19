# Acceptance run on the py-app fixture

This is the first run of autoclean with real models, done on 2026-12-18 with Claude Code 2.1.317, uv 0.13.10 and Node 22. The unit tests use a fake `claude`; this run used the real `claude`, `uvx vulture` and `uv`.

## The fixture

`test/fixtures/py-app/` is a small Python project with pytest as its only dev dependency, a `uv.lock`, and `scripts/check.sh`, which runs `uv run pytest -q`. Its `core.py` has three used functions (`total`, `render`, `dispatch`) and three that no source file calls.

`legacy_total` is called only by `tests/test_core.py::test_legacy_total`. The spec counts a use inside tests as a use, and vulture scans the tests too, so vulture does not report it and autoclean must leave it alone.

`_old_format` is called by nothing. One test, `test_render_ignores_the_old_format`, patches it by name with `monkeypatch.setattr(core, "_old_format", ...)` and then checks `render`, which never used it. vulture does not count the string as a use, so it reports the function. Once the function is gone the patch raises `AttributeError`, so whoever removes it has to remove the stale patch too and keep the `render` check.

`unused_helper` is called by nothing and named by nothing.

`plugins.handle_export` is named by nothing, but `core.dispatch` reaches it through `getattr(plugins, f"handle_{kind}")`, and a test calls `dispatch("export", ...)`. vulture reports it, and the cleaner should skip it.

## Commands

Each attempt used a fresh copy of the fixture in a scratch folder, made into a git repo with a local test identity and no remote, so a run ends with a local branch. `AUTOCLEAN_HOME` pointed at a scratch folder so the real `~/.autoclean` stayed untouched. No `.claude/autoclean.json` was needed, since a run works without one.

```sh
rsync -a --exclude .venv --exclude .pytest_cache --exclude __pycache__ plugins/autoclean/test/fixtures/py-app/ "$TMP/py-app/"
git init -q -b main "$TMP/py-app"
git -C "$TMP/py-app" config user.name "autoclean acceptance"
git -C "$TMP/py-app" config user.email acceptance@example.invalid
git -C "$TMP/py-app" add -A
git -C "$TMP/py-app" commit -qm "py-app fixture"
AUTOCLEAN_HOME="$TMP/home" node plugins/autoclean/skills/autoclean/scripts/autoclean.mjs find "$TMP/py-app"
AUTOCLEAN_HOME="$TMP/home" node plugins/autoclean/skills/autoclean/scripts/autoclean.mjs run "$TMP/py-app"
```

The run used the default budget of $8 per repo. The log is in `$AUTOCLEAN_HOME/runs/2026-12-18/py-app.log` and the summary in `summary.md` next to it. The commits were read with `git log -p main..autoclean/2026-12-18`.

## What find reported

Every attempt listed the same three candidates, all at 60% confidence: `_old_format` and `unused_helper` in `src/py_app/core.py`, and `handle_export` in `src/py_app/plugins.py`. `legacy_total` was not listed. That matches the expectation.

## The passing run

The third run ended with status `branch` and two commits on `autoclean/2026-12-18`. It took 42 seconds and cost about $0.23.

`_old_format` was removed. The same commit took the `monkeypatch` line and the now unused `monkeypatch` parameter out of `test_render_ignores_the_old_format` and kept its `render` assertion. The cleaner did this itself, so the check passed at once and the fixer was never called.

`unused_helper` was removed in its own commit, which touched nothing else.

`handle_export` was recorded as skipped. The cleaner's reason was that `core.dispatch` builds the name with `getattr(plugins, f"handle_{kind}")` and a test calls `dispatch("export", ...)`, so the function is used even though no code names it.

`legacy_total` and `test_legacy_total` are still on the branch, untouched.

All four reviewers passed both commits, and the fixture's check passes on the branch.

## The fixer, called on its own

Since the passing run never needed the fixer, it was called once by itself through `callAgent` from `lib/agent.mjs`, with the same flags a run uses. The setup was a copy of the fixture with `_old_format` deleted by hand and the failing pytest output as the check output. The fixer edited only `tests/test_core.py`, made the same change the cleaner had made (patch line and parameter gone, assertion kept), and the check passed afterwards. It took 7 seconds and cost about $0.04.

## Failed attempts and the fixes they led to

The first run ended `abandoned` after 37 seconds and about $0.31. The cleaner removed `_old_format` and deleted the whole `test_render_ignores_the_old_format` test, assertion and all, because the prompt told it to remove "tests that only test it" and it read the test as one of those. The behaviour-unchanged reviewer failed that commit, correctly, because the `render` assertion covered code that stays. The cleaner prompt now says that when a test names the item and also checks code that stays, it keeps the test and its checks and removes only the lines that need the item, such as a patch or a mock.

The second run ended `abandoned` after 38 seconds and about $0.20. This time the cleaner kept the assertion and removed only the patch, which is the change we want. The no-leftovers reviewer failed the commit anyway because the test is still named `test_render_ignores_the_old_format`, and it said it failed it because it was unsure. That name was in the code before the run, and renaming it would have added a new name, which the only-deletes reviewer forbids. The no-leftovers prompt now says to judge only text the commit wrote, and that a name, comment or docstring the code already had is not a leftover even when it mentions the removed item or sits on a line the commit changed.

Both failed runs ended with "cherry-pick conflict" rather than a branch with `unused_helper` alone. The `_old_format` and `unused_helper` functions sit next to each other in `core.py`, so the `unused_helper` commit's diff context includes lines that only exist after `_old_format` is gone. When the rebuild dropped the `_old_format` commit, the `unused_helper` commit could not be applied to the base, and the spec says a cherry-pick conflict abandons the run. The code does what the spec says here, so this run changed nothing about it. It does mean that one failed review can throw away every other removal near it in the same file.

The rebuild was changed after this acceptance, in commit 327dc0d. A commit that no longer applies once the failed ones are dropped is now dropped as well and is not recorded in state, so the next run tries it again, and the other commits go on to the pull request. In the first two runs above, the `unused_helper` commit would have been dropped this way and tried again in the next run, instead of the run ending on a conflict.

## Cost

The costs are the list-price estimates the CLI reports in `total_cost_usd`. Claude Code runs on a subscription, so no money was charged; the figures show how much usage a run takes.

The first run cost about $0.31, the second about $0.20, the third about $0.23, and the single fixer call about $0.04. The total for this acceptance was about $0.78.

## Rerun on 2026-12-19

The run was repeated with the same commands on 2026-12-19, after agent calls, the check, `setup` and the finders moved to processes the CLI can stop on a signal, and after agent calls got the git config that keeps them off the repo's remotes. It used Claude Code 2.1.317, uv 0.13.10 and Node 22.22.3.

`find` listed the same three candidates. The run ended with status `branch` after 47 seconds and about $0.33, with two commits on `autoclean/2026-12-19`: `_old_format` removed, with the `monkeypatch` line and parameter taken out of `test_render_ignores_the_old_format` and its `render` assertion kept, and `unused_helper` removed in its own commit. `handle_export` was skipped for the same `getattr` reason. A run only reaches delivery once every reviewer call has answered, so all four reviewers ran and passed both commits; the log doesn't list passing verdicts. The worktree and the lock were gone afterwards, and `legacy_total` was untouched.
