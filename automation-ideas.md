# Automation ideas from the SDLC - Forward sessions

Taken on 2026-11-06 from the eight sessions in the group. The status column says where each idea stands in my setup on that date.

## The loop I work in

1. Start from an issue or a short spec. For anything bigger than a small fix, run `superpowers:brainstorming` and then `superpowers:writing-plans`.
2. Work in a worktree, test first.
3. The repo's `scripts/check.sh` defines done. The check-gate mod reruns it after code changes and refuses `git commit` while it fails.
4. The guards stop the accidents that already happened once: discarding uncommitted work, hiding a failed test run behind a pipe, writing in `/tmp`, and merging a stacked pull request into the wrong base.
5. Before the pull request, run `/confession-box` and `/code-review`.
6. Open the pull request with Auto-fix on. A second session reviews it and posts comment-only findings. I merge.
7. Run `/retro`. Each finding becomes a line in `scripts/check.sh`, a guard rule, or a gotcha in the repo's `AGENTS.md`.

Something new enters the setup only after a real run showed the need for it. A skill stays only if it beats a run without it, which `claude plugin eval` reports as two columns.

## Ideas and where they stand

| Idea | Source | Status | Next step |
|---|---|---|---|
| Enforce with code. `CLAUDE.md` and skill text are advice the model may skip | Nisi, LinkedIn tips | In use: guards, check-gate, humanizer | boe-agent has `scripts/check.sh` since pull request 1 was merged. local-jev, ai-digest and andres-skills still have none |
| The harness runs the check and writes the evidence. The agent never does | Nisi and Proser | In use for commits, through check-gate | Same as above |
| Measure a skill against a run with no skill before keeping it | Nisi | Not done | `claude plugin eval` on confession-box and cleanup |
| Keep handwritten gotchas from real failures and drop step recipes | Nisi | Partly: `/retro` has 37 uses | Gotchas go in each repo's `AGENTS.md` |
| One pass or fail reviewer per property. Any failure blocks | Uber AutoClean | Not done | Try it after a review misses something real |
| A fixer that can only edit certain files, so it cannot make tests pass by changing production code | Uber AutoClean | Not done | Subagent definitions with path limits. `~/.claude/agents` is empty |
| Deterministic tools wherever a mistake would go unnoticed | Uber AutoClean | In use: guards and check scripts | The four guards are one plugin, `guards@andres-skills`, installed on 2026-11-06 |
| Reviewer on a different model from the builder | Greptile, pipeline sessions | Used now and then | Make it the rule for the second-session review |
| Three reviewer verdicts: accepted, revise, a human decides | Warp | Built in claude-pipeline, never run | Decide after the comparison run |
| New tests must fail on the base commit | Osmani, Warp | Built in claude-pipeline, never run | Decide after the comparison run |
| Findings about code the pull request did not change are listed and never block | Anthropic code review article | Drafted in an uncommitted amendment | Move the draft out of the session folder |
| A finding names the whole class of a bug, so the fix covers every instance | Anthropic code review article | Same draft | Same |
| The pull request says how to revert it and what the checks do not cover | Anthropic code review article | Not done | Add both lines to my pull request text |
| A human merges. A job with no AI in it decides when a pull request is ready | Warp, Stripe | merge_guard in use. The ready job has never run | Decide after the comparison run |
| Hand-offs through committed files, with a ledger for long runs | Pipeline sessions | In use. It carried the builds through five usage-limit stops and six compactions | None |
| A second model reviews the design before any code is written | Pipeline sessions | In use | None |
| Model tier by task difficulty | Pipeline sessions | In use, written in the global `CLAUDE.md` | None |
| Fetch what the request links to before the run starts, and give each agent a small tool set | Stripe | Fetching is built in pipeline Phase 2b, never run | Parked |
| Flow control in code: a short script around `claude -p`, or GitHub Actions as the state machine | Nisi, options map of 19 October | Not done | Only after the comparison run |
| Decision models (Jev) for cheap yes or no checks | SwirlAI post | Parked. It belongs to local-jev | None |
| Install AI-DLC or ECC | AWS, affaan-m | Rejected. Both duplicate superpowers and the pipeline | None |
| `skill-comply` from ECC, to test whether a skill is followed | ECC | Rejected as it is. Its test runs get an unrestricted shell | Use `claude plugin eval` |

## What already runs

The `/linear` command in the warhammer repo is the one pipeline that has run on real issues. It reads the Linear issue, makes a worktree, builds test first, runs the type check and tests, checks the live preview, merges, and reports back to Linear. Any wider automation should grow from it and from the loop above.

## Lessons from building claude-pipeline

- A guard written as a list of forbidden commands was bypassed four times in review. It held once it became a short list of allowed command shapes. Even then it is a seatbelt, and the real limits are a scoped token and branch protection.
- Tests that match words in a skill file pass while the skill misbehaves. So do fixtures written by the same agent that wrote the checker.
- Plan code that was never run before the plan was committed needed a fix round on nine of twelve tasks.
- A second reviewer of a different kind finds different bugs. Osmani cites four AI reviewers over 146 pull requests, where 93% of the flagged places were caught by only one of them.
- For unattended runs on a rented sandbox, Modal can limit outgoing traffic to named hosts, which contains a run that a hostile issue has hijacked.

## The decision that is still open

claude-pipeline has about 140 commits and no run on a real issue. One comparison settles it: the same small boe-agent issue done once with plain Claude Code and once with `/claude-pipeline:ship`, recording time, tokens, whether the tests really ran and what I had to correct. The pipeline is kept, shrunk or shelved on that result.

## Sources

- Nick Nisi, "How I deleted 95% of my agent skills": https://ai.engineer/talks/vy7o1g2iHY8-pruning-agent-skills and https://nicknisi.com/posts/case-statement/
- Nick Nisi and Zack Proser, "Teach Your Agent to Prove It's Done": https://www.youtube.com/watch?v=q4WC4TowkBo
- Uber, AutoClean: https://www.uber.com/us/en/blog/ai-code-cleanup/
- Anthropic, code review: https://claude.dev/blog/solving-code-review-at-anthropic/
- Addy Osmani, agentic code review: https://addyosmani.com/blog/agentic-code-review/
- Greptile talk by Daksh Gupta: https://www.youtube.com/watch?v=4UtrRVtUN_g
- Warp factory, from the newsletter at https://archive.codenewsletter.ai/2106510336
- Stripe Toolshed and minions: two stripe.dev posts by Alistair Gray, February 2026
- AI-DLC: https://github.com/awslabs/aidlc-workflows
- ECC: https://github.com/affaan-m/ECC
- Sandcastle: https://github.com/mattpocock/sandcastle
- SwirlAI post on decision models, and the course repo https://github.com/decodingai-magazine/building-a-coding-agent-from-scratch-course
