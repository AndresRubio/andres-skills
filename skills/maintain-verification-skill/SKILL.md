---
name: maintain-verification-skill
description: "Audits a project's verify skill and feature map against the app as it is now, drives every feature live, and opens at most one pull request of fixes."
disable-model-invocation: true
---

# Maintain a verification skill

A feature map goes stale as soon as the app changes. This is the upkeep pass for a skill made by `/create-verification-skill`, or any project-local verification skill with launch and drive sections and a feature map. The unit of rigor is the feature: read every feature file against the source and drive every feature live, without turning each bullet into a separate test.

## Outcomes

End with one of three outcomes and say which. The pass is clean when every feature got source and live coverage and nothing needs changing; there is then no branch and no pull request. It is changed when one pull request carries proven corrections to the skill, its map or its harness. It is blocked when coverage couldn't finish or a proven fix couldn't ship safely, and you then say exactly what blocked it.

## What you may edit

Only the verification skill's own folder: its SKILL.md, `features/`, and the helper scripts it owns. Never edit product code in this pass. When the map describes something the app no longer does, it is either drift in the map (fix the map) or a regression in the app (report it, and don't cover it up in the docs).

## The pass

0. Find the skill. Look under `.claude/skills/verify-*/` for a skill with launch and drive sections and a feature map. If there are several, ask which one. If there is none, stop and point at `/create-verification-skill`.

1. Check the index. Read `features/README.md` and list the files beside it. Fix entries that are missing, extra, duplicated or point at nothing.

2. Read the source, one feature per subagent. Start one read-only subagent per feature file, all in one message so they run in parallel. Name the model and effort on each call: sonnet at medium effort. Use an agent type without edit tools when there is one. Each one explains how its feature works from the source, flags likely drift with file and line citations, and returns one live recipe. They never drive the app and never edit files. Each returns: feature summary, source entry points, likely drift (or "none"), one recipe.

3. Reconcile. Make sure every feature file got a summary back. Group the recipes so the live pass needs as few app states as possible: recipes that chain cleanly share one instance, and a recipe that needs the map's baseline gets a fresh one, as the map's driving conventions say. Spot-check the drift they cite; don't re-prove clean claims. Then look through the commits since the skill last changed for user-facing surfaces the map lacks. Call one missing only with a concrete source path. A missing feature has no file and so got no reader: read its source yourself, or start one more reader for it, and write its feature file in the map's format before the live pass.

4. Drive every feature live. This step runs even when the source looks clean. You do all the driving yourself, following the skill's own launch model: one long-lived instance driven in sequence for a server or UI, or a fresh isolated session per drive for a short-lived CLI. The skill's Launch section decides which. Drive every feature at least once, and keep three rules for the whole pass:
   - Never drive an instance you haven't health-checked since it last surprised you. Run doctor before the first drive, on each fresh session, and after any failed drive. When doctor can't see the problem (a stuck UI on a healthy process), reset to a known state or relaunch.
   - Evidence collected so far survives every cleanup. Check it at its named location instead of assuming.
   - Nothing a drive started outlives its use. Clean up after a failed attempt whether the session is stuck, finished or shared. For a shared instance, clean what you created and leave the instance.

   A doctor failure caused by drift in the skill is drift: fix it within what you may edit, restart only what the fix affected, and retry once before calling the pass blocked. A feature you can't reach counts as verified-unreachable only with the concrete prerequisite (sign-in, entitlement, OS, outside state) and the route you tried. If the map doesn't mention that prerequisite, that is drift too. Re-drive any harness fix live before it ships, and drive every recipe step you wrote or changed exactly as written, from the state its preconditions name, before it ships. Tear everything down after the last drive, re-proofs included, and keep the evidence.

   Journeys the skill marks as costing money run in their fake or offline mode unless the user asked for real calls.

5. Sort what you found. A wrong or missing description from the user's side is drift in the map: fix it. Behavior that works but the harness can't drive is a harness gap: fix it, with scripts executable and their calls written in the skill. Behavior that is actually broken is a product bug: write it up for the user and keep it out of this pull request. When the bug is new, leave its recipe step expecting the intended result, so the step fails until the app is fixed, and name that failing step in your report and in the pull request body. Don't rewrite the step to match the broken behavior. A bug that `/create-verification-skill` already recorded in a feature's `Gotchas` stays there while the app still has it; once the app is fixed, the stale entry is drift.

6. Ship or stop. For changed: re-read every file you changed, commit on a new branch (`verify-<app>/upkeep-<date>` unless the repo names branches another way), and open one pull request with the corrections. Its body lists each correction with the commit that caused it and the live evidence, then the product bugs left out of it. Don't merge it. For clean or blocked: no pull request; report the outcome and the coverage plainly.

Keep short run notes (features covered, unreachable prerequisites, confirmed drift, outcome) in the session scratchpad. Don't commit them.

## Credit

Adapted from `maintain-verification-skill` in [pstack](https://github.com/cursor/plugins/tree/main/pstack) by Lauren Tan (MIT License, see [LICENSE](LICENSE)), changed for Claude Code: skills live in `.claude/skills/`, the source readers run on a named model and effort, and journeys that cost money default to their fake mode.
