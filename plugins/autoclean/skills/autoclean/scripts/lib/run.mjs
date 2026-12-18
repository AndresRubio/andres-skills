import path from 'node:path';
import { loadConfig } from './config.mjs';
import { selectCandidates } from './candidates.mjs';
import { runFinders } from './finders.mjs';
import { loadState, saveState, recordCandidate, isRecorded } from './state.mjs';
import { runCommand } from './check.mjs';
import { defaultBase, createWorktree, removeWorktree, trackedFiles, blobHash, resetHard } from './git.mjs';
import { removeCandidates } from './clean.mjs';
import { reviewCommits, keepPassing } from './review.mjs';
import { prTitle, prBody, parseCandidateKeys, openAutocleanPr, closedUnmergedAutocleanPrs, deliver } from './pr.mjs';
import { logLine } from './report.mjs';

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

// Runs the finders in repoDir itself and keeps what selection allows. State is checked against
// the file as it is at ref, the same version outcomes are recorded against.
async function findAndSelect(repoDir, config, state, ref) {
  const found = await runFinders(repoDir, config);
  const hash = hashAt(repoDir, ref);
  return selectCandidates(found, {
    config,
    tracked: trackedFiles(repoDir),
    isRecorded: (c) => isRecorded(state, c, hash(c.file)),
  });
}

// The candidates a run would try, with no model call and no fetch: state is checked against HEAD.
export async function findCandidates(repoDir) {
  const dir = path.resolve(repoDir);
  return findAndSelect(dir, loadConfig(dir), loadState(repoName(dir)), 'HEAD');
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

// One run on one repo, in the order of the spec's "One run on one repo". Never rejects: a crash
// is status `error` with the message. The worktree is always removed, and the state saved.
export async function runRepo(repoDir, { date, budgetUsd = REPO_BUDGET_USD } = {}) {
  const dir = path.resolve(repoDir);
  const repo = repoName(dir);
  const log = (line) => logLine(date, repo, line);
  const budget = { spent: 0, limit: budgetUsd };
  const run = { state: null, worktree: null, delivered: false, recorded: [], fresh: [] };

  let ended;
  try {
    ended = await steps({ dir, date, budget, log, run });
  } catch (err) {
    ended = { status: 'error', reason: err.message };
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
  const result = { repo, status: ended.status, kept: ended.kept ?? [], recorded: run.recorded, spentUsd: budget.spent };
  for (const field of ['url', 'branch', 'reason']) if (ended[field]) result[field] = ended[field];
  log(`Status: ${result.status}${result.reason ? ` (${result.reason})` : ''}, about $${budget.spent.toFixed(2)} spent`);
  return result;
}

async function steps({ dir, date, budget, log, run }) {
  log(`Run on ${dir}`);
  const config = loadConfig(dir);
  run.state = loadState(repoName(dir));
  const base = defaultBase(dir);
  const hash = hashAt(dir, base.ref);
  log(`Base: ${base.ref}`);

  const record = (candidate, outcome, reason, { fromThisRun = true } = {}) => {
    recordCandidate(run.state, candidate, { outcome, reason, fileHash: hash(candidate.file), date });
    const entry = { candidate, outcome, reason };
    run.recorded.push(entry);
    if (fromThisRun) run.fresh.push(entry);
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
  }

  const candidates = await findAndSelect(dir, config, run.state, base.ref);
  log(`Selected ${candidates.length} candidate${candidates.length === 1 ? '' : 's'}`);
  if (candidates.length === 0) return { status: 'nothing' };

  run.worktree = createWorktree(dir, base.ref, date);
  const wt = run.worktree.path;
  log(`Worktree ${wt} on branch ${run.worktree.branch}`);
  if (config.setup) {
    const setup = runCommand(wt, config.setup);
    if (!setup.ok) return { status: 'error', reason: `setup failed: ${lastLine(setup.output)}` };
  }
  const check = runCommand(wt, config.check);
  // A check that formats files must not leave its edits for the first removal to commit.
  resetHard(wt, 'HEAD');
  if (!check.ok) {
    const detail = lastLine(check.output);
    return { status: 'base-failing', reason: `the check ${check.timedOut ? 'timed out' : 'fails'} on ${base.ref} before any change${detail ? `: ${detail}` : ''}` };
  }

  const loop = await removeCandidates({ dir: wt, config, candidates, findCandidates: (d) => runFinders(d, config), budget, log });
  for (const { candidate, outcome, reason } of loop.recorded) record(candidate, outcome, reason);
  if (loop.commits.length === 0) return { status: 'abandoned', reason: 'no removal survived' };

  const review = await reviewCommits({ dir: wt, commits: loop.commits, budget });
  const reasons = new Map();
  for (const { sha, reviewer, reason } of review.failed) {
    reasons.set(sha, [...(reasons.get(sha) ?? []), `${reviewer}: ${reason}`]);
  }
  for (const { sha, candidate } of loop.commits) {
    if (!reasons.has(sha)) continue;
    log(`Remove ${candidate.name}: failed review (${reasons.get(sha).join('; ')})`);
    record(candidate, 'failed-review', reasons.get(sha).join('; '));
  }
  if (!review.ok) return { status: 'abandoned', reason: `a reviewer call failed: ${review.errors.join('; ')}` };

  const kept = keepPassing({ dir: wt, baseRef: base.ref, commits: loop.commits, failed: review.failed, config });
  // A dropped commit is not recorded in state, so the next run tries it again.
  for (const { candidate, reason } of kept.dropped) {
    log(`Remove ${candidate.name}: dropped (${reason})`);
    const entry = { candidate, outcome: 'dropped', reason };
    run.recorded.push(entry);
    run.fresh.push(entry);
  }
  if (kept.status === 'abandoned') return { status: 'abandoned', reason: kept.reason };
  if (kept.kept.length === 0) return { status: 'abandoned', reason: 'no removal survived' };

  const delivered = deliver({
    repoDir: dir,
    wtPath: wt,
    remote: base.remote,
    baseBranch: base.branch,
    branch: run.worktree.branch,
    title: prTitle(kept.kept.map((k) => k.candidate)),
    body: prBody({ kept: kept.kept, recorded: run.fresh, spentUsd: budget.spent }),
  });
  run.delivered = true;
  log(delivered.kind === 'pr' ? `Opened ${delivered.url}` : `Kept the local branch ${delivered.branch}`);
  return delivered.kind === 'pr'
    ? { status: 'pr', url: delivered.url, kept: kept.kept }
    : { status: 'branch', branch: delivered.branch, kept: kept.kept };
}
