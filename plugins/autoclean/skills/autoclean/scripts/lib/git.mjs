import fs from 'node:fs';
import path from 'node:path';
import { autocleanHome } from './state.mjs';
import { runSync, minutes } from './proc.mjs';

// Every git call gets this long. It covers the repo's own hooks on commit and push. Tests lower it.
export const gitLimits = { timeoutMs: 10 * 60_000 };

export class GitError extends Error {
  constructor(command, stderr, status) {
    super(`${command} failed${status == null ? '' : ` (exit ${status})`}: ${stderr.trim()}`);
    this.name = 'GitError';
    this.command = command;
    this.stderr = stderr;
    this.status = status;
  }
}

// Runs git and returns the raw result, without throwing on a non-zero exit. A git that can't
// start or runs past the time limit throws.
function run(cwd, args, { input } = {}) {
  const res = runSync('git', args, {
    cwd,
    input,
    timeoutMs: gitLimits.timeoutMs,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (res.timedOut) throw new GitError(`git ${args.join(' ')}`, `timed out after ${minutes(gitLimits.timeoutMs)}`, null);
  if (res.error) throw new GitError(`git ${args.join(' ')}`, res.error.message, null);
  return res;
}

function runChecked(cwd, args, options) {
  const res = run(cwd, args, options);
  if (res.status !== 0) throw new GitError(`git ${args.join(' ')}`, res.stderr || res.stdout, res.status);
  return res.stdout;
}

const splitZ = (out) => out.split('\0').filter(Boolean);

export function git(cwd, ...args) {
  return runChecked(cwd, args).replace(/\n+$/, '');
}

function refExists(repoDir, ref) {
  return run(repoDir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).status === 0;
}

function originHead(repoDir) {
  const res = run(repoDir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  return res.status === 0 ? res.stdout.trim().replace(/^origin\//, '') : null;
}

export function defaultBase(repoDir) {
  const remotes = git(repoDir, 'remote').split('\n');
  if (remotes.includes('origin')) {
    git(repoDir, 'fetch', 'origin');
    let branch = originHead(repoDir);
    if (!branch) {
      git(repoDir, 'remote', 'set-head', 'origin', '--auto');
      branch = originHead(repoDir);
    }
    if (!branch) throw new GitError('git symbolic-ref refs/remotes/origin/HEAD', 'origin has no default branch', null);
    return { remote: true, branch, ref: `origin/${branch}` };
  }
  for (const name of ['main', 'master']) {
    if (refExists(repoDir, `refs/heads/${name}`)) return { remote: false, branch: name, ref: name };
  }
  const branch = git(repoDir, 'branch', '--show-current');
  if (!branch) throw new GitError('git branch --show-current', 'no main or master branch, and HEAD is detached', null);
  return { remote: false, branch, ref: branch };
}

const MAX_WORKTREE_TRIES = 1000;

// Adds a worktree on a new branch autoclean/<date>, with -2, -3 and so on when that is taken.
// onPlanned gets { path, branch } before `git worktree add` runs, so a caller can clean up a
// half-made worktree after a timeout or a kill.
export function createWorktree(repoDir, baseRef, date, { onPlanned = () => {} } = {}) {
  const name = path.basename(path.resolve(repoDir));
  const root = path.join(autocleanHome(), 'worktrees');
  fs.mkdirSync(root, { recursive: true });
  // Forget registrations whose folder was deleted by hand, so they can't block a new worktree.
  git(repoDir, 'worktree', 'prune');
  for (let n = 1; n <= MAX_WORKTREE_TRIES; n++) {
    const suffix = n === 1 ? '' : `-${n}`;
    const branch = `autoclean/${date}${suffix}`;
    const wtPath = path.join(root, `${name}-${date}${suffix}`);
    if (refExists(repoDir, `refs/heads/${branch}`) || fs.existsSync(wtPath)) continue;
    onPlanned({ path: wtPath, branch });
    git(repoDir, 'worktree', 'add', '--no-track', '-b', branch, wtPath, baseRef);
    return { path: wtPath, branch };
  }
  throw new GitError('git worktree add', `no free branch name for autoclean/${date}`, null);
}

// Returns what it did: { folderGone, deletedBranch }. A folder git doesn't know as this repo's
// worktree stays where it is.
export function removeWorktree(repoDir, wtPath, { deleteBranch = null } = {}) {
  // A folder that is already gone makes remove fail. Prune then clears its registration.
  run(repoDir, ['worktree', 'remove', '--force', wtPath]);
  git(repoDir, 'worktree', 'prune');
  let deletedBranch = false;
  if (deleteBranch && refExists(repoDir, `refs/heads/${deleteBranch}`)) {
    git(repoDir, 'branch', '-D', deleteBranch);
    deletedBranch = true;
  }
  return { folderGone: !fs.existsSync(wtPath), deletedBranch };
}

export function trackedFiles(dir) {
  return new Set(splitZ(runChecked(dir, ['ls-files', '-z'])));
}

export function blobHash(dir, file, ref = 'HEAD') {
  const res = run(dir, ['rev-parse', '--verify', '--quiet', `${ref}:${file}`]);
  if (res.status !== 0) return null;
  const hash = res.stdout.trim();
  // A directory resolves to a tree, which is not a file version.
  return run(dir, ['cat-file', '-t', hash]).stdout.trim() === 'blob' ? hash : null;
}

// The text of file as it is at ref, or null when ref has no such file.
export function fileAt(dir, ref, file) {
  if (run(dir, ['cat-file', '-e', `${ref}:${file}`]).status !== 0) return null;
  return runChecked(dir, ['show', `${ref}:${file}`]);
}

// Every URL the repo's remotes name, for fetch or push, as its config writes them.
export function remoteUrls(dir) {
  const res = run(dir, ['config', '-z', '--get-regexp', '^remote\\..*\\.(url|pushurl)$']);
  if (res.status === 1) return [];
  if (res.status !== 0) throw new GitError('git config --get-regexp remote URLs', res.stderr || res.stdout, res.status);
  return [...new Set(splitZ(res.stdout).map((entry) => entry.slice(entry.indexOf('\n') + 1)))];
}

export function head(dir) {
  return git(dir, 'rev-parse', 'HEAD');
}

export function stageAll(dir) {
  git(dir, 'add', '-A');
}

// Tracked changes and deletions only. New files stay out, so artifacts a check run leaves behind
// in a repo with a weak .gitignore are never committed.
export function stageTracked(dir) {
  git(dir, 'add', '-u');
}

export function resetHard(dir, ref) {
  git(dir, 'reset', '--hard', ref);
}

export function stagedFiles(dir) {
  return splitZ(runChecked(dir, ['diff', '--cached', '--name-only', '--no-renames', '-z']));
}

export function unstagedPaths(dir) {
  const changed = splitZ(runChecked(dir, ['diff', '--name-only', '--no-renames', '-z']));
  return [...new Set([...changed, ...untrackedFiles(dir)])].sort();
}

// Untracked files that .gitignore does not cover, one path per file.
export function untrackedFiles(dir) {
  return splitZ(runChecked(dir, ['ls-files', '--others', '--exclude-standard', '-z']));
}

// Untracked paths that .gitignore covers. A directory holding only such paths is listed once,
// ending in "/", unless `within` is given: then every file under that directory is listed.
export function ignoredPaths(dir, within = null) {
  const args = ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'];
  return splitZ(runChecked(dir, within === null ? [...args, '--directory'] : [...args, '--', within]));
}

// The index as a tree object, so it can be put back with readTree.
export function writeTree(dir) {
  return git(dir, 'write-tree');
}

// Makes the index match the tree. The working tree is left alone.
export function readTree(dir, tree) {
  git(dir, 'read-tree', tree);
}

// `git status` lines for tracked changes and untracked files, without taking the index lock.
export function statusLines(dir) {
  return runChecked(dir, ['--no-optional-locks', 'status', '--porcelain=v1', '-uall', '-z']);
}

// The full ref name of the branch checked out in dir, or null when HEAD is detached.
export function currentBranchRef(dir) {
  const res = run(dir, ['symbolic-ref', '--quiet', 'HEAD']);
  return res.status === 0 ? res.stdout.trim() : null;
}

// Local autoclean/* branches with commits that baseRef does not have, in name order.
export function unmergedAutocleanBranches(repoDir, baseRef) {
  const out = git(repoDir, 'for-each-ref', '--format=%(refname:short)', '--no-merged', baseRef, 'refs/heads/autoclean/');
  return out.split('\n').filter(Boolean).sort();
}

function removeEmptyParents(root, file) {
  let parent = path.dirname(file);
  while (parent !== root && parent.startsWith(root + path.sep)) {
    try {
      fs.rmdirSync(parent);
    } catch {
      return;
    }
    parent = path.dirname(parent);
  }
}

export function restoreFromIndex(dir, paths) {
  const root = path.resolve(dir);
  const tracked = trackedFiles(dir);
  const restore = [];
  for (const p of paths) {
    const full = path.resolve(root, p);
    if (!full.startsWith(root + path.sep)) throw new Error(`Refusing to touch a path outside ${root}: ${p}`);
    if (tracked.has(p)) {
      restore.push(p);
    } else {
      fs.rmSync(full, { recursive: true, force: true });
      removeEmptyParents(root, full);
    }
  }
  if (restore.length > 0) runChecked(dir, ['checkout-index', '-f', '-z', '--stdin'], { input: `${restore.join('\0')}\0` });
}

// Lets hooks run. A refused commit is a result, not an error.
export function commit(dir, subject, body) {
  const args = ['commit', '-m', subject];
  if (body) args.push('-m', body);
  const res = run(dir, args);
  const output = `${res.stdout}${res.stderr}`.trim();
  if (res.status !== 0) return { ok: false, output };
  return { ok: true, sha: head(dir), output };
}

// Puts the branch back on baseRef and replays the listed commits one at a time. A pick that
// conflicts or comes out empty is cleaned up and skipped. Returns { picked, dropped } in input
// order. Nothing is left in progress and the tree is clean.
export function rebuild(dir, baseRef, shas) {
  resetHard(dir, baseRef);
  const picked = [];
  const dropped = [];
  for (const sha of shas) {
    const good = head(dir);
    if (run(dir, ['cherry-pick', sha]).status === 0) {
      picked.push(sha);
      continue;
    }
    run(dir, ['cherry-pick', '--abort']);
    run(dir, ['cherry-pick', '--quit']);
    resetHard(dir, good);
    dropped.push(sha);
  }
  return { picked, dropped };
}

export function showCommit(dir, sha) {
  return git(dir, 'show', '--no-color', sha);
}
