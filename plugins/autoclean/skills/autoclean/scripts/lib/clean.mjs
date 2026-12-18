import { callAgent, REVIEW_RESERVE_USD } from './agent.mjs';
import { runCommand } from './check.mjs';
import { isTestPath } from './config.mjs';
import { head, stageTracked, resetHard, stagedFiles, unstagedPaths, trackedFiles, restoreFromIndex, commit } from './git.mjs';

const MAX_FIXER_TRIES = 3;

const failed = (outcome, reason) => ({ outcome, reason });

const untrackedPaths = (dir) => {
  const tracked = trackedFiles(dir);
  return unstagedPaths(dir).filter((p) => !tracked.has(p));
};

// Deletes untracked files that were not there before an agent ran, whatever their path. With
// stageTracked they could never be committed, so the check must not see them either.
function removeNewUntracked(dir, baseline, say, who) {
  const created = untrackedPaths(dir).filter((p) => !baseline.has(p));
  if (created.length === 0) return;
  restoreFromIndex(dir, created);
  for (const p of created) say(`${who}: reverted ${p}`);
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
async function removeOne({ dir, config, findCandidates, budget, say }, candidate, previous) {
  const noted = head(dir);
  const spend = (res) => {
    budget.spent += res.costUsd ?? 0;
  };
  const headMoved = (who) => (head(dir) === noted ? null : failed('failed-agent', `${who} moved HEAD`));

  const untrackedBeforeCleaner = new Set(untrackedPaths(dir));
  const cleaned = await callAgent('cleaner', { candidate: JSON.stringify(candidate), evidence: candidate.evidence ?? '' }, { cwd: dir });
  spend(cleaned);
  removeNewUntracked(dir, untrackedBeforeCleaner, say, 'cleaner');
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
    tries += 1;
    // Untracked files already there are check artifacts, not something the fixer wrote.
    const before = new Set(untrackedPaths(dir));
    const fixed = await callAgent('fixer', { candidate: JSON.stringify(candidate), checkOutput: check.output }, { cwd: dir });
    spend(fixed);
    if (!fixed.ok) say(`fixer try ${tries}: call failed (${fixed.error})`);
    const fixerMoved = headMoved('the fixer');
    if (fixerMoved) return fixerMoved;
    removeNewUntracked(dir, before, say, `fixer try ${tries}`);
    const tracked = trackedFiles(dir);
    const reverted = unstagedPaths(dir).filter((p) => tracked.has(p) && !isTestPath(p, config.testPaths));
    if (reverted.length > 0) {
      restoreFromIndex(dir, reverted);
      for (const p of reverted) say(`fixer try ${tries}: reverted ${p}`);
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
// Every call's cost is added to budget.spent. Stops when only the review reserve is left.
export async function removeCandidates({ dir, config, candidates, findCandidates, budget, log }) {
  const commits = [];
  const recorded = [];
  let previous = await findCandidates(dir);
  for (const candidate of candidates) {
    if (budget.spent >= budget.limit - REVIEW_RESERVE_USD) {
      log(`Stopping: $${budget.spent.toFixed(2)} spent of $${budget.limit.toFixed(2)}, and $${REVIEW_RESERVE_USD.toFixed(2)} is kept for review`);
      return { commits, recorded, stoppedForBudget: true };
    }
    const noted = head(dir);
    const say = (line) => log(`Remove ${candidate.name}: ${line}`);
    const result = await removeOne({ dir, config, findCandidates, budget, say }, candidate, previous);
    if (result.outcome === 'removed') {
      say(`committed ${result.sha.slice(0, 7)}`);
      commits.push({ sha: result.sha, candidate });
      previous = result.found;
      continue;
    }
    // Only tracked state is reset; untracked files are left alone.
    resetHard(dir, noted);
    if (result.outcome !== 'skipped') say(`${result.outcome} (${result.reason})`);
    recorded.push({ candidate, outcome: result.outcome, reason: result.reason });
  }
  return { commits, recorded, stoppedForBudget: false };
}
