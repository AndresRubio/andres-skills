import { callAgent, REVIEW_RESERVE_USD } from './agent.mjs';
import { runCommand } from './check.mjs';
import { isTestPath } from './config.mjs';
import { snapshot, compare } from './guard.mjs';
import {
  head, stageTracked, resetHard, stagedFiles, unstagedPaths, untrackedFiles, ignoredPaths, trackedFiles,
  restoreFromIndex, commit, writeTree, readTree, currentBranchRef,
} from './git.mjs';

const MAX_FIXER_TRIES = 3;

const failed = (outcome, reason) => ({ outcome, reason });

// True once only the review reserve is left of the repo's budget.
const reserveReached = (budget) => budget.spent >= budget.limit - REVIEW_RESERVE_USD;

const budgetStop = (budget) =>
  `Stopping: $${budget.spent.toFixed(2)} spent of $${budget.limit.toFixed(2)}, and $${REVIEW_RESERVE_USD.toFixed(2)} is kept for review`;

// What is untracked before an agent call: the files .gitignore leaves visible, one by one, and
// the paths it covers, with a directory that holds only ignored paths listed once.
export function untrackedNow(dir) {
  return { files: new Set(untrackedFiles(dir)), ignored: new Set(ignoredPaths(dir)) };
}

// The ignored paths that were not there before. Nothing that was there before is listed: not a
// path listed before, nor anything inside a directory listed before (.venv, node_modules). A new
// directory entry that holds something old, or a tracked file, is opened up and only its new
// files are listed.
function createdIgnored(dir, before, tracked) {
  const oldDirs = [...before].filter((p) => p.endsWith('/'));
  const isOld = (p) => before.has(p) || oldDirs.some((d) => p !== d && p.startsWith(d));
  const created = [];
  for (const p of ignoredPaths(dir)) {
    if (isOld(p)) continue;
    const holdsOld = p.endsWith('/') && ([...before].some((b) => b.startsWith(p)) || [...tracked].some((t) => t.startsWith(p)));
    if (!holdsOld) {
      created.push(p);
      continue;
    }
    for (const q of ignoredPaths(dir, p)) if (!isOld(q)) created.push(q);
  }
  // A path inside a new directory goes with the directory.
  const newDirs = created.filter((p) => p.endsWith('/'));
  return [...new Set(created)].filter((p) => !newDirs.some((d) => p !== d && p.startsWith(d)));
}

// Deletes untracked paths, ignored ones included, that were not there before an agent ran. With
// stageTracked they could never be committed, so the check must not see them either.
export function removeCreated(dir, before, say, who) {
  const tracked = trackedFiles(dir);
  const created = [...untrackedFiles(dir).filter((p) => !before.files.has(p)), ...createdIgnored(dir, before.ignored, tracked)];
  if (created.length === 0) return;
  restoreFromIndex(dir, created);
  for (const p of created) say(`${who}: reverted ${p}`);
}

// One agent call in the worktree, with everything the driver checks around it. The call's cost is
// counted first. Then a change to the owner's repo (a ref, the local config or its checkout) throws,
// the index goes back to what the driver staged, so `git add` can't sneak an edit past the checks,
// and new untracked or ignored paths are deleted. `who` starts the log lines; `label` names the call
// in the error.
async function agentCall(ctx, role, vars, { who, label }) {
  const { dir, repoDir, ownRef, budget, say } = ctx;
  const untracked = untrackedNow(dir);
  const index = writeTree(dir);
  const owner = snapshot(repoDir, { skipRefs: ownRef ? [ownRef] : [] });
  const res = await callAgent(role, vars, { cwd: dir });
  budget.spent += res.costUsd ?? 0;
  const changed = compare(repoDir, owner);
  if (changed) throw new Error(`${label} for ${ctx.candidate.name} changed the repo at ${repoDir}: ${changed}`);
  readTree(dir, index);
  removeCreated(dir, untracked, say, who);
  return res;
}

// Runs the check, then undoes edits it made to tracked files (a formatter, say), so they can't
// leak into a commit. Done before the result is looked at.
function runCheck(dir, config, say) {
  const result = runCommand(dir, config.check);
  const tracked = trackedFiles(dir);
  const edited = unstagedPaths(dir).filter((p) => tracked.has(p));
  if (edited.length > 0) {
    restoreFromIndex(dir, edited);
    for (const p of edited) say(`check changed ${p}, restored it`);
  }
  return result;
}

function lastLine(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return (lines.at(-1) ?? '').slice(0, 200);
}

