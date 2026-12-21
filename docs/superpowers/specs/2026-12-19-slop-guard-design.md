# slop-guard: fixed rules for code slop (2026-12-19)

Design for a new mod, `plugins/slop-guard/`. Status: the owner approved it on 2026-12-20 with option 1 for the commit code, and the mod was built that day as version 0.1.0. "As built" at the end lists where the code differs from the text below.

## Why

Dex Horthy's talk "12 Rules for a Software Factory That Doesn't Ship Slop" (https://www.youtube.com/watch?v=-NFMsM2y0Vk) says to fight slop with fixed lint rules, because a rule runs every time and a sentence in an instruction file depends on a model obeying it. This repository does that for prose: the `humanizer` mod checks text when it is written and refuses a commit that adds a line with a tell. Code has no such check. The working rules from the talk are in `skills/software-factory/SKILL.md` and in the owner's global instructions, and both are prose a model may skip.

The mod has to work in every repository the owner opens. A look at `~/Desktop/projects` on 2026-12-19 shows what that means in practice:

| Repositories | Linter today |
| --- | --- |
| Ten Python ones (boe-agent, evals, local-jev, longtail, mcp-lab and others) | `[tool.ruff]` in `pyproject.toml`, each with a different rule selection. Only longtail limits complexity. |
| Four TypeScript ones (integra-labs, warhammer, both pipeline sandboxes) | None. `tsc` and tests only. |
| andres-skills itself (Python hooks, TypeScript mods, `.mjs` CLI) | None. |

No linter is installed on the machine's PATH (`ruff`, `eslint`, `oxlint`, `biome` and `ast-grep` are all absent). The Python repositories run ruff through `uv`.

## The rule sources the talk names

The names came from automatic captions, so each was looked up on 2026-12-19.

