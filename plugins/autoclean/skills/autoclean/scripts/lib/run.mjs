import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { selectCandidates } from './candidates.mjs';
import { runFinders } from './finders.mjs';
import { autocleanHome, loadState, saveState, recordCandidate, isRecorded } from './state.mjs';
import { runCommand } from './check.mjs';
import {
  defaultBase, createWorktree, removeWorktree, trackedFiles, blobHash, resetHard, head, git, statusLines, unmergedAutocleanBranches,
} from './git.mjs';
import { removeCandidates, untrackedNow, removeCreated } from './clean.mjs';
import { snapshot, compare } from './guard.mjs';
import { reviewCommits, keepPassing } from './review.mjs';
import { prTitle, prBody, parseCandidateKeys, openAutocleanPr, closedUnmergedAutocleanPrs, deliver } from './pr.mjs';
import { logLine } from './report.mjs';
import { Stopped, letSignalsIn, stopRequested } from './proc.mjs';
import { takeLock } from './lock.mjs';
import { joinList, reviewerName } from './words.mjs';

export const REPO_BUDGET_USD = 8;

export const repoName = (repoDir) => path.basename(path.resolve(repoDir));

function lastLine(text) {
  const lines = (text ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  return (lines.at(-1) ?? '').slice(0, 200);
}

// blobHash for each file once: a finder can report many items in the same file.
function hashAt(repoDir, ref) {
  const cache = new Map();
  return (file) => {
    if (!cache.has(file)) cache.set(file, blobHash(repoDir, file, ref));
    return cache.get(file);
  };
}

// Runs the finders in dir and keeps what selection allows. State is checked with hash, which
// gives a file's version at the ref outcomes are recorded against.
async function findAndSelect(dir, config, state, hash) {
  const found = await runFinders(dir, config);
  return selectCandidates(found, {
    config,
    tracked: trackedFiles(dir),
    isRecorded: (c) => isRecorded(state, c, hash(c.file)),
  });
}

// The candidates a run would try, with no model call and no fetch. It reads the checkout as it is,
// and state is checked against HEAD.
export async function findCandidates(repoDir) {
  const dir = path.resolve(repoDir);
  return findAndSelect(dir, loadConfig(dir), loadState(repoName(dir)), hashAt(dir, 'HEAD'));
}

// The repo config file as text, or null when there is none.
function configText(dir) {
  try {
    return fs.readFileSync(path.join(dir, '.claude', 'autoclean.json'), 'utf8');
  } catch {
    return null;
  }
}

// A key is finder:kind:file:name. A file or a name may hold a colon, so the file is the shortest
// prefix of the rest that exists at the base; with none, it is the first part.
function candidateFromKey(key, hash) {
  const parts = key.split(':');
  if (parts.length < 4) return { key, finder: parts[0], kind: parts[1], file: parts[2] ?? '', name: key };
  const [finder, kind, ...rest] = parts;
  for (let i = 1; i < rest.length; i++) {
    const file = rest.slice(0, i).join(':');
    if (hash(file)) return { key, finder, kind, file, name: rest.slice(i).join(':') };
  }
  return { key, finder, kind, file: rest[0], name: rest.slice(1).join(':') };
}

// Removes what a run that was killed outright left behind: its worktree, and its branch unless
// the run had delivered it. It only touches a folder in autoclean's own worktree folder and a
// branch under autoclean/, and logs what it found and did.
function cleanLeftover(dir, leftover, log) {
  if (!leftover?.path) return;
  const what = `the worktree ${leftover.path} and the branch ${leftover.branch}, left by an earlier run that did not finish`;
  const inside = path.relative(path.join(autocleanHome(), 'worktrees'), path.resolve(leftover.path));
  const why = !leftover.branch?.startsWith('autoclean/')
    ? 'the branch is not an autoclean branch'
    : inside === '' || inside.startsWith('..') || path.isAbsolute(inside)
      ? "the folder is not inside autoclean's worktree folder"
      : null;
  if (why) {
    log(`Left alone ${what}, since ${why}`);
    return;
  }
  try {
    const hadFolder = fs.existsSync(leftover.path);
    const done = removeWorktree(dir, leftover.path, { deleteBranch: leftover.delivered ? null : leftover.branch });
    const parts = [];
    if (!hadFolder) parts.push('its worktree was already gone');
    else parts.push(done.folderGone ? 'removed its worktree' : 'could not remove its worktree');
    if (leftover.delivered) parts.push('kept its branch, which that run had delivered');
    else parts.push(done.deletedBranch ? 'deleted its branch' : 'its branch was already gone');
    log(`Cleaning up ${what}: ${parts.join(', ')}`);
  } catch (err) {
    log(`Could not clean up ${what}: ${err.message}`);
  }
}

// One run on one repo, in the order of the spec's "One run on one repo". Never rejects: a crash
// is status `error` with the message, and a stop (Ctrl-C, SIGTERM) is status `stopped`. The
// worktree is always removed, and the state saved.
export async function runRepo(repoDir, { date, budgetUsd = REPO_BUDGET_USD } = {}) {
  const dir = path.resolve(repoDir);
  const repo = repoName(dir);
  const log = (line) => logLine(date, repo, line);
  const budget = { spent: 0, limit: budgetUsd };
  const run = { state: null, worktree: null, delivered: false, recorded: [], fresh: [], lock: null };

  let ended;
  try {
    await letSignalsIn();
    const taken = takeLock(dir);
    if (taken.busy !== undefined) {
      ended = { status: 'skipped-running', reason: `another autoclean run${taken.busy ? ` (process ${taken.busy})` : ''} is working on this repo` };
    } else {
      run.lock = taken.lock;
      cleanLeftover(dir, taken.leftover, log);
      ended = await steps({ dir, date, budget, log, run });
    }
  } catch (err) {
    ended = err instanceof Stopped ? { status: 'stopped', reason: err.message } : { status: 'error', reason: err.message };
  }
  if (run.worktree) {
    try {
      removeWorktree(dir, run.worktree.path, { deleteBranch: run.delivered ? null : run.worktree.branch });
    } catch (err) {
      log(`Could not remove the worktree ${run.worktree.path}: ${err.message}`);
    }
  }
  if (run.state) {
    try {
      saveState(repo, run.state);
    } catch (err) {
      log(`Could not save the state: ${err.message}`);
    }
  }
  run.lock?.release();
  const result = { repo, status: ended.status, kept: ended.kept ?? [], recorded: run.recorded, spentUsd: budget.spent };
  for (const field of ['url', 'branch', 'reason']) if (ended[field]) result[field] = ended[field];
  log(`Status: ${result.status}${result.reason ? ` (${result.reason})` : ''}, about $${budget.spent.toFixed(2)} spent`);
  return result;
}

async function steps({ dir, date, budget, log, run }) {
  log(`Run on ${dir}`);
  run.state = loadState(repoName(dir));
  const base = defaultBase(dir);
  // Everything from here on uses the base commit, not its name: a fetch in the background can
  // move origin/main while the run works.
  const baseSha = git(dir, 'rev-parse', '--verify', `${base.ref}^{commit}`);
  const hash = hashAt(dir, baseSha);
  log(`Base: ${base.ref} at ${baseSha.slice(0, 7)}`);

  const record = (candidate, outcome, reason, { fromThisRun = true } = {}) => {
    recordCandidate(run.state, candidate, { outcome, reason, fileHash: hash(candidate.file), date });
    const entry = { candidate, outcome, reason };
    run.recorded.push(entry);
    if (fromThisRun) run.fresh.push(entry);
  };
  // Left out of the pull request but not recorded in state, so the next run tries it again.
  const drop = (candidate, reason) => {
    log(`Remove ${candidate.name}: dropped (${reason})`);
    const entry = { candidate, outcome: 'dropped', reason };
    run.recorded.push(entry);
    run.fresh.push(entry);
  };

  if (base.remote) {
    for (const pr of closedUnmergedAutocleanPrs(dir)) {
      if (run.state.seenPrs.includes(pr.number)) continue;
      for (const key of parseCandidateKeys(pr.body)) {
        record(candidateFromKey(key, hash), 'rejected', `pull request #${pr.number} was closed without merging`, { fromThisRun: false });
      }
      run.state.seenPrs.push(pr.number);
      log(`Pull request #${pr.number} was closed without merging; its candidates are recorded as rejected`);
    }
    const open = openAutocleanPr(dir);
    if (open) return { status: 'skipped-open-pr', url: open.url, reason: `pull request #${open.number} is still open` };
  } else {
    // With no remote there is no pull request to read. A branch from an earlier run that is not
    // merged yet still holds its removals, and a new run would make them again.
    const open = unmergedAutocleanBranches(dir, base.ref);
    if (open.length > 0) {
      const which = open.length === 1 ? `the branch ${open[0]} is` : `the branches ${joinList(open)} are`;
      return { status: 'skipped-open-branch', branch: open[0], reason: `${which} not merged into ${base.branch} yet` };
    }
  }

  // The finders run in the worktree, so they see the base the removals start from, not whatever
  // the owner's checkout holds. The config comes from the base too.
  createWorktree(dir, baseSha, date, {
    onPlanned: (planned) => {
      run.worktree = planned;
      run.lock.setWorktree(planned);
    },
  });
  const wt = run.worktree.path;
  log(`Worktree ${wt} on branch ${run.worktree.branch}`);
  const config = loadConfig(wt);
  if (configText(dir) !== configText(wt)) {
    log(`The .claude/autoclean.json in ${dir} differs from the one on ${base.ref}; this run uses the one on ${base.ref}`);
  }
  if (config.setup) {
    const setup = await runCommand(wt, config.setup);
    if (!setup.ok) return { status: 'error', reason: `setup ${setup.timedOut ? 'timed out' : 'failed'}: ${lastLine(setup.output)}` };
  }

  const candidates = await findAndSelect(wt, config, run.state, hash);
  log(`Selected ${candidates.length} candidate${candidates.length === 1 ? '' : 's'}`);
  if (candidates.length === 0) return { status: 'nothing' };

  const check = await runCommand(wt, config.check);
  // A check that formats files must not leave its edits for the first removal to commit.
  resetHard(wt, 'HEAD');
  if (!check.ok) {
    const detail = lastLine(check.output);
    return { status: 'base-failing', reason: `the check ${check.timedOut ? 'timed out' : 'fails'} on ${base.ref} before any change${detail ? `: ${detail}` : ''}` };
  }

  // Each outcome is recorded as it happens, so a stop in the middle of the loop keeps the ones
  // before it and the next run doesn't pay for them again.
  const loop = await removeCandidates({
    dir: wt,
    repoDir: dir,
    config,
    candidates,
    findCandidates: (d) => runFinders(d, config),
    budget,
    log,
    onRecord: ({ candidate, outcome, reason }) => record(candidate, outcome, reason),
    onDrop: ({ candidate, reason }) => drop(candidate, reason),
  });
  if (loop.commits.length === 0) {
    return { status: 'abandoned', reason: loop.stoppedForBudget ? 'the budget ran out before any removal' : 'no removal survived' };
  }

  // The reviewers only read. Whatever they change in the owner's repo is an error, and whatever
  // they change on the branch or in the worktree ends the run, since the commits were checked
  // before it. New ignored files (caches from a test run, say) are deleted.
  const reviewedHead = head(wt);
  const reviewedStatus = statusLines(wt);
  const untracked = untrackedNow(wt);
  const owner = snapshot(dir, { skipRefs: [`refs/heads/${run.worktree.branch}`] });
  const review = await reviewCommits({ dir: wt, commits: loop.commits, budget });
  const changed = compare(dir, owner);
  if (changed) throw new Error(`the repo at ${dir} changed while the reviewer calls ran: ${changed}`);
  if (head(wt) !== reviewedHead || statusLines(wt) !== reviewedStatus) return { status: 'abandoned', reason: 'a reviewer changed the branch or the worktree' };
  removeCreated(wt, untracked, log, 'reviewers');

  const failures = new Map();
  for (const f of review.failed) failures.set(f.sha, [...(failures.get(f.sha) ?? []), f]);
  for (const { sha, candidate } of loop.commits) {
    const list = failures.get(sha);
    if (!list) continue;
    // A reviewer that left a commit out says nothing about it. Such a commit stays out of the
    // pull request but is tried again next run, unless some reviewer did fail it.
    if (list.every((f) => f.noVerdict)) {
      drop(candidate, `no verdict from ${joinList(list.map((f) => reviewerName(f.reviewer)))}`);
      continue;
    }
    const reason = list.map((f) => (f.noVerdict ? `${reviewerName(f.reviewer)} gave no verdict` : `${reviewerName(f.reviewer)} said "${f.reason.trim()}"`)).join('; ');
    log(`Remove ${candidate.name}: failed review (${reason})`);
    record(candidate, 'failed-review', reason);
  }
  if (!review.ok) return { status: 'abandoned', reason: `a reviewer call failed: ${review.errors.join('; ')}` };

  const kept = await keepPassing({ dir: wt, baseRef: baseSha, commits: loop.commits, failed: review.failed, config });
  for (const { candidate, reason } of kept.dropped) drop(candidate, reason);
  if (kept.status === 'abandoned') return { status: 'abandoned', reason: kept.reason };
  if (kept.kept.length === 0) return { status: 'abandoned', reason: 'no removal survived' };

  // The pull request lists exactly the commits between the base and the sha that is pushed.
  const last = kept.kept.at(-1).sha;
  const onBranch = git(wt, 'rev-list', '--reverse', `${baseSha}..${last}`).split('\n').filter(Boolean);
  if (onBranch.join(' ') !== kept.kept.map((k) => k.sha).join(' ')) {
    return { status: 'abandoned', reason: 'the branch does not hold exactly the commits that passed' };
  }

  // The last point a stop can land before the push: from here to the end of the run nothing
  // gives the signal handler a turn.
  await letSignalsIn();
  if (stopRequested()) throw new Stopped(stopRequested());
  const delivered = deliver({
    repoDir: dir,
    wtPath: wt,
    remote: base.remote,
    baseBranch: base.branch,
    branch: run.worktree.branch,
    sha: last,
    title: prTitle(kept.kept),
    body: prBody({ kept: kept.kept, recorded: run.fresh, rebuilt: kept.rebuilt, spentUsd: budget.spent }),
  });
  run.delivered = true;
  run.lock.markDelivered();
  log(delivered.kind === 'pr' ? `Opened ${delivered.url}` : `Kept the local branch ${delivered.branch}`);
  return delivered.kind === 'pr'
    ? { status: 'pr', url: delivered.url, kept: kept.kept }
    : { status: 'branch', branch: delivered.branch, kept: kept.kept };
}