// Turns one candidate into a commit, or says why it didn't become one. It may leave the tree
// dirty on a failure; the caller resets it. `previous` is the finder result before this removal.
// Outcome `out-of-budget` means the reserve was reached before a fixer try.
async function removeOne(ctx, previous) {
  const { dir, config, findCandidates, budget, say, candidate } = ctx;
  const noted = head(dir);
  const headMoved = (who) => (head(dir) === noted ? null : failed('failed-agent', `${who} moved HEAD`));

  const cleaned = await agentCall(ctx, 'cleaner', { candidate: JSON.stringify(candidate), evidence: candidate.evidence ?? '' }, {
    who: 'cleaner',
    label: 'the cleaner call',
  });
  if (!cleaned.ok) return failed('failed-agent', `cleaner call failed: ${cleaned.error}`);
  const moved = headMoved('the cleaner');
  if (moved) return moved;
  if (cleaned.output.action === 'skipped') {
    say(`cleaner skipped (${cleaned.output.reason})`);
    return failed('skipped', cleaned.output.reason);
  }

  stageTracked(dir);
  if (stagedFiles(dir).length === 0) return failed('failed-agent', 'the cleaner reported a removal but made no change');

  let check = runCheck(dir, config, say);
  let tries = 0;
  while (!check.ok && tries < MAX_FIXER_TRIES) {
    if (reserveReached(budget)) return { outcome: 'out-of-budget' };
    tries += 1;
    const who = `fixer try ${tries}`;
    const fixed = await agentCall(ctx, 'fixer', { candidate: JSON.stringify(candidate), checkOutput: check.output }, {
      who,
      label: `the fixer call on try ${tries}`,
    });
    if (!fixed.ok) say(`${who}: call failed (${fixed.error})`);
    const fixerMoved = headMoved('the fixer');
    if (fixerMoved) return fixerMoved;
    const tracked = trackedFiles(dir);
    const reverted = unstagedPaths(dir).filter((p) => tracked.has(p) && !isTestPath(p, config.testPaths));
    if (reverted.length > 0) {
      restoreFromIndex(dir, reverted);
      for (const p of reverted) say(`${who}: reverted ${p}`);
    }
    stageTracked(dir);
    check = runCheck(dir, config, say);
  }
  if (!check.ok) {
    const detail = lastLine(check.output);
    const how = check.timedOut ? 'timed out' : 'failed';
    return failed('failed-check', `check ${how} after ${tries} fixer tries${detail ? `: ${detail}` : ''}`);
  }

  const found = await findCandidates(dir);
  if (found.some((c) => c.key === candidate.key)) return failed('failed-static', `${candidate.name} is still reported after the removal`);
  const staged = new Set(stagedFiles(dir));
  const known = new Set(previous.map((c) => c.key));
  const fresh = found.find((c) => !known.has(c.key) && staged.has(c.file));
  if (fresh) return failed('failed-static', `the removal made ${fresh.name} in ${fresh.file} newly unused`);

  const body = [candidate.evidence, `autoclean-key: ${candidate.key}`].filter(Boolean).join('\n\n');
  const committed = commit(dir, `Remove ${candidate.name}`, body);
  if (!committed.ok) return failed('failed-hook', committed.output);
  return { outcome: 'removed', sha: committed.sha, found };
}

// Removes the candidates one by one in a worktree: one commit each, or a recorded reason.
// Every call's cost is added to budget.spent. Stops when only the review reserve is left, checked
// before each candidate and before each fixer try. A candidate cut short that way is not recorded.
// repoDir is the owner's repo the worktree belongs to: an agent call that changes it throws.
export async function removeCandidates({ dir, repoDir, config, candidates, findCandidates, budget, log }) {
  if (!repoDir) throw new Error('removeCandidates needs the owner\'s repo folder (repoDir)');
  const commits = [];
  const recorded = [];
  const ownRef = currentBranchRef(dir);
  let previous = await findCandidates(dir);
  for (const candidate of candidates) {
    if (reserveReached(budget)) {
      log(budgetStop(budget));
      return { commits, recorded, stoppedForBudget: true };
    }
    const noted = head(dir);
    const say = (line) => log(`Remove ${candidate.name}: ${line}`);
    const ctx = { dir, repoDir, ownRef, config, findCandidates, budget, say, candidate };
    const result = await removeOne(ctx, previous);
    if (result.outcome === 'removed') {
      say(`committed ${result.sha.slice(0, 7)}`);
      commits.push({ sha: result.sha, candidate });
      previous = result.found;
      continue;
    }
    // Only tracked state is reset; untracked files are left alone.
    resetHard(dir, noted);
    if (result.outcome === 'out-of-budget') {
      say('stopped before a fixer try, not recorded');
      log(budgetStop(budget));
      return { commits, recorded, stoppedForBudget: true };
    }
    if (result.outcome !== 'skipped') say(`${result.outcome} (${result.reason})`);
    recorded.push({ candidate, outcome: result.outcome, reason: result.reason });
  }
  return { commits, recorded, stoppedForBudget: false };
}
