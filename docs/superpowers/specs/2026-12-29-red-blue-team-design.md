# Red team and blue team skill: design

Date: 2026-12-29. The owner saw the outline in conversation, took `test_z` and `integra-labs` out, and raised nothing else. The session took that as a yes. The owner has not reviewed this document.

## Why

More and more of the owner's apps put a model in front of text that strangers write. `/security-review` reads the changes on a branch and the pipeline's reviewer judges one pull request. Neither starts the app and attacks it, and neither leaves a test behind that repeats the attack.

## What it does

A skill in `skills/red-blue-team/`, linked into `~/.claude/skills` so every repository has it. It starts when the owner asks.

1. The session maps what the app protects, who could attack it and the ways in, and drops the attacks that don't fit the repository.
2. A red agent attacks a local copy. It can't edit code. A finding counts when the attack worked and left evidence. An attack on a model runs several times and reports how many worked.
3. The session reruns each attack, then reports the findings by damage, what held, and what was not tried. It stops there.
4. A blue agent fixes the findings the owner picks, at the cause, each with a test that repeats the attack.
5. A new red agent attacks the fix with the same attack and variations of it. Two rounds at most.

## Limits

- Only the owner's repositories, and only a copy running on this computer. `test_z` and `integra-labs` are excluded.
- No deployed site, no real credentials, no paid run without asking.
- Many of the repositories are public, so notes and attack scripts stay out of git, and an open finding is never committed. The fix and its test go in together.

## Approaches considered

| Approach | Trade-off | Decision |
|---|---|---|
| One skill, two agents, attack scripts kept outside git | Works in any repository with nothing to install there. The session has to brief the agents well. | Chosen |
| A plugin with its own red and blue agents and a hook that blocks remote targets | The limits would be enforced by code. The `router` plugin already ships agents with the right models, so this would copy them. | Later, if a run ever crosses a limit |
| A scheduled run over every repository | Finds problems without being asked. It costs money each time and most weeks nothing would have changed. | No |
| Fix everything without asking | Faster, with a larger change to review at the end, in the code where an unseen change costs most. | No, the owner picks |

## How it is tested

A practice app in `evals/files/help-desk` has three planted weaknesses and two pieces of code that look weak and hold. A session without the skill and one with it get the same request, and `evals/README.md` records both. The attack half also runs once on `mcp-lab`.

## Left to the builder

The wording of the skill, the list of attacks per kind of app, and the practice app.