| Source | What it is | Licence | Use here |
| --- | --- | --- | --- |
| [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop) | 18 Oxlint rules for TypeScript and JavaScript (the talk's "anti-slop ESLint rule set" is an Oxlint plugin), plus 5 for Effect. Meant to be copied into a repository. Its README now sends readers to [cloudflare/oxlint-config](https://github.com/cloudflare/oxlint-config) (Apache-2.0), which took most of the rules. | MIT | Most rules need the type checker: where `unknown` flows, what an alias resolves to. Three ideas survive as line patterns (see T1 and the left-out table). |
| [Factory-AI/eslint-plugin](https://github.com/Factory-AI/eslint-plugin), npm `@factory/eslint-plugin` 0.1.0 | 23 ESLint rules from Factory's own codebase. The README says to take the ideas and write your own rules, and that the repository won't be maintained. | GitHub reports Apache-2.0, the README and npm say MIT | Almost all are Factory's file layout (enums in `enums.ts`, tests beside sources, route middleware). None fits every repository. The idea kept is the one the README states: each repository grows its own rules. |
| [SlopCodeBench](https://github.com/SprocketLab/slop-code-bench) and its checker [gabeorlanski/scb-check](https://github.com/gabeorlanski/scb-check), PyPI `scb-check` 0.2.0 | A benchmark of how agent code degrades over many rounds (arXiv 2603.24755). The checker carries 197 ast-grep rules for Python in eight files, plus two structural rules and a clone detector. Its scores are verbosity and erosion, with a cyclomatic complexity limit of 10. | Benchmark MIT. Checker: GitHub reports Apache-2.0, PyPI says MIT | The best source. The rules are syntax patterns, and Python's own `ast` module can match the same shapes with no install. P2 to P7 come from it. |

The talk's two Python examples: `%s` format strings where an f-string fits is ruff's UP031 and UP032, and SlopCodeBench has no rule for it. Tuples returned where an exception fits is SlopCodeBench's `go-style-err-tuple-return` and `tuple-value-err-caller-unpack`.

No rule text or code is copied from these projects. The mod implements the ideas in its own code and its README row credits them.

## Two shapes

| | A. The mod runs its own checks | B. The mod makes the repository's linter run a slop rule set |
| --- | --- | --- |
| Works in a repository with no linter | Yes | No. That is every TypeScript repository the owner has, and this one. |
| Needs installed tools | `python3`, which humanizer and guards already need | ruff, ESLint or Oxlint in each repository, or a download through `uvx` or `npx` on first use |
| Time per edit | About 50 ms | ruff is fast. ESLint with type information takes seconds. |
| Depth of rules | Line patterns, plus real syntax trees for Python through the standard `ast` module | Whatever the linter has, type-aware rules included |
| Who owns the rules | This mod, one list for every repository | Each repository's config. A rule set forced from outside reports things the repository's own CI doesn't, so a clean CI and a refused commit can disagree. |
| Overlap | None | check-gate already reruns the repository's check after each turn and refuses the commit while it fails. A linter in that check is already enforced. |

I recommend A. B's job is already done wherever a repository puts its linter in its check command, and the way to get deeper rules there is to add them to that repository's config, which the `software-factory` audit already recommends. A covers what nothing covers today: the repositories with no linter, and the slop no stock linter rule names, such as a placeholder left where code should be.

A has limits this design accepts. Rules that need types or whole-program knowledge stay with linters: every `unknown`-flow rule of anti-slop, dead code, clones across files. TypeScript gets line patterns only, since Python's standard library has no TypeScript parser. Complexity limits are checked for Python only.

## What the mod does

It follows humanizer's two moments.

On write, a PostToolUse hook runs on Write, Edit and MultiEdit. When the file is code in a language the mod knows, the hook checks the lines the edit added and feeds every finding back to the model with file, line, rule and what to do. The file is already written, so this is advice the model acts on in the same turn.

On commit, a PreToolUse hook on Bash runs for `git commit` only. It works out which files the commit would take, the same way humanizer does (the index, `-a`, named paths, an earlier `git add` in the command, the folder a `cd` or `git -C` leads to), and reads the lines the commit adds to code files. It refuses the commit when one of them breaks a strong rule. Weak rules never refuse a commit. Lines already in HEAD never count, so the mod can be turned on in an old repository without a cleanup first.

From a script, `slop_guard.py diff [<base>]` checks the lines added since a base commit and `slop_guard.py file <path>` checks one file. Both print findings and exit 1 when there are any, so a repository's check script or CI can run the same rules.

The mod adds no reminder on each prompt and no Stop hook. The rules of thumb are already in the instruction files, and a line on every prompt would cost tokens for nothing a check can't do better.

### Strong and weak

A strong rule has close to no honest use on a new line, so a refusal is cheap to obey. A weak rule is right most of the time and wrong often enough that refusing would stop real work. Humanizer makes the same split for commit messages.

### Escape hatch

Prefix the commit with `SLOP_OK=1`, as with `HUMANIZER_OK=1`. It passes the whole commit. The refusal message names it and says to use it only when the flagged line is deliberate (a fixture that has to contain the pattern, for example).

There is no comment that waives one line. Such a comment would be a new kind of suppression, and unexplained suppressions are one of the things the mod flags.

### When the mod can't tell

It lets the commit through when git can't answer, when the folder is a shell variable, when a file can't be read or when the hook's input isn't JSON. This is the exception `docs/mods.md` already grants humanizer's commit check, for the same reason: it checks style, and a broken style check shouldn't stop work. A Python file that doesn't parse (a syntax error mid-edit, Python 2) skips the syntax-tree rules and still gets the comment rules.

### Files it skips

- Anything outside the languages below.
- `node_modules`, `.venv`, `venv`, `vendor`, `dist`, `build`, `.next`, `__pycache__`, `.superpowers`, session scratchpads.
- Minified and generated files: `*.min.js`, `*.d.ts`, `*_pb2.py`, lock files, and any file whose first five lines say `@generated` or `DO NOT EDIT`.
- Snapshot and fixture folders: `__snapshots__`, `fixtures`, `testdata`.
- The mod's own folder, whose tests quote the patterns.

## Rules

FP is the risk of a false positive: low, medium or high, with the case that causes it.

### Any language

These read comments only. The mod knows the comment syntax for Python, TypeScript, JavaScript, shell, Go, Rust, Java, Kotlin, Swift, C, C++, C#, Ruby, PHP and SQL by file extension, and masks string literals first so a `#` or `//` inside a string is no comment.

| Id | Flags | Strength | FP | Source |
| --- | --- | --- | --- | --- |
| G1 | A placeholder where code should be: a comment such as "rest of the code", "existing code here", "implementation goes here", "unchanged", or a bare `...` after one | strong | Low. A tutorial file that elides code on purpose. | Own |
| G2 | Chat residue in a comment: `Here's the`, `I've added`, `as you requested`, `you're absolutely right`, `as an AI` | strong | Low | Own, from humanizer's chatbot list |
| G3 | A new suppression with no reason: bare `# noqa`, bare `# type: ignore`, `// @ts-ignore`, `@ts-expect-error` with no text after it, `eslint-disable` with no rule or no `--` reason, `# pylint: disable` with no reason, `# pragma: no cover` | strong | Low. A repository whose style allows bare `# noqa`. Its own linter would have to agree. | cloudflare/oxlint-config (bans `@ts-ignore`, wants a description on `@ts-expect-error`), SlopCodeBench `pragma-no-cover-defensive`, the skill's own audit step |
| G4 | A comment that narrates the edit instead of the code: starts with "Added", "Changed to", "Updated to", "Removed the", "Fixed the", "New:", or ends in "(new)" or "(updated)" | weak | Medium. "Fixed-width buffer" is why the pattern needs the article or the colon. | Own |
| G5 | A step-by-step narration comment: "Step 1:", "First, we", "Now we", "Next, we", "Finally, we" | weak | Medium. A numbered algorithm from a paper. | Own |
| G6 | A decorative banner comment: a line of `=`, `-`, `#` or `*` five or more long, with or without a title | weak | Medium. Some codebases use banners by convention. Only new ones are flagged. | SlopCodeBench `section-banner-comment` |
| G7 | An emoji in a comment, or in the string of a `print`, `console.log` or logger call | weak | Medium. A CLI that prints status marks on purpose. | Own |

### Python

These use the standard `ast` module on the whole file and keep the findings whose lines the edit added.

| Id | Flags | Strength | FP | Source |
| --- | --- | --- | --- | --- |
| P1 | `"..." % x` and `"...".format(x)` on a string literal, where an f-string fits | weak | Low. Skipped: bytes, a left side that is no literal (a translated string, a template held in a variable), logging calls, which pass arguments separately and never match. | The talk. ruff UP031 and UP032 |
| P2 | A function that returns `(value, None)` on one path and `(None, error)` on another, and a caller that unpacks `v, err = f()` then tests `err` | weak | Medium. A pair where `None` is an honest value. | The talk. SlopCodeBench `go-style-err-tuple-return`, `tuple-value-err-caller-unpack` |
| P3 | An error swallowed whole: bare `except:` or `except Exception:` whose body is only `pass`, `continue` or `...` | strong | Low. A best-effort cleanup. The honest form names the exception or logs it. | SlopCodeBench `except-pass-silence`. ruff E722, S110 |
| P4 | `except Exception:` that returns a fixed value (`None`, `False`, `[]`, `{}`, `""`), including a function whose whole body is that try | weak | Medium. A parser at a boundary that really wants a default. | SlopCodeBench `except-return-static-sentinel`, `sentinel-fallback-function`, `parse-and-fallback-exception` |
| P5 | `except X: raise` with nothing else in the handler | weak | Low | SlopCodeBench `except-bare-reraise` |
| P6 | Three or more guards of the form `if not isinstance(...): raise` or `if x is None: raise` at the top of one function | weak | Medium. A public entry point that validates its input, which is where such checks belong. | SlopCodeBench `function-with-many-type-guards`, `defensive-isinstance-raise-heavy` |
| P7 | `Any` in a new annotation: `dict[str, Any]`, `Optional[Any]`, `X | Any`, `Callable[..., Any]` | weak | Medium. JSON from outside the program. | SlopCodeBench `generic-with-any`, `union-with-any`, `optional-any`, `callable-any-return` |
| P8 | A function the change made or grew past a limit: cyclomatic complexity over 10, or more than 60 lines. Compared with the function of the same name in HEAD, so an old long function that gains one line stays quiet unless that line crosses the limit. | weak | Medium. A flat dispatch table written as `if` and `elif`. | SlopCodeBench's erosion score (limit 10). ruff C901 |

### TypeScript and JavaScript

Line patterns on `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` and `.cjs`, with strings and comments masked.

| Id | Flags | Strength | FP | Source |
| --- | --- | --- | --- | --- |
| T1 | A type thrown away: `as any`, `: any`, `<any>`, `as unknown as X`, `Record<string, any>`. Skipped in test files (`*.test.*`, `*.spec.*`, `__tests__/`), as Cloudflare's config does. | weak | Medium. A boundary with an untyped library. | anti-slop `no-chained-type-assertions`, `no-unsafe-dictionary-type`. typescript-eslint `no-explicit-any` |
| T2 | An error swallowed whole: `catch {}`, `catch (e) {}` and `.catch(() => {})` with an empty body, on one line or with only whitespace between the braces | strong | Low. The honest form has a comment saying why, and a body with a comment is not empty. | ESLint `no-empty` |

`@ts-ignore` and `eslint-disable` are covered by G3.

### Left out, and why

| Candidate | Why it is out |
| --- | --- |
| A comment that restates the line under it | No fixed rule separates it from a useful comment. Word overlap gets both. |
| Commented-out code (ruff ERA001) | The detector is a heuristic with a high false-positive rate on prose comments that mention code. A candidate for a later version. |
| `console.log` and `print` left behind | Honest in every CLI, and this repository's `pipeline.mjs` is one. |
| Module mocking, `vi.mock` and `jest.mock` (anti-slop `no-module-mocking`, Factory's jest rules) | A policy on how to test, which each repository should choose in its own linter. |
| `typeof` checks at run time, `unknown` parameters and returns (anti-slop) | They need the type checker to be right. |
| Factory's file layout rules | Specific to one codebase. |
| The other 180 SlopCodeBench rules (`len(x) == 0`, `for i in range(len(x))`, `d.get(k, None)` and the like) | Real, small and already in ruff's SIM, C4, PLR and UP sets. A repository gets them by selecting those sets, with autofix. Repeating them here would make every edit noisy. |
| Imports inside a function | Often right: a cycle, an optional dependency, start-up time. |
| Complexity limits for TypeScript | Counting branches without a parser means matching braces through strings, templates and JSX. ESLint's `complexity` rule does it properly. |
| Duplicate code | Needs the whole repository, which a check on added lines doesn't read. |

The first version has 17 rules, 5 of them strong (G1, G2, G3, P3, T2).

## Structure

The mod uses Python command hooks, like humanizer and guards. `docs/mods.md` says to write new mods in TypeScript, and this design asks for an exception on two grounds: Python's standard `ast` module gives exact Python rules with nothing to install, and the code that works out what a commit takes already exists in Python inside humanizer. `docs/mods.md` gets a paragraph for the third Python mod.

```text
plugins/slop-guard/
├── .claude-plugin/plugin.json
├── hooks/hooks.json            # PostToolUse Write|Edit|MultiEdit, PreToolUse Bash with "if": "Bash(git *)"
├── hooks/slop_guard.py         # entry point: post, commit, diff, file
├── hooks/commit_scope.py       # which files and added lines a commit takes (see below)
├── hooks/source_text.py        # language by extension, skipped paths, string and comment masking
├── hooks/rules/__init__.py     # the Rule and Finding types and the list of rules
├── hooks/rules/comments.py     # G1 to G7
├── hooks/rules/python_ast.py   # P1 to P8
├── hooks/rules/typescript.py   # T1, T2
└── tests/test_*.py             # one file per module
```

A rule is a record with an id, a strength, the languages it applies to, the message the model reads and a function from source text to findings (line, matched text). The entry point knows nothing about any single rule, and a new language is one new module and its entry in the list.

### A decision for the owner: the commit code

Humanizer's `humanizer_check.py` is one 980-line file. About 450 of those lines have nothing to do with prose: they split a shell command into steps, follow `cd` and `git -C`, read `git commit` and `git add` options, and ask git which lines the commit adds. slop-guard needs exactly that. Each plugin installs as its own folder, so one plugin can't import from another.

| Option | What it takes | Cost |
| --- | --- | --- |
| 1. Extract and copy (recommended) | First a refactor of humanizer with no change in behaviour: the commit code moves to `hooks/commit_scope.py`, and humanizer's tests pass untouched. slop-guard carries an identical copy, and a test in each mod fails when the two files differ. | A refactor of a well-tested file before any new feature. A fix to the shared file has to bump both mods' versions. |
| 2. Put the code rules inside the humanizer plugin | A second entry point in `plugins/humanizer/hooks/`, sharing the commit code by plain import. No copy. | One plugin, one version and one switch for prose and code, under a name that says prose. Turning off code checks turns off prose checks. |
| 3. New mod with no commit hook | Write-time feedback and the `diff` command only. Each repository adds the `diff` command to its check script, and check-gate does the refusing. | No refusal in a repository without a check script, which is where the mod is needed most. A file written through a Bash heredoc is never seen there. |

Writing the commit code a second time from scratch is not on the list. It took humanizer many rounds to get right, and a second version would drift.

Option 1 is recommended because it keeps the two rule sets apart, keeps the refusal in every repository, and leaves one tested copy of the hard part. The refactor is the "stop and say so" case from the owner's rules, which is why the build waits for this answer.

One thing to settle while building option 1: humanizer's helper returns added text per file, and slop-guard needs line numbers too, since the Python rules run on the whole file and are filtered by line. The shared function will return `(line number, text)` pairs and humanizer will drop the numbers.

### Finding the added lines on write

For Edit and MultiEdit the hook finds `new_string` in the file on disk, as humanizer's `in_context` does, which gives the line range. For Write it compares the new content with the file in HEAD when git tracks it, and takes the whole file when it is new. If the PostToolUse payload of the pinned Claude Code version carries the patch itself, the build will use that and drop the search. That needs a look at a real payload before choosing, and the test fixtures will hold one.

## Messages

On write, one block per file:

```text
slop-guard on store.py: lines you just added break these rules. Fix them now, or leave one that is deliberate and say why in your reply.
- store.py:41 [P3 strong] bare except that only passes. Catch the exception you expect, or let it raise.
- store.py:58 [P1] "%s" formatting on a literal. Use an f-string.
```

On commit:

```text
slop-guard: this commit adds lines that break a strong rule. Fix them, stage the file again and run the commit again. Prefix SLOP_OK=1 only when the line is deliberate.
- src/api.ts:12 [T2] empty catch block. Handle the error or say in a comment why it is safe to drop.
```

At most eight findings are shown, then a count of the rest, as in humanizer.

## Test plan

`scripts/check-mods.sh` already runs `tests/test_*.py` for a Python mod and fails a mod without tests.

- Each rule has one test file section with: code that must be flagged, the near misses from the FP column that must pass (a translated string for P1, "Fixed-width buffer" for G4, a `catch` with a comment for T2, a `#` inside a string for every G rule), and a check that the reported line number is right.
- `source_text`: masking of strings, template literals, triple-quoted strings and block comments per language, and each skipped path.
- Added lines only: a file with an old violation and a new clean edit reports nothing, on write and on commit.
- Commit mode against real temporary git repositories, as `test_humanizer_commit.py` does: staged file, `-a`, a named path, `git add` earlier in the command, `cd` and `git -C`, a commit with only weak findings (passes), `SLOP_OK=1`, and each fail-open path (no repository, a folder in a variable, input that isn't JSON).
- Python that doesn't parse: syntax-tree rules skipped, comment rules still run, no crash.
- P8 against HEAD: an old long function plus one line stays quiet, and a function that crosses the limit is flagged.
- The copy check for `commit_scope.py`, if option 1 is chosen. Humanizer's existing 1,300 lines of tests are the proof that its refactor changed nothing.
- A corpus run before release: the `diff` command over the last 50 commits of andres-skills, boe-agent, longtail and warhammer. Every finding gets read. A strong rule that fires on honest code is fixed or demoted to weak, and the counts go in the pull request. This is how the FP column above gets replaced by numbers.
- By hand in a session with the mod loaded through `--plugin-dir`: write a Python file with a swallowed exception and see the feedback, then try to commit it and see the refusal, then commit with `SLOP_OK=1`.

## Build order, once approved

1. Refactor humanizer: extract `commit_scope.py`, bump its version, tests unchanged (option 1 only).
2. slop-guard with `source_text`, the rule list, G1 to G7, the `post` and `file` modes.
3. Python and TypeScript rules.
4. The `commit` and `diff` modes, the copy check.
5. Corpus run, then the README row, the marketplace entry (`Mod: ...`), the `docs/mods.md` paragraph, and a line in the `software-factory` skill's audit table pointing at the mod.

One pull request for step 1 and one for the rest.

## Open questions for the owner

1. Which option for the commit code: 1 (extract and copy, recommended), 2 (inside humanizer) or 3 (no commit hook)?
2. Is `slop-guard` the name, and `SLOP_OK=1` the prefix?
3. Is the strong list right: G1 placeholder, G2 chat residue, G3 bare suppression, P3 and T2 swallowed errors? Everything else only advises.
4. P8's limits of complexity 10 and 60 lines are SlopCodeBench's threshold and a guess. longtail uses 5 in its own ruff config. A different number?

## As built (2026-12-20)

The first version ran over every tracked code file of ten of the owner's repositories and over the lines added by the last 50 commits of andres-skills, boe-agent and warhammer (longtail has two commits). That changed six things.

| Design | Built | Why |
| --- | --- | --- |
| G1 matched placeholder words anywhere in a comment | Each shape has to be the whole comment or its first words | It refused honest comments: "...and the same printed row", "Other content stays ignored, and must not be read again". A strong rule can't do that. |
| G3 flagged every `# pragma: no cover`, and `# pylint: disable` with no reason | `# pragma: no cover - reason` passes. Pylint comments are not read. | boe-agent writes the reason after the pragma. No fixed rule tells a pylint reason from a rule name. |
| G6 flagged every new banner | A file that already has a banner on a line the change didn't add keeps its convention | The ten repositories hold about 600 banners. They are the owner's habit in tests and data files. |
| G7 flagged every dingbat | Pictographs and nine older marks such as the green check and the red cross | A comment named a dialog's close button with a plain cross. |
| P7 flagged `Any` anywhere inside an annotation | Only `Any` in a union or an `Optional` | 219 hits on `dict[str, Any]` for JSON, 125 of them in local-jev. `Optional[Any]` and `X | Any` are the forms that are always wrong. |
| T2 covered `.catch(() => {})` as a strong rule | That form is a new weak rule, T3 | `res.body?.cancel().catch(() => {})` in issue-pipeline drops a rejection on purpose. |

So there are 18 rules, 5 of them strong.

After those changes the rules found nothing strong in the ten repositories. Over the commit history they reported 14 findings in about 20,000 added code lines: nine functions that crossed a size limit, four banners in new files and one `%` format. That measures how little the rules bother honest code. It says nothing about how much slop they catch, since these repositories were already cleaned by hand, and the tests are the only proof that each rule fires.

Two more differences from the text above:

- The lines an edit adds are worked out from the tool's input alone. For Edit and MultiEdit the old and new strings are compared line by line and the new string is found in the file. For Write the file is compared with HEAD. The patch in the hook's payload is not read, so the mod doesn't depend on a field the hook documentation doesn't promise.
- `scripts/check-mods.sh` refused any mod whose files name a `@ts-` comment. That rule is about TypeScript mods, so it now applies to them only.

### After an independent review

A reviewer tried to break the strong rules on realistic code before the pull request was merged. It found no blocker and these faults, all fixed with a test each:

- A `git mv` of a file was refused for the lines the file already had, because git showed the new path as wholly added. A moved file's old lines no longer count, on commit and in `diff`. How a move is recognised changed once more afterwards, described under "After the first fix for moved files".
- When git could not make the diff in a repository that has commits, the whole file was checked, so old lines could refuse a commit. Those files are now let through. A whole file is read only when it is new or the repository has no commit yet.
- G1 still read honest comments as placeholders: a spread in a doc comment (`...rest props are forwarded`), "Existing keys are left unchanged", "The payload is truncated for brevity before logging". The stand-in word now needs a space after the ellipsis, and the other shapes need a word for code (code, imports, methods and the like) and take the whole comment.
- G2 flagged "Here is the new state after the reducer runs". The phrase now needs a noun such as code, version or function after it. A bare "I fixed" has to open the comment, since warhammer writes "(I fixed, OLD-77)" about a column named I.
- G3 flagged a sentence that names a directive, and a `# type: ignore` followed by a second comment giving the reason. The directive now has to open the comment, and a comment after it counts as the reason.
- T2 flagged a method named `catch` with an empty body, common in test doubles. A catch clause now has to follow a closing brace.
- P3 flagged a catch-all with a comment saying why, which T2 allows. Both now accept a comment inside the handler.
- The scanner read `/*` inside a JavaScript regex as the start of a comment, three backticks in a regex as an open template, and the body of a shell heredoc as shell. Each could turn later lines inside out. It also now knows `"""` text blocks in Java, Kotlin, Swift and C#, and Rust's `r#"` strings.
- A Write to a long tracked file compared it with HEAD in Python, which took over a second on a 3,400-line file. Git does that diff now.
- `SLOP_OK=1` anywhere in the command passed the commit, a message that mentions it included. It has to stand in front of the `git commit`.
- On write, the folder was dropped from the path, so a file under `__tests__/` was not known as a test file.

The same review found comments the strong rules missed, now caught: "rest of code", "(existing code)", "... keep existing code", "Keep the rest unchanged", and chat residue written with a curly apostrophe.

Known and left: an Edit whose new text also appears elsewhere in the file reports those other places too, which only affects the advice on write. On Python 3.9, which macOS ships, a file that uses `match` does not parse, so the Python rules skip it and the comment rules still run.

### After the first fix for moved files

The fix above dropped any finding whose line also stood in a file the same change removed. Code repeats short lines such as `except Exception:` across files, so deleting one file with a swallowed exception let a new one through in an unrelated file. The owner's review of the session found it before the merge.

A move is now recognised file by file. A flagged file that the base commit does not have is compared with each removed code file. It counts as that file under a new name when at least half of the longer file's lines are in both, indent and blank lines aside, which is how git scores a rename. The file is then checked on the lines its old copy did not have. A removed file stands for one new file, the one it matches best, so a second copy is new code. Git's own rename detection is not used because the hook runs before a `git add` in the same command, when the new file is still untracked.

What this leaves: code moved out of a deleted file into a file that already existed counts as added, and a small file pasted into a much larger new one does too. Both refuse the commit when the lines break a strong rule, and `SLOP_OK=1` passes them. A near copy of a deleted file under a new name is treated as a move, as git would treat it.

Three smaller changes went in with it. A git that times out is no longer read as a repository with no commits, which would have had whole files checked; only git answering that there is no HEAD counts. A Write that git cannot compare with HEAD still gets no advice, and now says so on stderr. The `# noqa: E402` comments in `hooks/slop_guard.py` are gone, since ruff allows imports after a `sys.path` line; the two in `tests/helpers.py` are needed and carry their reason.

P8 keeps the limits of complexity 10 and 60 lines, which the owner has not confirmed. They are two constants at the top of `hooks/rules/python_ast.py`.

Not done: the line in the `software-factory` skill's audit table pointing at this mod. The skill is not on main yet.
